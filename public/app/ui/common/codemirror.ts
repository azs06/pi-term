/*
 * Lazy-loaded CodeMirror 6 runtime (common/CodeEditor.tsx dynamically imports this module on first Edit so 0 KB of
 * CodeMirror ships in main.js). Each language grammar is also split into its own chunk and loaded on demand.
 */
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, foldGutter, foldKeymap, HighlightStyle, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { highlightSelectionMatches, openSearchPanel, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { crosshairCursor, drawSelection, dropCursor, EditorView, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers, rectangularSelection } from "@codemirror/view";
import { tags } from "@lezer/highlight";

/** Maps Lezer syntax tags directly onto PiTerm's --code-token-* CSS variables so light/dark and theme styles stay synced. */
const piTermHighlight = HighlightStyle.define([
	{ tag: [tags.keyword, tags.operatorKeyword, tags.modifier, tags.controlKeyword, tags.definitionKeyword, tags.moduleKeyword, tags.tagName], color: "var(--code-token-keyword)" },
	{ tag: [tags.string, tags.special(tags.string), tags.regexp, tags.escape, tags.inserted], color: "var(--code-token-string)" },
	{ tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.className, tags.typeName, tags.namespace, tags.labelName], color: "var(--code-token-function)" },
	{ tag: [tags.number, tags.bool, tags.null, tags.atom, tags.self, tags.constant(tags.variableName), tags.propertyName, tags.attributeName, tags.link, tags.url], color: "var(--code-token-constant)" },
	{ tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment, tags.meta], color: "var(--code-token-comment)" },
	{ tag: tags.deleted, color: "var(--color-danger)" },
	{ tag: tags.strong, fontWeight: "600" },
	{ tag: tags.emphasis, fontStyle: "italic" },
	{ tag: tags.strikethrough, textDecoration: "line-through" },
	{ tag: tags.heading, fontWeight: "600" },
]);

const languageCache = new Map<string, Promise<Extension>>();

/** Dynamically load the CodeMirror 6 language grammar matching `name`, or [] for plain/unknown files. */
export function loadLanguage(name: string): Promise<Extension> {
	const base = name.split("/").at(-1)?.toLowerCase() ?? "";
	const dot = base.lastIndexOf(".");
	const ext = dot > 0 ? base.slice(dot + 1) : "";
	let key: string | undefined;
	let loader: (() => Promise<Extension>) | undefined;

	if (ext === "ts" || ext === "mts" || ext === "cts") {
		key = "ts";
		loader = () => import("@codemirror/lang-javascript").then((m) => m.javascript({ typescript: true }));
	} else if (ext === "tsx") {
		key = "tsx";
		loader = () => import("@codemirror/lang-javascript").then((m) => m.javascript({ typescript: true, jsx: true }));
	} else if (ext === "jsx") {
		key = "jsx";
		loader = () => import("@codemirror/lang-javascript").then((m) => m.javascript({ jsx: true }));
	} else if (ext === "js" || ext === "mjs" || ext === "cjs") {
		key = "js";
		loader = () => import("@codemirror/lang-javascript").then((m) => m.javascript());
	} else if (ext === "json" || ext === "jsonc") {
		key = "json";
		loader = () => import("@codemirror/lang-json").then((m) => m.json());
	} else if (ext === "css" || ext === "scss") {
		key = "css";
		loader = () => import("@codemirror/lang-css").then((m) => m.css());
	} else if (ext === "html" || ext === "htm") {
		key = "html";
		loader = () => import("@codemirror/lang-html").then((m) => m.html());
	} else if (ext === "xml" || ext === "svg") {
		key = "xml";
		loader = () => import("@codemirror/lang-xml").then((m) => m.xml());
	} else if (ext === "py") {
		key = "python";
		loader = () => import("@codemirror/lang-python").then((m) => m.python());
	} else if (ext === "yaml" || ext === "yml") {
		key = "yaml";
		loader = () => import("@codemirror/lang-yaml").then((m) => m.yaml());
	} else if (ext === "sql") {
		key = "sql";
		loader = () => import("@codemirror/lang-sql").then((m) => m.sql());
	} else if (ext === "rs") {
		key = "rust";
		loader = () => import("@codemirror/lang-rust").then((m) => m.rust());
	} else if (ext === "go") {
		key = "go";
		loader = () => import("@codemirror/lang-go").then((m) => m.go());
	} else if (ext === "c" || ext === "h" || ext === "cpp" || ext === "cc" || ext === "hpp") {
		key = "cpp";
		loader = () => import("@codemirror/lang-cpp").then((m) => m.cpp());
	}

	if (!key || !loader) return Promise.resolve([]);
	let pending = languageCache.get(key);
	if (!pending) {
		pending = loader().catch(() => []);
		languageCache.set(key, pending);
	}
	return pending;
}

