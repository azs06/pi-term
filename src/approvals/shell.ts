/**
 * Just enough shell to tell a real `git push` from a mention of one: a command line split into simple commands
 * (at `;`, `&`, `|`, newlines, and parentheses outside quotes), each into words with quotes and backslashes removed.
 * One pass, so a long or hostile command costs linear time. It is not a shell: expansions (`$(…)`, backticks,
 * variables) stay as text, so a push hidden in one is not seen here (the approval check's pattern still asks for it,
 * and the Worker then refuses its write; see approvals.ts).
 */

/** The simple commands in a command line, as words. */
export function simpleCommands(line: string): string[][] {
	const commands: string[][] = [];
	let words: string[] = [];
	let word = "";
	let inWord = false;
	const endWord = () => {
		if (inWord) words.push(word);
		word = "";
		inWord = false;
	};
	const endCommand = () => {
		endWord();
		if (words.length > 0) commands.push(words);
		words = [];
	};
	for (let i = 0; i < line.length; i++) {
		const c = line[i]!;
		if (c === "'") {
			const close = line.indexOf("'", i + 1);
			const end = close === -1 ? line.length : close;
			word += line.slice(i + 1, end);
			inWord = true;
			i = end;
		} else if (c === '"') {
			inWord = true;
			for (i++; i < line.length && line[i] !== '"'; i++) {
				if (line[i] === "\\" && i + 1 < line.length && '"\\$`\n'.includes(line[i + 1]!)) i++;
				word += line[i];
			}
		} else if (c === "\\") {
			if (i + 1 < line.length && line[i + 1] !== "\n") word += line[i + 1];
			inWord = true;
			i++;
		} else if (c === ";" || c === "&" || c === "|" || c === "\n" || c === "(" || c === ")") {
			endCommand();
		} else if (c === " " || c === "\t") {
			endWord();
		} else {
			word += c;
			inWord = true;
		}
	}
	endCommand();
	return commands;
}

