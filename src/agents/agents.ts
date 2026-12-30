import type { ModelRef } from "@earendil-works/pi-durable";
import { providerImageModel } from "../images/extension.ts";
import { describeGate, type Gate } from "../jobs/gate.ts";
import { isSizeId, type SizeId } from "../cloud/providers.ts";
import { describeSchedule, type Schedule, scheduleProblem } from "../jobs/schedule.ts";

/**
 * Dedicated agents (docs/threads.md §18): a named, long-lived conversation with its own purpose, model, tools and
 * limits. `pt_agents` holds what an agent is; its one ongoing conversation is a `pt_conversations` row of
 * `kind='agent'` with `agent_id` set (src/conversations/conversations.ts). Main is an agent to the user too, but on the
 * server it stays the root conversation with no row here; "main" is its id wherever agents are named.
 *
 * Every edit bumps `rev`; `applied_rev` is the rev last configured onto the conversation, so a restart configures
 * again any agent whose edit was cut short (`AgentDO.reapplyAgents`). Deleting sets `deleted_at` and queues the
 * conversation for the purge, which removes this row with it (src/conversations/purge.ts).
 *
 * `daily_usd`, `runs_per_day` and `when_mac_sleeps` are `AgentCaps`' (src/agents/caps.ts). `brief`/`brief_at`/`brief_by`
 * (Main's, by `set_brief`, or the user's edit), `notes` (the agent's own, by `agent_notes`, or the user's edit) and `share_user_md` are the agent's
 * memory (src/agents/profile.ts, docs/threads.md §18.4); none of them bumps `rev` when the server or the agent writes
 * it, since the prompt section reads them live. `connectors` is the agent's allowlist of MCP servers, read live on each
 * use (`AgentDO.mcpServersFor`): an agent reaches no connector it isn't given, even with the Connectors tools chosen.
 *
 * When it runs on its own (its schedule and gate) isn't a column: it is a job targeting the agent (src/jobs/jobs.ts,
 * docs/threads.md §18.6), set with the record by POST, PATCH and `create-agent` (`AgentFields.schedule`).
 */

/**
 * What the New agent form offers (§18.3): the thread set's extensions, by name. A deployment may lack some (no
 * browser binding, approvals off); those are refused when chosen and left out when applied. Files and shell
 * (`coding-tools`) brings what runs on a machine with it (attachments, screenshots, the machine's prompt); usage,
 * approvals, reactions, standing instructions and skills are every agent's and never offered. Memory, projects,
 * `schedule`, `forget`, email (no path outside the main chat yet) and codemode are never offered. Integrations
 * (src/plugins/) are offered after these, by their ids (`agentExtensionNames`).
 */
export const AGENT_EXTENSIONS = ["coding-tools", "web", "browser", "connectors", "github", "claude-code", "images", "files", "artifacts", "apps", "helpers", "advisor", "code-review", "reminders", "ticker"] as const;
export type AgentExtension = (typeof AGENT_EXTENSIONS)[number];

export function agentExtensionNames(plugins: readonly string[]): string[] {
	return [...AGENT_EXTENSIONS, ...plugins];
}

/**
 * Whether an agent with these extensions is a scout: one with an integration (src/plugins/), which reads what other
 * people wrote and sends its queries out. Its host-enforced profile keeps what is private out of its reach, so text it
 * reads can't steer that into a query: no `ask_main` (Main's memory), messages to Main only, and no USER.md.
 */
export function isScout(extensions: readonly string[] | undefined, plugins: readonly string[]): boolean {
	return (extensions ?? []).some((name) => plugins.includes(name));
}

/**
 * What a scout can't have, since its reads could carry what these reach out in a query: files and shell on a machine
 * (USER.md, the workspace, whatever is there) and what comes with them, Claude Code on the Mac, files shared from a
 * machine, Artifacts (the notes repo is the synced workspace), the browser (one session, signed in where the user
 * signed it in), connectors (email, documents), GitHub and code review (private code) and hosted apps (it would list, read through a
 * preview link that opens without sign-in, and overwrite or delete the user's own, none of it asked). The web, images,
 * helpers (a scout's have none of these either), reminders and tickers reach nothing private.
 */
export const SCOUT_REFUSES: readonly string[] = ["coding-tools", "attachments", "screenshot", "machine", "claude-code", "files", "artifacts", "browser", "connectors", "github", "code-review", "apps"];

export function scoutProblem(extensions: readonly string[], plugins: readonly string[]): string | undefined {
	const integrations = extensions.filter((name) => plugins.includes(name));
	const reaching = extensions.filter((name) => SCOUT_REFUSES.includes(name));
	if (integrations.length === 0 || reaching.length === 0) return undefined;
	return `${integrations.join(" and ")} ${integrations.length === 1 ? "reads what other people write and sends" : "read what other people write and send"} searches out, so an agent with ${integrations.length === 1 ? "it" : "them"} can't also have ${reaching.join(", ")}, which reach your machine, notes, email, code or apps: give that work to another agent`;
}

export const AGENT_MAX_DAILY_USD = 5;
export const AGENT_MAX_RUNS = 200;
export const AGENT_DEFAULT_DAILY_USD = 0.5;
export const AGENT_DEFAULT_RUNS = 24;

export const AGENT_NAME_CHARS = 60;
/** The avatar tile's colours, by name (the app draws each from its own tokens, in light and dark); "" is the plain tile. */
export const AGENT_COLORS = ["", "orange", "blue", "green", "purple", "red", "teal", "slate"] as const;
/** Drawn by public/app/ui/common/faces.ts. None is the letter tile. */
export const AGENT_FACES = ["pip", "fox", "bolt", "puff", "drip", "boo", "moggy", "prof", "ember", "kero", "cub", "shroom"] as const;
export type AgentFace = (typeof AGENT_FACES)[number];

/** A face as it was stored: one a later build no longer draws (or anything else) reads as none, the letter tile. */
export function storedFace(value: unknown): AgentFace | undefined {
	return typeof value === "string" && (AGENT_FACES as readonly string[]).includes(value) ? (value as AgentFace) : undefined;
}

/**
 * A new agent's tile colour, as the New agent form picks it (public/app/state.js `nextAgentColor`): the first no other
 * agent has, then round again by how many there are.
 */
export function nextAgentColor(used: readonly string[]): string {
	const colors = AGENT_COLORS.filter(Boolean);
	return colors.find((color) => !used.includes(color)) ?? colors[used.length % colors.length];
}
export const AGENT_PURPOSE_CHARS = 2_000;
export const AGENT_BRIEF_CHARS = 4_000;
export const AGENT_NOTES_CHARS = 8_000;
/** A notes edit refused because the agent wrote new ones since it started (`notesBefore`): the app shows those. */
export const NOTES_CHANGED = "its notes changed since you opened them";
/** A brief edit refused because Main wrote a new one since it started (`briefBefore`): the app shows that one. */
export const BRIEF_CHANGED = "its brief changed since you opened it";
/** When Main was last asked for an agent's brief (KV), until it sets one: settings shows it is on it. */
export const briefAskedKey = (agentId: string) => `agent-brief-asked:${agentId}`;
/**
 * The requestIds of the brief requests last submitted for an agent (KV, newest last, at most `BRIEF_REQUESTS_KEPT`): a
 * retry of any of them isn't asked again, even after a newer one.
 */
