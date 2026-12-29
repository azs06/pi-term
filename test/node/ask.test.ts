import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { expect, it } from "vitest";

it("leaves Ctrl-C as it was once the question is answered", async () => {
	const script = `import { askHere } from ${JSON.stringify(join(import.meta.dirname, "../../cli/ask.ts"))};
		console.log("got " + (await askHere("Sure? ")));
		setTimeout(() => console.log("went on"), 10_000);`;
	const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["pipe", "pipe", "inherit"] });
	let said = "";
	child.stdout.on("data", (data: Buffer) => {
		said += data;
		if (said.includes("got yes")) child.kill("SIGINT");
	});
	child.stdin.write("yes\n");
	const [, signal] = await once(child, "close");
	expect([signal, said.includes("went on")]).toEqual(["SIGINT", false]);
});
