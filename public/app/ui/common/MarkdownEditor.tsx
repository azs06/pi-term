/*
 * A Markdown field (an agent's brief and notes, a project's instructions and notes): the textarea inside a frame with
 * Write and Preview, a few formatting buttons, and the keys a writer expects (⌘B, ⌘I, ⌘E, ⌘K; Enter carries a list on,
 * and on an empty item ends it). Preview draws the text as its page shows it once saved (lib/markdown.ts notesMarkdown).
 *
 * Every edit goes through the browser's own insertText, so it is one step of the field's undo, and it fires the input
 * event React's onChange answers: the field stays the caller's controlled textarea, its value and handlers as they were.
 */
import { type KeyboardEvent, type Ref, type TextareaHTMLAttributes, useEffect, useId, useRef, useState } from "react";
import { notesMarkdown } from "../../lib/markdown.ts";
import { enhanceCodeBlocks } from "../transcript/codeBlocks.ts";
import { Icon } from "./Icon.tsx";
import { LINK_ICON, PENCIL_ICON, VIEW_ICON } from "./icons.ts";

const BOLD_ICON = "M6.5 4h4.25a3 3 0 0 1 0 6H6.5zM6.5 10h5a3 3 0 0 1 0 6h-5z";
const ITALIC_ICON = "M9 4h6M5 16h6M12 4 8 16";
const HEADING_ICON = "M5.5 4.5v11M13.5 4.5v11M5.5 10h8";
const LIST_ICON = "M8.5 6h8M8.5 10h8M8.5 14h8M4.25 6h.01M4.25 10h.01M4.25 14h.01";
const NUMBERED_ICON = "M9 6h7.5M9 10h7.5M9 14h7.5M3.5 4.75l1-.75v3.5M3.25 11.75a1 1 0 1 1 1.6.8L3.25 14.5h2";
const QUOTE_ICON = "M4.5 5v10M8.5 6.5h7M8.5 10h7M8.5 13.5h5";
const CODE_ICON = "M7.5 6 3.5 10l4 4M12.5 6l4 4-4 4";

const MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const MOD = MAC ? "⌘" : "Ctrl+";

/** A list item's start: its indent, its marker (`-`, `*`, `+`, `1.`, `1)`), and a task's box. */
const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])(\s+)(\[[ xX]\]\s+)?/;

/** The text, and the selection, an edit leaves. */
type Edit = { text: string; start: number; end: number; from: number; to: number };

/** Replace `from`..`to` with `text`, then select `start`..`end` (offsets in the new value). */
function apply(field: HTMLTextAreaElement, { text, from, to, start, end }: Edit): void {
	field.focus();
	// Past the field's limit typing would stop: so does a button (the fallback below would let it through).
	if (field.maxLength >= 0 && field.value.length - (to - from) + text.length > field.maxLength) return;
	const value = field.value.slice(0, from) + text + field.value.slice(to);
	field.setSelectionRange(from, to);
	// insertText keeps the field's undo (delete, for an edit that only takes text away); where a browser refuses it, or
	// it left the text other than meant, the value is set and React told as typing would.
	if (from !== to || text !== "") {
		if (typeof document.execCommand === "function") document.execCommand(text === "" ? "delete" : "insertText", false, text);
	}
	if (field.value !== value) {
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, value);
		field.dispatchEvent(new Event("input", { bubbles: true }));
	}
	field.setSelectionRange(start, end);
}

/** Wrap the selection in `mark` (`**`, `_`, `` ` ``), or take it off one already wrapped; with none, a placeholder. */
export function wrapEdit(value: string, from: number, to: number, mark: string, placeholder: string): Edit {
	const picked = value.slice(from, to);
	const before = value.slice(Math.max(0, from - mark.length), from);
	const after = value.slice(to, to + mark.length);
	if (before === mark && after === mark) return { from: from - mark.length, to: to + mark.length, text: picked, start: from - mark.length, end: to - mark.length };
	if (picked.length >= mark.length * 2 && picked.startsWith(mark) && picked.endsWith(mark)) {
		const inner = picked.slice(mark.length, -mark.length);
		return { from, to, text: inner, start: from, end: from + inner.length };
	}
	const inner = picked || placeholder;
	return { from, to, text: `${mark}${inner}${mark}`, start: from + mark.length, end: from + mark.length + inner.length };
}

