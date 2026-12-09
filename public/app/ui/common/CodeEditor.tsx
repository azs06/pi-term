/*
 * Code & text editor (companion to MarkdownEditor.tsx): icon Edit/Preview toggle, lazy-loaded CodeMirror 6 in Edit
 * mode (virtualized viewport, sticky line numbers, code folding, find/replace, bracket matching, multi-cursor, and
 * on-demand language grammars themed with PiTerm's --code-token-* variables), and FileText in Preview mode.
 */
import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { codeLanguage, countLines } from "../projects/files.ts";
import { FileText } from "../projects/FileText.tsx";
import { copyToClipboard } from "../transcript/codeBlocks.ts";
import type { CodeMirrorHandle } from "./codemirror.ts";
import { Icon } from "./Icon.tsx";
import { CHECK_ICON, COPY_ICON, PENCIL_ICON, SEARCH_ICON, VIEW_ICON, WRAP_ICON } from "./icons.ts";

const MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const MOD = MAC ? "⌘" : "Ctrl+";

type CodeMirrorModule = typeof import("./codemirror.ts");
let cmPromise: Promise<CodeMirrorModule> | undefined;
const loadCodeMirror = (): Promise<CodeMirrorModule> => (cmPromise ??= import("./codemirror.ts"));

/** Arrow keys, Home and End move focus across the Edit/Preview icon tabs. */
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

type Props = {
	name: string;
	value: string;
	onChange?: (next: string) => void;
	initialMode?: "write" | "preview";
	readOnly?: boolean;
	disabled?: boolean;
	"aria-label"?: string;
};

export function CodeEditor({ name, value, onChange, initialMode = "write", readOnly = false, disabled = false, "aria-label": ariaLabel }: Props) {
	const mountRef = useRef<HTMLDivElement | null>(null);
	const handleRef = useRef<CodeMirrorHandle | null>(null);
	const [mode, setMode] = useState<"write" | "preview">(readOnly ? "preview" : initialMode);
	const [wrap, setWrap] = useState(false);
	const [copied, setCopied] = useState(false);
	const [loading, setLoading] = useState(false);
	const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const id = useId();
	const editable = !readOnly && !disabled;

	const latest = useRef({ value, name, wrap, editable, ariaLabel: ariaLabel ?? name, onChange });
	latest.current = { value, name, wrap, editable, ariaLabel: ariaLabel ?? name, onChange };

	const info = codeLanguage(name);
	const langLabel = info?.label ?? "Plain text";
	const lineCount = useMemo(() => countLines(value), [value]);

	useEffect(() => () => clearTimeout(copyTimer.current), []);

	// Mount CodeMirror 6 lazily only while in Edit mode.
	useEffect(() => {
		if (mode !== "write") return;
		const el = mountRef.current;
		if (!el) return;
		let cancelled = false;
		setLoading(true);
		void loadCodeMirror().then((mod) => {
			if (cancelled) return;
			setLoading(false);
			const cur = latest.current;
			const handle = mod.mountCodeMirror({
				parent: el,
				value: cur.value,
				name: cur.name,
				wrap: cur.wrap,
				editable: cur.editable,
				ariaLabel: cur.ariaLabel,
				onChange: (next) => latest.current.onChange?.(next),
			});
			handleRef.current = handle;
		});
		return () => {
			cancelled = true;
			handleRef.current?.destroy();
			handleRef.current = null;
		};
	}, [mode]);

	useEffect(() => {
		handleRef.current?.setValue(value);
	}, [value]);

	useEffect(() => {
		handleRef.current?.setWrap(wrap);
	}, [wrap]);

	useEffect(() => {
		handleRef.current?.setEditable(editable);
	}, [editable]);

	useEffect(() => {
		handleRef.current?.setLanguage(name);
	}, [name]);

	const show = (next: "write" | "preview") => {
		if (readOnly && next === "write") return;
		setMode(next);
		if (next === "write") requestAnimationFrame(() => handleRef.current?.focus());
	};

	const copy = async () => {
		const ok = await copyToClipboard(value);
		if (!ok) return;
		setCopied(true);
		clearTimeout(copyTimer.current);
		copyTimer.current = setTimeout(() => setCopied(false), 1600);
	};

	return (
		<div className="code-editor" data-mode={mode} data-wrap={wrap ? "true" : "false"} data-disabled={disabled ? "true" : undefined}>
			<div className="code-editor-bar">
				<div className="code-editor-bar-start">
					{!readOnly && (
						<div
							className="md-editor-tabs"
							role="tablist"
							aria-label="Edit or preview"
							onKeyDown={(event) => {
								const tab = roving(event);
								if (tab) show(tab.id.endsWith("-preview") ? "preview" : "write");
							}}
						>
							<button
								type="button"
								role="tab"
								id={`${id}-write`}
								aria-selected={mode === "write"}
								aria-controls={`${id}-panel`}
								aria-label="Edit"
								title="Edit"
								tabIndex={mode === "write" ? 0 : -1}
								className="md-editor-tab"
								onClick={() => show("write")}
							>
								<Icon path={PENCIL_ICON} size={16} />
							</button>
							<button
								type="button"
								role="tab"
								id={`${id}-preview`}
								aria-selected={mode === "preview"}
								aria-controls={`${id}-panel`}
								aria-label="Preview"
								title="Preview"
								tabIndex={mode === "preview" ? 0 : -1}
								className="md-editor-tab"
								onClick={() => show("preview")}
							>
								<Icon path={VIEW_ICON} size={16} />
							</button>
						</div>
					)}
					<span className="code-editor-meta">
						{langLabel} · {lineCount} {lineCount === 1 ? "line" : "lines"}
					</span>
				</div>
				<div className="code-editor-bar-end">
					{mode === "write" && (
						<button
							type="button"
							className="md-editor-tool"
							aria-label="Find and replace"
							title={`Find and replace (${MOD}F)`}
							onClick={() => handleRef.current?.openSearch()}
						>
							<Icon path={SEARCH_ICON} size={16} />
						</button>
					)}
					<button
						type="button"
						className="md-editor-tool"
						aria-label="Wrap long lines"
						title="Wrap long lines"
						aria-pressed={wrap}
						onClick={() => setWrap((was) => !was)}
					>
						<Icon path={WRAP_ICON} size={16} />
					</button>
					<button
						type="button"
						className="md-editor-tool"
						aria-label={copied ? "Copied" : "Copy file"}
						title={copied ? "Copied" : "Copy file"}
						onClick={() => void copy()}
					>
						<Icon path={copied ? CHECK_ICON : COPY_ICON} size={16} />
					</button>
				</div>
			</div>

			<div id={`${id}-panel`} role="tabpanel" aria-labelledby={readOnly ? undefined : `${id}-${mode}`} className="code-editor-panel">
				{mode === "preview" ? (
					<FileText name={name} text={value} hideBar wrap={wrap} />
				) : (
					<div className="code-editor-cm" ref={mountRef}>
						{loading && <p className="file-note project-file-inline-note">Loading editor…</p>}
					</div>
				)}
			</div>

			{mode === "write" && editable && (
				<p className="md-editor-foot" aria-hidden="true">
					<code>Tab</code> indent · <code>{MOD}F</code> find · <code>{MOD}S</code> save
				</p>
			)}
		</div>
	);
}