export const briefRequestKey = (agentId: string) => `agent-brief-request:${agentId}`;
export const BRIEF_REQUESTS_KEPT = 20;
/** Past this, a brief request Main never answered no longer shows as pending, and settings offers to ask again. */
export const BRIEF_ASK_MS = 60 * 60_000;

const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export type AgentStatus = "active" | "paused";
export type PausedReason = "user" | "main" | "cap" | "failures";
export type AgentSkillMode = "shared" | "selected" | "none";
const SKILL_MODES: readonly AgentSkillMode[] = ["shared", "selected", "none"];

export type AgentRecord = {
	readonly id: string;
	readonly conversationId: number;
	readonly name: string;
	readonly avatar: string;
	/** One of `AGENT_COLORS`. */
	readonly color: string;
	/** One of `AGENT_FACES`, worn instead of the letter tile; none for the tile. */
	readonly face?: AgentFace;
	readonly purpose: string;
	readonly brief: string;
	readonly briefAt?: number;
	/**
	 * Who wrote the brief: Main (`set_brief`, or its proposal's), or the user in its settings. None before a brief is set;
	 * a brief stored before the user could write one is Main's, the only writer then.
	 */
	readonly briefBy?: "main" | "user";
	readonly notes: string;
	readonly model: ModelRef;
	/** The models its picker offers (`provider/modelId`), also ones turned off in Settings; none for the list in Settings. */
	readonly pickerModels?: readonly string[];
	readonly thinkingLevel?: string;
	/** Per-agent override for the model provider's paid image model (Nano Banana 3 / GPT Image): undefined inherits deployment default, true promotes to default, false hides it. */
	readonly imageGen?: boolean;
	readonly whenMacSleeps: "fallback" | "wait";
	/** The size its work starts the cloud machine at; none for the one in Settings, or what a task asks for. */
	readonly sandboxSize?: SizeId;
	/** Where its tools run unless a chat was moved: "cloud" for the cloud workspace (src/workspace/), one of the user's machines by id, none for the primary. */
	readonly place?: string;
	readonly shareUserMd: boolean;
	/** Which skills this agent sees: all shared skills (never for scouts), explicitly selected slugs, or none. */
	readonly skillMode: AgentSkillMode;
	/** Skill slugs assigned to this agent when `skillMode === "selected"`. */
	readonly skills?: readonly string[];
	readonly extensions: readonly string[];
	/** An allowlist inside the extensions; none for all of their tools. */
	readonly tools?: readonly string[];
	/** MCP server names; none for none. */
	readonly connectors?: readonly string[];
	/** The day's limits (§18.3); null for none. */
	readonly dailyUsd: number | null;
	readonly runsPerDay: number | null;
	readonly status: AgentStatus;
	readonly pausedReason?: PausedReason;
	readonly createdBy: "user" | "main";
	readonly rev: number;
	readonly appliedRev: number;
	readonly createdAt: number;
	readonly updatedAt: number;
	readonly deletedAt?: number;
};

/** What POST /agents, `create-agent` and PATCH /agents/<id> may set (a PATCH, any of them). */
export type AgentInput = {
	readonly name?: unknown;
	readonly avatar?: unknown;
	readonly color?: unknown;
	/** One of `AGENT_FACES`; null (or "") for the letter tile. Omitted on an edit, the one it has stays. */
	readonly face?: unknown;
	readonly purpose?: unknown;
	readonly model?: unknown;
	/** `provider/modelId`s, at least one; null for the list in Settings. */
	readonly pickerModels?: unknown;
	readonly thinkingLevel?: unknown;
	readonly imageGen?: unknown;
	readonly whenMacSleeps?: unknown;
	/** tiny, standard or large; null for the size in Settings. */
	readonly sandboxSize?: unknown;
	/** "cloud", a machine's id, or null for the primary machine (`placeInput`). */
	readonly place?: unknown;
	readonly shareUserMd?: unknown;
	readonly skillMode?: unknown;
	readonly skills?: unknown;
	readonly extensions?: unknown;
	readonly tools?: unknown;
	readonly connectors?: unknown;
	readonly dailyUsd?: unknown;
	readonly runsPerDay?: unknown;
	/**
	 * The brief, as the user writes it in settings (Main writes its own with `set_brief`), stored dated as Main's is.
	 * None for one of pi-term's scouts, whose brief is pi-term's.
	 */
	readonly brief?: unknown;
	/** With `brief`: the brief the edit started from. If Main has written another since, the edit is refused (`BRIEF_CHANGED`). */
	readonly briefBefore?: unknown;
	/**
	 * With `brief`: "main" says it is text Main wrote that the user didn't change (a proposal's brief, still as Main wrote
	 * it after its card went), stored as Main's. Only ever "main": a brief is the user's unless it is Main's, and a client
	 * can say text is Main's, never that Main's text is the user's.
	 */
	readonly briefBy?: unknown;
	/** The agent's notes, as the user edits them in settings (the agent writes its own with `agent_notes`). */
	readonly notes?: unknown;
	/**
	 * With `notes`: the notes the edit started from. If the agent has written others since, the edit is refused
	 * (`NOTES_CHANGED`) rather than replacing them unseen.
	 */
	readonly notesBefore?: unknown;
	/** PATCH only: pause or resume. */
	readonly paused?: unknown;
	/**
	 * When it runs on its own: `{every}` minutes, or `{daily: "HH:MM", days?}` (0 = Sunday); null for only when
	 * messaged. A job targeting the agent (src/jobs/jobs.ts), confirmed as it is set: the form is the user's approval.
	 */
	readonly schedule?: unknown;
	/**
	 * With a schedule: run only when a page (`{url}`) or a GitHub API path (`{github}`) changed since its last check; null
	 * for every time. Omitted on an edit, the one it has stays.
	 */
	readonly gate?: unknown;
	/** A create only: once it is made, Main is asked to write its brief (docs/threads.md §18.4). */
	readonly briefFromMain?: unknown;
};

export type AgentFields = Pick<AgentRecord, "name" | "avatar" | "color" | "purpose" | "model" | "whenMacSleeps" | "shareUserMd" | "skillMode" | "extensions" | "dailyUsd" | "runsPerDay" | "status"> & {
	readonly thinkingLevel: string | undefined;
	readonly sandboxSize: SizeId | undefined;
	readonly place: string | undefined;
	readonly pickerModels: readonly string[] | undefined;
	readonly imageGen?: boolean | undefined;
	readonly skills: readonly string[] | undefined;
	readonly tools: readonly string[] | undefined;
	readonly connectors: readonly string[] | undefined;
	readonly pausedReason: PausedReason | undefined;
	readonly face: AgentFace | undefined;
	/** Given only when the input sets them: the agent writes its own at any time, and an edit mustn't put back older ones. */
	readonly notes?: string;
	/** Given only when the input sets it: the user's brief, which the store keeps as `set_brief` does (not in `update`). */
	readonly brief?: string;
	/** With `brief`: the client says it is Main's text, unchanged (`AgentInput.briefBy`). */
	readonly briefByMain?: true;
	/** Given only when the input sets it: the job to keep for the agent, or null for none (only when messaged). */
	readonly schedule?: AgentSchedule | null;
};

