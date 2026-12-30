/**
 * Just enough shell to tell a real `git push` from a mention of one: a command line split into simple commands
 * (at `;`, `&`, `|`, newlines, and parentheses outside quotes), each into words with quotes and backslashes removed.
 * One pass, so a long or hostile command costs linear time. It is not a shell: expansions (`$(…)`, backticks,
 * variables) stay as text, so a push hidden in one is not seen here (the approval check's pattern still asks for it,
 * and the Worker then refuses its write; see approvals.ts).
 */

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
				if (line[i] === "\\" && i + 1 < line.length && '"\\$`\n'.includes(line[i + 1]!)) {
					i++;
					// A backslash and newline are dropped whole: bash runs `git "pu\<newline>sh"` as a push.
					if (line[i] === "\n") continue;
				}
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
/**
 * Readers that may run beside git in such a line, with PLAIN_COMPANIONS: named one by one, since a writer there could
 * write a setting (~/.gitconfig) for that git to run, and some write without a redirect (`tee f`, `uniq in out`).
 */
const GIT_LINE_READERS = new Set(["cat", "wc"]);

/**
 * Whether a line that has the words `git push` in it only mentions them: in a note it writes, a search, a log it reads.
 * True only when nothing in the line could run them, read strictly, since no card is shown for it:
 *
 * - one line, no here-document: where a `<<` in quotes or after a `#` is read as one, the lines after it go unread
 *   here while bash runs them;
 * - no command of the line is a push, as `gitPushes` reads it;
 * - nothing expands: no `$`, backtick or parenthesis outside single quotes, so no `$(git push)`, `$CMD` or subshell;
 * - every command is one that can't run its arguments or input (INERT), with no wrapper before it: `echo 'git push' |
 *   sh`, `bash -c`, `xargs` and `python -c` all ask;
 * - no word names a .git folder, in any case and anywhere in the word (`>>.git/hooks/…`, `--output=.git/config`);
 * - with git in the line, only what `plainPush` allows beside a push: git reads with `readsOnly` arguments, `cd`, output
 *   filters and a few other readers (GIT_LINE_READERS), and no redirection, glob or brace. A commit, add, checkout or stash runs the repo's hooks and
 *   filters, which can push or run a setting the line just wrote, so a commit message with the words still asks.
 *
 * What such a line writes can still be run by a later call, as a file the `write` tool made could: a push through
 * pi-term's forwarder is refused without an approved command that really pushes (approvals.ts, `pushStarted`).
 */
