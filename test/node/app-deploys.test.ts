import { expect, it } from "vitest";
import { buildStanding } from "../../public/app/ui/settings/Deploys.tsx";
import { type DeployBuild, deploysSettling } from "../../public/app/ui/settings/types.ts";

const now = Date.UTC(2026, 10, 20, 21, 0);
const build = (sha: string, state: DeployBuild["state"], pr?: number, finishedAt?: number): DeployBuild => ({ sha, title: sha, committedAt: now - 3_600_000, state, ...(pr === undefined ? {} : { pr }), ...(finishedAt === undefined ? {} : { finishedAt }) });

// Main, newest first: #255 built 3 minutes ago, #254 built and live, #253 merged just before #254 so never built.
const b255 = build("d47bb9a", "success", 255, now - 180_000);
const b254 = build("efff0f4", "success", 254, now - 1_140_000);
const b253 = build("9556410", "none", 253);
const builds = [b255, b254, b253];

it("says a commit Workers Builds skipped went out with the newer build that succeeded", () => {
	expect(buildStanding(b253, { builds, live: b254 })).toEqual({ tone: "ok", words: "Deployed with #254" });
	// The newest commit with no build has nothing newer to go out with.
	const lone = build("aaaaaaa", "none");
	expect(buildStanding(lone, { builds: [lone, b254], live: b254 })).toEqual({ tone: undefined, words: "No build" });
});

it("says a build newer than the one the Worker runs is deployed but not running yet, and keeps asking", () => {
	expect(buildStanding(b255, { builds, live: b254 })).toEqual({ tone: "run", words: "Deployed, not running yet" });
	expect(buildStanding(b254, { builds, live: b254 })).toEqual({ tone: "ok", words: "Deployed" });
	expect(deploysSettling({ configured: true, builds, live: b254 }, now)).toBe(true);
	// Once the Worker runs it, or ten minutes on, or when the live one is only a guess: no more asking.
	expect(deploysSettling({ configured: true, builds, live: b255 }, now)).toBe(false);
	expect(deploysSettling({ configured: true, builds, live: b254 }, now + 11 * 60_000)).toBe(false);
	expect(deploysSettling({ configured: true, builds, live: b255, guessed: true }, now)).toBe(false);
	// A build still running is asked about in any case.
	expect(deploysSettling({ configured: true, builds: [build("bbbbbbb", "in_progress"), b254], live: b254 }, now)).toBe(true);
});
