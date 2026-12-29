#!/usr/bin/env node
/**
 * pt's entry: what needs no connection is answered here, and the rest is loaded only when asked for, so that `pt`
 * starts quickly although a release holds the whole runner too.
 *
 *   pt --version           print this pt's version
 *   pt login, pt logout    sign this terminal in to a PiTerm, and out (cli/login.ts)
 *   pt runtime run         run this machine's runner in the foreground, as the service does (runner/main.ts)
 *
 * Everything else is the client's (cli/client.ts), which connects as it loads.
 */
import { VERSION } from "../runner/version.ts";

const args = process.argv.slice(2);
/** Past any `--chat <chat>`, which a command may follow (cli/chat.ts parseArgs). */
const command = args.slice(Math.max(0, args.findIndex((arg, at) => !/^--chat(=|$)/.test(arg) && args[at - 1] !== "--chat")));
if (args.length === 1 && args[0] === "--version") console.log(VERSION);
else if (command[0] === "login" || command[0] === "logout") await (await import("./login.ts")).run(command);
else if (args[0] !== "runtime") await import("./client.ts");
else if (args.length === 2 && args[1] === "run") await import("../runner/main.ts");
else {
	console.error("usage: pt runtime run");
	process.exitCode = 1;
}
