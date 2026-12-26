/*
 * Agents get the message in their own chats (src/agents/mentions.ts); chats, projects, artifacts and files are
 * named to the model by a line under the message (state.js `tagLine`), as attached files are.
 */
import { agentOverLimit, mainLabel, type SummaryAgent } from "../../state.js";
import type { Mention, Tile } from "../../store/types.ts";
import type { DotTone } from "../common/dots.ts";
import type { FaceExpression } from "../common/faces.ts";
import { RUN_FACE, RUN_TONE, type RunState, runWords } from "../transcript/live.ts";

export function agentCandidate(
	agent: Pick<SummaryAgent, "id" | "name" | "avatar" | "color" | "face" | "paused" | "pausedReason"> & Partial<Pick<SummaryAgent, "dailyUsd" | "runsPerDay" | "today">>,
	run: RunState | undefined,
): Candidate {
	return {
		key: `agent:${agent.id}`,
		section: "Agents",
		label: agent.name,
		...(run && { detail: runWords(run, agent.pausedReason, agentOverLimit(agent)), tone: RUN_TONE[run], expression: RUN_FACE[run] }),
		tile: { name: agent.name, avatar: agent.avatar, ...(agent.color && { color: agent.color }), ...(agent.face && { face: agent.face }) },
		mention: { kind: "agent", id: agent.id, label: agent.name },
	};
}

export function mainCandidate(tile: Tile, run: RunState | undefined): Candidate {
	return agentCandidate({ id: MAIN_TAG, name: mainLabel(), avatar: tile.avatar ?? "", color: "", face: tile.face, paused: false, pausedReason: undefined }, run);
}

/** A "@" being typed: where it starts in the text, and what follows it up to the caret. */
export type Token = { start: number; query: string };

/** A folder's row (`folder`) types its path and lists what is in it, tagging nothing yet. */
export type Candidate = {
	key: string;
	section: Section;
	label: string;
	detail?: string;
	tile?: Tile;
	expression?: FaceExpression;
	tone?: DotTone;
	mention?: Mention;
	folder?: boolean;
	/** Another name it is found by. */
	aka?: string;
	/** Its own icon, where its kind has one (a project: a folder, or a repo), else its section's. */
	icon?: string;
	project?: { kind?: string; repo?: string; icon?: string; color?: string };
};

export type Section = "Agents" | "Chats" | "Projects" | "Artifacts" | "Sandbox" | "Files";
export const SECTIONS: readonly Section[] = ["Agents", "Chats", "Projects", "Artifacts", "Sandbox", "Files"];

/** Main's id as a tagged agent (src/agents/mentions.ts `MAIN_MENTION`, which this must match): offered outside Main. */
export const MAIN_TAG = "main";

/** Agents one message may tag, Main counted (src/agents/mentions.ts `MAX_MENTIONED_AGENTS`, which this must match): the picker offers no more. */
export const MAX_TAGGED_AGENTS = 3;

/** Rows a section shows, at most; the agents all show (they come first, and the picker scrolls), so none is left out. */
export const PER_SECTION = 5;

/**
 * The "@" token ending at the caret, if any: one starting the text or after a space, with no space in it (so an email
 * address, or a tag already picked and followed by a space, opens nothing).
 */
export function tokenAt(text: string, caret: number): Token | undefined {
	const match = /(^|\s)@([^\s@]*)$/.exec(text.slice(0, caret));
	if (match === null) return undefined;
	const query = match[2] ?? "";
	return { start: caret - query.length - 1, query };
}

const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** How well a label fits what was typed: 3 its start, 2 a word's start, 1 anywhere, 0 not at all. */
export function score(label: string, query: string): number {
	if (query === "") return 1;
	const l = label.toLowerCase();
	const q = query.toLowerCase();
	if (l.startsWith(q)) return 3;
	if (new RegExp(`[\\s/._-]${literal(q)}`).test(l)) return 2;
	return l.includes(q) ? 1 : 0;
}

export function rank(candidates: readonly Candidate[], query: string): Candidate[] {
	const out: Candidate[] = [];
	for (const section of SECTIONS) {
		const fitting = candidates
			.filter((c) => c.section === section)
			.map((c, index) => ({ c, index, s: section === "Files" ? 1 : Math.max(score(c.label, query), c.aka ? score(c.aka, query) : 0) }))
			.filter((x) => x.s > 0)
			.sort((a, b) => b.s - a.s || a.index - b.index)
			.slice(0, section === "Agents" ? undefined : PER_SECTION);
		out.push(...fitting.map((x) => x.c));
	}
	return out;
}

/**
 * The text with the token replaced by the pick, and where the caret goes: "@label " for a tag, "@folder/" for a folder
 * (the picker stays open on what is in it). A space already after the token isn't doubled.
 */
export function insert(text: string, token: Token, caret: number, label: string, folder = false): { text: string; caret: number } {
	const after = text.slice(caret);
	const space = folder || /^\s/.test(after) ? "" : " ";
	const typed = `@${label}${space}`;
	const skip = !folder && space === "" ? 1 : 0;
	return { text: `${text.slice(0, token.start)}${typed}${after}`, caret: token.start + typed.length + skip };
}

/** Whether the text has "@label" as a whole tag: not run on into a longer name ("@Writer2" isn't "@Writer"). */
export function hasTag(text: string, label: string): boolean {
	return new RegExp(`@${literal(label)}(?![\\p{L}\\p{N}_])`, "u").test(text);
}

/** The tags still in the text (one whose "@label" was deleted or typed over is dropped), each once. */
export function keptMentions(text: string, mentions: readonly Mention[] | undefined): Mention[] {
	const seen = new Set<string>();
	return (mentions ?? []).filter((m) => {
		const key = `${m.kind}:${m.label}`;
		if (seen.has(key) || !hasTag(text, m.label)) return false;
		seen.add(key);
		return true;
	});
}

/** The words after "@sandbox-", and the size each is: Settings calls the small one Tiny. */
const SANDBOX_SIZES: Record<string, string> = { tiny: "tiny", small: "tiny", standard: "standard", large: "large" };

/**
 * The sandbox size a message asks for its work: "@sandbox-large", picked or typed out. The last one, if it names several;
 * `label` is as typed, for its chip.
 */
export function sandboxTag(text: string): Extract<Mention, { kind: "sandbox" }> | undefined {
	const last = [...text.matchAll(/(?:^|[\s(])@(sandbox-(tiny|small|standard|large))(?![\p{L}\p{N}_-])/giu)].at(-1);
	return last && { kind: "sandbox", label: last[1]!, size: SANDBOX_SIZES[last[2]!.toLowerCase()]! };
}

/** For the Files rows: the folder to list for what was typed, and the name being typed in it. */
export function fileQuery(query: string, root: string | undefined): { folder: string; prefix: string; base: string } | undefined {
	const slash = query.lastIndexOf("/");
	const dir = slash < 0 ? "" : query.slice(0, slash);
	const prefix = slash < 0 ? query : query.slice(slash + 1);
	// "~/…" or "/…" is a path on the machine; anything else is under the first folder (the workspace).
	// "/Us" lists "/" and keeps its slash: a pick types "@/Users/", not "@Users/" (which is under the workspace).
	if (query.startsWith("~/") || query.startsWith("/")) return { folder: dir === "" ? "/" : dir, prefix, base: `${dir}/` };
	if (root === undefined) return undefined;
	return { folder: dir === "" ? root : `${root.replace(/\/$/, "")}/${dir}`, prefix, base: dir === "" ? "" : `${dir}/` };
}
