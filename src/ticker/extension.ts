import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { type ChatOf, deliversTo, deliverToOf, mainChatOnly } from "../conversations/deliver.ts";
import { parseLocal } from "../reminders/reminders.ts";
import { hostsOf, MAX_FETCHES } from "./isolate.ts";
import { DEFAULT_INTERVAL_SEC, EXTRACT_CHARS, MAX_ACTIVE, MAX_FAILURES, MAX_INTERVAL_SEC, MAX_RUN_MS, MAX_URLS, MIN_INTERVAL_SEC, type Ticker, type Tickers } from "./tickers.ts";

/**
 * The agent's side of live tickers: start one with an extract script, then the Durable Object keeps the card current
 * on its own. Start and update only read (GETs to the hosts the ticker names), so like web_fetch they need no approval.
 * A ticker is pinned in the chat that started it (the main chat or a thread), and each chat sees and changes only its own.
 */

const Parameters = Type.Object({
	action: Type.Union([Type.Literal("start"), Type.Literal("update"), Type.Literal("stop"), Type.Literal("list")]),
	id: Type.Optional(Type.String({ description: "update, stop: the ticker's id" })),
	title: Type.Optional(Type.String({ description: 'start: the card\'s title, a few words ("BAN v IND, 2nd ODI")' })),
	urls: Type.Optional(Type.Array(Type.String(), { description: `start: the URLs the script fetches (1 to ${MAX_URLS}); their hosts are the only ones it may reach`, minItems: 1, maxItems: MAX_URLS })),
	extract: Type.Optional(Type.String({ description: "start: the extract script, the body of an async function returning the state", maxLength: EXTRACT_CHARS })),
	interval_sec: Type.Optional(Type.Integer({ description: `Seconds between polls, ${MIN_INTERVAL_SEC} to ${MAX_INTERVAL_SEC} (default ${DEFAULT_INTERVAL_SEC})`, minimum: MIN_INTERVAL_SEC, maximum: MAX_INTERVAL_SEC })),
	until: Type.Optional(Type.String({ description: 'When to stop polling at the latest, local "YYYY-MM-DD HH:MM" (it stops on its own when the state says done)' })),
	notify: Type.Optional(Type.Boolean({ description: "Push big events and the final result to the user's phone; only when they asked to be told" })),
});

const DESCRIPTION = `A live card pinned above the chat that keeps itself current: a match's score, an election count, anything with a live source. You write a small extract script once; then pi-term runs it every interval on its own (no model call, so it costs nothing) until the state says done. Use it when the user says "follow…", "keep me posted on…", "live score of…".

The script is the body of an async function in an isolate with no network: \`await fetchJson(url)\` and \`await fetchText(url)\` GET a URL on one of the hosts of \`urls\` (at most ${MAX_FETCHES} per run, 2 MB each). It returns:
{ status: "pre" | "live" | "break" | "done", headline: "BAN 182/4 (31.2) v IND", teams?: [up to 4 { name: "BAN", score: "182/4", detail?: "31.2 ov", active?: true (batting / in possession), winner?: true }] (the scoreboard the card draws large: give it for any match or race), lines?: [up to 4 short lines for anything the scoreboard doesn't hold: overs, minute, target], events?: [{ key, text, big? }] (latest first: wickets, goals; key must stay the same across polls, e.g. the API's play id), note?: "Rain delay" }
Mark only what the user would want a notification for as big (a wicket, a goal, a result). "done" ends the ticker: return it only once the result is final.

Prefer a JSON API to scraping HTML: e.g. ESPN's public site.api.espn.com scoreboard and summary endpoints (https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/scoreboard, …/cricket/<league>/summary?event=<id>), or a cricket or results site's JSON. Find the endpoint first (web_search, web_fetch), then write the script against what it really returns. Keep it deterministic: no randomness, no globals, no state between runs; each run reads the source afresh.

start runs the script once and gives you its first state or its error and console output: fix the script and start again until it works, then tell the user the card is up. update changes the title, interval, URLs or script (a new script runs once first) and restarts a stopped ticker. stop removes the card; list shows the tickers. At most ${MAX_ACTIVE} run at once, each for ${MAX_RUN_MS / 3_600_000} hours at most; after ${MAX_FAILURES} failed runs in a row a ticker stops, and a line in the chat says why.`;

