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
