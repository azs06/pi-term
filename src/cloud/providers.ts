/*
 * Where the cloud machine can run (docs/cloud-machine.md, "Sandbox providers"): Cloudflare Containers, built in, or the
 * user's own account at another provider. The machine is the same everywhere, pi-term's runner in its image, and
 * everything it keeps lives outside it, so a provider only has to start that image as root with a few environment
 * variables, list what it started, and destroy it.
 */
import { e2b } from "./e2b.ts";
import { fly } from "./fly.ts";

export type InstanceSize = { readonly vcpu: number; readonly memoryMib: number; readonly diskMb: number };

/** The sizes a machine can start at, smallest first. `standard` is each provider's own `size`, and what is used unless another is picked. */
export const SIZES = ["tiny", "standard", "large"] as const;
export type SizeId = (typeof SIZES)[number];

/** US dollars a second. `cpu`: whether a vCPU is billed only while busy, or all the time the machine is up. */
export type Rates = { readonly memoryGibSecond: number; readonly diskGbSecond: number; readonly vcpuSecond: number; readonly cpu: "active" | "provisioned" };

export type ProviderId = "cloudflare" | "fly" | "e2b";
/** A provider reached over its API with the user's key. */
export type RemoteProviderId = Exclude<ProviderId, "cloudflare">;

export type SandboxConfig = Readonly<Record<string, string>>;

/** One thing the user fills in to set a provider up. Each is needed. */
export type SandboxField = {
	readonly name: string;
	readonly label: string;
	readonly placeholder: string;
	readonly hint?: string;
	/** What it must look like, with what to say when it doesn't. */
	readonly pattern: RegExp;
	readonly invalid: string;
};

/** What a machine is started with. */
export type SandboxSpec = {
	/** What marks this machine at the provider: this deployment and agent (machineLabel), and its start (box.ts startLabel). */
	readonly label: string;
	/** What it starts from: the image, or the template built from it (`prepare`). */
	readonly source: string;
	readonly env: Readonly<Record<string, string>>;
	readonly size: InstanceSize;
	/** The provider ends the machine by itself after this long, in case nobody here can. */
	readonly deadlineS: number;
};

/** One account at a provider. Each call throws an error the user can read, never holding the key. */
export interface SandboxApi {
	/**
	 * Start a machine; its id. One that may be running when this throws is left for the Box, which knows whether it is in
	 * use (box.ts settle).
	 */
	create(spec: SandboxSpec): Promise<string>;
	/** The ids of the machines with this label. */
	list(label: string): Promise<string[]>;
	/** Whether the account will do, besides taking the key: throws what to change. */
	check?(): Promise<void>;
	/** Destroy a machine; one already gone is fine. */
	destroy(id: string): Promise<void>;
	/** For a provider that starts only from a template: build one from the image. */
	readonly templates?: {
		build(name: string, image: string, size: InstanceSize): Promise<TemplateBuild>;
		status(build: TemplateBuild): Promise<{ state: "building" | "ready" } | { state: "failed"; reason: string }>;
	};
}

export type TemplateBuild = { readonly templateId: string; readonly buildId: string };

export type SandboxAccount = { readonly config: SandboxConfig; readonly key: string; readonly fetch: typeof fetch };

export type ProviderInfo = {
	readonly id: ProviderId;
	readonly label: string;
	/** What it is, in a few words. */
	readonly about: string;
	/** Its standard size. */
	readonly size: InstanceSize;
	/** The other sizes it can start at; none where the size is fixed in advance (a template). */
	readonly otherSizes?: Readonly<Record<Exclude<SizeId, "standard">, InstanceSize>>;
	readonly rates: Rates;
	/** A machine is stopped after this long whatever uses it. */
	readonly lifetimeMs: number;
};

export type RemoteProvider = ProviderInfo & {
	readonly id: RemoteProviderId;
	/** What a machine starts from: the image itself, or a template built from it first (SandboxApi.templates). */
	readonly startsFrom: "image" | "template";
	readonly fields: readonly SandboxField[];
	readonly key: { readonly label: string; readonly placeholder: string; readonly hint: string };
	/** What to do at the provider first; `command` is to be run in a terminal, with a field's value where it names one (`{app}`). */
	readonly steps: readonly { readonly text: string; readonly command?: string }[];
	connect(account: SandboxAccount): SandboxApi;
};

