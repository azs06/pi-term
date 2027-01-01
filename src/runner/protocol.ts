/**
 * Wire protocol between the AgentDO and a runner (a machine that executes tool calls). JSON text frames over one
 * WebSocket. Shared by both sides, so it uses no Node or Workers APIs.
 *
 * DO → runner: `call` (one ExecutionEnv method), `model` (stream one model request through the runner's own pi
 * credentials, e.g. a ChatGPT subscription), `cancel` (abort either), and `notes` (credentials for the notes repo,
 * optionally asking for a sync now).
 * Runner → DO: `hello` (right after connecting, and again when its access config changes), `output` (streamed shell
 * output), `model-event` (one stream event), `result` (settles a call or a model stream), `notes-request` (send notes
 * credentials), `notes-report` (the outcome of a notes sync), `notes-flushed` (whether every local note is pushed),
 * `instructions` (the user's standing instructions file), `skills` (the user's skills, name and description each), and
 * `relay` (the relayed models, their providers' sign-ins and accounts, and Claude Code's state, when a re-check finds
 * they changed).
 */

/**
 * This protocol's number, which a runner's hello carries. It goes up only for a change that optional fields cannot
 * express, and a Worker turns away only runners below its minimum (src/runner/versions.ts).
 */
export const PROTOCOL = 1;

/** The close code for a connection too old for the Worker, a runner's or `pt`'s: it must be updated, so don't reconnect as usual. */
export const UPDATE_REQUIRED = 4004;

/** ExecutionEnv methods a runner serves; the readers they open are served by the reader methods (`ReaderMethod`). */
export const ENV_METHODS = [
	"absolutePath",
	"joinPath",
	"readTextFile",
	"openTextLineReader",
	"openBinaryReader",
	"openDirReader",
	"readTextLines",
	"readBinaryFile",
	"writeFile",
	"appendFile",
	"truncateFile",
	"flushFile",
	"renameFile",
	"fileInfo",
	"listDir",
	"canonicalPath",
	"exists",
	"createDir",
	"remove",
	"createTempDir",
	"createTempFile",
	"exec",
] as const;

export type EnvMethod = (typeof ENV_METHODS)[number];
/**
 * Methods of a reader a runner keeps (`ReaderHandle`): `readLine` of a TextLineReader; `info`, `read` and `scanLines`
 * of a BinaryReader; `next` of a DirReader; `close` of any of them.
 */
export type ReaderMethod = "reader.readLine" | "reader.info" | "reader.read" | "reader.scanLines" | "reader.next" | "reader.close";
export const READER_METHODS: readonly ReaderMethod[] = ["reader.readLine", "reader.info", "reader.read", "reader.scanLines", "reader.next", "reader.close"];
/**
 * Runner methods beyond ExecutionEnv. `uploadFile(path, url, partSize)` sends a file to `url` in parts
 * (`PUT url&part=N`, numbered from 1) and settles with an `UploadResult`. `readRange(path, offset, length)` reads up to
 * `length` bytes from `offset` (fewer at the end of the file).
 */
export type RunnerMethod = "uploadFile" | "readRange";
export const RUNNER_METHODS: readonly RunnerMethod[] = ["uploadFile", "readRange"];
export type CallMethod = EnvMethod | ReaderMethod | RunnerMethod;

/**
 * A run's git key (src/runner/git-run.ts): an `exec`'s `env` carries it under this name, the runner turns it into a
 * header git sends to its forwarder (runner/git-proxy.ts `gitConfigEnv`), and the forwarder passes the header on to
 * the Worker, which asks the AgentDO whose run it is. `<conversation id>.<hex secret>`, nothing else.
 */
export const GIT_RUN_ENV = "PI_TERM_GIT_RUN";
export const GIT_RUN_HEADER = "x-pi-term-run";
export const GIT_RUN_PATTERN = /^\d+\.[0-9a-f]{32}$/;

export type UploadResult = { readonly size: number; readonly parts: number };