/**
 * Give each line the selection touches a prefix (`- `, `> `, `## `, or `1. ` counting up), or take it off when every
 * one has it already. The whole lines are selected after.
 */
export function prefixEdit(value: string, from: number, to: number, prefix: string | "numbered"): Edit {
	// (lastIndexOf takes -1 as 0: at the start, a break there would be counted as before it.)
	const lineStart = from === 0 ? 0 : value.lastIndexOf("\n", from - 1) + 1;
	const nextBreak = value.indexOf("\n", to > from && value[to - 1] === "\n" ? to - 1 : to);
	const lineEnd = nextBreak === -1 ? value.length : nextBreak;
	const lines = value.slice(lineStart, lineEnd).split("\n");
	const has = (line: string) => (prefix === "numbered" ? /^\d{1,9}[.)] /.test(line) : line.startsWith(prefix));
	const strip = (line: string) => (prefix === "numbered" ? line.replace(/^\d{1,9}[.)] /, "") : line.slice(prefix.length));
	const all = lines.every((line) => line.trim() === "" || has(line)) && lines.some((line) => line.trim() !== "");
	let n = 0;
	const text = lines
		.map((line) => {
			if (all) return has(line) ? strip(line) : line;
			if (line.trim() === "" && lines.length > 1) return line;
			// A list item of another kind changes kind rather than gaining a second marker.
			const bare = prefix === "- " || prefix === "numbered" ? line.replace(/^([-*+]|\d{1,9}[.)]) /, "") : line;
			return `${prefix === "numbered" ? `${++n}. ` : prefix}${bare}`;
		})
		.join("\n");
	const single = lines.length === 1 && from === to;
	const caret = lineStart + text.length;
	return { from: lineStart, to: lineEnd, text, start: single ? caret : lineStart, end: caret };
}

/** A link around the selection (`[words](url)`), "url" selected to type over; a selected address becomes the link's. */
export function linkEdit(value: string, from: number, to: number): Edit {
	const picked = value.slice(from, to);
	if (/^https?:\/\/\S+$/.test(picked)) return { from, to, text: `[](${picked})`, start: from + 1, end: from + 1 };
	const words = picked || "text";
	const text = `[${words}](url)`;
	const at = from + words.length + 3;
	return picked ? { from, to, text, start: at, end: at + 3 } : { from, to, text, start: from + 1, end: from + 1 + words.length };
}

/**
 * Enter at the end of a list item: the next item's marker (a number one up, a task's box empty); on an item with no
 * words, the marker is taken off and the list ends. Undefined where Enter is a plain new line.
 */
export function enterEdit(value: string, from: number, to: number): Edit | undefined {
	if (from !== to) return undefined;
	const lineStart = from === 0 ? 0 : value.lastIndexOf("\n", from - 1) + 1;
	const lineBreak = value.indexOf("\n", from);
	const lineEnd = lineBreak === -1 ? value.length : lineBreak;
	const line = value.slice(lineStart, lineEnd);
	const item = LIST_ITEM.exec(line);
	if (!item) return undefined;
	const [whole, indent = "", marker = "", space = " ", task] = item;
	// The caret inside the marker itself: a plain new line.
	if (from - lineStart < whole.length) return undefined;
	// An item with no words: the marker goes, and the list ends there.
	if (line.slice(whole.length).trim() === "") return { from: lineStart, to: lineEnd, text: "", start: lineStart, end: lineStart };
	const numbered = /^(\d+)([.)])$/.exec(marker);
	const next = numbered ? `${Number(numbered[1]) + 1}${numbered[2]}` : marker;
	const text = `\n${indent}${next}${space}${task ? "[ ] " : ""}`;
	return { from, to, text, start: from + text.length, end: from + text.length };
}

/**
 * Arrow keys, Home and End move focus among a group's buttons (the tabs, the toolbar), the group one Tab stop. Returns
 * the button moved to.
 */