export type CodeMirrorHandle = {
	setValue: (next: string) => void;
	setWrap: (wrap: boolean) => void;
	setEditable: (editable: boolean) => void;
	setLanguage: (name: string) => void;
	openSearch: () => void;
	focus: () => void;
	destroy: () => void;
};

export function mountCodeMirror({
	parent,
	value,
	name,
	wrap,
	editable,
	ariaLabel,
	onChange,
}: {
	parent: HTMLElement;
	value: string;
	name: string;
	wrap: boolean;
	editable: boolean;
	ariaLabel: string;
	onChange: (next: string) => void;
}): CodeMirrorHandle {
	const wrapComp = new Compartment();
	const editableComp = new Compartment();
	const langComp = new Compartment();
	let syncing = false;
	let destroyed = false;
	let langSeq = 0;

	const view = new EditorView({
		parent,
		state: EditorState.create({
			doc: value,
			extensions: [
				lineNumbers(),
				highlightActiveLineGutter(),
				highlightSpecialChars(),
				history(),
				foldGutter({ openText: "▾", closedText: "▸" }),
				drawSelection(),
				dropCursor(),
				EditorState.allowMultipleSelections.of(true),
				indentOnInput(),
				syntaxHighlighting(piTermHighlight, { fallback: true }),
				bracketMatching(),
				closeBrackets(),
				rectangularSelection(),
				crosshairCursor(),
				highlightActiveLine(),
				highlightSelectionMatches(),
				keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap, indentWithTab]),
				EditorState.tabSize.of(2),
				EditorView.contentAttributes.of({ "aria-label": ariaLabel }),
				wrapComp.of(wrap ? EditorView.lineWrapping : []),
				editableComp.of([EditorView.editable.of(editable), EditorState.readOnly.of(!editable)]),
				langComp.of([]),
				EditorView.updateListener.of((update) => {
					if (!syncing && update.docChanged) onChange(update.state.doc.toString());
				}),
			],
		}),
	});

	const applyLanguage = (fileName: string) => {
		const seq = ++langSeq;
		void loadLanguage(fileName).then((ext) => {
			if (destroyed || seq !== langSeq) return;
			view.dispatch({ effects: langComp.reconfigure(ext) });
		});
	};
	applyLanguage(name);

	return {
		setValue(next: string) {
			if (destroyed || next === view.state.doc.toString()) return;
			syncing = true;
			try {
				view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: next } });
			} finally {
				syncing = false;
			}
		},
		setWrap(nextWrap: boolean) {
			if (destroyed) return;
			view.dispatch({ effects: wrapComp.reconfigure(nextWrap ? EditorView.lineWrapping : []) });
		},
		setEditable(nextEditable: boolean) {
			if (destroyed) return;
			view.dispatch({ effects: editableComp.reconfigure([EditorView.editable.of(nextEditable), EditorState.readOnly.of(!nextEditable)]) });
		},
		setLanguage(fileName: string) {
			applyLanguage(fileName);
		},
		openSearch() {
			if (destroyed) return;
			openSearchPanel(view);
			view.focus();
		},
		focus() {
			if (!destroyed) view.focus();
		},
		destroy() {
			if (destroyed) return;
			destroyed = true;
			view.destroy();
		},
	};
}
