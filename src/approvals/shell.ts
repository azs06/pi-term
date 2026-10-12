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