export function onlyMentionsPush(line: string): boolean {
	if (/[\n\r]|(?<!<)<<(?!<)/.test(line)) return false;
	for (let i = 0, quote = ""; i < line.length; i++) {
		const c = line[i]!;
		if (quote === "'") {
			if (c === "'") quote = "";
		} else if (c === "\\") i++;
		else if (c === "$" || c === "`") return false;
		else if (quote === '"') {
			if (c === '"') quote = "";
		} else if (c === "'" || c === '"') quote = c;
		else if (c === "(" || c === ")") return false;
	}
	if (gitPushes(line).length > 0) return false;
	const bare = joinedOutput(line);
	const commands = simpleCommands(bare);
	if (commands.length === 0 || commands.some((words) => words.some((word) => /\.git(?:\/|$)/i.test(word)))) return false;
	if (!commands.some((words) => words[0] === "git")) return commands.every((words) => INERT.has(words[0]!));
	return PLAIN_CHARACTERS.test(bare) && commands.every((words) => gitRead(words) || PLAIN_COMPANIONS.has(words[0]!) || GIT_LINE_READERS.has(words[0]!));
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
const PLAIN_COMPANIONS = new Set(["cd", "pushd", "popd", "pwd", "true", "echo", "tail", "head", "grep"]);
/** git subcommands that only read, so they may run alongside a plain push (with `readsOnly` arguments). */
const PLAIN_GIT_READS = new Set(["status", "log", "branch", "rev-parse", "show", "diff"]);
/** Options of those that write a file or run a program: `git log --output=.git/config` would rewrite where pushes go. */
const WRITING_OPTION = /^--(?:output|ext-diff|textconv|exec|upload-pack|config|git-dir|work-tree|open-files-in-pager)|^-[A-Za-z]*[cO]/;
/** `git branch` only lists here: no name (that creates one), no -d/-m/-u/--set-upstream-to. */
const BRANCH_LISTING = /^(?:-[avrl]+|-vv|--show-current|--list|--all|--remotes|--verbose|--no-color)$/;

function readsOnly(sub: string, args: readonly string[]): boolean {
	if (sub === "branch") return args.every((arg) => BRANCH_LISTING.test(arg));
	return !args.some((arg) => WRITING_OPTION.test(arg));
}

/** Whether a command is `git [-C <dir>]... <read>` with arguments that only read (PLAIN_GIT_READS, `readsOnly`). */
function gitRead(words: readonly string[]): boolean {
	if (words[0] !== "git") return false;
	let i = 1;
	while (words[i] === "-C" && words[i + 1] !== undefined) i += 2;
	const sub = words[i];
	return sub !== undefined && PLAIN_GIT_READS.has(sub) && readsOnly(sub, words.slice(i + 1));
}

/**
 * Only characters this reader and bash read alike: no redirection, expansion, glob, brace, history, comment, escape or
 * line break, so what is checked is what runs.
 */
const PLAIN_CHARACTERS = /^[A-Za-z0-9 \t._/:@=+,%~'"|&;-]*$/;
/**
 * A line with its `2>&1` and `>&2` taken out: they only join output, and left in, their `&` would end a command. Only
 * where the digit ends the word: bash reads `>&2/../.gitconfig` as output written to that file.
 */
const joinedOutput = (line: string): string => line.replace(/\s\d?>&\d(?=$|[\s;&|])/g, " ");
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
	const bare = joinedOutput(line);
	if (!PLAIN_CHARACTERS.test(bare)) return false;
	let pushes = 0;
	for (const words of simpleCommands(bare)) {
		const program = words[0];
		if ((program !== undefined && PLAIN_COMPANIONS.has(program)) || gitRead(words)) continue;
		if (program !== "git") return false;
		let i = 1;
		while (words[i] === "-C" && words[i + 1] !== undefined) i += 2;
		if (words[i] !== "push") return false;
		if (!plainPushArguments(words.slice(i + 1))) return false;
		pushes++;
	}
	return pushes > 0 && foldersInSequence(bare);
}

/** Whether a push's arguments are a plain push's: the options above, a remote by name, refspecs that neither force nor delete. */
function plainPushArguments(args: readonly string[]): boolean {
	const positional = args.filter((arg) => !arg.startsWith("-"));
	if (args.some((arg) => arg.startsWith("-") && !PLAIN_PUSH_OPTIONS.test(arg))) return false;
	if (positional[0] !== undefined && !REMOTE_NAME.test(positional[0])) return false;
	return positional.slice(1).every((refspec) => REFSPEC.test(refspec));
}

/**
 * Whether a line that isn't a plain push would hold one if its other steps ran in calls of their own (`git add -A &&
 * git commit -m … && git push origin x`): every push in it is written plainly, and only what is beside it isn't. The
 * approval check then sends it back to be split rather than ask the user (approvals.ts `splitFirst`). It never lets a
 * line run, so a here-document read wrong here costs a card or a retry, nothing more.
 */
export function splittablePush(line: string): boolean {
	if (plainPush(line)) return false;
	const bare = joinedOutput(withoutHeredocs(line));
	let plain = 0;
	for (const words of simpleCommands(bare)) {
		if (words[0] !== "git") continue;
		let i = 1;
		while (words[i] === "-C" && words[i + 1] !== undefined) i += 2;
		if (words[i] === "push" && plainPushArguments(words.slice(i + 1))) plain++;
	}
	// One forced, to a URL, behind a wrapper or in a nested shell counts here only: that line asks.
	return plain > 0 && plain === gitPushes(bare).length;
}

/** A line without its here-documents' text, where a `git push` is only words. */
function withoutHeredocs(line: string): string {
	const kept: string[] = [];
	let end: string | undefined;
	for (const text of line.split("\n")) {
		if (end !== undefined) {
			if (text.trim() === end) end = undefined;
			continue;
		}
		kept.push(text);
		end = /(?<!<)<<-?\s*(['"]?)([A-Za-z_]\w*)\1/.exec(text)?.[2];
	}
	return kept.join("\n");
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
	const bare = joinedOutput(line);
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
	for (const words of simpleCommands(joinedOutput(line))) {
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

/**
 * Makes `destructiveGit` and `stagesAll`. Claude Code's hook runs the same functions on the user's machine from their
 * source text (`ownFolderGitScript`), so it uses nothing but its arguments and what is inside it.
 */
function gitLossFinder(split: (line: string) => string[][], known: { readonly prefixes: readonly string[]; readonly shells: readonly string[]; readonly valued: readonly string[] }) {
	/** Among git's short options run together: `git branch -rD`, `git checkout -qf`. */
	const short = (args: readonly string[], letters: string) => args.some((arg) => /^-[A-Za-z]+$/.test(arg) && [...letters].some((letter) => arg.includes(letter)));
	const long = (args: readonly string[], ...names: string[]) => args.some((arg) => names.some((name) => arg === `--${name}` || arg.startsWith(`--${name}=`)));
	/** The commands `losesWork` and `takesAll` look at. */
	const looked = ["add", "stage", "commit", "clean", "reset", "restore", "checkout", "switch", "stash", "branch", "rm", "worktree", "update-ref", "reflog", "gc", "prune"];

	/** Whether a git command can throw away what no commit holds, or a branch's commits. `branches`: names `git checkout` surely takes for a branch. */
	function losesWork(sub: string, args: readonly string[], branches: readonly string[]): boolean {
		const cut = args.indexOf("--");
		const options = cut === -1 ? args : args.slice(0, cut);
		const named = options.filter((arg) => !arg.startsWith("-"));
		switch (sub) {
			case "clean":
				return !short(options, "n") && !long(options, "dry-run");
			case "reset":
				return options.some((arg) => /^--(?:hard|merge)$/.test(arg));
			case "restore":
				// Only what is staged: the files stay as they are.
				return !(long(options, "staged") || short(options, "S")) || long(options, "worktree") || short(options, "W");
			case "checkout": {
				if (short(options, "fBp") || long(options, "force", "patch", "pathspec-from-file", "ours", "theirs")) return true;
				if (cut !== -1 && cut < args.length - 1) return true;
				if (short(options, "b") || long(options, "orphan")) return false;
				// `git checkout <word>` puts a file back when the word is no branch: only a known branch is sure to be one.
				return named.length > 1 || (named.length === 1 && !branches.includes(named[0]!) && !named[0]!.startsWith("origin/"));
			}
			case "switch":
				return short(options, "fC") || long(options, "force", "discard-changes", "force-create");
			case "stash":
				return named[0] === "drop" || named[0] === "clear";
			case "branch":
				return short(options, "DfMC") || (long(options, "force") && (short(options, "dmc") || long(options, "delete", "move", "copy") || named.length > 0));
			case "rm":
				return short(options, "f") || long(options, "force");
			case "worktree":
				return named[0] === "remove" && (short(options, "f") || long(options, "force"));
			case "update-ref":
				return short(options, "d") || long(options, "stdin");
			case "reflog":
				return named[0] === "expire" || named[0] === "delete";
			case "gc":
				return long(options, "prune");
			case "prune":
				return true;
			default:
				return false;
		}
	}

	/** Whether a command stages, or commits, whatever is changed rather than files it names. */
	function takesAll(sub: string, args: readonly string[]): boolean {
		const wide = (path: string) => /^(?:\.{1,2}|:|:\/.*|.*\*.*|.*\/)$/.test(path);
		if (sub === "add" || sub === "stage") return !short(args, "n") && (short(args, "Au") || long(args, "all", "update", "no-ignore-removal", "pathspec-from-file") || args.some((arg) => !arg.startsWith("-") && wide(arg)));
		if (sub !== "commit") return false;
		for (let i = 0; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--all" || arg === "--include") return true;
			if (["--message", "--file", "--author", "--date", "--template", "--trailer", "--reuse-message", "--reedit-message", "--fixup", "--squash", "--cleanup"].includes(arg)) i++;
			else if (/^-[A-Za-z]/.test(arg)) {
				// An option with a value ends the run: in `-am` the a counts, in `-mall` it is the message.
				const at = arg.search(/[mFcCtuS]/);
				if ((at === -1 ? arg : arg.slice(0, at)).includes("a")) return true;
				if (at === arg.length - 1 && !"uS".includes(arg[at]!)) i++;
			} else if (!arg.startsWith("-") && wide(arg)) return true;
		}
		return false;
	}

	const reads = (line: string, found: (sub: string, args: readonly string[]) => boolean, depth: number): boolean => {
		for (const words of split(line)) {
			const program = words.find((word) => !known.prefixes.includes(word) && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word))?.split("/").at(-1);
			// What a shell is given to run is one word here.
			if (depth < 3 && program !== undefined && (known.shells.includes(program) || program === "eval" || program === "xargs") && words.some((word) => /\s/.test(word) && reads(word, found, depth + 1))) return true;
			for (let at = 0; at < words.length; at++) {
				if (words[at]!.replace(/^`/, "").split("/").at(-1) !== "git") continue;
				let i = at + 1;
				for (; i < Math.min(words.length, at + 100) && words[i]!.startsWith("-") && words[i] !== "--"; i++) if (known.valued.includes(words[i]!)) i++;
				const sub = words[i]?.replace(/`$/, "");
				if (sub === undefined || !looked.includes(sub)) continue;
				// Bounded, so a line that is all git reads in linear time. The end of a `…` or of find's -exec, and a redirection, are no argument of git's.
				const args = words.slice(i + 1, i + 100).map((word) => word.replace(/`$/, "")).filter((word) => !/^\d*(?:>|<)/.test(word));
				if (found(sub, args)) return true;
			}
		}
		return false;
	};
	return {
		destructiveGit: (line: string, branches: readonly string[] = []): boolean => reads(line, (sub, args) => losesWork(sub, args, branches), 0),
		stagesAll: (line: string): boolean => reads(line, takesAll, 0),
	};
}

const KNOWN_WORDS = { prefixes: [...PREFIXES], shells: [...SHELLS], valued: [...GIT_VALUED] };

const ownFolderGit = gitLossFinder(simpleCommands, KNOWN_WORDS);

/**
 * Whether a line runs git to throw work away: asked about in the user's own folder (docs/folder-access.md), and refused
 * to Claude Code there. git counts anywhere in a command (`xargs git checkout --`, `find -exec git …`, `timeout 5 git
 * clean`), so a mention asks too: a card too many costs less than the user's file. A script's own commands and git's
 * aliases aren't seen.
 */
export const destructiveGit: (line: string, branches?: readonly string[]) => boolean = ownFolderGit.destructiveGit;

/**
 * Whether a line stages or commits all that is changed (`git add -A`, `git add .`, `git commit -a`): refused in the
 * user's own folder, where the user may be editing beside the run. A folder named without its slash isn't told from a file.
 */
export const stagesAll: (line: string) => boolean = ownFolderGit.stagesAll;

/** What the agent is told instead, by the approvals and by Claude Code's hook. */
export const STAGE_BY_NAME = "This is the user's own folder, and that would also take files the user changed. Add your own files by name (git add <file> …), then commit without -a.";

/** JavaScript that defines `destructiveGit` and `stagesAll`, for a script run elsewhere. */
export function ownFolderGitScript(): string {
	const source = `const { destructiveGit, stagesAll } = (${gitLossFinder.toString()})(${simpleCommands.toString()}, ${JSON.stringify(KNOWN_WORDS)});`;
	// The Worker's bundler may wrap inner functions in a helper that keeps their names (`__name(losesWork, "losesWork")`),
	// which isn't there.
	const helper = /([\w$]+)\([\w$]+, ?"losesWork"\)/.exec(source)?.[1];
	return helper === undefined ? source : `const ${helper} = (fn) => fn;\n${source}`;
}
