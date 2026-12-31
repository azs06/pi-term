/**
 * What went wrong with a tool call, as one of a fixed set of kinds. The Usage page counts by these and nothing else is
 * kept: an error's own words quote commands, paths, files and people's messages, so they are read here and never stored.
 */
export const FAILURE_KINDS = {
	unknown_tool: "No such tool",
	invalid_arguments: "Arguments refused",
	denied: "You said no",
	unanswered: "No answer to the approval",
	blocked: "Blocked by a rule",
	interrupted: "Cut off by a restart",
	checkout: "Checkout not prepared",
	offline: "Machine or sandbox offline",
	timeout: "Timed out",
	command_missing: "Command not found",
	command_failed: "Command exited with an error",
	text_not_found: "Text to replace not found",
	text_not_unique: "Text to replace not unique",
	no_change: "Nothing to change",
	permission: "No permission",
	not_found: "Not found",
	too_large: "Too large",
	signed_out: "Sign-in refused",
	rate_limited: "Rate limited",
	http_error: "HTTP error",
	other: "Other error",
} as const;

export type FailureKind = keyof typeof FAILURE_KINDS;

/** The parts of a tool result that say how it went; a stored one is read back into the same shape (guard.ts). */
export type ResultLike = {
	readonly isError?: boolean;
	readonly output?: readonly { readonly type: string; readonly text?: string }[];
	readonly diagnostics?: readonly { readonly severity: string; readonly code?: string; readonly message: string }[];
};

/** The harness's codes for a call that was stopped, not one that failed. */
const STOPPED = new Set(["aborted", "abandoned"]);

/** First match wins, so the particular comes before the general. */
const BY_TEXT: readonly (readonly [RegExp, FailureKind])[] = [
	[/\bcheckout\b[^\n]* (could not|cannot) be prepared\b/i, "checkout"],
	[/\b(is|are) offline\b|\bmay be asleep\b|\brunner disconnected\b|"offline"/i, "offline"],
	[/\bCould not find (the exact text|edits\[)/, "text_not_found"],
	[/\bFound \d+ occurrences of\b/, "text_not_unique"],
	[/\bNo changes made to\b/, "no_change"],
	[/\btimed out\b|\bdid not answer\b[^\n]*\bin time\b|\btimeout\b/i, "timeout"],
	[/\bHTTP 429\b|\brate.?limit|\btoo many requests\b/i, "rate_limited"],
	[/\bHTTP 401\b|\bsign(ed)? (in again|out)\b|\bunauthori[sz]ed\b/i, "signed_out"],
	[/\bpermission[_ ]denied\b|\bEACCES\b|\bEPERM\b|\bHTTP 403\b|\bforbidden\b/i, "permission"],
	[/\bnot[_ ]found\b|\bENOENT\b|\bno such file\b|\bHTTP 404\b|\bdoes not exist\b|^No \w+ (named|with the id)\b/i, "not_found"],
	[/\btoo (large|long|big)\b|\bat most [\d,]+ characters\b|\bis over [\d.]+ [KM]B\b/i, "too_large"],
	[/\bHTTP [45]\d\d\b/, "http_error"],
	[/\binvalid arguments\b|\bValidation failed for tool\b|\bneeds? (a |an )?(tool|url|path|id|name)\b/i, "invalid_arguments"],
];

const errorsOf = (result: ResultLike) => (result.diagnostics ?? []).filter((diagnostic) => diagnostic.severity === "error");

/** What a failed result says went wrong: its error diagnostics, or its own text when it has none. */
export function failureText(result: ResultLike): string {
	const errors = errorsOf(result);
	if (errors.length > 0) return errors.map((diagnostic) => diagnostic.message).join("\n");
	return outputText(result);
}

export function outputText(result: ResultLike): string {
	return (result.output ?? []).flatMap((block) => (block.type === "text" && block.text !== undefined ? [block.text] : [])).join("\n");
}

/**
 * How a call failed; undefined when it did not. A call the user stopped didn't fail, and neither did a command that
 * exits 1 and says nothing: that is how grep, diff and test answer "no".
 */
export function failureKind(result: ResultLike): FailureKind | undefined {
	if (result.isError !== true) return undefined;
	const errors = errorsOf(result);
	const codes = new Set(errors.map((diagnostic) => diagnostic.code));
	const text = failureText(result);
	if ([...codes].some((code) => code !== undefined && STOPPED.has(code))) return undefined;
	if (codes.has("tool_unavailable")) return "unknown_tool";
	if (codes.has("invalid_arguments")) return "invalid_arguments";
	if (codes.has("blocked")) return /\bThe user denied this\b/.test(text) ? "denied" : /\bNo answer from the user\b/.test(text) ? "unanswered" : "blocked";
	if (codes.has("interrupted") || codes.has("restart_limit")) return "interrupted";
	if (codes.has("exit_code")) {
		const exit = /exited with code (\d+)/.exec(text)?.[1];
		if (exit === "1" && outputText(result).trim() === "") return undefined;
		return exit === "127" ? "command_missing" : "command_failed";
	}
	return BY_TEXT.find(([pattern]) => pattern.test(text))?.[1] ?? "other";
}