export type AgentSchedule = { readonly schedule: Schedule; readonly gate?: Gate };

/**
 * The schedule an input leaves an agent with that has `before` (a draft's input, checked when it was proposed): its
 * schedule and gate where given, the agent's own where not; none for `schedule: null`, or with no schedule at all.
 */
export function scheduleIn(input: AgentInput, before?: AgentSchedule): AgentSchedule | undefined {
	if (input.schedule === null) return undefined;
	const schedule = (input.schedule ?? before?.schedule) as Schedule | undefined;
	if (schedule === undefined) return undefined;
	const gate = input.gate === null ? undefined : ((input.gate ?? before?.gate) as Gate | undefined);
	return { schedule, ...(gate === undefined ? {} : { gate }) };
}

export function runsInWords(scheduled: AgentSchedule | undefined): string {
	if (scheduled === undefined) return "When you message it";
	const when = describeSchedule(scheduled.schedule);
	return `${when[0]!.toUpperCase()}${when.slice(1)}${scheduled.gate === undefined ? "" : `, ${describeGate(scheduled.gate)}`}`;
}

export type AgentChoices = {
	readonly hasModel: (model: ModelRef) => boolean;
	/** The models an agent's own picker list may have (`provider/modelId`): the app's, those turned off in Settings included. */
	readonly pickerModels?: () => readonly string[];
	/** The `AGENT_EXTENSIONS` and plugins this deployment has installed. */
	readonly extensions: ReadonlySet<string>;
	readonly plugins: readonly string[];
	/**
	 * Whether the agent edited is held as a scout (src/agent-do.ts `agentScout`): saved with an integration once, so what
	 * it read is in its history whatever its extensions are now. It is refused `SCOUT_REFUSES` and USER.md for good.
	 */
	readonly held?: boolean;
	readonly toolsOf: (extension: string) => readonly string[];
	readonly connectors: () => readonly string[];
	/** Known live skill slugs (optional: when provided, `skills` entries are checked against it). */
	readonly skills?: () => readonly string[];
	/** Whether another live agent has this name (any case). */
	readonly nameTaken: (name: string) => boolean;
	/**
	 * Why a gate can't be used here (a GitHub path without the GitHub App; a watch of an integration the agent, with
	 * these extensions, doesn't have), or undefined.
	 */
	readonly gateProblem: (gate: Gate, extensions: readonly string[], schedule: Schedule) => string | undefined;
	readonly scheduleOf: (agentId: string) => AgentSchedule | undefined;
	/** The user's machines an agent can be set to work on, by id (`placeInput`). */
	machines?(): readonly string[];
};

/** An input the server refuses, with why: a 400. */
export class AgentInputError extends Error {}

const fail = (message: string): never => {
	throw new AgentInputError(message);
};

/**
 * Where an agent (or Main: PATCH /main) works after an edit: "cloud" for the cloud workspace (src/workspace/), the id of
 * one of the user's machines (`machines`), or none for the primary machine. Left out, it stays; null or "" is none. One
 * it already has is kept though that machine is gone: it then follows the primary until it is paired again.
 */
export function placeInput(value: unknown, current: string | undefined, machines: readonly string[]): string | undefined {
	if (value === undefined) return current;
	if (value === null || value === "") return undefined;
	if (typeof value !== "string" || (value !== "cloud" && value !== current && !machines.includes(value))) throw new AgentInputError("place must be cloud, one of your machines, or null for your primary machine");
	return value;
}

/**
 * The face an edit leaves worn (an agent's, or Main's: src/conversations/conversations.ts `setMainFace`): the one worn
 * when the input leaves it out, none (the letter) for null or "", else one of AGENT_FACES; anything else is refused.
 */
export function faceInput(value: unknown, current: AgentFace | undefined): AgentFace | undefined {
	if (value === null || value === "") return undefined;
	if (value === undefined) return current;
	if (!(AGENT_FACES as readonly unknown[]).includes(value)) fail(`face must be one of ${AGENT_FACES.join(", ")}, or null for the letter`);
	return value as AgentFace;
}

const list = (value: unknown, what: string): string[] => {
	if (!Array.isArray(value) || value.some((each) => typeof each !== "string")) fail(`${what} must be a list of names`);
	return [...new Set(value as string[])];
};

/** "provider/modelId" as stored, and back. */
export const modelKey = (model: ModelRef) => `${model.provider}/${model.modelId}`;
export function modelOf(key: string): ModelRef {
	const at = key.indexOf("/");
	return { provider: key.slice(0, at), modelId: key.slice(at + 1) };
}

/** One emoji or up to two letters: at most two characters as a person sees them (an agent's, and Main's: PATCH /main). */
export function avatarOf(value: unknown): string {
	if (typeof value !== "string") return fail("avatar must be text");
	const avatar = value.trim();
	const shown = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(avatar)].length;
	if (shown > 2 || avatar.length > 16) fail("avatar must be one emoji or two letters");
	return avatar;
}

/**
 * Nothing in the input is trusted beyond these checks. `current`: the record a PATCH changes; without it every required
 * field must be given.
 */
