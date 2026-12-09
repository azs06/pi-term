import { DEFAULT_GIT_POLICY, DEFAULT_PROTECTED, type GitPolicy } from "./git-proxy.ts";

/**
 * Which branches are whose. The user's branch rules: global default protected patterns (editable from Settings → Git,
 * defaulting to `DEFAULT_PROTECTED`), per-repo overrides, Git push security policy (`DEFAULT_GIT_POLICY`), and the
 * branches the agent pushed so GitHub's news about them reaches the chat (webhook.ts) whatever they are called.
 */

/** A repo's own rules: `branch-rules:<owner/repo>` (lowercase). */
const RULES_PREFIX = "branch-rules:";
/** Custom global default protected branch patterns (when absent, `DEFAULT_PROTECTED` applies). */
const DEFAULTS_KEY = "branch-rules-defaults";
/** Git push security policy overrides (when absent, `DEFAULT_GIT_POLICY` applies). */
const POLICY_KEY = "git-policy";
/** A branch the agent pushed: `agent-branch:<owner/repo>:<branch>` (the repo lowercase). */
const PUSHED_PREFIX = "agent-branch:";
/** A pushed branch is remembered this long after its last push, and at most this many, the newest kept. */
const PUSHED_KEPT_MS = 30 * 24 * 60 * 60_000;
const MAX_PUSHED = 200;
const MAX_PATTERNS = 50;
const MAX_PATTERN_CHARS = 100;
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

export type RepoRules = { readonly protect: readonly string[]; readonly at: number };

type Kv = Pick<SyncKvStorage, "get" | "put" | "delete" | "list">;

/** The repo as stored (owner/name, lowercase), or undefined when it isn't one. */
export function repoKey(repo: unknown): string | undefined {
	return typeof repo === "string" && REPO.test(repo) && !repo.split("/").some((part) => part === "." || part === "..") ? repo.toLowerCase() : undefined;
}

/** A list of protected patterns the user may save, or why it can't be saved. */
export function validPatterns(protect: unknown): string[] | string {
	if (!Array.isArray(protect)) return "protect must be a list of branch patterns";
	if (protect.length > MAX_PATTERNS) return `at most ${MAX_PATTERNS} patterns`;
	for (const pattern of protect) {
		if (typeof pattern !== "string" || pattern === "") return "a pattern can't be empty";
		if (/\s/.test(pattern)) return `a pattern can't contain spaces: ${JSON.stringify(pattern)}`;
		if (pattern.length > MAX_PATTERN_CHARS) return `a pattern is at most ${MAX_PATTERN_CHARS} characters`;
		// Patterns match the branch's name (git-proxy.ts `protectedBy`), so these would never match anything.
		if (pattern.startsWith("refs/")) return `name the branch without refs/heads/: ${JSON.stringify(pattern)}`;
		if (pattern.startsWith("/") || pattern.endsWith("/")) return `a pattern can't start or end with /: ${JSON.stringify(pattern)} (release/* covers a folder)`;
	}
	return [...new Set(protect as string[])];
}

export class Branches {
	constructor(
		private readonly kv: Kv,
		private readonly now: () => number = Date.now,
	) {}

	/** Each repo's own rules, by repo (owner/name, lowercase). */
	rules(): Record<string, string[]> {
		return Object.fromEntries(Array.from(this.kv.list<RepoRules>({ prefix: RULES_PREFIX }), ([key, rules]) => [key.slice(RULES_PREFIX.length), [...rules.protect]]));
	}

	/** Replace a repo's rules (`repo` and `protect` already checked with repoKey and validPatterns). */
	setRules(repo: string, protect: readonly string[]): void {
		this.kv.put(RULES_PREFIX + repo, { protect, at: this.now() } satisfies RepoRules);
	}

	/** Back to `DEFAULT_PROTECTED`. */
	clearRules(repo: string): void {
		this.kv.delete(RULES_PREFIX + repo);
	}

	/** Global default protected branch patterns (custom if saved, otherwise `DEFAULT_PROTECTED`). */
	defaults(): string[] {
		const saved = this.kv.get<RepoRules>(DEFAULTS_KEY);
		return saved ? [...saved.protect] : [...DEFAULT_PROTECTED];
	}

	/** Replace the global default protected patterns (`protect` already checked with `validPatterns`). */
	setDefaults(protect: readonly string[]): void {
		this.kv.put(DEFAULTS_KEY, { protect, at: this.now() } satisfies RepoRules);
	}

	/** Reset global default protected patterns back to `DEFAULT_PROTECTED`. */
	resetDefaults(): void {
		this.kv.delete(DEFAULTS_KEY);
	}

	/** Git push security policy (saved overrides merged over `DEFAULT_GIT_POLICY`). */
	policy(): GitPolicy {
		const saved = this.kv.get<Partial<GitPolicy>>(POLICY_KEY);
		return {
			autoGithubPush: saved?.autoGithubPush ?? DEFAULT_GIT_POLICY.autoGithubPush,
			protectDefaultBranch: saved?.protectDefaultBranch ?? DEFAULT_GIT_POLICY.protectDefaultBranch,
			allowTags: saved?.allowTags ?? DEFAULT_GIT_POLICY.allowTags,
			allowDeletes: saved?.allowDeletes ?? DEFAULT_GIT_POLICY.allowDeletes,
		};
	}

	/** Update one or more fields of the Git push security policy. */
	setPolicy(patch: Partial<GitPolicy>): GitPolicy {
		const next: GitPolicy = {
			...this.policy(),
			...(typeof patch.autoGithubPush === "boolean" ? { autoGithubPush: patch.autoGithubPush } : {}),
			...(typeof patch.protectDefaultBranch === "boolean" ? { protectDefaultBranch: patch.protectDefaultBranch } : {}),
			...(typeof patch.allowTags === "boolean" ? { allowTags: patch.allowTags } : {}),
			...(typeof patch.allowDeletes === "boolean" ? { allowDeletes: patch.allowDeletes } : {}),
		};
		this.kv.put(POLICY_KEY, next);
		return next;
	}

	/** Reset Git push security policy back to `DEFAULT_GIT_POLICY`. */
	resetPolicy(): GitPolicy {
		this.kv.delete(POLICY_KEY);
		return { ...DEFAULT_GIT_POLICY };
	}

	/** The rules screen: the defaults, then each repo with its own. */
	view(): { defaults: readonly string[]; repos: { repo: string; protect: string[] }[] } {
		return { defaults: this.defaults(), repos: Object.entries(this.rules()).map(([repo, protect]) => ({ repo, protect })).sort((a, b) => a.repo.localeCompare(b.repo)) };
	}

	/** GitHub took the agent's push of these branches. */
	pushed(repo: string, branches: readonly string[]): void {
		const at = this.now();
		for (const branch of branches) this.kv.put(`${PUSHED_PREFIX}${repo.toLowerCase()}:${branch}`, at);
		const kept = Array.from(this.kv.list<number>({ prefix: PUSHED_PREFIX })).sort(([, a], [, b]) => b - a);
		kept.forEach(([key, last], index) => {
			if (index >= MAX_PUSHED || at - last > PUSHED_KEPT_MS) this.kv.delete(key);
		});
	}

	/** Whether the agent pushed this branch (lately). */
	pushedBranch(repo: string, branch: string): boolean {
		return this.kv.get(`${PUSHED_PREFIX}${repo.toLowerCase()}:${branch}`) !== undefined;
	}
}
