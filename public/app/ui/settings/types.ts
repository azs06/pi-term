import type { CloudTimingView } from "./cloudTiming.ts";
import { queryOptions } from "@tanstack/react-query";
import { dollars } from "../../state.js";
import { api, qk } from "../../store/queries.ts";

export type ConnectorTool = { name: string; description?: string; readOnly?: boolean; ask: boolean; chosen?: boolean; /** An API's tool that changes things: it asks every time. */ alwaysAsks?: boolean };

export type Connector = {
	name: string;
	url: string;
	/** A plain web API rather than an MCP server. */
	api?: { header?: string; docs?: string };
	source: "settings" | "config";
	hasToken: boolean;
	credential?: string | null;
	signInNeeded?: boolean;
	signedOut?: boolean;
	tools: ConnectorTool[] | null;
};

/** GET /connectors/<name>/agents: who a removal changes, whose words name it, and (with `?with=`) what a replacement changes. */
export type ConnectorDependents = {
	agents: { id: string; name: string; paused: boolean; uses: boolean; mentions: string[] }[];
	references: { id: string; name: string; in: string[] }[];
	access?: { unknown?: boolean; lost: { name: string }[]; gained: { name: string; ask: boolean }[]; approval: { name: string; askBefore: boolean; askAfter: boolean }[] };
};

export type ConnectorsAnswer = { enabled: boolean; canStoreTokens: boolean; servers: Connector[] };

/** A line over the connectors' list: a sign-in's return (`ok` when it went well), a failure, or why they are off. */
export type ConnectorNote = { text: string; ok?: boolean };

export type ToolSetting = "auto" | "ask" | "off";

export type PluginField = {
	key: string;
	type: "boolean" | "enum" | "secret" | "number" | "list" | "string" | string;
	label: string;
	help?: string;
	options?: string[];
	/** A secret: whether it is set; one the sign-in uses; one set as a Worker secret. */
	set?: boolean;
	signIn?: boolean;
	fromEnv?: boolean;
	value?: unknown;
	chosen?: boolean;
	/** A question asked once of the account signed in ("{handle}" in it), and whether it was answered for this one. */
	ask?: string;
	answered?: boolean;
};

export type PluginTool = { name: string; description?: string; effect: "read" | "write"; setting: ToolSetting; choices: ToolSetting[]; offered: boolean };

export type Plugin = {
	id: string;
	label: string;
	summary: string;
	tagline: string | null;
	auth: "none" | "oauth2" | "api-key" | string;
	supported: boolean;
	added: boolean;
	ready?: boolean;
	usedBy: { use: string; agent: { name: string } | null } | null;
	connected: boolean;
	signInNeeded: boolean;
	account: { id?: string; handle?: string } | null;
	writes: boolean;
	problem: { reason?: string; sunset?: string } | null;
	writesNeedSignIn: boolean;
	/** What this sign-in can't do yet ("read your bookmarks"): another sign-in adds it. */
	signInAgainFor?: string[];
	missing: string[];
	setup: {
		callback?: string;
		website?: string;
		keys?: string | null;
		console?: string;
		create?: string;
		signIn?: string;
		spendLimit?: string;
	} | null;
	spend?: { today?: number; limit?: number | null };
	settings: PluginField[];
	tools: PluginTool[];
};

export type PluginsAnswer = { approvals: boolean; canStoreSecrets: boolean; publicUrl: string | null; plugins: Plugin[] };

export type IntegrationNotice = { plugin: string | undefined; kind: "signed-in" | "cancelled" | "invalid-client" | "fault"; text: string };

export type Grant = { kind: string; label?: string; at: number | string };
export type BranchRules = { defaults: string[]; repos: { repo: string; protect: string[] }[] };
export type GitPolicy = { autoGithubPush: boolean; protectDefaultBranch: boolean; allowTags: boolean; allowDeletes: boolean };
export type CiRepository = { repo: string; workflows?: unknown[]; trees?: unknown[]; at: number };

// Each is asked while Settings is open, and again on each opening (staleTime 0).
/** One commit on main and its Workers Build (src/deploy/status.ts DeployBuild). */
export type DeployBuild = {
	sha: string;
	title: string;
	pr?: number;
	committedAt: number;
	state: "queued" | "in_progress" | "success" | "failed" | "cancelled" | "none";
	finishedAt?: number;
	versionId?: string;
	url?: string;
};

export type SkillFileMetaItem = {
	path: string;
	size: number;
	sha256: string;
	contentType: string;
	binary: boolean;
};

