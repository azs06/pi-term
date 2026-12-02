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

/**
 * The runner id the Worker gives a machine's name: src/runner/tokens.ts cleanRunnerName, then src/runner/pairing.ts
 * runnerIdFor. Written out, not imported, since pt.ts runs under Node's type stripping, which those files' classes
 * don't pass; a test checks the two agree.
 */
export function runnerIdOf(name: string): string {
	return name
		.replace(/[^\p{L}\p{N} .'_-]/gu, "")
		.trim()
		.slice(0, 64)
		.normalize("NFKD")
		.replace(/\p{M}/gu, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 63)
		.replace(/-+$/, "");
}

/** What `pt pair` needs of pt.ts: the signed-in routes, a line out, and a question, when there is a terminal to ask in. */
export type PairIo = {
	readonly post: <T>(path: string, body: unknown) => Promise<T>;
	readonly get: <T>(path: string) => Promise<T>;
	readonly say: (line: string) => void;
	readonly ask?: (question: string) => Promise<string>;
};

/**
 * Check a code, ask the user, and approve it. With --replace, the machine it would replace is looked up and named
 * first, and its id is sent, so the machine replaced is the one named: with no --name or --id the name is the claim's
 * own hostname, which whoever runs the pairing chose. Answered no, the code is refused, as the app's "Not mine" does.
 */
export async function pairCode(parsed: PairCommand, io: PairIo): Promise<void> {
	const claim = await io.post<ClaimSeen>("/pairing/check", { code: parsed.code });
	for (const line of claimLines(claim)) io.say(line);
	if (claim.approved) throw new Error("this code was approved already");
	const name = parsed.name ?? claim.host;
	if (!name) throw new Error("the machine gave no name: pass --name <name>");
	const preset = parsed.preset === "personal" ? "Personal" : "Restricted";
	const runnerId = parsed.runnerId ?? (parsed.replace ? runnerIdOf(name) || undefined : undefined);
	const replaced = parsed.replace && runnerId !== undefined ? (await io.get<{ runnerId: string; name?: string }[]>("/runner-tokens")).find((t) => t.runnerId === runnerId) : undefined;
	const label = replaced && `${replaced.name ?? replaced.runnerId} ("${replaced.runnerId}")`;
	if (label !== undefined) {
		if (parsed.yes && parsed.name === undefined && parsed.runnerId === undefined) {
			throw new Error(`not approved: --replace would replace ${label}, chosen by the name the machine gave itself; pass --name or --id to say which machine to replace`);
		}
		io.say(`This replaces ${label}: its credential stops working once the new machine collects its own.`);
	}
	if (!parsed.yes) {
		if (io.ask === undefined) throw new Error("not approved: pass --yes to approve without a terminal to ask in");
		const answer = await io.ask(`Approve it as ${name}, ${parsed.preset === "personal" ? "Personal (every power)" : "Restricted (tools only)"}${label ? `, replacing ${label}` : ""}? [y/N] `);
		if (!/^y(es)?$/i.test(answer.trim())) {
			await io.post("/pairing/refuse", { code: parsed.code }).catch((error: Error) => {
				throw new Error(`not approved, and the code could not be refused: ${error.message}`);
			});
			throw new Error("not approved: the code is refused, so it can't pair a machine now; run the pairing on the machine again for a new one");
		}
	}
	const approved = await io
		.post<{ runnerId: string; name: string; replaces: boolean }>("/pairing/approve", {
			code: parsed.code,
			name,
			preset: parsed.preset,
			...(runnerId !== undefined && { runnerId }),
			...(parsed.replace && { replace: true }),
		})
		.catch((error: Error) => {
			throw /replace it$/.test(error.message) ? new Error(`${error.message}: pass --replace, or --name for another name`) : error;
		});
	io.say(`approved ${approved.name} ("${approved.runnerId}", ${preset})${approved.replaces ? `, replacing ${label ?? "the credential it had"}` : ""}; it connects once it collects its credential, within a few seconds`);
}