export type RunnerHello = {
	readonly type: "hello";
	readonly runnerId: string;
	readonly hostname: string;
	readonly platform: string;
	readonly home: string;
	readonly version: string;
	/** The runner's `PROTOCOL`. Older runners don't say, which counts as 0 (`protocolOf`). */
	readonly protocol?: number;
	/** Models this runner can relay, as `provider/modelId`, from its own pi configuration. */
	readonly models?: readonly string[];
	/**
	 * Whether each relayed provider's pi sign-in works, by provider id. Absent from a runner too old to say. As sent, a
	 * provider may be `unknown`; the server resolves that against what it stored, so a stored hello never holds one.
	 */
	readonly signIns?: SignInReports;
	/** The folders this runner lets the agent use, from its access config. Informational: the runner enforces it. */
	readonly access?: {
		/**
		 * `note` says what the folder is (e.g. "your own source code"), from the config; the agent reads it. `projects` is
		 * how many repos are in a folder opened to change, and `use` what PiTerm's own folders are for: the workspace, or
		 * the copies that tasks work in. Older runners say neither.
		 */
		readonly folders: readonly { readonly path: string; readonly access: "read" | "read-write"; readonly note?: string; readonly projects?: number; readonly use?: "notes" | "copies" }[];
		readonly error?: string;
	};
	/**
	 * In the repos of the opened folders, but for those in `gitGuard`, it keeps what git runs from `.git` (hooks, config) from commands and file
	 * methods (docs/folder-access.md). Without it, a session never works in the user's own clone by itself.
	 */
	readonly guardsGit?: true;
	/**
	 * What isn't guarded, and why. With `repos` (as `~/code/app`) only those, and `guardsGit` is there; without, nothing is.
	 * `many`: more than the sandbox takes. `windows`: on a Windows drive. `sandbox`: there is none that works. `planted`: a
	 * repo that runs something appeared in it while a command ran. Several reasons: the first of planted,
	 * windows, many. Repos are named under the opened folder's path as the config has it, symlink or not. `planted`: the
	 * repos that appeared, each itself: one inside another is in `repos` as that other.
	 */
	readonly gitGuard?: { readonly off: "many" | "windows" | "sandbox" | "planted"; readonly repos?: readonly string[]; readonly planted?: readonly string[] };
	/** Where tools start when a conversation has no cwd of its own: inside a granted folder. */
	readonly defaultCwd?: string;
	/** The folder this runner keeps in sync (absolute): `~/workspace` unless set otherwise (PI_TERM_NOTES). */
	readonly workspace?: string;
	/** The user's git identity on this machine, so notes commits are theirs on every machine. */
	readonly git?: GitIdentity;
	/** It answers `check` frames at once; a runner too old to is never checked, only trusted for its heartbeats. */
	readonly checks?: boolean;
	/** The operating system, telling WSL from plain Linux. Older runners don't say. */
	readonly os?: RunnerOs;
	/** What confines the runner's shell and file helper. Older runners don't say. */
	readonly sandbox?: RunnerSandbox;
	/**
	 * Claude Code on this machine, as `claude auth status` last said (`ClaudeCodeState`). Older runners don't say, and
	 * the Worker then tries the machine as before; the command checks the login again either way.
	 */
	readonly claudeCode?: ClaudeCodeState;
	/**
	 * For each relayed provider signed in with an account it can name (a ChatGPT login), an opaque tag of that account:
	 * a hash, never the account id or a token. Two machines with the same tag share the account, and so a provider's
	 * prompt cache and reasoning replay; the Worker prefers such a machine when a chat's relay has to change. Older
	 * runners don't say.
	 */
	readonly relayAccounts?: RelayAccounts;
	/**
	 * It serves binary and directory readers (`openBinaryReader`, `openDirReader`), runs a command given as an argv
	 * array, and says which stream each `output` frame's text came from and what output it left out (`window`). A runner
	 * too old to says nothing: the DO then reads files whole and lists directories in one call, as it did before.
	 */
	readonly readers?: boolean;
	/** Supports bidirectional `/runner/skills` sync and `skills-sync` frames (older runners only send legacy `SkillsFrame`). */
	readonly skillsSync?: boolean;
	/** Says which version of the standing instructions its file has (`InstructionsFrame.base`) and takes `instructions-set` frames. */
	readonly instructionsSync?: boolean;
	/** Keeps its workspace folder in step with the cloud workspace (`workspace-sync` frames; docs/workspace-sync.md). */
	readonly workspaceSync?: boolean;
	/** Set by cloud/entrypoint.sh when the live runner bundle could not be fetched/verified and the baked-in runner ran instead. */
	readonly bundleFallback?: string;
};

/** A hello's protocol number; 0 when it has none, or no whole number of 0 or more. */
export function protocolOf(hello: Pick<RunnerHello, "protocol"> | undefined): number {
	const protocol: unknown = hello?.protocol;
	return Number.isSafeInteger(protocol) && (protocol as number) > 0 ? (protocol as number) : 0;
}

/**
 * Whether Claude Code can run here on the user's Claude subscription: `ok` (signed in with claude.ai), `signed-out`,
 * `other` (signed in another way, an API key say, which claude_code refuses to bill) or `missing` (no `claude` on the
 * PATH commands get).
 */
export type ClaudeCodeState = "ok" | "signed-out" | "other" | "missing";
export const CLAUDE_CODE_STATES: readonly ClaudeCodeState[] = ["ok", "signed-out", "other", "missing"];

/** Account tags by provider id (`RunnerHello.relayAccounts`). */
export type RelayAccounts = Readonly<Record<string, string>>;

export type RunnerOs = "darwin" | "linux" | "wsl" | "other";
export const RUNNER_OSES: readonly RunnerOs[] = ["darwin", "linux", "wsl", "other"];
export type RunnerSandbox = "seatbelt" | "bwrap" | "container" | "none";
export const RUNNER_SANDBOXES: readonly RunnerSandbox[] = ["seatbelt", "bwrap", "container", "none"];