export type SkillFilePayloadItem = SkillFileMetaItem & {
	content: string;
	encoding: "utf8" | "base64";
};

export type SkillSummaryItem = {
	slug: string;
	name: string;
	description: string;
	files: SkillFileMetaItem[];
	shared: boolean;
	source: "app" | "workspace" | "github" | "zip" | "agent";
	sourceUrl?: string;
	contentHash: string;
	updatedAt: number;
	updatedBy: "user" | "workspace" | "agent" | "import";
	assignedAgents?: { id: string; name: string }[];
};

export type SkillDetailItem = Omit<SkillSummaryItem, "files"> & {
	body: string;
	files: SkillFilePayloadItem[];
};

export type SkillsAnswer = {
	skills: SkillSummaryItem[];
	workspace: string;
	connectedRunners: number;
};

export type SkillImportPreviewItem = {
	rootPath: string;
	slug: string;
	name: string;
	description: string;
	body: string;
	contentHash: string;
	fileSummaries: { path: string; size: number; binary: boolean; isScript: boolean; preview?: string; truncated?: boolean }[];
	hasScripts: boolean;
	sourceUrl?: string;
	skippedFiles?: string[];
	exists: boolean;
};

export type SkillImportPreviewAnswer = {
	source: "github" | "zip";
	url?: string;
	commitSha?: string;
	skills: SkillImportPreviewItem[];
};

export const skillsQuery = (enabled: boolean) =>
	queryOptions({
		queryKey: qk.skills,
		queryFn: () => api<SkillsAnswer>("/skills"),
		enabled,
	});

/** GET /deploys: not set up, or the status (src/deploy/status.ts DeployStatus), or why it couldn't be read. */
export type DeploysAnswer =
	| { configured: false }
	| { configured: true; error?: string; repo?: string; running?: { id: string }; live?: DeployBuild; guessed?: boolean; builds?: DeployBuild[]; checkedAt?: number };

/** How long after a build succeeds the status keeps being asked while the Worker doesn't run it yet. */
const GOING_LIVE_MS = 10 * 60_000;

/**
 * Whether the deploys are still moving: a build queued or running, or one that succeeded in the last 10 minutes while
 * the Worker still runs an older one (it picks the new version up a little after its build's check completes).
 */
export function deploysSettling(answer: DeploysAnswer | undefined, now = Date.now()): boolean {
	if (answer?.configured !== true || !answer.builds) return false;
	if (answer.builds.some((build) => build.state === "queued" || build.state === "in_progress")) return true;
	const live = answer.guessed ? -1 : answer.builds.findIndex((build) => build.sha === answer.live?.sha);
	return live > 0 && answer.builds.slice(0, live).some((build) => build.state === "success" && now - (build.finishedAt ?? 0) < GOING_LIVE_MS);
}

// Asked again every 15s while they settle (deploysSettling), wherever they show (Settings, a project's page).
export const deploysQuery = (open: boolean) =>
	queryOptions({ queryKey: qk.deploys, queryFn: () => api<DeploysAnswer>("/deploys"), enabled: open, refetchInterval: (query) => (deploysSettling(query.state.data) ? 15_000 : false) });
/** Events that wake agents (src/agents/events.ts). */
export type EventSourceView = { id: string; name: string; createdAt: number; lastAt?: number; builtIn?: boolean };
export type EventDelivery = { agentId: string; agentName: string; status: string; reason?: string; tries: number; updatedAt: number };
export type EventRecord = { key: string; source: string; sourceName: string; id: string; type: string; subject?: string; text: string; url?: string; at: number; expiresAt: number; deliveries: EventDelivery[] };
export type EventsAnswer = { sources: EventSourceView[]; events: EventRecord[]; path: string; added?: Omit<AddedWebhook, "path"> };
/** A webhook as it is made, or given another URL: what its URL ends in, and as it is made the secret for one that signs. `path`: what its URL starts with. */
export type AddedWebhook = { id: string; name: string; secret?: string; urlKey: string; path: string };
export type AgentTrigger = { source: string; type: string; note: string };
/** `types`: what each source has sent lately, by its id. `events`: the last ones that were for this agent. */
export type TriggersAnswer = { triggers: AgentTrigger[]; sources: EventSourceView[]; types?: Record<string, string[]>; events?: EventRecord[] };
export const eventsQuery = (open: boolean) => queryOptions({ queryKey: qk.events, queryFn: () => api<EventsAnswer>("/events"), enabled: open });
export const connectorsQuery = (open: boolean) => queryOptions({ queryKey: qk.connectors, queryFn: () => api<ConnectorsAnswer>("/connectors"), enabled: open });
export const pluginsQuery = (open: boolean) => queryOptions({ queryKey: qk.plugins, queryFn: () => api<PluginsAnswer>("/plugins"), enabled: open });
// A failure lists none: the card says what pushes do.
export const grantsQuery = (open: boolean) =>
	queryOptions({ queryKey: qk.approvalGrants, queryFn: () => api<{ grants?: Grant[] }>("/approval-grants").catch(() => ({}) as { grants?: Grant[] }), enabled: open });
