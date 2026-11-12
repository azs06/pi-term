import { useEffect, useRef, useState } from "react";
import { Icon } from "../common/Icon.tsx";
import { CHECK, COPY } from "../transcript/text.ts";

/**
 * A command to run or a value to paste somewhere else, never inside a sentence: a block in the look of a reply's code
 * (its name in the header, Copy at its end), the value whole under it. Copy falls back to selecting it.
 */
export function CopyRow({ label, value }: { label: string; value: string }) {
	const [copied, setCopied] = useState<"copied" | "select">();
	const code = useRef<HTMLElement>(null);
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	useEffect(() => () => clearTimeout(timer.current), []);
	return (
		<div className="copy-row">
			<div className="code-head">
				<span className="code-lang">{label}</span>
				<button
					type="button"
					className="code-copy"
					aria-label={`Copy ${label.toLowerCase()}`}
					data-state={copied === "copied" ? "copied" : undefined}
					onClick={async () => {
						try {
							await navigator.clipboard.writeText(value);
							setCopied("copied");
						} catch {
							if (code.current) getSelection()?.selectAllChildren(code.current);
							setCopied("select");
						}
						clearTimeout(timer.current);
						timer.current = setTimeout(() => setCopied(undefined), 2000);
					}}
				>
					<Icon path={copied === "copied" ? CHECK : COPY} />
					<span aria-live="polite">{copied === "copied" ? "Copied" : copied === "select" ? "Select and copy" : "Copy"}</span>
				</button>
			</div>
			<code ref={code}>{value}</code>
		</div>
	);
}