const MINUTE = 60_000;

/**
 * The cloud machine's size on Cloudflare, a custom instance type (the durable_object scheduling policy allows one;
 * wrangler.jsonc): `standard-1`'s memory and disk (diskMb 8000 is its 8 GB) with 2 vCPUs for its half. `lite` (256 MiB)
 * ran out of memory installing a TypeScript project's packages.
 */
export const CLOUD_INSTANCE = { vcpu: 2, memoryMib: 4096, diskMb: 8000 } as const satisfies InstanceSize;

const cloudflare: ProviderInfo = {
	id: "cloudflare",
	label: "Cloudflare",
	about: "Built-in container. CPU billed only while active.",
	size: CLOUD_INSTANCE,
	// CPU is billed only while busy, so a tiny one saves on memory: 1 vCPU rather than less, for its start's sake. All keep
	// at least the standard disk, which ~/cloud is restored to. Large is the most an instance may have
	// (https://developers.cloudflare.com/containers/platform/limits/, checked 2026-12-26).
	otherSizes: { tiny: { vcpu: 1, memoryMib: 1024, diskMb: 8000 }, large: { vcpu: 4, memoryMib: 12_288, diskMb: 20_000 } },
	// Containers' list prices, checked 2026-12-22 (https://developers.cloudflare.com/containers/pricing/): memory and
	// disk are billed on the provisioned size all the time a container runs, CPU on active use only.
	rates: { memoryGibSecond: 0.0000025, diskGbSecond: 0.00000007, vcpuSecond: 0.00002, cpu: "active" },
	lifetimeMs: 120 * MINUTE,
};

export const REMOTE_PROVIDERS: Readonly<Record<RemoteProviderId, RemoteProvider>> = { fly, e2b };
export const PROVIDERS: Readonly<Record<ProviderId, ProviderInfo>> = { cloudflare, ...REMOTE_PROVIDERS };

export function isProviderId(value: unknown): value is ProviderId {
	return typeof value === "string" && Object.hasOwn(PROVIDERS, value);
}

export function isRemoteProviderId(value: unknown): value is RemoteProviderId {
	return typeof value === "string" && Object.hasOwn(REMOTE_PROVIDERS, value);
}

export function isSizeId(value: unknown): value is SizeId {
	return SIZES.includes(value as SizeId);
}

/** The size a start asked for `size` really gets there: the standard one where there is no other. */
export function sizeAt(provider: ProviderInfo, size: SizeId): SizeId {
	return provider.otherSizes === undefined ? "standard" : size;
}

export function instanceOf(provider: ProviderInfo, size: SizeId): InstanceSize {
	return size === "standard" ? provider.size : (provider.otherSizes?.[size] ?? provider.size);
}

export function largerSize(a: SizeId, b: SizeId): SizeId {
	return SIZES.indexOf(a) >= SIZES.indexOf(b) ? a : b;
}

/** A machine's size, as the agent and the user are told it. */
export function sizeText(size: InstanceSize): string {
	return `${size.vcpu} CPU${size.vcpu === 1 ? "" : "s"}, ${size.memoryMib / 1024} GiB memory, ${size.diskMb / 1000} GB disk`;
}

/** "2 hours", "45 minutes". */
export function lifetimeText(ms: number): string {
	const minutes = Math.round(ms / MINUTE);
	return minutes % 60 === 0 ? `${minutes / 60} hour${minutes === 60 ? "" : "s"}` : `${minutes} minutes`;
}

/**
 * What marks this deployment's machines for this agent, so two deployments on one account never take each other's for
 * their own. Only characters every provider's labels and URLs take as they are.
 */
export function machineLabel(url: string, agent: string): string {
	const clean = (text: string) => text.toLowerCase().replace(/[^a-z0-9.-]+/g, "-");
	return `${clean(URL.parse(url)?.host ?? url)}_${clean(agent)}`;
}

/**
 * The provider ends a machine this long after its lifetime: time for the stop at the end of it (flushing notes, saving
 * ~/cloud: at most the 15 minutes an alarm may run, src/cloud/box.ts stopTiming) to finish first.
 */
export const DEADLINE_MARGIN_MS = 15 * MINUTE;

export function deadlineS(provider: ProviderInfo): number {
	return Math.round((provider.lifetimeMs + DEADLINE_MARGIN_MS) / 1000);
}
