import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

// The app's scripts reach the browser unbuilt and no test runs them, so a syntax error (say, a name declared twice by
// two branches merging) breaks the whole app with every test green. Node parses them as modules, as the page does.
it.each(["public/app/app.js", "public/app/state.js", "public/sw.js"])("%s parses", (file) => {
	expect(() => execFileSync(process.execPath, ["--check", file], { stdio: "pipe" })).not.toThrow();
});
