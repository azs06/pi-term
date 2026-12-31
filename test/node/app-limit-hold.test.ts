import { expect, it } from "vitest";
import { holdsNow } from "../../public/app/ui/composer/LimitHold.tsx";

// An agent's chat over its spend limit takes none of the user's messages only when the user set it to (ui/composer/LimitHold.tsx).

it("holds only over the spend limit, when set to, and not once told to go on", () => {
	const over = { id: "a", dailyUsd: 0.5, runsPerDay: null, today: { usd: 0.75, runs: 0, overLimit: true } };
	expect(holdsNow(undefined)).toBe(false);
	expect(holdsNow(over)).toBe(false);
	expect(holdsNow({ ...over, today: { ...over.today, holdsUser: true } })).toBe(true);
	expect(holdsNow({ ...over, today: { ...over.today, holdsUser: true, once: true } })).toBe(false);
	// Under it, with no limit, and over the runs alone (which are the agent's own).
	expect(holdsNow({ ...over, today: { usd: 0.1, runs: 0, overLimit: false, holdsUser: true } })).toBe(false);
	expect(holdsNow({ ...over, dailyUsd: null, today: { ...over.today, holdsUser: true } })).toBe(false);
	expect(holdsNow({ id: "a", dailyUsd: null, runsPerDay: 1, today: { usd: 9, runs: 1, overLimit: true, holdsUser: true } })).toBe(false);
});
