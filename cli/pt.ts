#!/usr/bin/env node
/**
 * pt's entry: what needs no connection is answered here, and the rest is loaded only when asked for, so that `pt`
 * starts quickly although a release holds the whole runner too.
 *
 *   pt --version           print this pt's version
 *   pt login, pt logout    sign this terminal in to a PiTerm, and out (cli/login.ts)
 *   pt onboard [address]   make this machine one of a PiTerm's: pair it, grant folders, install its runner (cli/onboard.ts)
 *   pt grant               the folders the agent may use on this machine: list, add, remove (cli/grant.ts)
 *   pt runtime run         run this machine's runner in the foreground, as the service does (runner/main.ts)
 *   pt runtime <command>   install, uninstall, start, stop, restart, status, logs: that service (cli/runtime.ts);
 *                          browser, sandbox: what it downloads
 *   pt update              put the newest release in place, or go back to the one before (cli/update.ts)
 *   pt doctor              what is right and wrong here, and what helps (cli/doctor.ts)
 *
 * Everything else is the client's (cli/client.ts), which connects as it loads.
 */
import { VERSION } from "../runner/version.ts";

const args = process.argv.slice(2);
/** Past any `--chat <chat>`, which a command may follow (cli/chat.ts parseArgs). */
const command = args.slice(Math.max(0, args.findIndex((arg, at) => !/^--chat(=|$)/.test(arg) && args[at - 1] !== "--chat")));
if (args.length === 1 && args[0] === "--version") console.log(VERSION);
else if (command[0] === "login" || command[0] === "logout") await (await import("./login.ts")).run(command);
else if (args[0] === "onboard") await (await import("./onboard.ts")).run(args.slice(1));
else if (args[0] === "grant") await (await import("./grant.ts")).run(args.slice(1));
else if (args[0] === "update") await (await import("./update.ts")).run(args.slice(1));
else if (args[0] === "doctor") await (await import("./doctor.ts")).run(args.slice(1));
else if (args[0] !== "runtime") await import("./client.ts");
else if (args.length === 2 && args[1] === "run") await import("../runner/main.ts");
else await (await import("./runtime.ts")).run(args.slice(1));