export const branchRulesQuery = (open: boolean) => queryOptions({ queryKey: qk.branchRules, queryFn: () => api<BranchRules>("/branch-rules"), enabled: open });
/**
 * GET /cloud-usage: no cloud machine, or this month's awake time and estimated cost (src/cloud/awake.ts CloudUsage), and
 * how long its last starts took, newest first (none from a server before they were kept).
 */
export type CloudUsageAnswer =
	| { configured: false }
	| { configured: true; month: string; timeZone: string; since: number; partial: boolean; awake: boolean; awakeMs: number; floorUsd: number; atMostUsd: number; timings?: CloudTimingView[] };

// Asked again each minute while the machine is awake, as its time runs on.
export const cloudUsageQuery = (open: boolean) =>
	queryOptions({ queryKey: qk.cloudUsage, queryFn: () => api<CloudUsageAnswer>("/cloud-usage"), enabled: open, refetchInterval: (query) => (query.state.data?.configured && query.state.data.awake ? 60_000 : false) });

/** One place the cloud machine can run (src/cloud/sandbox.ts SandboxProviderView). `setup`: none for the built-in one. */
export type SandboxProvider = {
	id: string;
	label: string;
	about: string;
	size: string;
	lifetime: string;
	hourly: { floorUsd: number; atMostUsd: number };
	state: "ready" | "off" | "building" | "failed";
	reason?: string;
	/** Ready on the last copy of the machine while a newer one is made; `failed`: why it couldn't be. */
	update?: { failed?: string };
	setup?: {
		fields: { name: string; label: string; placeholder: string; hint?: string; value?: string }[];
		key: { label: string; placeholder: string; hint: string };
		steps: { text: string; command?: string }[];
	};
};

/** A size the chosen provider offers: "tiny", "standard" or "large". `mostUsd`: the most one start can cost before it is stopped. */
export type SandboxSize = { id: string; size: string; hourly: SandboxProvider["hourly"]; mostUsd: number };

/** GET /sandbox: no cloud machine, or where it starts (`chosen`) and is up now (`running`), and the providers there are. */
export type SandboxAnswer = { configured: false } | { configured: true; chosen: string; running: string | null; canStoreKeys: boolean; hasImage: boolean; providers: SandboxProvider[]; size: string; runningSize: string | null; sizes: SandboxSize[] };

/** "$0.04 to $0.18 an hour": a range only where CPU is billed by use. */
export function hourlyWords({ floorUsd, atMostUsd }: SandboxProvider["hourly"]): string {
	const [floor, atMost] = [dollars(floorUsd), dollars(atMostUsd)];
	return `${floor === atMost ? `about ${atMost}` : `${floor} to ${atMost}`} an hour`;
}

/** Compact hourly rate for cards: "$0.04–$0.18/hr" or "~$0.17/hr". */
export function hourlyRate({ floorUsd, atMostUsd }: SandboxProvider["hourly"]): string {
	const [floor, atMost] = [dollars(floorUsd), dollars(atMostUsd)];
	return `${floor === atMost ? `~${atMost}` : `${floor}\u2013${atMost}`}/hr`;
}

// Asked again while a provider builds its copy of the machine: asking is what follows the build.
export const sandboxQuery = (open: boolean) =>
	queryOptions({
		queryKey: qk.sandbox,
		queryFn: () => api<SandboxAnswer>("/sandbox"),
		enabled: open,
		refetchInterval: (query) => (query.state.data?.configured && query.state.data.providers.some((each) => each.state === "building" || (each.update !== undefined && each.update.failed === undefined)) ? 10_000 : false),
	});

export type CloudSessionUsage = { name: string; bytes: number; nodeModulesBytes: number };

export type CloudStorageReport = {
	measuredAt: number;
	disk: { totalBytes: number; usedBytes: number; freeBytes: number };
	cloudBytes: number;
	nodeModulesBytes: number;
	nodeModulesCount: number;
	skippedTrackedNodeModules: number;
	skippedNoPackageJson?: number;
	cachesBytes: number;
	caches: { npmBytes: number; uvBytes: number; goBytes: number };
	sessions: CloudSessionUsage[];
};