export function checkAgent(input: AgentInput, choices: AgentChoices, current?: AgentRecord): AgentFields {
	if (input === null || typeof input !== "object") fail("expected an object");
	if (input.briefFromMain !== undefined && typeof input.briefFromMain !== "boolean") fail("briefFromMain must be true or false");
	// Asked once, as it is made; later, "Ask Main to refresh" (POST /agents/<id>/brief) asks again.
	if (current !== undefined && input.briefFromMain === true) fail("briefFromMain is for a new agent: ask Main to refresh the brief instead");
	if (current === undefined && input.paused !== undefined) fail("a new agent can't be paused");
	const given = <K extends keyof AgentInput>(key: K) => input[key] !== undefined;

	const face = faceInput(input.face, current?.face);

	let name = current?.name;
	if (given("name") || current === undefined) {
		const line = typeof input.name === "string" ? input.name.replace(/\s+/g, " ").trim() : "";
		if (line === "") fail("an agent needs a name");
		if (line.length > AGENT_NAME_CHARS) fail(`a name can be at most ${AGENT_NAME_CHARS} characters`);
		if (line.toLowerCase() === "main") fail("Main is taken: it is the main chat");
		if (line.toLowerCase() !== current?.name.toLowerCase() && choices.nameTaken(line)) fail(`there is already an agent named ${line}`);
		name = line;
	}

	let purpose = current?.purpose;
	if (given("purpose") || current === undefined) {
		const text = typeof input.purpose === "string" ? input.purpose.trim() : "";
		if (text === "") fail("say what the agent is for (purpose)");
		if (text.length > AGENT_PURPOSE_CHARS) fail(`a purpose can be at most ${AGENT_PURPOSE_CHARS} characters`);
		purpose = text;
	}

	let model = current?.model;
	if (given("model") || current === undefined) {
		const asked = input.model as { provider?: unknown; modelId?: unknown } | undefined;
		if (asked === null || typeof asked !== "object" || typeof asked.provider !== "string" || typeof asked.modelId !== "string") fail("model must be {provider, modelId}");
		const ref = { provider: asked!.provider as string, modelId: asked!.modelId as string };
		if (ref.provider.includes("/") || !choices.hasModel(ref)) fail(`model ${modelKey(ref)} is not available`);
		model = ref;
	}

	let thinkingLevel = current?.thinkingLevel;
	if (input.thinkingLevel === null) thinkingLevel = undefined;
	else if (given("thinkingLevel")) {
		if (!THINKING.includes(input.thinkingLevel as string)) fail("unknown thinking level");
		thinkingLevel = input.thinkingLevel as string;
	}

	let extensions = current?.extensions;
	if (given("extensions") || current === undefined) {
		const names = list(input.extensions ?? fail("choose the agent's tools (extensions)"), "extensions");
		const known = agentExtensionNames(choices.plugins);
		for (const each of names) {
			if (!known.includes(each)) fail(`unknown extension ${each}: an agent can have only ${known.filter((name) => choices.extensions.has(name)).join(", ")}`);
			if (!choices.extensions.has(each)) fail(`${each} isn't set up on this deployment`);
		}
		const problem = scoutProblem(names, choices.plugins);
		if (problem !== undefined) fail(problem);
		const reaching = names.filter((each) => SCOUT_REFUSES.includes(each));
		if (choices.held === true && reaching.length > 0) {
			fail(`${current?.name ?? "this agent"} has read what other people wrote through an integration, which stays in its history, so it can't be given ${reaching.join(", ")}: make a new agent for that work`);
		}
		extensions = names;
	}

	let tools = current?.tools;
	if (input.tools === null) tools = undefined;
	else if (given("tools")) tools = list(input.tools, "tools");
	// Checked against the extensions as they now are, so dropping an extension can't leave its tools allowed. Only when
	// either is given: a stored name a deploy renamed is harmless (applying matches real tools) and mustn't block an edit.
	if (tools !== undefined && (given("tools") || given("extensions"))) {
		const offered = new Set(extensions!.flatMap((each) => choices.toolsOf(each)));
		for (const each of tools) if (!offered.has(each)) fail(`tool ${each} isn't in the chosen extensions`);
	}

	let connectors = current?.connectors;
	if (input.connectors === null) connectors = undefined;
	else if (given("connectors")) {
		const names = list(input.connectors, "connectors");
		const configured = new Set(choices.connectors());
		// One it had whose connector is gone since (removed, or off MCP_SERVERS) is dropped rather than refused: the form
		// sends the whole list back, and a name left in it must not block the edit or wait for a server to take that name.
		const had = new Set(current?.connectors ?? []);
		for (const each of names) if (!configured.has(each) && !had.has(each)) fail(`unknown connector ${each}`);
		connectors = names.filter((each) => configured.has(each));
	}

	let pickerModels = current?.pickerModels;
	if (input.pickerModels === null) pickerModels = undefined;
	else if (given("pickerModels")) {
		const values = list(input.pickerModels, "pickerModels");
		const offered = new Set(choices.pickerModels?.() ?? []);
		// As its connectors: one it had that is gone since is dropped, not refused.
		const had = new Set(current?.pickerModels ?? []);
		for (const each of values) if (!offered.has(each) && !had.has(each)) fail(`its model list has one that isn't available: ${each}`);
		pickerModels = values.filter((each) => offered.has(each));
		if (pickerModels.length === 0) fail("its model list needs at least one model (null uses the list in Settings)");
	}

	// Null is no limit, and the ceilings are for a limit; omitted, a new agent gets the default and an edit keeps its own.
	let dailyUsd = current === undefined ? AGENT_DEFAULT_DAILY_USD : current.dailyUsd;
	if (input.dailyUsd === null) dailyUsd = null;
	else if (given("dailyUsd")) {
		if (typeof input.dailyUsd !== "number" || !Number.isFinite(input.dailyUsd) || input.dailyUsd < 0) fail("dailyUsd must be a number of dollars");
		if ((input.dailyUsd as number) > AGENT_MAX_DAILY_USD) fail(`dailyUsd can be at most ${AGENT_MAX_DAILY_USD}`);
		dailyUsd = input.dailyUsd as number;
	}

	let runsPerDay = current === undefined ? AGENT_DEFAULT_RUNS : current.runsPerDay;
	if (input.runsPerDay === null) runsPerDay = null;
	else if (given("runsPerDay")) {
		if (!Number.isSafeInteger(input.runsPerDay) || (input.runsPerDay as number) < 0) fail("runsPerDay must be a whole number");
		if ((input.runsPerDay as number) > AGENT_MAX_RUNS) fail(`runsPerDay can be at most ${AGENT_MAX_RUNS}`);
		runsPerDay = input.runsPerDay as number;
	}

	let notes: string | undefined;
	if (given("notes")) {
		if (typeof input.notes !== "string") fail("notes must be text");
		const text = (input.notes as string).trim();
		if (text.length > AGENT_NOTES_CHARS) fail(`notes can be at most ${AGENT_NOTES_CHARS} characters`);
		if (input.notesBefore !== undefined && typeof input.notesBefore !== "string") fail("notesBefore must be text");
		if (current !== undefined && typeof input.notesBefore === "string" && input.notesBefore.trim() !== current.notes.trim()) fail(NOTES_CHANGED);
		notes = text;
	}

	let brief: string | undefined;
	if (given("brief")) {
		if (typeof input.brief !== "string") fail("brief must be text");
		const text = (input.brief as string).trim();
		if (text.length > AGENT_BRIEF_CHARS) fail(`a brief can be at most ${AGENT_BRIEF_CHARS} characters`);
		// A new agent's brief is the user's, or Main's once asked: not both, or Main's would replace it unseen.
		if (current === undefined && text !== "" && input.briefFromMain === true) fail("give it a brief or ask Main for one, not both");
		if (input.briefBefore !== undefined && typeof input.briefBefore !== "string") fail("briefBefore must be text");
		if (current !== undefined && typeof input.briefBefore === "string" && input.briefBefore.trim() !== current.brief.trim()) fail(BRIEF_CHANGED);
		brief = text;
	}
	if (input.briefBy !== undefined && input.briefBy !== "main") fail('briefBy can only be "main": a brief sent without it is yours');
	if (input.briefBy !== undefined && brief === undefined) fail("briefBy goes with a brief");

	let whenMacSleeps = current?.whenMacSleeps ?? "fallback";
	if (given("whenMacSleeps")) {
		if (input.whenMacSleeps !== "fallback" && input.whenMacSleeps !== "wait") fail("whenMacSleeps must be fallback or wait");
		whenMacSleeps = input.whenMacSleeps as "fallback" | "wait";
	}
	let sandboxSize = current?.sandboxSize;
	if (input.sandboxSize === null) sandboxSize = undefined;
	else if (given("sandboxSize")) {
		if (!isSizeId(input.sandboxSize)) fail("sandboxSize must be tiny, standard or large");
		sandboxSize = input.sandboxSize as SizeId;
	}

	const place = placeInput(input.place, current?.place, choices.machines?.() ?? []);

	let shareUserMd = current?.shareUserMd ?? true;
	if (given("shareUserMd")) {
		if (typeof input.shareUserMd !== "boolean") fail("shareUserMd must be true or false");
		shareUserMd = input.shareUserMd as boolean;
	}
	// A scout never sees USER.md (`isScout`), nor one held as a scout: stored so, so its settings say so too.
	const scoutAgent = choices.held === true || isScout(extensions, choices.plugins);
	if (scoutAgent) shareUserMd = false;

	// Per-agent skills: regular agents default to "shared"; scouts only see explicitly selected skills or none (no global leakage).
	let skillMode: AgentSkillMode = current?.skillMode ?? (scoutAgent ? "none" : "shared");
	if (given("skillMode")) {
		if (!SKILL_MODES.includes(input.skillMode as AgentSkillMode)) fail("skillMode must be shared, selected, or none");
		skillMode = input.skillMode as AgentSkillMode;
	} else if (current === undefined && given("skills") && Array.isArray(input.skills) && input.skills.length > 0) {
		skillMode = "selected";
	}
	if (scoutAgent && skillMode === "shared") {
		if (given("skillMode")) fail("scouts can't use all shared skills: pick specific skills (selected) or none");
		skillMode = "none";
	}
	let skills = current?.skills;
	if (input.skills === null) {
		skills = undefined;
	} else if (given("skills")) {
		const slugs = list(input.skills, "skills");
		if (choices.skills) {
			const known = new Set(choices.skills());
			for (const slug of slugs) if (!known.has(slug)) fail(`unknown skill ${slug}`);
		}
		skills = slugs;
	}
	if (skillMode !== "selected") skills = undefined;
	else skills = skills ?? [];

	let imageGen = current?.imageGen;
	if (input.imageGen === null) {
		imageGen = undefined;
	} else if (given("imageGen")) {
		if (typeof input.imageGen !== "boolean") fail("imageGen must be true or false");
		imageGen = input.imageGen as boolean;
	} else if (current !== undefined && providerImageModel(current.model.provider) !== providerImageModel(model!.provider)) {
		imageGen = undefined;
	}
	if (!extensions!.includes("images") || providerImageModel(model!.provider) === undefined) imageGen = undefined;

	let status = current?.status ?? "active";
	let pausedReason = current?.pausedReason;
	if (given("paused")) {
		if (typeof input.paused !== "boolean") fail("paused must be true or false");
		// Paused by the user (one already paused keeps its reason, but a cap's would clear at midnight: the user's holds);
		// resuming clears whatever paused it, failures included (only the user clears those, docs/threads.md §18.3).
		if (input.paused === true && (current?.status !== "paused" || current.pausedReason === "cap")) pausedReason = "user";
		if (input.paused === false) pausedReason = undefined;
		status = input.paused === true ? "paused" : "active";
	}

	let color = current?.color ?? "";
	if (given("color")) {
		if (!(AGENT_COLORS as readonly unknown[]).includes(input.color)) fail(`color must be one of ${AGENT_COLORS.filter(Boolean).join(", ")}`);
		color = input.color as string;
	}

	const before = current === undefined ? undefined : choices.scheduleOf(current.id);
	const schedule = given("schedule") || given("gate") ? scheduleOf(input, choices, before, extensions!) : undefined;
	// Its extensions changed under the watch it has: an integration it no longer has can't be what wakes it.
	if (schedule === undefined && before?.gate !== undefined && "plugin" in before.gate && !extensions!.includes(before.gate.plugin)) fail(watchNeeds(before.gate.plugin));

	return {
		name: name!,
		avatar: given("avatar") ? avatarOf(input.avatar) : (current?.avatar ?? ""),
		color,
		face,
		purpose: purpose!,
		...(notes === undefined ? {} : { notes }),
		...(brief === undefined ? {} : { brief }),
		...(brief !== undefined && input.briefBy === "main" ? { briefByMain: true as const } : {}),
		model: model!,
		pickerModels,
		thinkingLevel,
		imageGen,
		whenMacSleeps,
		sandboxSize,
		place,
		shareUserMd,
		skillMode,
		skills,
		extensions: extensions!,
		tools,
		connectors,
		dailyUsd,
		runsPerDay,
		status,
		pausedReason,
		...(schedule === undefined ? {} : { schedule }),
	};
}

