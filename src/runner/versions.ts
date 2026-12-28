/**
 * Which runners and `pt`s this Worker works with, and which release is the newest (docs/pt-cli/phase-1.md, section 3).
 * The Worker deploys on every merge and machines do not, so a minimum rises only one release after the change that needs it.
 */
import release from "../../cli/release.json";
import { protocolOf, type RunnerHello } from "./protocol.ts";

/** Tests change these. */
export const versions: { minProtocol: number; minPt: string; newest: string | null } = {
	/** MIN_PROTOCOL: a machine below it stays connected, but counts as offline. 0 takes every runner, one with no number too. */
	minProtocol: 0,
	/** A `pt` older than this is turned away when it connects. */
	minPt: "0.0.0",
	/** The newest published release, from a file committed after publishing it; null while there is none. */
	newest: release.version,
};

/** Whether this Worker can use a runner with this hello; one that has not said hello counts as the oldest. */
export function supported(hello: Pick<RunnerHello, "protocol"> | undefined): boolean {
	return protocolOf(hello) >= versions.minProtocol;
}

const VERSION = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * Whether `version` is a release older than `than`. Never for a checkout's or an unreleased build's (0.0.0-dev), whose
 * age it doesn't say, nor for what is no version. A pre-release is older than its release; two of the same are not compared.
 */
export function olderThan(version: string | undefined, than: string | null): boolean {
	const [mine, theirs] = [VERSION.exec(version ?? ""), VERSION.exec(than ?? "")];
	if (mine === null || theirs === null || mine[0].startsWith("0.0.0-dev")) return false;
	for (const part of [1, 2, 3]) {
		if (mine[part] !== theirs[part]) return Number(mine[part]) < Number(theirs[part]);
	}
	return mine[4] !== undefined && theirs[4] === undefined;
}