/** Words that may come before a command without being it: reserved words, wrappers, and `NAME=value` assignments. */
const PREFIXES = new Set(["{", "}", "!", "if", "then", "else", "elif", "while", "until", "do", "time", "exec", "command", "nohup", "env", "sudo"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** Options of sudo and env that take the next word as their value. */
const WRAPPER_VALUED = new Set(["-u", "-g", "-h", "-p", "-C", "-D", "-r", "-t", "-U", "-S", "--chdir", "--unset"]);
/** git's options before the subcommand that take the next word as their value. */
const GIT_VALUED = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix", "--exec-path"]);
/** `git push` options that take the next word as their value (when not written `--opt=value`). */
const PUSH_VALUED = new Set(["--repo", "--receive-pack", "--exec", "--push-option"]);
/** A shell running a script given as `-c '<script>'`: the script is read as commands too. */
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

export type GitPush = { readonly dryRun: boolean };

/** Every `git push` the line runs as a command (not one it merely mentions), and whether each is a dry run. */
export function gitPushes(line: string, depth = 0): GitPush[] {
	const pushes: GitPush[] = [];
	for (const words of simpleCommands(line)) {
		let i = 0;
		while (i < words.length && (PREFIXES.has(words[i]!) || ASSIGNMENT.test(words[i]!))) {
			// sudo's and env's own options come before the command, a few with a value (sudo -u <user>).
			if (words[i] === "sudo" || words[i] === "env") {
				for (i++; i < words.length && words[i]!.startsWith("-"); i++) if (WRAPPER_VALUED.has(words[i]!)) i++;
				continue;
			}
			i++;
		}
		const program = words[i]?.split("/").at(-1);
		if (program !== undefined && SHELLS.has(program) && depth < 3) {
			const flag = words.findIndex((word, at) => at > i && /^-[a-z]*c[a-z]*$/.test(word));
			if (flag !== -1 && words[flag + 1] !== undefined) pushes.push(...gitPushes(words[flag + 1]!, depth + 1));
			continue;
		}
		if (program !== "git") continue;
		for (i++; i < words.length && words[i]!.startsWith("-") && words[i] !== "--"; i++) if (GIT_VALUED.has(words[i]!)) i++;
		if (words[i] !== "push") continue;
		pushes.push({ dryRun: dryRun(words.slice(i + 1)) });
	}
	return pushes;
}

/**
 * Commands that only read, print or write text, none of which can run what its arguments or its input say: a
 * `git push` among their words is a mention. Kept short on purpose: `rg` (--pre), `sort` (--compress-program), `find`
 * (-exec), `xargs`, `env` and every shell and interpreter run things, so a line with one of them still asks.
 */
const INERT = new Set(["cd", "echo", "printf", "cat", "tee", "ls", "pwd", "mkdir", "touch", "date", "true", "head", "tail", "wc", "uniq", "tr", "grep", "test", "["]);
/** git subcommands that record or read, with no option that runs a command of the line's own. */
const INERT_GIT = new Set(["add", "commit", "status", "log", "diff", "show", "branch", "tag", "rev-parse", "ls-files", "stash", "restore", "switch", "checkout", "mv", "rm"]);

/**
 * A here-document's text is input, not commands: drop each body, so its lines aren't read as commands. Undefined when
 * a body could still run something (an unquoted delimiter expands `$(…)` and backticks in it) or never ends.
 */
function withoutHereDocs(line: string): string | undefined {
	if (!line.includes("<<")) return line;
	const lines = line.split("\n");
	const kept: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		const text = lines[i]!;
		kept.push(text);
		// `<<<` is a here-string (its word is on the line itself); one here-document a line is all that is read.
		const starts = [...text.matchAll(/(?<!<)<<(?!<)(-?)\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_][A-Za-z0-9_]*))/g)];
		if (starts.length === 0) continue;
		if (starts.length > 1) return undefined;
		const [, dash, single, double, bare] = starts[0]!;
		const quoted = single !== undefined || double !== undefined || starts[0]![0].includes("\\");
		const delimiter = single ?? double ?? bare!;
		const end = lines.findIndex((each, at) => at > i && (dash ? each.replace(/^\t+/, "") : each) === delimiter);
		if (end === -1) return undefined;
		if (!quoted && /[$`]/.test(lines.slice(i + 1, end).join("\n"))) return undefined;
		i = end;
	}
	return kept.join("\n");
}

/**
 * Whether a line that has the words `git push` in it only mentions them: in a commit message, a note it writes, a
 * search. True only when nothing in the line could run them, read strictly, since no card is shown for it:
 *
 * - no command of the line is a push, as `gitPushes` reads it, here-document bodies aside;
 * - nothing expands: no `$`, backtick or parenthesis outside single quotes, so no `$(git push)`, `$CMD` or subshell;
 * - every command is one that can't run its arguments or input (INERT, INERT_GIT with no option before the
 *   subcommand but -C), with no wrapper before it: `echo 'git push' | sh`, `bash -c`, `xargs` and `python -c` all ask;
 * - no word names a .git folder, where a hook could be written for the line's own commit to run.
 *
 * What such a line writes can still be run by a later call, as a file the `write` tool made could: a push through
 * pi-term's forwarder is refused without an approved command that really pushes (approvals.ts, `pushStarted`).
 */
export function onlyMentionsPush(line: string): boolean {
	const bare = withoutHereDocs(line);
	if (bare === undefined) return false;
	for (let i = 0, quote = ""; i < bare.length; i++) {
		const c = bare[i]!;
		if (quote === "'") {
			if (c === "'") quote = "";
		} else if (c === "\\") i++;
		else if (c === "$" || c === "`") return false;
		else if (quote === '"') {
			if (c === '"') quote = "";
		} else if (c === "'" || c === '"') quote = c;
		else if (c === "(" || c === ")") return false;
	}
	if (gitPushes(bare).length > 0) return false;
	// `2>&1` only joins output; left in, its `&` would read as the end of a command.
	const commands = simpleCommands(bare.replace(/\s\d?>&\d\b/g, " "));
	return (
		commands.length > 0 &&
		commands.every((words) => {
			// Nothing in or under a .git folder: text written to a hook there runs at the line's own `git commit`.
			if (words.some((word) => /(?:^|\/)\.git(?:\/|$)/.test(word))) return false;
			const program = words[0]!;
			if (INERT.has(program)) return true;
			if (program !== "git") return false;
			let at = 1;
			while (words[at] === "-C" && words[at + 1] !== undefined) at += 2;
			return INERT_GIT.has(words[at] ?? "");
		})
	);
}