const watchNeeds = (plugin: string) => `its schedule watches ${plugin}, which it doesn't have: give it ${plugin}, or change or remove the watch first`;

/** The field names a schedule's problem is told in, as the form sends them. */
const SCHEDULE_NAMES = { every: "schedule.every (minutes)", daily: "schedule.daily", ungated: "a schedule without a gate" };

/**
 * The schedule and gate an input sets (§18.6), checked: the times as jobs check them (`scheduleProblem`: at least
 * every 15 minutes with a gate, 60 without), the gate as a job's. `schedule: null` removes both; a gate alone changes
 * the gate of the schedule it has, and `gate: null` removes it.
 */
function scheduleOf(input: AgentInput, choices: AgentChoices, before: AgentSchedule | undefined, extensions: readonly string[]): AgentSchedule | null {
	if (input.schedule === null) {
		if (input.gate !== undefined && input.gate !== null) fail("a gate needs a schedule (when it runs)");
		return null;
	}
	let schedule: Schedule;
	if (input.schedule === undefined) schedule = before?.schedule ?? fail("a gate needs a schedule (when it runs)");
	else {
		const asked = input.schedule as { every?: unknown; daily?: unknown; days?: unknown };
		if (typeof asked !== "object" || Array.isArray(input.schedule)) fail('schedule must be {every: minutes} or {daily: "HH:MM", days?}, or null');
		if ((asked.every === undefined) === (asked.daily === undefined)) fail("schedule needs exactly one of every and daily");
		if (asked.every !== undefined) {
			if (typeof asked.every !== "number") fail("schedule.every must be a number of minutes");
			schedule = { every: asked.every as number };
		} else {
			if (typeof asked.daily !== "string") fail('schedule.daily must be a 24-hour time like "09:00"');
			if (asked.days !== undefined && (!Array.isArray(asked.days) || asked.days.some((day) => typeof day !== "number"))) fail("schedule.days must be a list of weekdays, 0 (Sunday) to 6");
			schedule = { daily: asked.daily as string, ...(asked.days === undefined ? {} : { days: [...new Set(asked.days as number[])] }) };
		}
	}
	let gate: Gate | undefined = before?.gate;
	if (input.gate === null) gate = undefined;
	else if (input.gate !== undefined) {
		const asked = input.gate as { url?: unknown; github?: unknown; plugin?: unknown; watch?: unknown; params?: unknown };
		const kinds = [asked?.url, asked?.github, asked?.plugin].filter((each) => each !== undefined).length;
		if (typeof asked !== "object" || asked === null || Array.isArray(input.gate) || kinds !== 1) fail("gate must be {url}, {github} or {plugin, watch, params?}, or null");
		if (asked.url !== undefined && typeof asked.url !== "string") fail("gate.url must be text");
		if (asked.github !== undefined && typeof asked.github !== "string") fail("gate.github must be text");
		if (asked.plugin !== undefined && (typeof asked.plugin !== "string" || typeof asked.watch !== "string")) fail("gate.plugin and gate.watch must be names");
		if (asked.params !== undefined && (typeof asked.params !== "object" || asked.params === null || Array.isArray(asked.params))) fail("gate.params must be an object");
		gate =
			asked.url !== undefined
				? { url: (asked.url as string).trim() }
				: asked.github !== undefined
					? { github: (asked.github as string).trim() }
					: { plugin: asked.plugin as string, watch: asked.watch as string, ...(asked.params === undefined ? {} : { params: asked.params as Record<string, unknown> }) };
	}
	if (gate !== undefined) {
		// A gate sent again as it is (a form that sends what it shows) isn't checked again, but a watch is against a new
		// schedule (how often it may be read), and always against the extensions: the agent must have what it watches.
		const kept = JSON.stringify(gate) === JSON.stringify(before?.gate);
		if (!kept || ("plugin" in gate && JSON.stringify(schedule) !== JSON.stringify(before?.schedule))) {
			const problem = choices.gateProblem(gate, extensions, schedule)?.replace("watch_url", "gate.url").replace("watch_github", "gate.github").replace("watch_plugin", "gate");
			if (problem !== undefined) fail(problem);
		}
		if ("plugin" in gate && !extensions.includes(gate.plugin)) fail(watchNeeds(gate.plugin));
	}
	const problem = scheduleProblem(schedule, gate !== undefined, SCHEDULE_NAMES);
	if (problem !== undefined) fail(problem);
	// "9:00" is taken, and kept as "09:00": the form's time field shows only that spelling.
	if ("daily" in schedule) schedule = { ...schedule, daily: schedule.daily.padStart(5, "0") };
	return { schedule, ...(gate === undefined ? {} : { gate }) };
}

