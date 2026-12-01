/**
 * `pt pair <code>` (docs/multi-device.md, PR5): approve a machine's pairing code from a terminal, as Settings → Add
 * machine does. The code is checked first (POST /pairing/check), so the user sees what the machine said of itself and
 * where it asked from before approving it (POST /pairing/approve). Kept apart from pt.ts, which signs in and connects
 * as soon as it loads, so tests can import it.
 */

export const PAIR_USAGE = "usage: pt pair <code> (--personal | --restricted) [--name <name>] [--id <id>] [--replace] [--yes]";

export type PairCommand = {
	readonly code: string;
	readonly preset: "personal" | "restricted";
	readonly name?: string;
	readonly runnerId?: string;
	readonly replace: boolean;
	readonly yes: boolean;
};

/** The flags of `pt pair`. The preset has no default: approving a code is where a machine is given its powers. */
export function parsePair(args: readonly string[]): PairCommand {
	let code: string | undefined;
	let preset: PairCommand["preset"] | undefined;
	let name: string | undefined;
	let runnerId: string | undefined;
	let replace = false;
	let yes = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		const value = () => {
			const next = args[++i];
			if (next === undefined || next.startsWith("--")) throw new Error(`${arg} needs a value\n${PAIR_USAGE}`);
			return next;
		};
		if (arg === "--personal" || arg === "--restricted") {
			const chosen = arg === "--personal" ? "personal" : "restricted";
			if (preset !== undefined && preset !== chosen) throw new Error(`--personal or --restricted, not both\n${PAIR_USAGE}`);
			preset = chosen;
		} else if (arg === "--name") name = value();
		else if (arg === "--id") runnerId = value();
		else if (arg === "--replace") replace = true;
		else if (arg === "--yes" || arg === "-y") yes = true;
		else if (arg.startsWith("-")) throw new Error(`unknown option ${arg}\n${PAIR_USAGE}`);
		else if (code === undefined) code = arg;
		else throw new Error(`one code only\n${PAIR_USAGE}`);
	}
	if (code === undefined) throw new Error(PAIR_USAGE);
	if (preset === undefined) throw new Error(`choose what the machine may do: --personal (every power: GitHub, the workspace, relay, USER.md) or --restricted (tools only)\n${PAIR_USAGE}`);
	return { code, preset, ...(name !== undefined && { name }), ...(runnerId !== undefined && { runnerId }), replace, yes };
}

/** A waiting machine as POST /pairing/check answers (src/runner/pairing.ts ClaimView, with where the user is). */
export type ClaimSeen = {
	readonly code: string;
	readonly host?: string;
	readonly os?: string;
	readonly address?: string;
	readonly country?: string;
	readonly createdAt: number;
	readonly expiresAt: number;
	readonly approved: boolean;
	readonly you?: { readonly address?: string; readonly country?: string };
};

const OS_WORDS: Record<string, string> = { darwin: "macOS", linux: "Linux", wsl: "Windows (WSL)" };
const where = (place: { address?: string; country?: string } | undefined) => [place?.address, place?.country && `(${place.country})`].filter(Boolean).join(" ") || "an unknown address";

/** What `pt pair` says about a code before approving it: what the machine said of itself, and where it asked from beside where the user is. */
export function claimLines(claim: ClaimSeen, now = Date.now()): string[] {
	const minutes = Math.max(0, Math.round((now - claim.createdAt) / 60_000));
	const said = [claim.host, claim.os && (OS_WORDS[claim.os] ?? claim.os)].filter(Boolean).join(", ");
	const lines = [`${claim.code}: a machine${said ? ` calling itself ${said}` : ""} asked ${minutes === 0 ? "just now" : `${minutes} min ago`} from ${where(claim)}.`];
	if (claim.you !== undefined) lines.push(`You are at ${where(claim.you)}${claim.you.address !== undefined && claim.you.address === claim.address ? " (the same address)" : ""}.`);
	lines.push("Only approve a code that a machine of yours is showing you now.");
	return lines;
}