function text(value: string, isError = false) {
	return { content: [{ type: "text" as const, text: value }], ...(isError && { isError: true }) };
}

/** What a run printed, for the agent fixing its script. */
const withLogs = (value: string, logs: readonly string[]) => (logs.length === 0 ? value : `${value}\n\nConsole:\n${logs.join("\n").slice(0, 4_000)}`);

const stateText = (ticker: Ticker) => JSON.stringify(ticker.state ?? null, null, 2);

/** `own`: the Worker's own hosts (ownHosts in src/ticker/isolate.ts), which a ticker may not declare. */
export function tickerExtension(tickers: () => Tickers, timeZone: string, own: readonly string[] = [], now: () => number = Date.now, chatOf: ChatOf = mainChatOnly) {
	const ticker = defineTool({
		name: "ticker",
		description: DESCRIPTION,
		parameters: Parameters,
		async execute(args, api) {
			const chat = chatOf(api.conversationId);
			if (chat === "temp") return text("Tickers can't be started in a temporary chat: it is deleted when the user leaves it, and the ticker would outlive it. Tell the user to ask from the main chat or a kept chat.", true);
			if (chat === undefined) return text("Tickers are only available in the user's chats.", true);
			const all = tickers();
			// Only this chat's: another chat's ticker isn't this one's to change, or to know of.
			const mine = (id: string | undefined) => (id === undefined ? undefined : all.list().find((t) => t.id === id && deliversTo(t, api.conversationId)));
			try {
				if (args.action === "list") {
					const list = all.list().filter((t) => deliversTo(t, api.conversationId));
					return text(list.length === 0 ? "No tickers." : list.map((t) => all.describe(t)).join("\n"));
				}
				if (args.action === "stop") {
					const gone = mine(args.id) === undefined ? undefined : await all.stop(args.id as string);
					return gone === undefined ? text(`There is no ticker ${args.id ?? "(no id given)"}.`, true) : text(`Stopped and unpinned ${gone.title}.`);
				}
				let until: number | undefined;
				if (args.until !== undefined) {
					until = parseLocal(args.until, timeZone);
					if (until === undefined) return text(`Can't read "${args.until}" as a time; use "YYYY-MM-DD HH:MM" (${timeZone}).`, true);
					if (until <= now()) return text(`${args.until} has passed.`, true);
				}
				const hosts = args.urls === undefined ? undefined : hostsOf(args.urls, own);
				const input = { title: args.title, urls: args.urls, hosts, extract: args.extract, intervalSec: args.interval_sec, until, notify: args.notify };
				if (args.action === "start") {
					if (args.title === undefined || args.urls === undefined || hosts === undefined || args.extract === undefined) return text("start needs title, urls and extract", true);
					const started = await all.start({ ...input, title: args.title, urls: args.urls, hosts, extract: args.extract, deliverTo: deliverToOf(api.conversationId) });
					if (started.ticker === undefined) return text(withLogs(`The script failed, so the ticker did not start: ${started.error}`, started.logs), true);
					const t = started.ticker;
					const where = t.ended === undefined ? `It is pinned above the chat and updates every ${t.intervalSec}s.` : "Its state says done, so it shows as Final and does not poll.";
					return text(withLogs(`Started ${t.id} (${t.title}). ${where}${t.notify ? " Big events and the result go to the user's phone." : ""} First state:\n${stateText(t)}`, started.logs));
				}
				if (args.id === undefined) return text("update needs id", true);
				if (mine(args.id) === undefined) return text(`There is no ticker ${args.id}.`, true);
				const updated = await all.update(args.id, input);
				if (updated.ticker === undefined) return text(withLogs(`The script failed, so nothing changed: ${updated.error}`, updated.logs), true);
				return text(withLogs(`Updated: ${all.describe(updated.ticker)}. State:\n${stateText(updated.ticker)}`, updated.logs));
			} catch (error) {
				return text(error instanceof Error ? error.message : String(error), true);
			}
		},
	});
	return defineExtension({ name: "ticker", tools: [ticker] });
}