const TABLE = (name: string) => `
CREATE TABLE IF NOT EXISTS ${name} (
	id TEXT PRIMARY KEY,
	conversation_id INTEGER NOT NULL UNIQUE,
	name TEXT NOT NULL,
	avatar TEXT NOT NULL DEFAULT '',
	color TEXT NOT NULL DEFAULT '',
	face TEXT,
	purpose TEXT NOT NULL,
	brief TEXT NOT NULL DEFAULT '',
	brief_at INTEGER,
	brief_by TEXT,
	notes TEXT NOT NULL DEFAULT '',
	model TEXT NOT NULL,
	picker_models TEXT,
	thinking_level TEXT,
	image_gen INTEGER,
	when_mac_sleeps TEXT NOT NULL DEFAULT 'fallback',
	sandbox_size TEXT,
	place TEXT,
	share_user_md INTEGER NOT NULL DEFAULT 1,
	skill_mode TEXT NOT NULL DEFAULT 'shared',
	skills TEXT,
	extensions TEXT NOT NULL,
	tools TEXT,
	connectors TEXT,
	daily_usd REAL,
	runs_per_day INTEGER,
	status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused')),
	paused_reason TEXT,
	created_by TEXT NOT NULL CHECK (created_by IN ('user','main')),
	rev INTEGER NOT NULL DEFAULT 1,
	applied_rev INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	deleted_at INTEGER
);
`;
const COLUMNS =
	"id, conversation_id, name, avatar, color, face, purpose, brief, brief_at, brief_by, notes, model, picker_models, thinking_level, image_gen, when_mac_sleeps, sandbox_size, place, share_user_md, skill_mode, skills, extensions, tools, connectors, daily_usd, runs_per_day, status, paused_reason, created_by, rev, applied_rev, created_at, updated_at, deleted_at";

/**
 * The no-limit migration (docs/threads.md §18.3): a table made by PR 5 has `daily_usd` and `runs_per_day` NOT NULL,
 * which SQLite can't alter, so it is rebuilt with them nullable and every row copied (as `allowNewKinds` does). One
 * transaction: one cut short leaves the old table, and the next start does it again.
 */
export function allowNoLimit(storage: DurableObjectStorage): void {
	const columns = storage.sql.exec<{ name: string; notnull: number }>("PRAGMA table_info(pt_agents)").toArray();
	if (!columns.some((column) => (column.name === "daily_usd" || column.name === "runs_per_day") && column.notnull === 1)) return;
	storage.transactionSync(() => {
		storage.sql.exec("DROP TABLE IF EXISTS pt_agents_new");
		storage.sql.exec(TABLE("pt_agents_new"));
		storage.sql.exec(`INSERT INTO pt_agents_new (${COLUMNS}) SELECT ${COLUMNS} FROM pt_agents`);
		storage.sql.exec("DROP TABLE pt_agents");
		storage.sql.exec("ALTER TABLE pt_agents_new RENAME TO pt_agents");
	});
}

type Row = {
	id: string;
	conversation_id: number;
	name: string;
	avatar: string;
	color: string;
	face: string | null;
	purpose: string;
	brief: string;
	brief_at: number | null;
	brief_by: string | null;
	notes: string;
	model: string;
	picker_models: string | null;
	thinking_level: string | null;
	image_gen: number | null;
	when_mac_sleeps: string;
	sandbox_size: string | null;
	place: string | null;
	share_user_md: number;
	skill_mode: string;
	skills: string | null;
	extensions: string;
	tools: string | null;
	connectors: string | null;
	daily_usd: number | null;
	runs_per_day: number | null;
	status: AgentStatus;
	paused_reason: string | null;
	created_by: "user" | "main";
	rev: number;
	applied_rev: number;
	created_at: number;
	updated_at: number;
	deleted_at: number | null;
};