/** Whether a push's arguments ask for a dry run: `--dry-run`, or `-n` alone or among other short options. */
function dryRun(args: string[]): boolean {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") return false;
		if (arg === "--dry-run") return true;
		if (PUSH_VALUED.has(arg)) {
			i++;
			continue;
		}
		if (!/^-[^-]/.test(arg)) continue;
		// Short options run together; `-o` takes the rest of the word (or the next word) as its value.
		for (let at = 1; at < arg.length; at++) {
			if (arg[at] === "n") return true;
			if (arg[at] === "o") {
				if (at === arg.length - 1) i++;
				break;
			}
		}
	}
	return false;
}

/** Commands that may run alongside a plain push: moving around and reading output. */
const PLAIN_COMPANIONS = new Set(["cd", "pushd", "popd", "pwd", "true", "echo", "tail", "head"]);
/** git subcommands that only read, so they may run alongside a plain push (with `readsOnly` arguments). */
const PLAIN_GIT_READS = new Set(["status", "log", "branch", "rev-parse", "show", "diff"]);
/** Options of those that write a file or run a program: `git log --output=.git/config` would rewrite where pushes go. */
const WRITING_OPTION = /^--(?:output|ext-diff|textconv|exec|upload-pack|config|git-dir|work-tree|open-files-in-pager)|^-[A-Za-z]*[cO]/;
/** `git branch` only lists here: no name (that creates one), no -d/-m/-u/--set-upstream-to. */
const BRANCH_LISTING = /^(?:-[avrl]+|-vv|--show-current|--list|--all|--remotes|--verbose|--no-color)$/;

/** Whether a git read's arguments only read. */
function readsOnly(sub: string, args: readonly string[]): boolean {
	if (sub === "branch") return args.every((arg) => BRANCH_LISTING.test(arg));
	return !args.some((arg) => WRITING_OPTION.test(arg));
}
/** `git push` options a plain push may use: set the upstream, and say more or less. */
const PLAIN_PUSH_OPTIONS = /^(?:-[uvq]+|--set-upstream|--verbose|--quiet|--porcelain|--progress|--no-progress)$/;
/** A remote by name (not a URL or a path), and a refspec that neither forces (`+`) nor deletes (`:dst`). */
const REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const REFSPEC = /^[A-Za-z0-9][A-Za-z0-9._/-]*(?::[A-Za-z0-9][A-Za-z0-9._/-]*)?$/;

/**
 * Whether a command line is a plain push: one or more `git [-C <dir>] push [<remote> [<refspec>...]]` with only the
 * options above, beside nothing but `cd`, output filters and git reads. What the user's "always allow pushes" covers:
 * no force, no delete, no push to a URL, no config or hooks of the command's own, and nothing else outward riding along.
 */
