import { useState } from "react";
import { useApp } from "../../store/hooks.ts";
import { type MemoryAlert, memoryAlertDue, putOffMemoryAlert, readMemoryAlertLater } from "../../store/memoryAlert.ts";
import { Icon } from "../common/Icon.tsx";
import { CLOSE_ICON } from "../common/icons.ts";

const NAMES: Record<string, string> = { anthropic: "Anthropic", deepseek: "DeepSeek", google: "Gemini", mistral: "Mistral", "opencode-go": "OpenCode Go" };
const named = (provider: string) => NAMES[provider] ?? provider;

export function memoryAlertWords({ provider, reason, using }: MemoryAlert): string {
	const what = reason === "credit" ? `${named(provider)} is out of credit.` : `${named(provider)} refused its API key.`;
	return `${what} ${using === undefined ? "Memory is paused." : `Memory uses ${named(using)} for now.`}`;
}

/** Stays until the provider answers again, or for a day after "Not now". */
export function MemoryAlertBanner() {
	const alert = useApp((s) => s.ui.memoryAlert);
	const later = useApp((s) => s.ui.memoryAlertLater);
	const [stored] = useState(readMemoryAlertLater);
	const shown = memoryAlertDue(alert, later ?? stored, Date.now());
	return (
		<div id="memory-alert" className="cloud-alert" role="status" hidden={!shown}>
			{shown && alert && (
				<>
					<span className="cloud-alert-text">{memoryAlertWords(alert)}</span>
					<button type="button" className="round cloud-alert-later" aria-label="Not now" title="Not now" onClick={() => putOffMemoryAlert()}>
						<Icon path={CLOSE_ICON} size={16} />
					</button>
				</>
			)}
		</div>
	);
}