function roving(event: KeyboardEvent<HTMLElement>): HTMLButtonElement | undefined {
	const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
	const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
	if (at < 0) return undefined;
	const next = { ArrowRight: at + 1, ArrowDown: at + 1, ArrowLeft: at - 1, ArrowUp: at - 1, Home: 0, End: buttons.length - 1 }[event.key];
	if (next === undefined) return undefined;
	event.preventDefault();
	const button = buttons[(next + buttons.length) % buttons.length];
	button?.focus();
	return button;
}

type Tool = { label: string; keys?: string; path: string; edit: (value: string, from: number, to: number) => Edit };

const TOOLS: Tool[] = [
	{ label: "Bold", keys: `${MOD}B`, path: BOLD_ICON, edit: (v, f, t) => wrapEdit(v, f, t, "**", "bold") },
	{ label: "Italic", keys: `${MOD}I`, path: ITALIC_ICON, edit: (v, f, t) => wrapEdit(v, f, t, "_", "italic") },
	{ label: "Heading", path: HEADING_ICON, edit: (v, f, t) => prefixEdit(v, f, t, "## ") },
	{ label: "Bulleted list", path: LIST_ICON, edit: (v, f, t) => prefixEdit(v, f, t, "- ") },
	{ label: "Numbered list", path: NUMBERED_ICON, edit: (v, f, t) => prefixEdit(v, f, t, "numbered") },
	{ label: "Quote", path: QUOTE_ICON, edit: (v, f, t) => prefixEdit(v, f, t, "> ") },
	{ label: "Code", keys: `${MOD}E`, path: CODE_ICON, edit: (v, f, t) => wrapEdit(v, f, t, "`", "code") },
	{ label: "Link", keys: `${MOD}K`, path: LINK_ICON, edit: linkEdit },
];

const SHORTCUTS: Record<string, Tool | undefined> = { b: TOOLS[0], i: TOOLS[1], e: TOOLS[6], k: TOOLS[7] };

type Props = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value"> & {
	value: string;
	ref?: Ref<HTMLTextAreaElement>;
	/** Starting tab: Write by default (fields), or Preview (viewing a Markdown file). */
	initialMode?: "write" | "preview";
	/** What Preview shows with nothing written. */
	emptyPreview?: string;
	/** The text as its page draws it once saved (notes by default). */
	render?: (text: string) => string;
};