export type GitIdentity = { readonly name: string; readonly email: string };

/**
 * A relayed provider's sign-in in pi on the runner: `ok`, `signed-out` (no credential), or `failing` (it is there but
 * can't be used, e.g. an OAuth refresh refused), with a short reason that never holds a token.
 */
export type SignIn = { readonly state: "ok" | "signed-out" | "failing"; readonly reason?: string };
export type SignIns = Readonly<Record<string, SignIn>>;

/**
 * A sign-in as a runner reports it: also `unknown`, when its checks since it started couldn't tell (a timeout, the
 * network, pi's auth file locked). The server keeps the sign-in and models it last stored for that provider, so a
 * restart into a passing failure neither erases a failing login nor drops a working one.
 */
export type SignInReport = SignIn | { readonly state: "unknown" };
export type SignInReports = Readonly<Record<string, SignInReport>>;

/**
 * A sign-in's reason with anything that could be a secret cut out, whatever its length: what follows "Bearer", the
 * value of any key that names a token, secret, password, or code, and long runs of token characters. The runner builds
 * reasons from fixed words already; the server runs this again on what a runner sends.
 */
export function scrubSecrets(text: string): string {
	return text
		.replace(/\bbearer\s+\S+/gi, "Bearer …")
		.replace(/([\w-]*(?:token|secret|password|passwd|api[_-]?key|code|jwt)[\w-]*["']?\s*[:=]\s*)("[^"]*"?|'[^']*'?|[^\s,;})]+)/gi, "$1…")
		.replace(/[A-Za-z0-9._~+/=-]{24,}/g, "…");
}

/**
 * The relay's re-check (pi's auth file changed, or a timer) found other models or sign-ins than the runner last sent:
 * both, whole, replacing the hello's. A server too old to know it ignores it.
 */
export type RelayFrame = {
	readonly type: "relay";
	readonly models: readonly string[];
	readonly signIns: SignInReports;
	/** The accounts and Claude Code's state as the hello has them, from a runner new enough to say; whole, like the rest. */
	readonly relayAccounts?: RelayAccounts;
	readonly claudeCode?: ClaudeCodeState;
};

/** Credentials for the notes repo (an Artifacts repo), kept in memory only. `sync` asks for a sync now. */
export type NotesFrame = {
	readonly type: "notes";
	readonly remote: string;
	readonly token: string;
	/** ISO time the token stops working. */
	readonly expiresAt: string;
	readonly author: GitIdentity;
	readonly sync: boolean;
	/** Sync now, then answer with a `notes-flushed` of this id saying whether every local note is pushed. */
	readonly flush?: number;
	/**
	 * With `flush`, the last before the cloud machine is stopped: if it fails, copy what the repo does not have into this
	 * folder (absolute, in ~/cloud, which is saved when the machine stops; the workspace is not), and answer with `kept`.
	 */
	readonly keep?: string;
	/**
	 * With `flush`, files (relative to the workspace) that must be in the pushed repo as they are on this machine, such as
	 * a hand-off's: the answer's `expected` names those that aren't (an ignore rule, a skip of the sync's, a change since).
	 */
	readonly expect?: readonly string[];
};

/**
 * The last flush before a stop when the agent could not get fresh credentials (an Artifacts outage, say): sync with
 * what the runner holds and keep, as a `notes` frame's `flush` and `keep` would. It carries no `id`: a runner too old
 * to know it takes it for a call, and its "unknown method" answer then matches no call of the agent's.
 */
export type NotesKeepFrame = { readonly type: "notes-keep"; readonly flush: number; readonly keep: string };

/** Where a stop keeps workspace changes it could not push, relative to the home folder: a folder per stop, by time. */
export const RECOVERED_NOTES = "cloud/recovered-notes";

export type NotesRequest = { readonly type: "notes-request" };

/**
 * The headless browser a Mac runner's install can download for the screenshot tool (`runner/install.sh --browser`),
 * relative to the home folder; `current` in it links to the version in use. Commands may read it while screenshots are
 * on, and never write it (runner/access.ts).
 */
export const RUNNER_BROWSER_DIR = ".local/share/pi-term/browser";

/** The workspace: the folder synced with every machine, relative to the home folder. */
export const WORKSPACE_FOLDER = "workspace";

/** The folder a runner syncs: what it reported, or the default for a runner too old to say. */
export function workspacePath(hello: Pick<RunnerHello, "home" | "workspace">): string {
	return hello.workspace || `${hello.home}/${WORKSPACE_FOLDER}`;
}

/** A path as the agent should read it: under the home folder as `~/...`. */
export function shownPath(path: string, home: string): string {
	return home && path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path;
}

/** Where the user's standing instructions live, relative to the workspace folder (so they are synced to every machine). */
export const INSTRUCTIONS_FILE = "pi-term/USER.md";

/** Instructions beyond this many characters are cut: they go into every request. */
export const MAX_INSTRUCTIONS_CHARS = 16_000;

/**
 * The user's standing instructions (INSTRUCTIONS_FILE), sent after the hello and whenever the file changes. The
 * server's copy is the one of record (src/instructions.ts), and a machine says which version of it its file was last
 * the same as (`base`, an `instructionsHash`; "" for none yet), so the server can tell a file edited by hand, which it
 * takes, from one that is only behind, which it sends its own to, from one edited while the server's changed too,
 * which it leaves alone. `missing`: there is no file, so the server sends its copy. `cut`: the file is longer than
 * MAX_INSTRUCTIONS_CHARS and `text` isn't all of it, so it is never sent on to another machine.
 *
 * A runner from before this says no `base`: `mtime`, the file's modification time, then decides as it did (of two
 * machines' copies, the newer one wins).
 */
export type InstructionsFrame = { readonly type: "instructions"; readonly text: string; readonly mtime: number; readonly base?: string; readonly missing?: boolean; readonly cut?: boolean };

/**
 * The server's copy of the standing instructions, for a machine to write to its file, unless that file was edited
 * since the version the machine last had: then it keeps its own and reports it.
 */
export type InstructionsSetFrame = { readonly type: "instructions-set"; readonly text: string; readonly hash: string };

/** A short name for a text, the same on the server and on a machine: which version of the instructions one has. */
export function instructionsHash(text: string): string {
	// Two 32-bit FNV-1a sums from different starts: told apart, not kept secret.
	let a = 0x811c9dc5;
	let b = 0x01000193;
	for (let at = 0; at < text.length; at++) {
		const code = text.charCodeAt(at);
		a = Math.imul(a ^ code, 0x01000193) >>> 0;
		b = Math.imul(b ^ code, 0x85ebca6b) >>> 0;
	}
	return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
}

/** Where the user's skills live, relative to the workspace folder: one folder per skill, each with a SKILL.md. */
export const SKILLS_DIR = "pi-term/skills";
export const MAX_SKILLS = 50;
export const MAX_SKILL_DESCRIPTION = 300;
/** Shared limits and validation rules used by both the Worker (`SkillsStore`) and the runner (`SkillsSync`). */
export const SKILL_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export const SKILL_MAX_BODY_BYTES = 64 * 1024;
export const SKILL_MAX_FILE_BYTES = 512 * 1024;
export const SKILL_MAX_TOTAL_BYTES = 2 * 1024 * 1024;
export const SKILL_MAX_FILES = 50;
export const SKILL_MAX_PATH_SEGMENTS = 6;

/**
 * Validate a supporting file path relative to a skill folder. Shared between Worker and runner so both accept and
 * reject the exact same paths (e.g. `notes..md` is valid; `..` segment, dotfiles, `.git`, `node_modules`, `SKILL.md` are not).
 */
export function validateSkillFilePath(raw: unknown): { ok: true; path: string } | { ok: false; error: string } {
	if (typeof raw !== "string") return { ok: false, error: "file path must be text" };
	const normalized = raw.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
	if (!normalized || normalized.length > 200) return { ok: false, error: "file path must be 1-200 characters" };
	if (/[\u0000-\u001f\u007f]/.test(normalized)) return { ok: false, error: "file path contains invalid characters" };
	const parts = normalized.split("/");
	if (parts.length > SKILL_MAX_PATH_SEGMENTS) return { ok: false, error: "file path is nested too deeply" };
	for (const part of parts) {
		if (!part || part === "." || part === ".." || part.startsWith(".")) return { ok: false, error: `invalid file path segment "${part}"` };
		if (part === ".git" || part === "node_modules") return { ok: false, error: `reserved directory "${part}" is not allowed` };
	}
	if (normalized.toLowerCase() === "skill.md") return { ok: false, error: "SKILL.md is the skill body, not a supporting file" };
	return { ok: true, path: parts.join("/") };
}

const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const utf8Encoder = new TextEncoder();

/**
 * Returns decoded UTF-8 text ONLY if `bytes` has no NUL/control bytes, no UTF-8 BOM, and round-trips byte-for-byte
 * through UTF-8 decoding and re-encoding. Otherwise returns `undefined` (caller must treat as binary/base64 so
 * hashes and bytes round-trip losslessly across Worker and runner).
 */
export function decodeExactUtf8(bytes: Uint8Array): string | undefined {
	if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return undefined;
	for (let i = 0; i < bytes.byteLength; i++) {
		const byte = bytes[i]!;
		if (byte === 0 || byte < 0x09 || (byte > 0x0d && byte < 0x20 && byte !== 0x1b)) return undefined;
	}
	let text: string;
	try {
		text = strictUtf8Decoder.decode(bytes);
	} catch {
		return undefined;
	}
	const reencoded = utf8Encoder.encode(text);
	if (reencoded.byteLength !== bytes.byteLength) return undefined;
	for (let i = 0; i < bytes.byteLength; i++) {
		if (reencoded[i] !== bytes[i]) return undefined;
	}
	return text;
}

/** One skill as listed in the prompt; the agent reads `file` (relative to the workspace folder) when it needs the rest. */
export type SkillSummary = {
	readonly name: string;
	readonly description: string;
	readonly file: string;
	/** Optional sync metadata sent by upgraded runners. */
	readonly slug?: string;
	readonly contentHash?: string;
	readonly mtime?: number;
	readonly fileCount?: number;
};

/** The skills found on a machine, sent after the hello and whenever the skills folder changes. */
export type SkillsFrame = { readonly type: "skills"; readonly skills: readonly SkillSummary[] };

/** Nudge from the AgentDO telling connected personal runners to sync `~/workspace/pi-term/skills` with `/runner/skills`. */
export type SkillsSyncFrame = { readonly type: "skills-sync" };

/** The answer to a `notes` frame's `flush`: ok when nothing written on this machine is missing from the notes repo. */
export type NotesFlushed = {
	readonly type: "notes-flushed";
	readonly id: number;
	readonly ok: boolean;
	readonly error?: string;
	/** The `keep` folder, once what the repo lacks is copied there; absent when nothing differed, or the copy failed (`keepError`). */
	readonly kept?: string;
	/** With `kept`: the files copied there, and how many that differ were not (KEPT.txt says why). */
	readonly keptFiles?: number;
	readonly notKept?: number;
	/** The keep found nothing here that the repo lacks: nothing is lost with the machine. */
	readonly nothingToKeep?: boolean;
	readonly keepError?: string;
	/** With the frame's `expect`, once checked against the pushed repo: those of them it doesn't hold as they are here. */
	readonly expected?: { readonly missing: readonly string[] };
};

export type NotesReport = {
	readonly type: "notes-report";
	readonly ok: boolean;
	/** Whether this sync pushed new commits (other machines should pull). */
	readonly pushed: boolean;
	/** Notes left with conflict markers by a merge. */
	readonly conflicts: readonly string[];
	/** Conflicted prompt files whose other side was kept, with where this machine's side went; these have no markers. */
	readonly copies?: readonly { readonly path: string; readonly copy: string }[];
	/** Files left out of the repo, with why: package caches, files too large, videos not yet stored in R2. */
	readonly skipped?: readonly string[];
	readonly error?: string;
};

export type CallFrame = {
	readonly type: "call";
	readonly id: number;
	readonly method: CallMethod;
	/** The calling environment's cwd, which relative paths resolve against. */
	readonly cwd: string;
	/** Encoded arguments without the trailing Context. `exec` options carry `streamOutput` instead of `onOutput`. */
	readonly args: unknown[];
};

export type ModelFrame = {
	readonly type: "model";
	readonly id: number;
	/** The provider and model on the runner, e.g. `openai-codex` / `gpt-6-sol`. */
	readonly provider: string;
	readonly modelId: string;
	/** The normalized transcript (`TranscriptContext.messages`). */
	readonly messages: unknown[];
	/** JSON-safe `SimpleStreamOptions` (no signal or callbacks). */
	readonly options: Record<string, unknown>;
};

export type CancelFrame = { readonly type: "cancel"; readonly id: number };

/**
 * Are you there? Answered with an empty result at once, ahead of any notes sync a call would wait for (up to 30 s), so
 * a silent runner can be told from a busy one in seconds.
 */
export type CheckFrame = { readonly type: "check"; readonly id: number };

export type WireError = {
	readonly kind: "file" | "exec";
	readonly code: string;
	readonly message: string;
	readonly path?: string;
	readonly spillPath?: string;
};

export type ResultFrame =
	| { readonly type: "result"; readonly id: number; readonly ok: true; readonly value: unknown }
	| { readonly type: "result"; readonly id: number; readonly ok: false; readonly error: WireError }
	/** The method threw instead of returning a Result. */
	| { readonly type: "result"; readonly id: number; readonly thrown: string };

/**
 * Streamed shell output. `stream`: the stream of the text's last chunk (absent from an older runner: `stdout`).
 * `skipped`: output the runner's environment left out just before this text, outside the caller's `window`.
 */
export type OutputFrame = {
	readonly type: "output";
	readonly id: number;
	readonly text: string;
	readonly stream?: "stdout" | "stderr";
	readonly skipped?: { readonly bytes: number; readonly newlines: number; readonly endsWithNewline: boolean };
};

/**
 * One AssistantMessageEvent. Deltas travel without their `partial` (which would make a stream quadratic in size);
 * the receiver rebuilds it. `start`, block ends, `done`, and `error` carry their full payloads.
 */
export type ModelEventFrame = { readonly type: "model-event"; readonly id: number; readonly event: Record<string, unknown> };

/** Drop the model providers' per-session caches: after a forget, they may hold forgotten prompts. */
export type ResetSessionsFrame = { readonly type: "reset-sessions" };

/**
 * User-initiated folder grant update from the web app (authenticated via Cloudflare Access, never callable by the
 * model). The runner validates against its own local protections (protected paths, runner checkout) and replies with a
 * `ResultFrame` carrying `{ added?, updated?, removed?, warnings, access }`.
 */
export type AccessGrantFrame = {
	readonly type: "access-grant";
	readonly id: number;
	readonly action: "add" | "remove";
	readonly path: string;
	readonly access?: "read" | "read-write";
	readonly note?: string;
};

/**
 * The workspace sync (docs/workspace-sync.md): a machine's workspace folder and the cloud workspace's, file by file.
 * The machine asks and the server answers, so the machine sets the pace and the server keeps nothing between frames
 * but each machine's last synced version of each path. Paths are relative to the folder, with `/`; a hash is the
 * SHA-256 of a file's bytes.
 *
 * Every frame of a machine's names its `state` (an id kept with its `base` values: another id means they were lost, or
 * are another folder's) and, but for the probe, the server's `epoch` as it last heard it. The epoch changes when the
 * cloud workspace is restored from a backup: what either side then remembers of the other counts for nothing, and the
 * server answers `restart` until the machine has asked anew.
 *
 * One pass: a `probe` first, which sends no list and is answered with the `epoch` and the `stamp`, which changes
 * whenever a file of the cloud workspace does. Then the machine's list in frames of paths in byte order, each covering
 * the paths past `after` up to `upto` (none: to the end), with `base`, the version of each file the machine last had
 * in common with the server.
 */
export type WorkspaceSyncFrame = { readonly type: "workspace-sync"; readonly pass: string; readonly seq: number; readonly state: string; readonly epoch?: string; readonly after: string; readonly upto?: string; readonly files: readonly { readonly path: string; readonly hash: string; readonly base?: string }[]; readonly probe?: boolean };
/**
 * The answer: `same`, files alike on both sides; `want`, files the machine is to send (`workspace-put`); `have`, files
 * the server has another version of, or the machine didn't list; `twins`, some of the paths left out because two names
 * differ only in case or in the form of an accent. `off`: this machine does not sync, and why.
 */
export type WorkspaceSyncReply = { readonly type: "workspace-sync-reply"; readonly pass: string; readonly seq: number; readonly off?: string; readonly restart?: boolean; readonly epoch?: string; readonly stamp?: string; readonly same?: readonly string[]; readonly want?: readonly string[]; readonly have?: readonly { readonly path: string; readonly hash: string }[]; readonly twins?: readonly string[] };
/**
 * One file of the machine's, whole, in base64. `base`: the version it was edited from; only that one is replaced.
 * `avoid`: the numbers of the conflict copies' names (`conflictCopy`) the machine has another file at, which a copy of
 * this one must not take.
 */
export type WorkspacePutFrame = { readonly type: "workspace-put"; readonly pass: string; readonly state: string; readonly epoch?: string; readonly path: string; readonly hash: string; readonly base?: string; readonly avoid?: readonly number[]; readonly data: string };
/**
 * What became of it: `taken`; `same`, the server had it; `conflict`, both changed, so the server's file stays (`hash`)
 * and the machine's is kept beside it as `copy`; `refused`, with why, and nothing changed.
 */
export type WorkspacePutReply = { readonly type: "workspace-put-reply"; readonly pass: string; readonly path: string; readonly result: "taken" | "same" | "conflict" | "refused"; readonly restart?: boolean; readonly hash?: string; readonly copy?: string; readonly why?: string };
export type WorkspaceGetFrame = { readonly type: "workspace-get"; readonly pass: string; readonly state: string; readonly epoch?: string; readonly path: string };
/** One file of the server's, whole, in base64; or why not. */
export type WorkspaceFileFrame = { readonly type: "workspace-file"; readonly pass: string; readonly path: string; readonly restart?: boolean; readonly hash?: string; readonly data?: string; readonly why?: string };
export type WorkspaceSyncAsk = WorkspaceSyncFrame | WorkspacePutFrame | WorkspaceGetFrame;
export type WorkspaceSyncAnswer = WorkspaceSyncReply | WorkspacePutReply | WorkspaceFileFrame;

// ---- What the workspace sync takes: the same on the server (src/workspace/sync.ts) and on a machine
// (runner/workspace-sync.ts), which both check every path the other names. Here, since this file is what the two share.

/** A file longer than this syncs neither way yet. */
export const SYNC_FILE_BYTES = 1024 * 1024;
/** A machine lists at most this many files a pass; past it, the rest of the folder waits (and is said to). */
export const SYNC_MAX_FILES = 5_000;
/** Files in one frame of a machine's list. */
export const SYNC_CHUNK = 1_000;
/** What one pass moves at most, each way: the rest goes with the next, soon after. */
export const SYNC_PASS_FILES = 200;
export const SYNC_PASS_BYTES = 20 * 1024 * 1024;
/** Conflict copies of one file from one machine; with all the names taken, its upload is refused and the file stays as it is. */
export const SYNC_COPIES = 20;

/**
 * The only files that sync: notes and what is attached to them, by the ending of their name. A list of what may pass,
 * not of what may not: a file of any other name is one a program might act on where it finds it (a git repository's
 * `HEAD` and `config`, a script, a settings file), and no list of those is ever complete.
 */
export const SYNC_EXTENSIONS: ReadonlySet<string> = new Set(["md", "markdown", "txt", "org", "csv", "tsv", "pdf", "png", "jpg", "jpeg", "gif", "webp", "svg", "heic", "mp3", "m4a", "wav"]);
/** Folders of generated files, and git's own: nothing under one syncs (the machines' notes sync skips the same). */
export const SYNC_SKIPPED_DIRS: ReadonlySet<string> = new Set(["node_modules", ".npm", ".npmcache", ".wrangler", ".venv", "__pycache__", ".next", ".turbo", ".git"]);
/** Videos go to R2 by the machines' own sync (runner/media.ts). */
const VIDEO = /\.(mp4|m4v|mov|webm|mkv|avi|wmv|flv|mpg|mpeg|3gp|ogv|mts|m2ts)$/;
/**
 * PiTerm's own folder in the workspace: the standing instructions, the skills and the hand-off files each have a sync
 * or a copy of their own (src/instructions.ts, runner/skills-sync.ts, src/cloud/handoff.ts). Nothing in it syncs here.
 */
const OWN_FOLDER = "pi-term";
/**
 * Markdown that a coding agent reads as its instructions wherever it is started (Claude Code, Codex, Gemini), at any
 * depth, with whatever is put before the `.md` (`CLAUDE.local.md`, `AGENTS.override.md`): the cloud must not be able to
 * place one on a machine. (`.cursorrules` and the like are dot names.) And `CMakeLists.txt`, which a build runs.
 */
const AGENT_FILES = /^(claude|agents|gemini|skill)(\..*)?\.md$|^cmakelists\.txt$/;
/** The file at the root of a machine's folder that ties the sync's state to that folder's contents (runner/workspace-sync.ts). A dot name: never synced. */
export const SYNC_MARKER = ".pi-term-sync";
/** The longest name and path that sync, in UTF-8 bytes: under what a disk takes (255 a name), with room for a `.part` ending. */
export const SYNC_NAME_BYTES = 200;
export const SYNC_PATH_BYTES = 900;
const utf8 = new TextEncoder();
const bytesIn = (text: string) => utf8.encode(text).byteLength;
/** A file this sync is still writing (`name.<16 hex>.part`). */
export const PART = /\.[0-9a-f]{16}\.part$/;
/** What an editor or a system leaves about: `name~`, `name.swp`, `#name#`, `Thumbs.db`. */
const PASSING = /~$|\.sw[nop]$|^#.*#$|^thumbs\.db$|^desktop\.ini$/;
/** A short name a Windows disk gives a long one (`VSCODE~1`, `GIT~1`): it names another file there. */
const SHORT_NAME = /^[^.]{1,8}~\d+(\.[^.]{0,3})?$/;
/** Characters a Mac's disk leaves out when it compares names: with one, `.g\u200cit` is `.git` there. */
const IGNORED_ON_DISK = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/;
const HASH = /^[0-9a-f]{64}$/;

export const isHash = (value: unknown): value is string => typeof value === "string" && HASH.test(value);

/**
 * A name or path as a disk that ignores case and the form of a letter compares it (a Mac's): compatibility forms
 * composed, then upper case, then lower, which is how `ſ` becomes `s`, `ß` `ss` and `ς` `σ`. Every rule and every
 * comparison of two names is made on this form, on both sides, whatever disk the machine has.
 */
export const folded = (name: string): string => name.normalize("NFKC").toUpperCase().toLowerCase();

/** Whether a path and each name in it are short enough to sync: as they are spelled, and as they are compared. */
const fits = (path: string): boolean => [path, folded(path)].every((form) => bytesIn(form) <= SYNC_PATH_BYTES && form.split("/").every((part) => bytesIn(part) <= SYNC_NAME_BYTES));

const asciiLetters = (text: string) => text.replace(/[^a-z]/g, "");

/**
 * Whether a path relative to the workspace folder may sync: plain parts joined by `/`, never leading out of the folder,
 * ending in one of SYNC_EXTENSIONS, and none of the names left out. Each side asks this of every path the other sends
 * before it reads or writes.
 *
 * No part may begin with a dot: dotfiles hold secrets and settings (`.env`), and a program acts on some where it finds
 * them (`.git`, `.envrc`, `.vscode/tasks.json`), so none leaves a machine and the cloud can place none on one.
 */
export function syncable(path: unknown): path is string {
	if (typeof path !== "string" || path === "" || path.length > SYNC_PATH_BYTES || /[\u0000-\u001f\u007f\\]/.test(path) || IGNORED_ON_DISK.test(path)) return false;
	const whole = folded(path);
	// A name a disk can't hold makes every call that names it fail: as it is spelled, and as it is compared.
	if (!fits(path)) return false;
	// A name that folds to other ASCII letters than it shows (`uſer.md`, a full-width `ｇｉｔ`) is a look-alike of
	// some plain name: refused, not taken for that name.
	if (asciiLetters(whole) !== asciiLetters(path.normalize("NFC").toLowerCase())) return false;
	const parts = whole.split("/");
	// A dot or a space at a name's end is dropped by some disks.
	if (parts.some((part) => part === "" || part.startsWith(".") || part.endsWith(".") || part.endsWith(" ") || SHORT_NAME.test(part) || SYNC_SKIPPED_DIRS.has(part))) return false;
	if (parts[0] === OWN_FOLDER) return false;
	const name = parts.at(-1)!;
	const dot = name.lastIndexOf(".");
	if (dot <= 0 || !SYNC_EXTENSIONS.has(name.slice(dot + 1))) return false;
	return !AGENT_FILES.test(name) && !VIDEO.test(name) && !PART.test(name) && !PASSING.test(name);
}

/** A folder whose path may hold files that sync: `syncable`, but for the ending a file needs. */
export const syncableFolder = (path: string): boolean => syncable(`${path}/x.md`);

/** Whether these names (of one folder's entries) are a bare git repository's: git needs no `.git` to act on such a folder. */
export function looksBare(names: Iterable<string>): boolean {
	const has = new Set([...names].map(folded));
	return has.has("head") && has.has("objects") && has.has("refs");
}

/** Whether `path` is `folder` or in it. */
export const under = (path: string, folder: string): boolean => path === folder || path.startsWith(`${folder}/`);

const syncEncoder = new TextEncoder();
/** Paths in the order of their UTF-8 bytes, which is SQLite's: both sides cut a list into the same ranges by it. */
export function byBytes(a: string, b: string): number {
	const [x, y] = [syncEncoder.encode(a), syncEncoder.encode(b)];
	for (let at = 0; at < x.length && at < y.length; at++) if (x[at] !== y[at]) return x[at]! - y[at]!;
	return x.length - y.length;
}

/** SHA-256 of a file's bytes, in hex: which version of a file one has. */
export async function contentHash(bytes: Uint8Array): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Where a machine's version of a file both sides changed is kept: `notes/plan (conflict from mac).md`, then `… mac 2).md`. */
export function conflictCopy(path: string, machine: string, n = 1): string {
	const slash = path.lastIndexOf("/");
	const name = path.slice(slash + 1);
	const dot = name.lastIndexOf(".");
	const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
	const who = machine.replace(/[^\w.-]+/g, " ").trim().slice(0, 40) || "machine";
	const copy = (kept: string) => `${path.slice(0, slash + 1)}${kept} (conflict from ${who}${n > 1 ? ` ${n}` : ""})${ext}`;
	// A long name is cut to leave room for what is added: the copy's must sync as the file's did.
	const letters = [...stem];
	while (letters.length > 1 && !fits(copy(letters.join("")))) letters.pop();
	return copy(letters.join("").trimEnd() || letters.join(""));
}

/** The bytes, or none when the text is not base64. */
export function bytesOfBase64(text: string): Uint8Array | undefined {
	try {
		return fromBase64(text);
	} catch {
		return undefined;
	}
}

export type ToRunner = CallFrame | ModelFrame | CancelFrame | CheckFrame | NotesFrame | NotesKeepFrame | ResetSessionsFrame | AccessGrantFrame | SkillsSyncFrame | InstructionsSetFrame | WorkspaceSyncAnswer;

/** In what a runner says of a call it refuses because pt is about to restart it: it passes in a minute. */
export const RESTARTING = "restarting for an update";

export type FromRunner = RunnerHello | ResultFrame | OutputFrame | ModelEventFrame | NotesRequest | NotesReport | NotesFlushed | InstructionsFrame | SkillsFrame | RelayFrame | WorkspaceSyncAsk;

/** A reader handle crosses the wire as `{ $reader: n }`; the runner keeps the real reader. */
export type ReaderHandle = { readonly $reader: number };

const BYTES = "$bytes";

export function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(binary);
}

function fromBase64(text: string): Uint8Array {
	const binary = atob(text);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

/** JSON-safe copy of `value`: byte arrays become `{ $bytes: base64 }`, `undefined` object fields are dropped. */
export function encode(value: unknown): unknown {
	if (value instanceof Uint8Array) return { [BYTES]: toBase64(value) };
	if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : encode(item)));
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value)) if (item !== undefined) out[key] = encode(item);
		return out;
	}
	return value;
}

export function decode(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(decode);
	if (value !== null && typeof value === "object") {
		const record = value as Record<string, unknown>;
		const keys = Object.keys(record);
		if (keys.length === 1 && keys[0] === BYTES && typeof record[BYTES] === "string") return fromBase64(record[BYTES]);
		const out: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(record)) out[key] = decode(item);
		return out;
	}
	return value;
}

export function parseFrame<T>(data: string | ArrayBuffer): T | undefined {
	try {
		const parsed = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));
		return parsed !== null && typeof parsed === "object" && typeof parsed.type === "string" ? (parsed as T) : undefined;
	} catch {
		return undefined;
	}
}
