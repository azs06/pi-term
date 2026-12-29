/** Two writers that both find a crashed one's lock (runner/grant.ts). */
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { applyGrants } from "../../runner/grant.ts";

/** Runs after the next look at the lock, as another process may between that and what follows. */
let next: (() => void) | undefined;
vi.mock("node:fs", async (original) => {
	const real = await original<typeof fs>();
	const statSync = (...args: Parameters<typeof fs.statSync>) => {
		const stat = real.statSync(...args);
		if (String(args[0]).endsWith(".lock")) {
			const now = next;
			next = undefined;
			now?.();
		}
		return stat;
	};
	return { ...real, statSync };
});

it("one doesn't take the lock the other just got", () => {
	const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "pt-lock-")));
	try {
		const file = join(home, "state/access.jsonc");
		const lock = `${file}.lock`;
		fs.mkdirSync(join(home, "state"));
		fs.mkdirSync(join(home, "a"));
		fs.writeFileSync(lock, "");
		fs.utimesSync(lock, 1, 1);
		let kept = false;
		next = () => {
			fs.rmSync(lock);
			fs.writeFileSync(lock, "theirs");
			// They finish the second time we look after that.
			next = () => {
				next = () => {
					kept = fs.existsSync(lock) && fs.readFileSync(lock, "utf8") === "theirs";
					fs.rmSync(lock, { force: true });
				};
			};
		};
		applyGrants(file, [{ path: join(home, "a"), access: "read" }], join(home, "state"), home);
		expect(kept).toBe(true);
		expect(fs.readdirSync(join(home, "state")).filter((name) => name.includes("lock"))).toEqual([]);
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
	}
});
