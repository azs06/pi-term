/*
 * Settings → Machines → Add machine (docs/multi-device.md, PR5): the words and checks of web pairing, kept pure so the
 * node tests read them. The server's side is src/runner/pairing.ts (written out here rather than imported: src/ is the
 * Worker's program): POST /pairing/check shows what a waiting machine said of itself, /pairing/approve names it and
 * gives it a preset, /pairing/refuse ends its claim. The browser never sees the machine's credential.
 */
import published from "../../../../cli/release.json";
import { installCommand } from "../../../../cli/release-address.ts";
import { ago, machineLabel, ownMachines } from "../../state.js";
import type { Runner } from "../../store/types.ts";
import { machineState, platformLabel, versionLabel } from "../machines/machines.ts";

export type PairClaim = {
	code: string;
	/** A CLI login's name for itself. */
	label?: string;
	host?: string;
	os?: string;
	address?: string;
	country?: string;
	createdAt: number;
	expiresAt: number;
	approved: boolean;
	you?: { address?: string; country?: string };
};

export type Preset = "personal" | "restricted";

/** The two presets, in the words of the plan's caps table (docs/multi-device.md, Terms). */
export const PRESETS: { value: Preset; label: string; about: string }[] = [
	{ value: "personal", label: "Personal", about: "Every power: GitHub, workspace sync, Artifacts, USER.md, relaying your models and Claude Code" },
	{ value: "restricted", label: "Restricted", about: "Tools only, in the folders its access.jsonc grants: no GitHub, workspace, Artifacts, USER.md or relay" },
];

export type Published = { version: string | null; repo?: string };

/** What to run on the new machine: a release's two commands, or, while there is none, the checkout's one. `address`: this PiTerm's, which the machine can't know. */
export function pairCommands({ version, repo }: Published = published, address = location.origin): { install?: string; pair: string } {
	if (version === null || repo === undefined) return { pair: `PI_TERM_URL=${address} ./runner/install.sh --pair` };
	return { install: installCommand(repo, version), pair: `pt onboard ${address}` };
}

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A code as typed, as the server will read it (`ABCD-2345`), or undefined until it can be one (eight of Crockford's base32). */
export function typedCode(text: string): string | undefined {
	const code = text.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
	if (code.length !== 8 || ![...code].every((char) => ALPHABET.includes(char))) return undefined;
	return `${code.slice(0, 4)}-${code.slice(4)}`;
}

const place = (at: { address?: string; country?: string } | undefined) => [at?.address, at?.country && `(${at.country})`].filter(Boolean).join(" ") || "an unknown address";

/**
 * What the review says of a waiting machine: what it calls itself, when and where it asked from, and where the user is,
 * so a code someone else sent stands out (a phished code asks from their address, not the user's).
 */
export function claimWords(claim: PairClaim, now = Date.now()): { said: string; from: string; you?: string; same: boolean } {
	const platform = platformLabel(claim.os);
	const itself = claim.host ? `${claim.host}${platform ? ` · ${platform}` : ""}` : (platform ?? "It didn't say");
	const said = claim.label && claim.label !== claim.host ? `${claim.label} (${itself})` : itself;
	const same = claim.you?.address !== undefined && claim.you.address === claim.address;
	return { said, from: `Asked ${ago(claim.createdAt, now)} from ${place(claim)}`, ...(claim.you && { you: same ? "The same address as you" : `You are at ${place(claim.you)}` }), same };
}

/** Settings' list of the user's machines (every paired one but the cloud machine), each with what it is and its state. */
export function machineRows(runners: readonly Runner[]): { id: string; name: string; about: string; folders?: string; sessionHint?: string }[] {
	return ownMachines([...runners]).map((runner) => {
		const folders =
			runner.folders === undefined
				? undefined
				: runner.folders.length === 0
					? "No folders granted"
					: `Folders: ${runner.folders.map((folder) => `${folder.path} (${folder.access})`).join(", ")}`;
		const sessionHint =
			!runner.restricted && runner.canHostSessions === false
				? "Coding sessions need a read-write folder outside ~/workspace — edit ~/.config/pi-term/access.jsonc or run ./runner/install.sh --grant ~/pi-term-sessions on this machine"
				: undefined;
		return {
			id: runner.runnerId,
			name: machineLabel([...runners], runner.runnerId),
			about: [runner.primary && "Primary", runner.restricted ? "Restricted" : "Personal", platformLabel(runner.os), machineState(runner), versionLabel(runner) && `${versionLabel(runner)}${runner.newVersion ? ": pt update" : ""}`].filter(Boolean).join(" · "),
			...(folders !== undefined && { folders }),
			...(sessionHint !== undefined && { sessionHint }),
		};
	});
}