const fromRow = (row: Row): AgentRecord => ({
	id: row.id,
	conversationId: row.conversation_id,
	name: row.name,
	avatar: row.avatar,
	color: row.color,
	// One a later build no longer draws reads as none: the letter tile.
	...(row.face !== null && (AGENT_FACES as readonly string[]).includes(row.face) ? { face: row.face as AgentFace } : {}),
	purpose: row.purpose,
	brief: row.brief,
	...(row.brief_at === null ? {} : { briefAt: row.brief_at, briefBy: row.brief_by === "user" ? ("user" as const) : ("main" as const) }),
	notes: row.notes,
	model: modelOf(row.model),
	...(row.picker_models === null ? {} : { pickerModels: JSON.parse(row.picker_models) as string[] }),
	...(row.thinking_level === null ? {} : { thinkingLevel: row.thinking_level }),
	...(row.image_gen === null ? {} : { imageGen: row.image_gen === 1 }),
	whenMacSleeps: row.when_mac_sleeps === "wait" ? "wait" : "fallback",
	...(isSizeId(row.sandbox_size) ? { sandboxSize: row.sandbox_size } : {}),
	...(row.place ? { place: row.place } : {}),
	shareUserMd: row.share_user_md === 1,
	skillMode: row.skill_mode === "selected" || row.skill_mode === "none" ? row.skill_mode : "shared",
	...(row.skills === null ? {} : { skills: JSON.parse(row.skills) as string[] }),
	extensions: JSON.parse(row.extensions) as string[],
	...(row.tools === null ? {} : { tools: JSON.parse(row.tools) as string[] }),
	...(row.connectors === null ? {} : { connectors: JSON.parse(row.connectors) as string[] }),
	dailyUsd: row.daily_usd,
	runsPerDay: row.runs_per_day,
	status: row.status,
	...(row.paused_reason === null ? {} : { pausedReason: row.paused_reason as PausedReason }),
	createdBy: row.created_by,
	rev: row.rev,
	appliedRev: row.applied_rev,
	createdAt: row.created_at,
	updatedAt: row.updated_at,
	...(row.deleted_at === null ? {} : { deletedAt: row.deleted_at }),
});

/** Where an agent made for a requestId is kept (a client sending its create again gets that agent), and for how long. */
export const AGENT_REQUESTS_KEY = "agent-requests";
const AGENT_REQUESTS_LIFETIME_MS = 24 * 60 * 60 * 1000;
const AGENT_REQUESTS_KEPT = 200;
type AgentRequests = Record<string, { readonly id: string; readonly at: number }>;

export class Agents {
	constructor(
		private readonly storage: DurableObjectStorage,
		private readonly now: () => number = Date.now,
	) {
		storage.sql.exec(TABLE("pt_agents"));
		// The avatar's colour (PR 7) came after the table: added to one made before, ahead of the rebuild that copies it.
		const columns = storage.sql.exec<{ name: string }>("PRAGMA table_info(pt_agents)").toArray();
		if (!columns.some((column) => column.name === "color")) storage.sql.exec("ALTER TABLE pt_agents ADD COLUMN color TEXT NOT NULL DEFAULT ''");
		// So did its face: none (the letter tile) for every agent made before.
		if (!columns.some((column) => column.name === "face")) storage.sql.exec("ALTER TABLE pt_agents ADD COLUMN face TEXT");
		// And who wrote its brief: none (Main's, the only writer then) for every brief set before.
		if (!columns.some((column) => column.name === "brief_by")) storage.sql.exec("ALTER TABLE pt_agents ADD COLUMN brief_by TEXT");
		// Provider-paired image generation override (Nano Banana 3 / GPT Image): NULL inherits deployment default for existing agents.
		if (!columns.some((column) => column.name === "image_gen")) storage.sql.exec("ALTER TABLE pt_agents ADD COLUMN image_gen INTEGER");
		if (!columns.some((column) => column.name === "sandbox_size")) storage.sql.exec("ALTER TABLE pt_agents ADD COLUMN sandbox_size TEXT");
		// Where its tools run: none (the user's machines) for every agent made before.
		if (!columns.some((column) => column.name === "place")) storage.sql.exec("ALTER TABLE pt_agents ADD COLUMN place TEXT");
		// Per-agent skills: existing agents default to 'shared' (scouts are enforced at runtime & on next edit).
		if (!columns.some((column) => column.name === "skill_mode")) storage.sql.exec("ALTER TABLE pt_agents ADD COLUMN skill_mode TEXT NOT NULL DEFAULT 'shared'");
		if (!columns.some((column) => column.name === "skills")) storage.sql.exec("ALTER TABLE pt_agents ADD COLUMN skills TEXT");
		// The models its picker offers: none (the list in Settings) for every agent made before.
		if (!columns.some((column) => column.name === "picker_models")) storage.sql.exec("ALTER TABLE pt_agents ADD COLUMN picker_models TEXT");
		allowNoLimit(storage);
	}

