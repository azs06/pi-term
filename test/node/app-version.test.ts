import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildOf, checkForUpdate, dismissUpdate, isNewBuild } from "../../public/app/lib/version.ts";
import { app, patch } from "../../public/app/store/app.ts";

const page = (main: string, style: string) =>
	`<!doctype html><link rel="stylesheet" href="/app/style-${style}.css"><link rel="modulepreload" href="/app/chunks/chunk-NN2RWHLX.js"><script type="module" src="/app/main-${main}.js"></script>`;

describe("a new build of the app", () => {
	it("is named by the entry script and stylesheet a page names, whatever else it names", () => {
		expect(buildOf(page("ROT5AAM5", "YZ2DT4HW"))).toBe("/app/main-ROT5AAM5.js /app/style-YZ2DT4HW.css");
		// A dev page (no hashes), a sign-in page: no build.
		expect(buildOf(`<script type="module" src="/app/main.js"></script>`)).toBe("");
		expect(buildOf("<html>Sign in</html>")).toBe("");
	});

	it("is another build only when both name one and they differ", () => {
		const loaded = buildOf(page("ROT5AAM5", "YZ2DT4HW"));
		expect(isNewBuild(loaded, loaded)).toBe(false);
		expect(isNewBuild(loaded, buildOf(page("AAAAAAAA", "YZ2DT4HW")))).toBe(true);
		// Only the stylesheet changed: still a new build.
		expect(isNewBuild(loaded, buildOf(page("ROT5AAM5", "BBBBBBBB")))).toBe(true);
		expect(isNewBuild(loaded, "")).toBe(false);
		expect(isNewBuild("", loaded)).toBe(false);
	});
});

describe("looking for a new build", () => {
	/** The page as loaded, and what index.html answers now. */
	function world(loaded: [string, string] | undefined, answer: () => Response | Promise<Response>) {
		const elements = loaded === undefined ? [{ src: "/app/main.js" }] : [{ src: `/app/main-${loaded[0]}.js` }, { href: `/app/style-${loaded[1]}.css` }];
		vi.stubGlobal("document", { querySelectorAll: () => elements.map((each) => ({ getAttribute: (name: string) => (each as unknown as Record<string, string>)[name] ?? null })), visibilityState: "visible" });
		const fetch = vi.fn(async () => answer());
		vi.stubGlobal("fetch", fetch);
		return fetch;
	}

	beforeEach(() => {
		patch("ui", { update: undefined, updateDismissed: undefined });
		vi.useFakeTimers({ now: new Date(2026, 11, 1, 12, 0) });
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("offers a reload when index.html names another build, once, and not again for one put off", async () => {
		const fetch = world(["ROT5AAM5", "YZ2DT4HW"], () => new Response(page("NEWBUILD", "YZ2DT4HW")));
		await checkForUpdate(true);
		expect(fetch).toHaveBeenCalledWith("/", expect.objectContaining({ cache: "no-store", redirect: "manual" }));
		expect(app.getState().ui.update).toBe("/app/main-NEWBUILD.js /app/style-YZ2DT4HW.css");
		// Put off: this build isn't offered again, a later one is.
		dismissUpdate();
		expect(app.getState().ui.update).toBeUndefined();
		await checkForUpdate(true);
		expect(app.getState().ui.update).toBeUndefined();
		world(["ROT5AAM5", "YZ2DT4HW"], () => new Response(page("LATER000", "YZ2DT4HW")));
		await checkForUpdate(true);
		expect(app.getState().ui.update).toBe("/app/main-LATER000.js /app/style-YZ2DT4HW.css");
	});

	it("says nothing for the same build, a sign-in page, an error, no network, or a dev page", async () => {
		const loaded: [string, string] = ["ROT5AAM5", "YZ2DT4HW"];
		for (const answer of [
			() => new Response(page(...loaded)),
			() => new Response("<html>Sign in</html>"),
			() => new Response("no", { status: 503 }),
			() => {
				throw new TypeError("Failed to fetch");
			},
		]) {
			world(loaded, answer);
			await checkForUpdate(true);
			expect(app.getState().ui.update).toBeUndefined();
		}
		const fetch = world(undefined, () => new Response(page("NEWBUILD", "YZ2DT4HW")));
		await checkForUpdate(true);
		expect(fetch).not.toHaveBeenCalled();
	});

	it("looks a few minutes apart at most, unless the socket opened again", async () => {
		const fetch = world(["ROT5AAM5", "YZ2DT4HW"], () => new Response(page("ROT5AAM5", "YZ2DT4HW")));
		await checkForUpdate(true);
		await checkForUpdate();
		expect(fetch).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(3 * 60_000 + 1);
		await checkForUpdate();
		expect(fetch).toHaveBeenCalledTimes(2);
		await checkForUpdate(true);
		expect(fetch).toHaveBeenCalledTimes(3);
	});
});