export type CloudStorageAnswer =
	| { configured: false }
	| {
			configured: true;
			keepsWorkspace: boolean;
			awake: boolean;
			restoring: boolean;
			restoreIncomplete: boolean;
			busy: boolean;
			unavailable?: { at: number; reason: string };
			lastSave: { savedAt: number; size?: number } | null;
			lastFailure: { at: number; error: string } | null;
			report: CloudStorageReport | null;
			/** Coding sessions unused for two weeks that still have packages, by name as in `report.sessions`. */
			idleSessions?: string[];
			/** The last copy of the machine's whole disk, which its next start uses if it can. */
			snapshot?: { at: number; size: number };
			/** Merged, closed or deleted: the next stop or clean removes the checkout, but one `kept` for that reason. */
			finishedSessions?: { name: string; kept?: string }[];
			stale: boolean;
			measureError?: string;
	  };

export type CloudCleanAnswer = {
	storage: CloudStorageAnswer;
	cleaned: {
		freedBytes: number;
		removedNodeModules: number;
		skippedTrackedNodeModules: number;
		skippedNoPackageJson?: number;
		clearedCaches: ("npm" | "uv" | "go")[];
		saved: boolean;
		saveSize?: number;
		saveError?: string;
	};
};

export const cloudStorageQuery = (open: boolean) =>
	queryOptions({
		queryKey: qk.cloudStorage,
		queryFn: () => api<CloudStorageAnswer>("/sandbox/storage"),
		enabled: open,
	});

export type AdvisorModelRef = { provider: string; modelId: string };
export type AdvisorModelOption = {
	value: string;
	label: string;
	provider: string;
	modelId: string;
	viaMac: boolean;
	isDefault?: boolean;
};
export type AdvisorModelAnswer = {
	model: AdvisorModelRef | null;
	custom: boolean;
	defaultModel: AdvisorModelRef | null;
	available: boolean;
	choices: AdvisorModelOption[];
};
export const advisorModelQuery = (open: boolean) =>
	queryOptions({ queryKey: qk.advisorModel, queryFn: () => api<AdvisorModelAnswer>("/advisor-model"), enabled: open });

export const DEFAULT_GIT_POLICY: GitPolicy = { autoGithubPush: true, protectDefaultBranch: true, allowTags: false, allowDeletes: false };
export const gitPolicyQuery = (open: boolean) =>
	queryOptions({
		queryKey: qk.gitPolicy,
		queryFn: () => api<GitPolicy>("/git-policy").catch(() => DEFAULT_GIT_POLICY),
		enabled: open,
	});
export const ciReposQuery = (open: boolean) =>
	queryOptions({
		queryKey: qk.githubCi,
		queryFn: async () => (await api<{ repositories?: CiRepository[] }>("/github-ci").catch(() => ({ repositories: [] }))).repositories ?? [],
		enabled: open,
	});

/** From GET /devices (src/agent-do.ts devicesRoute) */
export type Device = { id: string; kind: "web" | "pwa" | "pt"; name: string | null; autoLabel: string; lastSeenAt: number; viewing: boolean; online: boolean; alerts: boolean };
/** A `pt login` the user approved (src/cli-auth.ts). */
export type CliLogin = { tokenId: string; label: string; deviceId: string; host?: string; os?: string; createdAt: number; lastUsedAt: number; expiresAt: number; online: boolean };
export const cliLoginsQuery = (open: boolean) => queryOptions({ queryKey: qk.cliLogins, queryFn: async () => (await api<{ logins?: CliLogin[] }>("/cli-logins")).logins ?? [], enabled: open });

export const devicesQuery = (open: boolean) => queryOptions({ queryKey: qk.devices, queryFn: async () => (await api<{ devices?: Device[] }>("/devices")).devices ?? [], enabled: open });

export const patternList = (text: string): string[] => text.split(",").map((pattern) => pattern.trim()).filter(Boolean);

/** A name from the server's host: mcp.linear.app → linear. */
export function suggestedName(url: string): string {
	try {
		const parts = new URL(url).hostname.split(".").filter((part) => !["mcp", "www", "api", "app"].includes(part));
		return (parts.length > 1 ? parts[parts.length - 2] : (parts[0] ?? ""))
			.toLowerCase()
			.replace(/[^a-z0-9_-]/g, "")
			.replace(/^[^a-z]+/, "")
			.slice(0, 32);
	} catch {
		return "";
	}
}
