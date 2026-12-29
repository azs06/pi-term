/**
 * What the releases of fixtures/update.ts run as their runner: `node mini-runner.ts <its folder>/release.json`. It has the real
 * one's socket, secret and lock, and works on what the file `busy` in its state folder says.
 */
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { answerPeer, askRunner, newSecret, RUNNER_SECRET, RUNNER_SOCK } from "../../../runner/status.ts";

const root = dirname(process.argv[2]!);
const state = process.env.PI_TERM_HOME!;
const { version, runs = version } = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as { version: string; runs?: string };
const log = (line: string) => appendFileSync(join(state, "log"), `${version} ${line}\n`);
if (runs === "none") {
	console.error("it can't start");
	process.exit(1);
}
if (runs === "never") await new Promise(() => setInterval(() => {}, 1_000));
if ((await askRunner(state)) !== undefined) process.exit(0);
rmSync(join(state, RUNNER_SOCK), { force: true });
const control = {
	secret: newSecret(),
	drain: () => (log("drained"), () => log("goes on")),
	busy: () => (existsSync(join(state, "busy")) ? [readFileSync(join(state, "busy"), "utf8")] : []),
	stop: () => process.exit(0),
};
const old = existsSync(join(state, "old-runner"));
createServer({ allowHalfOpen: true }, (peer) => {
	const status = { pid: process.pid, version: runs, root, runnerId: "box", url: "https://pi.example.com", connected: true };
	if (old) peer.end(JSON.stringify(status), () => peer.destroy());
	else answerPeer(peer, () => status, control);
}).listen(join(state, RUNNER_SOCK), () => {
	if (!old) writeFileSync(join(state, RUNNER_SECRET), control.secret, { mode: 0o600 });
	log("started");
});
