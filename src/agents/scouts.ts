/**
 * pi-term's own agents for integrations (src/plugins/). Main never has an integration: it asks for one by name
 * (`agents message {integration, text}`, src/agents/extension.ts), and the host hands the request to the agent that
 * integration is assigned to. By default that is the shared Scout, one agent with every integration set up and the web;
 * in Settings an integration can have its own agent instead ("X scout"). The host makes each the first time Main asks,
 * never at deploy, and makes it again when the user has deleted it. Which agents are pi-term's is kept by id (KV), so an
 * agent the user made with the same integration is never where Main's requests go.
 *
 * Each is a scout like any other (src/agents/agents.ts `SCOUT_REFUSES`): no USER.md, no ask_main, messages to Main only,
 * held so for good. Its brief is pi-term's, built from its integrations' manifests as its prompt is read, so Main never
 * writes one for it; its name, tile, limits and the rest are the user's to change.
 */

/** Who an integration's requests go to: the shared Scout, or an agent of its own. */
export type IntegrationUse = "shared" | "own";

/** An integration's assignment (KV): "own", or none for the shared Scout. */
export const integrationUseKey = (plugin: string) => `integration-use:${plugin}`;

/** pi-term's agent (KV, its id): the shared Scout's without a plugin, an integration's own with one. */
export const scoutKey = (plugin?: string) => (plugin === undefined ? "integration-scout" : `integration-scout:${plugin}`);

export const SCOUT_NAME = "Scout";
export const SCOUT_AVATAR = "🔭";

/** An integration's own agent's name: "X scout". */
export const ownScoutName = (label: string) => `${label} scout`;

/** An own agent's tile: the label's initials, two at most ("HN", "X"). */
export function scoutAvatar(label: string): string {
	const words = label.split(/\s+/).filter(Boolean);
	return (words.length > 1 ? words.map((word) => word[0]!).join("") : label).slice(0, 2).toUpperCase();
}

/** A name no live agent has: `name`, else "name 2", "name 3", … */
export function freeName(name: string, taken: (name: string) => boolean): string {
	if (!taken(name)) return name;
	for (let n = 2; ; n++) if (!taken(`${name} ${n}`)) return `${name} ${n}`;
}

/** What a scout made by pi-term is for, in its settings (the user may change it). */
export const scoutPurpose = (labels: readonly string[]) =>
	labels.length === 1 ? `Looks things up on ${labels[0]} and the web when Main asks.` : "Looks things up through its integrations and the web when Main asks.";

/** The integrations a scout has, as its brief names them. */
export type ScoutIntegration = { readonly label: string; readonly summary: string };

/**
 * The brief pi-term gives its scouts, from their integrations' manifests: what each is for, that the agent works from
 * Main's message alone, and that it sends its answer back with `agent_report tellMain`.
 */
export function scoutBrief(integrations: readonly ScoutIntegration[]): string {
	return [
		"pi-term made you to look things up for Main. Your integrations:",
		...(integrations.length === 0 ? ["- none now: the user moved them to other agents. Say so if Main asks you for one."] : integrations.map((each) => `- ${each.label}: ${each.summary}.`)),
		"You have the web too.",
		"Main asks you in a message. You don't see the user's notes, files, USER.md or Main's memory: work from what the message says, and send out in a search only what the request needs.",
		"When you have the answer, send it to Main with agent_report tellMain: short, plain, with the links it rests on. It reaches the user through Main.",
	].join("\n");
}

/**
 * What the host adds to Main's words when it asks a scout by integration: the answer comes back as a message to Main,
 * not left in the scout's chat. pi-term's words, not Main's.
 */
export const TELL_MAIN = "[pi-term: send your answer to Main with agent_report tellMain once you have it.]";
