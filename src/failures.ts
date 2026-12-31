// What a failed run is called, in the app's error card and in a scheduled job's failure.

const UNKNOWN = "Couldn't reply";

/**
 * What the provider's words mean, the first that fits: a title, and what the user can do. The words themselves stay in
 * the row's details.
 */
const FAILURES: readonly (readonly [RegExp, string, string])[] = [
	[/compaction failed/i, "Couldn't shorten this chat", "The chat has to be summarized before it can go on, and that failed. Retry, or start a new chat."],
	// Before the next two, whose words a rate limit's can hold ("Too many tokens, please wait", "check your billing details").
	[/rate.?limit|too many requests|usage limit|throttl|please wait before|retry in \d|\b429\b(?![\s\S]*insufficient_quota)/i, "The model's usage limit is reached", "Wait a little and retry, or pick another model."],
	[/(prompt|input) (is )?too long|context.{0,20}(length|window|limit|size)|too many tokens|token (count|limit).{0,30}exceed|exceeded model token limit|maximum (context|prompt length)/i, "This chat is too long for the model", "Pick a model with a larger context, or start a new chat."],
	[/request_too_large|payload too large|\b413\b/i, "The message is too large for the model", "Send fewer or smaller images or files."],
	[/credit balance|insufficient.{0,12}(credit|balance|quota|funds)|billing|payment required|\b402\b/i, "The provider account is out of credit", "Add credit with the provider, or pick another model."],
	[/quota/i, "The model's usage limit is reached", "Wait a little and retry, or pick another model."],
	[/overloaded|at capacity|\b529\b|\b503\b|service unavailable/i, "The model is overloaded", "The provider is busy. Retry in a minute, or pick another model."],
	[/no connected runner|asleep|waits for the mac/i, "The computer this model runs through is offline", "Wake it and retry, or pick a cloud model."],
	[/authentication|unauthorized|(invalid|no).{0,10}api.?key|permission_error|not configured|\b401\b|\b403\b/i, "The provider refused the connection", "Its key or sign-in may be missing or wrong, or the account can't use this model. Pick another model."],
	[/empty reply|before writing an answer/i, "The model sent an empty reply", "Retry, or pick another model."],
	[/timed? ?out|network|connection|econn|socket|fetch failed|terminated|stream ended/i, "The connection to the model dropped", "Retry to go on from where it stopped."],
	[/internal server error|api_error|\b50[0-24]\b/i, "The provider had an error", "Retry in a minute, or pick another model."],
];

/**
 * A failed run in words for its row: what happened, what to do, and the error as it came.
 */
export function explainFailure(reason: string | undefined, detail: string | undefined): { title: string; hint: string; text: string } {
	const text = (detail ?? "").trim();
	switch (reason) {
		case "restart_limit":
		case "interrupted":
			return { title: "The reply was interrupted", hint: "PiTerm restarted before the model finished. Retry to go on from where it stopped.", text };
		case "no_model":
			return { title: "The model isn't available", hint: "Pick another model, then retry.", text };
		case "turn_limit":
			return { title: "The task reached its step limit", hint: "Retry to let it go on.", text };
		case "nothing_to_answer":
			return { title: "There was nothing new to answer", hint: "Send a message to continue.", text };
		default:
			break;
	}
	// Several models tried (src/runner/relay-provider.ts): the one asked for failed first, and is what the user can act
	// on. It is the first "also tried", the words before that being the last fallback's.
	const [last = "", tried] = text.split(" (also tried: ");
	const none = /^No model could answer: ([\s\S]*)/.exec(text)?.[1];
	const each = tried !== undefined ? [...tried.split("; "), last] : none !== undefined ? none.split("; ") : [text];
	const known = each.map((words) => FAILURES.find(([pattern]) => pattern.test(words))).find(Boolean);
	return known ? { title: known[1], hint: known[2], text } : { title: UNKNOWN, hint: "Retry, or send a message to continue.", text };
}

/** A failed run in one plain sentence, for a job's notice: never the provider's own words, which can hold ids and JSON. */
export function failureReason(reason: string | undefined, detail: unknown): string {
	const { title } = explainFailure(reason, typeof detail === "string" ? detail : undefined);
	return title === UNKNOWN ? "the run failed" : title;
}