export function MarkdownEditor({ value, ref, className, onKeyDown, initialMode = "write", emptyPreview = "Nothing to preview yet.", render = notesMarkdown, disabled, readOnly, ...field }: Props) {
	const own = useRef<HTMLTextAreaElement | null>(null);
	const previewRef = useRef<HTMLDivElement | null>(null);
	const [picked, setMode] = useState<"write" | "preview">(initialMode);
	// The toolbar's one Tab stop: the button last moved to.
	const [toolAt, setToolAt] = useState(0);
	// A field found wrong (Save refused it) shows its text, and Preview waits until it is put right: every focus sent to
	// it, however many Saves, lands on a field that is there.
	const invalid = field["aria-invalid"] !== undefined && String(field["aria-invalid"]) !== "false";
	const mode = invalid ? "write" : picked;
	const id = useId();
	const editable = !disabled && !readOnly;
	const previewHtml = mode === "preview" && value.trim() ? render(value) : "";
	useEffect(() => {
		const el = previewRef.current;
		if (!el || !previewHtml) return;
		const missing = (img: HTMLImageElement) => {
			const note = document.createElement("span");
			note.className = "file-image-missing";
			note.textContent = img.alt.trim() ? `Image: ${img.alt.trim()}` : "Image not found";
			img.replaceWith(note);
		};
		const failed = (event: Event) => {
			if (event.target instanceof HTMLImageElement) missing(event.target);
		};
		el.addEventListener("error", failed, true);
		enhanceCodeBlocks(el);
		for (const img of el.querySelectorAll("img")) if (img.complete && img.naturalWidth === 0) missing(img);
		return () => el.removeEventListener("error", failed, true);
	}, [previewHtml]);
	const run = (tool: Tool) => {
		const el = own.current;
		if (!el || !editable) return;
		apply(el, tool.edit(el.value, el.selectionStart, el.selectionEnd));
	};
	const keys = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		onKeyDown?.(event);
		if (event.defaultPrevented || !editable || event.nativeEvent.isComposing || event.keyCode === 229) return;
		const el = event.currentTarget;
		if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
			const tool = SHORTCUTS[event.key.toLowerCase()];
			if (!tool) return;
			event.preventDefault();
			run(tool);
			return;
		}
		if (event.key === "Enter" && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
			const edit = enterEdit(el.value, el.selectionStart, el.selectionEnd);
			if (!edit) return;
			event.preventDefault();
			apply(el, edit);
		}
	};
	const show = (next: "write" | "preview") => {
		setMode(next);
		if (next === "write") requestAnimationFrame(() => own.current?.focus());
	};
	return (
		<div
			className="md-editor"
			data-mode={mode}
			data-disabled={disabled ? "true" : undefined}
			// In Preview the field's own keys (Escape to cancel) still answer, from wherever focus is in the editor.
			onKeyDown={(event) => {
				if (mode === "preview" && event.key === "Escape") onKeyDown?.(event as unknown as KeyboardEvent<HTMLTextAreaElement>);
			}}
		>
			<div className="md-editor-bar">
				<div
					className="md-editor-tabs"
					role="tablist"
					aria-label={readOnly ? "Source or preview" : "Edit or preview"}
					onKeyDown={(event) => {
						const tab = roving(event);
						if (tab) setMode(tab.id.endsWith("-preview") ? "preview" : "write");
					}}
				>
					<button
						type="button"
						role="tab"
						id={`${id}-write`}
						aria-selected={mode === "write"}
						aria-controls={`${id}-panel`}
						aria-label={readOnly ? "Source" : "Edit"}
						title={readOnly ? "Source" : "Edit"}
						tabIndex={mode === "write" ? 0 : -1}
						className="md-editor-tab"
						onClick={() => show("write")}
					>
						<Icon path={readOnly ? CODE_ICON : PENCIL_ICON} size={16} />
					</button>
					<button
						type="button"
						role="tab"
						id={`${id}-preview`}
						aria-selected={mode === "preview"}
						aria-controls={`${id}-panel`}
						aria-label="Preview"
						title={invalid ? "Fix what's wrong first" : "Preview"}
						tabIndex={mode === "preview" ? 0 : -1}
						disabled={invalid}
						className="md-editor-tab"
						onClick={() => show("preview")}
					>
						<Icon path={VIEW_ICON} size={16} />
					</button>
				</div>
				{mode === "write" && editable && (
					<div
						className="md-editor-tools"
						role="toolbar"
						aria-label="Formatting"
						onKeyDown={(event) => {
							const button = roving(event);
							if (button) setToolAt(TOOLS.findIndex((tool) => tool.label === button.getAttribute("aria-label")));
						}}
					>
						{TOOLS.map((tool, i) => (
							<button
								key={tool.label}
								type="button"
								className="md-editor-tool"
								tabIndex={i === toolAt ? 0 : -1}
								aria-label={tool.label}
								title={tool.keys ? `${tool.label} (${tool.keys})` : tool.label}
								// The field keeps focus and its selection: the button acts on it.
								onMouseDown={(event) => event.preventDefault()}
								onClick={() => run(tool)}
							>
								<Icon path={tool.path} size={16} />
							</button>
						))}
					</div>
				)}
			</div>
			<div id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-${mode}`} className="md-editor-panel">
				<textarea
					{...field}
					ref={(el) => {
						own.current = el;
						if (typeof ref === "function") ref(el);
						else if (ref) ref.current = el;
					}}
					className={className ? `md-editor-input ${className}` : "md-editor-input"}
					value={value}
					disabled={disabled}
					readOnly={readOnly}
					hidden={mode === "preview"}
					onKeyDown={keys}
				/>
				{mode === "preview" &&
					(previewHtml ? <div ref={previewRef} className="body md-editor-preview" dangerouslySetInnerHTML={{ __html: previewHtml }} /> : <p className="md-editor-preview md-editor-empty">{emptyPreview}</p>)}
			</div>
			{mode === "write" && editable && (
				<p className="md-editor-foot" aria-hidden="true">
					Markdown: <code>**bold**</code> <code>_italic_</code> <code>- list</code> <code>`code`</code>
				</p>
			)}
		</div>
	);
}