export function plainPush(line: string): boolean {
	// `2>&1` and `>&2` only join output. Past those, only characters this reader and bash read alike: no redirection,
	// expansion, glob, brace, history, comment, escape or line break, so what is checked is what runs.
	const bare = line.replace(/\s\d?>&\d\b/g, " ");
	if (!/^[A-Za-z0-9 \t._/:@=+,%~'"|&;-]*$/.test(bare)) return false;
	let pushes = 0;
	for (const words of simpleCommands(bare)) {
		const program = words[0];
		if (program !== undefined && PLAIN_COMPANIONS.has(program)) continue;
		if (program !== "git") return false;
		let i = 1;
		while (words[i] === "-C" && words[i + 1] !== undefined) i += 2;
		const sub = words[i];
		if (sub !== undefined && PLAIN_GIT_READS.has(sub)) {
			if (!readsOnly(sub, words.slice(i + 1))) return false;
			continue;
		}
		if (sub !== "push") return false;
		const args = words.slice(i + 1);
		const positional = args.filter((arg) => !arg.startsWith("-"));
		if (args.some((arg) => arg.startsWith("-") && !PLAIN_PUSH_OPTIONS.test(arg))) return false;
		if (positional[0] !== undefined && !REMOTE_NAME.test(positional[0])) return false;
		if (positional.slice(1).some((refspec) => !REFSPEC.test(refspec))) return false;
		pushes++;
	}
	return pushes > 0 && foldersInSequence(bare);
}

const MOVES = new Set(["cd", "pushd", "popd"]);

/**
 * Whether every cd, pushd and popd in the line runs in plain sequence, so each push runs in the folder `pushProbe`
 * reads: with one, commands may be joined only by `&&` (and pipes between other commands). After `;`, `||` or `&`, or
 * in a pipeline's subshell, a push could run where a cd failed, was skipped or never applied.
 */
function foldersInSequence(bare: string): boolean {
	// Separators inside quotes are only text: dropped, so what is left splits as bash splits it.
	const unquoted = bare.replace(/'([^']*)'?|"([^"]*)"?/g, (_, single?: string, double?: string) => `'${(single ?? double ?? "").replace(/[;&|]/g, "")}'`);
	const moves = (text: string) => simpleCommands(text).some((words) => MOVES.has(words[0]!));
	if (!moves(unquoted)) return true;
	if (/;|\|\||(?<!&)&(?!&)/.test(unquoted)) return false;
	return unquoted.split("&&").every((step) => !step.includes("|") || !moves(step));
}

/** Where a plain push goes: each push's remote and refspecs, folders left out (`undefined` when it isn't one). */
export function plainPushTarget(line: string): string | undefined {
	if (!plainPush(line)) return undefined;
	const bare = line.replace(/\s\d?>&\d\b/g, " ");
	const targets: string[] = [];
	for (const words of simpleCommands(bare)) {
		if (words[0] !== "git") continue;
		let i = 1;
		while (words[i] === "-C") i += 2;
		if (words[i] === "push") targets.push(words.slice(i + 1).filter((arg) => !arg.startsWith("-")).join(" "));
	}
	return targets.join("; ");
}

/**
 * A script that prints where a plain push's remotes send it, run with the runner's git settings as the push would be:
 * first `forwarder ` and the runner's rewrite of GitHub URLs (runner/git-proxy.ts `gitConfigEnv`, empty without one),
 * then `git remote get-url --push --all` for each push, from the same folders: every URL after all rewriting, one a line.
 * A push whose every URL goes to the forwarder goes through pi-term, which enforces the branch rules, so it needs no
 * approval (`readPushProbe`, approvals.ts); and a late approval can be matched to the same destination. Undefined when
 * it isn't a plain push or a push names no remote (git would choose one from its config).
 */
export function pushProbe(line: string): string | undefined {
	if (!plainPush(line)) return undefined;
	// A leading ~/ stays bare, so the shell still expands it.
	const quoteWord = (word: string): string => (word.startsWith("~/") ? `~/${quoteWord(word.slice(2))}` : `'${word.replaceAll("'", `'\\''`)}'`);
	const steps = [`printf 'forwarder %s\\n' "\${GIT_CONFIG_KEY_0-}"`];
	for (const words of simpleCommands(line.replace(/\s\d?>&\d\b/g, " "))) {
		if (words[0] === "cd" || words[0] === "pushd" || words[0] === "popd") {
			steps.push(words.map(quoteWord).join(" "));
			continue;
		}
		if (words[0] !== "git") continue;
		let i = 1;
		const dirs: string[] = [];
		while (words[i] === "-C") {
			dirs.push(words[i + 1]!);
			i += 2;
		}
		if (words[i] !== "push") continue;
		const remote = words.slice(i + 1).find((arg) => !arg.startsWith("-"));
		if (remote === undefined) return undefined;
		steps.push(["git", ...dirs.flatMap((dir) => ["-C", quoteWord(dir)]), "remote", "get-url", "--push", "--all", quoteWord(remote)].join(" "));
	}
	return steps.join(" && ");
}

/**
 * git's options before the subcommand, each read exactly one way (a valued option is never also a bare flag, so a long
 * run of them can't backtrack exponentially): -C <dir>, -c <key=value>, --git-dir <dir> and friends, or a bare flag.
 * This pattern asks wherever a push might be (even inside quotes); `gitPushes` decides what really pushes, and
 * `onlyMentionsPush` which lines can't push at all.
 */
export const GIT_OPTIONS = String.raw`(?:\s+(?:-[Cc]\s+\S+|--(?:git-dir|work-tree|namespace|exec-path)\s+\S+|-(?![Cc]\s)(?!-(?:git-dir|work-tree|namespace|exec-path)\s)\S+))*`;

/**
 * Shell commands that reach out: pushes, GitHub writes, mutating HTTP, publishing, deploying, remote shells. The
 * approvals check (approvals.ts) asks for them, and Claude Code's hook (src/claude-code/) refuses them.
 */
export const OUTWARD_COMMANDS: readonly [RegExp, string][] = [
	[new RegExp(String.raw`\bgit${GIT_OPTIONS}\s+push\b`), "Push code"],
	[/\bgh\s+(?:pr|issue|release|repo|api|workflow|secret|gist)\s+(?:create|merge|close|edit|delete|comment|review|run|set|-X)\b|\bgh\s+api\b.*(?:-X\s*(?:POST|PUT|PATCH|DELETE)|--method\s+(?:POST|PUT|PATCH|DELETE)|-f\s|--field)/, "Change something on GitHub"],
	[/\bcurl\b.*(?:-X\s*(?:POST|PUT|PATCH|DELETE)|--request\s+(?:POST|PUT|PATCH|DELETE)|\s-d\s|--data|\s-F\s|--form|-T\s|--upload-file)/, "Send a request that changes something"],
	[/\b(?:wget)\b.*--post/, "Send a request that changes something"],
	[/\b(?:npm|pnpm|yarn|bun)\s+publish\b|\bcargo\s+publish\b|\btwine\s+upload\b/, "Publish a package"],
	[/\b(?:wrangler|vercel|netlify|fly|flyctl|firebase)\s+(?:deploy|publish|secret|login)\b/, "Deploy or change a hosted service"],
	[/(?:^|[\s;&|(])(?:ssh|scp|rsync|sftp)\s/, "Connect to another machine"],
	[/\b(?:sendmail|mail|mutt)\s/, "Send email"],
	// Where and how a later push goes: a plain push the user always allows must stay plain.
	[new RegExp(String.raw`\bgit${GIT_OPTIONS}\s+(?:remote\s+(?:add|set-url|rename)\b|config\b(?![^;&|]*\s--(?:get|get-all|get-regexp|list)\b)[^;&|]*\b(?:remote\.\S+\.(?:push|pushurl|mirror|receivepack|url)|url\.\S+\.(?:pushinsteadof|insteadof)|core\.(?:hookspath|sshcommand)|push\.))`, "i"), "Change where git pushes"],
	[/(?:>|\btee\b|\bcp\b|\bmv\b|\bln\b|\binstall\b|\bsed\s+-i)[^;&|]*\.git\/(?:hooks|config)\b/, "Change where git pushes"],
];