	private sql<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) {
		return this.storage.sql.exec<T>(query, ...bindings);
	}

	/** An agent by id, deleted or not. */
	get(id: string): AgentRecord | undefined {
		const row = this.sql<Row>("SELECT * FROM pt_agents WHERE id = ?", id).toArray()[0];
		return row === undefined ? undefined : fromRow(row);
	}

	live(id: string): AgentRecord | undefined {
		const found = this.get(id);
		return found?.deletedAt === undefined ? found : undefined;
	}

	list(): AgentRecord[] {
		return this.sql<Row>("SELECT * FROM pt_agents WHERE deleted_at IS NULL ORDER BY created_at, id").toArray().map(fromRow);
	}

	nameTaken(name: string): boolean {
		return this.sql("SELECT 1 FROM pt_agents WHERE deleted_at IS NULL AND lower(name) = lower(?)", name).toArray().length > 0;
	}

	newId(): string {
		for (;;) {
			const bytes = crypto.getRandomValues(new Uint8Array(5));
			const id = `a${[...bytes].map((byte) => (byte % 36).toString(36)).join("").slice(0, 4)}`;
			if (this.get(id) === undefined) return id;
		}
	}

	/** The record a new agent will have, before anything is stored: its conversation is made from it. */
	draft(id: string, conversationId: number, fields: AgentFields, createdBy: "user" | "main"): AgentRecord {
		const now = this.now();
		return {
			...fields,
			id,
			conversationId,
			brief: "",
			notes: fields.notes ?? "",
			createdBy,
			rev: 1,
			appliedRev: 1,
			createdAt: now,
			updatedAt: now,
		} as AgentRecord;
	}

	/** Store a new agent, configured onto its conversation already (`applied_rev = rev`). Call inside a transaction with its index row. */
	insert(record: AgentRecord): void {
		this.sql(
			`INSERT INTO pt_agents (id, conversation_id, name, avatar, color, face, purpose, notes, model, picker_models, thinking_level, image_gen, when_mac_sleeps, sandbox_size, place, share_user_md, skill_mode, skills, extensions, tools, connectors, daily_usd, runs_per_day, status, paused_reason, created_by, rev, applied_rev, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			record.id,
			record.conversationId,
			record.name,
			record.avatar,
			record.color,
			record.face ?? null,
			record.purpose,
			record.notes,
			modelKey(record.model),
			record.pickerModels === undefined ? null : JSON.stringify(record.pickerModels),
			record.thinkingLevel ?? null,
			record.imageGen === undefined ? null : record.imageGen ? 1 : 0,
			record.whenMacSleeps,
			record.sandboxSize ?? null,
			record.place ?? null,
			record.shareUserMd ? 1 : 0,
			record.skillMode,
			record.skills === undefined ? null : JSON.stringify(record.skills),
			JSON.stringify(record.extensions),
			record.tools === undefined ? null : JSON.stringify(record.tools),
			record.connectors === undefined ? null : JSON.stringify(record.connectors),
			record.dailyUsd,
			record.runsPerDay,
			record.status,
			record.pausedReason ?? null,
			record.createdBy,
			record.rev,
			record.appliedRev,
			record.createdAt,
			record.updatedAt,
		);
	}

	/** An edit: every field set from `fields`, and `rev` bumped (the caller configures the conversation, then `applied`). */
	update(id: string, fields: AgentFields): AgentRecord {
		this.sql(
			`UPDATE pt_agents SET name = ?, avatar = ?, color = ?, face = ?, purpose = ?, notes = COALESCE(?, notes), model = ?, picker_models = ?, thinking_level = ?, image_gen = ?, when_mac_sleeps = ?, sandbox_size = ?, place = ?, share_user_md = ?, skill_mode = ?, skills = ?, extensions = ?, tools = ?, connectors = ?,
			 daily_usd = ?, runs_per_day = ?, status = ?, paused_reason = ?, rev = rev + 1, updated_at = ? WHERE id = ? AND deleted_at IS NULL`,
			fields.name,
			fields.avatar,
			fields.color,
			fields.face ?? null,
			fields.purpose,
			fields.notes ?? null,
			modelKey(fields.model),
			fields.pickerModels === undefined ? null : JSON.stringify(fields.pickerModels),
			fields.thinkingLevel ?? null,
			fields.imageGen === undefined ? null : fields.imageGen ? 1 : 0,
			fields.whenMacSleeps,
			fields.sandboxSize ?? null,
			fields.place ?? null,
			fields.shareUserMd ? 1 : 0,
			fields.skillMode,
			fields.skills === undefined ? null : JSON.stringify(fields.skills),
			JSON.stringify(fields.extensions),
			fields.tools === undefined ? null : JSON.stringify(fields.tools),
			fields.connectors === undefined ? null : JSON.stringify(fields.connectors),
			fields.dailyUsd,
			fields.runsPerDay,
			fields.status,
			fields.pausedReason ?? null,
			this.now(),
			id,
		);
		return this.get(id)!;
	}

	applied(id: string, rev: number): void {
		this.sql("UPDATE pt_agents SET applied_rev = ? WHERE id = ? AND applied_rev < ?", rev, id, rev);
	}

	/**
	 * The model was changed on the conversation itself (the model pill, `configure`): the record follows, so the next
	 * re-apply keeps it. No rev: nothing is left to configure.
	 */
	followModel(id: string, model: ModelRef | undefined, thinkingLevel: string | undefined): void {
		if (model === undefined) return;
		const existing = this.live(id);
		if (existing !== undefined && providerImageModel(existing.model.provider) !== providerImageModel(model.provider)) {
			this.sql("UPDATE pt_agents SET model = ?, thinking_level = ?, image_gen = NULL, updated_at = ? WHERE id = ? AND deleted_at IS NULL", modelKey(model), thinkingLevel ?? null, this.now(), id);
			return;
		}
		this.sql("UPDATE pt_agents SET model = ?, thinking_level = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL", modelKey(model), thinkingLevel ?? null, this.now(), id);
	}

	/**
	 * Paused or resumed by the server itself (docs/threads.md §18.3: a cap reached, failed runs in a row), not an edit:
	 * no rev, since nothing is configured onto the conversation for it.
	 */
	setPause(id: string, status: AgentStatus, reason: PausedReason | undefined): AgentRecord | undefined {
		this.sql("UPDATE pt_agents SET status = ?, paused_reason = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL", status, reason ?? null, this.now(), id);
		return this.live(id);
	}

	/**
	 * A brief, Main's (`set_brief`) or the user's (`by`), dated now: no rev, since the prompt section reads it live. An
	 * empty one (the user cleared it) is none: no date, no author.
	 */
	setBrief(id: string, brief: string, by: "main" | "user" = "main"): AgentRecord | undefined {
		const none = brief === "";
		this.sql("UPDATE pt_agents SET brief = ?, brief_at = ?, brief_by = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL", brief, none ? null : this.now(), none ? null : by, this.now(), id);
		return this.live(id);
	}

	/** The agent's own notes (`agent_notes`), replaced whole: no rev, as for the brief. */
	setNotes(id: string, notes: string): AgentRecord | undefined {
		this.sql("UPDATE pt_agents SET notes = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL", notes, this.now(), id);
		return this.live(id);
	}

	/** Deleted: hidden at once. Its row goes with its conversation in the purge. */
	markDeleted(id: string): void {
		this.sql("UPDATE pt_agents SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL", this.now(), id);
	}

	/**
	 * Remove a deleted skill's slug from every live agent's `skills` assignment so future edits don't fail on an
	 * unknown slug and recreating the slug later cannot silently re-attach to a scout.
	 */
	removeSkill(slug: string): void {
		const lower = slug.toLowerCase();
		const now = this.now();
		for (const agent of this.list()) {
			if (agent.skills === undefined || !agent.skills.some((s) => s.toLowerCase() === lower)) continue;
			const next = agent.skills.filter((s) => s.toLowerCase() !== lower);
			this.sql("UPDATE pt_agents SET skills = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL", JSON.stringify(next), now, agent.id);
		}
	}

	/**
	 * A connector is gone, or its name is being given to a new server: every live agent listing `name` has it taken off
	 * its list, or swapped for `replacement` (once, if it lists that too). Which agents changed. A name left on a record
	 * would look assigned in settings, and would reach whatever server took that name next.
	 */
	replaceConnector(name: string, replacement?: string): AgentRecord[] {
		const now = this.now();
		const changed: AgentRecord[] = [];
		for (const agent of this.list()) {
			if (agent.connectors === undefined || !agent.connectors.includes(name)) continue;
			const next = [...new Set(agent.connectors.flatMap((each) => (each !== name ? [each] : replacement === undefined ? [] : [replacement])))];
			this.sql("UPDATE pt_agents SET connectors = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL", JSON.stringify(next), now, agent.id);
			changed.push(agent);
		}
		return changed;
	}

	madeFor(requestId: string): string | undefined {
		const made = this.storage.kv.get<AgentRequests>(AGENT_REQUESTS_KEY)?.[requestId];
		return made !== undefined && this.now() - made.at < AGENT_REQUESTS_LIFETIME_MS ? made.id : undefined;
	}

	rememberRequest(requestId: string, id: string): void {
		const at = this.now();
		const kept = Object.entries(this.storage.kv.get<AgentRequests>(AGENT_REQUESTS_KEY) ?? {})
			.filter(([r, made]) => r !== requestId && at - made.at < AGENT_REQUESTS_LIFETIME_MS)
			.sort(([, a], [, b]) => a.at - b.at)
			.slice(-(AGENT_REQUESTS_KEPT - 1));
		this.storage.kv.put(AGENT_REQUESTS_KEY, Object.fromEntries([...kept, [requestId, { id, at }]]) satisfies AgentRequests);
	}
}
