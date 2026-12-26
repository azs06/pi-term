/*
 * Settings → Sandbox: which provider the cloud machine starts on, at which size, and the user's accounts at the others, in the
 * AgentDO's storage. A key is stored encrypted (src/plugins/vault.ts) and never leaves again: the app is only told that
 * there is one. Only the app's routes change this, never the agent: it decides where the agent's own code runs.
 */
import { type Sealed, Vault } from "../plugins/vault.ts";
import { awakeCost } from "./awake.ts";
import { instanceOf, isProviderId, isRemoteProviderId, isSizeId, lifetimeText, type ProviderId, PROVIDERS, REMOTE_PROVIDERS, type RemoteProviderId, type SandboxApi, type SandboxConfig, sizeAt, type SizeId, SIZES, sizeText, type TemplateBuild } from "./providers.ts";

const KEY = "sandbox";
const MAX_KEY_CHARS = 8_000;

/** The vault the keys are in, for the AgentDO, which seals them, and the Box, which opens one to use it. */
export function sandboxVault(keyMaterial: string | undefined): Vault {
	return new Vault("pi-term sandboxes", keyMaterial);
}

/** Where a start goes, as the Box is told it: the key still sealed. */
export type SandboxHost = {
	readonly provider: RemoteProviderId;
	readonly config: SandboxConfig;
	readonly key: Sealed;
	/** The image, or the template made from it. */
	readonly source: string;
};

/** A provider that starts only from its own template: the one in use, and the latest build. */
type Template = {
	readonly ready?: { readonly templateId: string; readonly image: string };
	readonly build?: TemplateBuild & { readonly image: string; readonly failed?: string };
	/** Why a build for a newer image couldn't even be begun; that is tried again at each refresh. */
	readonly notBegun?: string;
};

type StoredProvider = { readonly config: SandboxConfig; readonly key: Sealed; readonly template?: Template };
/**
 * `size`: what a start gets unless the agent asks for another for its task; none stored is `standard`. `revisions`: how
 * many times each provider was set or removed, kept when it is gone, so a late write is seen as one.
 */
type Stored = { readonly chosen: ProviderId; readonly size?: SizeId; readonly providers: Partial<Record<RemoteProviderId, StoredProvider>>; readonly revisions?: Partial<Record<RemoteProviderId, number>> };

/** One provider, as Settings shows it (GET /sandbox). */
export type SandboxProviderView = {
	readonly id: ProviderId;
	readonly label: string;
	readonly about: string;
	readonly size: string;
	/** The longest a machine runs. */
	readonly lifetime: string;
	/** US dollars for an hour awake: at least, and with every CPU busy where that is billed apart. */
	readonly hourly: { readonly floorUsd: number; readonly atMostUsd: number };
	/** `off`: not set up. `building`, `failed`: its template isn't ready for a first start. */
	readonly state: "ready" | "off" | "building" | "failed";
	readonly reason?: string;
	/** `ready`, on the last copy of the machine, while a newer one is made; `failed` says why it couldn't be. */
	readonly update?: { readonly failed?: string };
	/** How to set it up; none for the built-in one. */
	readonly setup?: {
		readonly fields: readonly { readonly name: string; readonly label: string; readonly placeholder: string; readonly hint?: string; readonly value?: string }[];
		readonly key: { readonly label: string; readonly placeholder: string; readonly hint: string };
		readonly steps: readonly { readonly text: string; readonly command?: string }[];
	};
};

export type SandboxView = {
	readonly configured: true;
	readonly chosen: ProviderId;
	/** Where the cloud machine runs now; null while it is off. */
	readonly running: ProviderId | null;
	/** Whether keys can be stored: the CONNECTORS_KEY secret is set. */
	readonly canStoreKeys: boolean;
	/** Whether the machine's image is somewhere other providers can get it. */
	readonly hasImage: boolean;
	readonly providers: readonly SandboxProviderView[];
	/** The size the next start gets, and the one it is up at now (null while it is off). */
	readonly size: SizeId;
	readonly runningSize: SizeId | null;
	/** What the chosen provider offers, smallest first; one where its size is fixed. `mostUsd`: a start left on for the longest it may, every CPU busy. */
	readonly sizes: readonly { readonly id: SizeId; readonly size: string; readonly hourly: SandboxProviderView["hourly"]; readonly mostUsd: number }[];
};

/** Something the user can put right; its message is for them. */
export class SandboxInputError extends Error {}

export class SandboxSettings {
	private readonly kv: SyncKvStorage;
	private readonly vault: Vault;
	private readonly label: string;
	private readonly image: string | undefined;
	private readonly fetcher: typeof fetch;

	/** `label` marks this agent's machines (machineLabel); `image` is where other providers get the machine's image. */
	constructor(options: { kv: SyncKvStorage; keyMaterial: string | undefined; label: string; image: string | undefined; fetch?: typeof fetch }) {
		this.kv = options.kv;
		this.vault = sandboxVault(options.keyMaterial);
		this.label = options.label;
		this.image = options.image;
		this.fetcher = options.fetch ?? ((input, init) => fetch(input, init));
	}

	private stored(): Stored {
		return this.kv.get<Stored>(KEY) ?? { chosen: "cloudflare", providers: {} };
	}

	/** Change one provider's entry, read again now: never overwrite a change made during a wait. */
	private put(id: RemoteProviderId, entry: StoredProvider | undefined): void {
		const { chosen, providers, ...rest } = this.stored();
		const next = { ...providers };
		if (entry === undefined) delete next[id];
		else next[id] = entry;
		// The one chosen has to be able to start.
		const usable = chosen === "cloudflare" || (next[chosen] !== undefined && this.source(chosen, next[chosen]) !== undefined);
		this.kv.put(KEY, { ...rest, chosen: usable ? chosen : "cloudflare", providers: next } satisfies Stored);
	}

	private revision(id: RemoteProviderId): number {
		return this.stored().revisions?.[id] ?? 0;
	}

	/** Set or remove a provider, at the user's word: whatever was begun before this for it is out of date. */
	private revise(id: RemoteProviderId, entry: StoredProvider | undefined): void {
		const stored = this.stored();
		this.kv.put(KEY, { ...stored, revisions: { ...stored.revisions, [id]: this.revision(id) + 1 } } satisfies Stored);
		this.put(id, entry);
	}

	get chosen(): ProviderId {
		return this.stored().chosen;
	}

	get size(): SizeId {
		return this.stored().size ?? "standard";
	}

	/** Start the next machines at this size. */
	resize(value: unknown): void {
		if (!isSizeId(value)) throw new SandboxInputError("unknown size");
		const stored = this.stored();
		if (sizeAt(PROVIDERS[stored.chosen], value) !== value) throw new SandboxInputError(`${PROVIDERS[stored.chosen].label} has one size.`);
		this.kv.put(KEY, { ...stored, size: value } satisfies Stored);
	}

	/** What this provider's next machine starts from; undefined while there is nothing. */
	private source(id: RemoteProviderId, entry: StoredProvider): string | undefined {
		return REMOTE_PROVIDERS[id].startsFrom === "template" ? entry.template?.ready?.templateId : this.image;
	}

	/** Where the next start goes; undefined for Cloudflare. Nothing is waited for. */
	host(): SandboxHost | undefined {
		const { chosen, providers } = this.stored();
		if (chosen === "cloudflare") return undefined;
		const entry = providers[chosen];
		const source = entry && this.source(chosen, entry);
		if (entry === undefined || source === undefined) throw new Error(`${PROVIDERS[chosen].label} isn't set up (Settings → Sandbox)`);
		return { provider: chosen, config: entry.config, key: entry.key, source };
	}

	/** Start the next machines here. One that is up stays where it is. */
	choose(value: unknown): void {
		if (!isProviderId(value)) throw new SandboxInputError("unknown sandbox provider");
		const { providers, ...rest } = this.stored();
		if (value !== "cloudflare") {
			const entry = providers[value];
			if (entry === undefined) throw new SandboxInputError(`Set up ${PROVIDERS[value].label} first.`);
			if (this.source(value, entry) === undefined) throw new SandboxInputError(REMOTE_PROVIDERS[value].startsFrom === "template" ? `${PROVIDERS[value].label} doesn't have its copy of the machine yet.` : NO_IMAGE);
		}
		this.kv.put(KEY, { ...rest, chosen: value, providers } satisfies Stored);
	}

	/**
	 * Set a provider up, or change its details: checked with the provider before anything is stored. Without a key, the
	 * one stored is kept, and so is the template in use until the new build is ready. Set or removed by another request
	 * while this one was checked: that stands, and nothing is stored.
	 */
	async set(id: unknown, input: { config?: unknown; key?: unknown }): Promise<void> {
		if (!isRemoteProviderId(id)) throw new SandboxInputError("unknown sandbox provider");
		const provider = REMOTE_PROVIDERS[id];
		if (!this.vault.canSeal) throw new SandboxInputError("Storing a key needs the CONNECTORS_KEY secret first.");
		const image = this.image;
		if (image === undefined) throw new SandboxInputError(NO_IMAGE);
		const given = (input.config ?? {}) as Record<string, unknown>;
		const config: Record<string, string> = {};
		for (const field of provider.fields) {
			const value = given[field.name];
			const text = typeof value === "string" ? value.trim() : "";
			if (!field.pattern.test(text)) throw new SandboxInputError(field.invalid);
			config[field.name] = text;
		}
		const revision = this.revision(id);
		const typed = typeof input.key === "string" ? input.key.trim() : "";
		const saved = await this.openKey(id);
		const key = typed || saved;
		if (!key) throw new SandboxInputError(`${provider.key.label} is needed.`);
		// It goes in a header: visible ASCII, with single spaces (a Fly.io token's scheme).
		if (key.length > MAX_KEY_CHARS || !/^[\x21-\x7e]+(?: [\x21-\x7e]+)*$/.test(key)) throw new SandboxInputError(`That isn't a ${provider.key.label.toLowerCase()}.`);
		const api = provider.connect({ config, key, fetch: this.fetcher });
		const build = await explained(async () => {
			await api.check?.();
			await api.list(this.label);
			return api.templates && { ...(await api.templates.build(this.templateName(), image, provider.size)), image };
		});
		const sealed = await this.vault.seal(id, key);
		if (this.revision(id) !== revision) throw new SandboxInputError(`${provider.label} was changed or removed meanwhile, so this wasn't saved.`);
		// Another key may be another account's, which doesn't have the template.
		const ready = key === saved ? this.stored().providers[id]?.template?.ready : undefined;
		this.revise(id, { config, key: sealed, ...(build && { template: { ...(ready && { ready }), build } }) });
	}

	/** Forget a provider. A machine still up there is stopped as usual: the Box keeps what that takes. */
	remove(id: unknown): void {
		if (!isRemoteProviderId(id)) throw new SandboxInputError("unknown sandbox provider");
		this.revise(id, undefined);
	}

	/**
	 * Bring the templates up to date: a finished build is taken into use, and one is begun where the image has changed
	 * since (a deploy). Until that is ready the last one stays in use. A build that failed is not tried again by itself.
	 */
	async refresh(): Promise<void> {
		for (const id of Object.keys(this.stored().providers) as RemoteProviderId[]) {
			if (REMOTE_PROVIDERS[id].startsFrom !== "template") continue;
			try {
				await this.refreshTemplate(id);
			} catch (error) {
				console.error(`sandbox ${id}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}

	private async refreshTemplate(id: RemoteProviderId): Promise<void> {
		const entry = this.stored().providers[id];
		if (entry === undefined) return;
		const { ready, build, notBegun } = entry.template ?? {};
		const revision = this.revision(id);
		const building = build !== undefined && build.failed === undefined;
		const outdated = this.image !== undefined && ready !== undefined && ready.image !== this.image && build?.image !== this.image;
		if (!building && !outdated) return;
		const templates = (await this.connect(id, entry))?.templates;
		if (templates === undefined) return;
		let next: Template;
		if (building) {
			const status = await templates.status(build);
			if (status.state === "building") return;
			next = status.state === "failed" ? { ...(ready && { ready }), build: { ...build, failed: status.reason } } : { ready: { templateId: build.templateId, image: build.image } };
		} else {
			try {
				next = { ready, build: { ...(await templates.build(this.templateName(), this.image!, PROVIDERS[id].size)), image: this.image! } };
			} catch (error) {
				const why = error instanceof Error ? error.message : String(error);
				console.error(`sandbox ${id}: ${why}`);
				if (why === notBegun) return;
				next = { ...entry.template, notBegun: why };
			}
		}
		// Set up again or removed meanwhile, or another call got here first: that stands.
		const now = this.stored().providers[id];
		if (now === undefined || this.revision(id) !== revision || now.template?.build?.buildId !== build?.buildId || now.template?.build?.failed !== build?.failed) return;
		this.put(id, { ...now, template: next });
	}

	private async openKey(id: RemoteProviderId): Promise<string | undefined> {
		const entry = this.stored().providers[id];
		const key = entry && (await this.vault.open(id, entry.key));
		return typeof key === "string" ? key : undefined;
	}

	private async connect(id: RemoteProviderId, entry: StoredProvider): Promise<SandboxApi | undefined> {
		const key = await this.vault.open(id, entry.key);
		return typeof key === "string" ? REMOTE_PROVIDERS[id].connect({ config: entry.config, key, fetch: this.fetcher }) : undefined;
	}

	private templateName(): string {
		return `pi-term-${this.label.replace(/[^a-z0-9-]+/g, "-")}`.slice(0, 128);
	}

	view(running: ProviderId | null, runningSize: SizeId | null): SandboxView {
		const { chosen, providers } = this.stored();
		return {
			configured: true,
			chosen,
			running,
			canStoreKeys: this.vault.canSeal,
			hasImage: this.image !== undefined,
			size: sizeAt(PROVIDERS[chosen], this.size),
			runningSize,
			sizes: SIZES.filter((id) => sizeAt(PROVIDERS[chosen], id) === id).map((id) => {
				const instance = instanceOf(PROVIDERS[chosen], id);
				return { id, size: sizeText(instance), hourly: awakeCost(instance, 3_600_000, chosen), mostUsd: awakeCost(instance, PROVIDERS[chosen].lifetimeMs, chosen).atMostUsd };
			}),
			providers: (Object.keys(PROVIDERS) as ProviderId[]).map((id) => {
				const { label, about, lifetimeMs } = PROVIDERS[id];
				const size = instanceOf(PROVIDERS[id], this.size);
				const base = { id, label, about, size: sizeText(size), lifetime: lifetimeText(lifetimeMs), hourly: awakeCost(size, 3_600_000, id) };
				if (id === "cloudflare") return { ...base, state: "ready" as const };
				const { fields, key, steps } = REMOTE_PROVIDERS[id];
				const entry = providers[id];
				const setup = { fields: fields.map(({ name, label, placeholder, hint }) => ({ name, label, placeholder, ...(hint && { hint }), ...(entry?.config[name] && { value: entry.config[name] }) })), key, steps };
				return { ...base, ...this.stateOf(id, entry), setup };
			}),
		};
	}

	private stateOf(id: RemoteProviderId, entry: StoredProvider | undefined): Pick<SandboxProviderView, "state" | "reason" | "update"> {
		if (entry === undefined) return { state: "off" };
		if (this.source(id, entry) !== undefined) {
			const { ready, build, notBegun } = entry.template ?? {};
			// One that failed counts while its image is still the one wanted; one under way is followed to its end.
			const wanted = build !== undefined && (build.failed === undefined || build.image === this.image) ? build : undefined;
			if (ready === undefined || (wanted === undefined && (notBegun === undefined || ready.image === this.image))) return { state: "ready" };
			const failed = wanted === undefined ? notBegun : wanted.failed;
			return { state: "ready", update: { ...(failed !== undefined && { failed }) } };
		}
		const failed = REMOTE_PROVIDERS[id].startsFrom === "template" ? entry.template?.build?.failed : NO_IMAGE;
		return failed === undefined ? { state: "building" } : { state: "failed", reason: failed };
	}
}

const NO_IMAGE = "The machine's image isn't published where other providers can get it.";

/** A provider's refusal is the user's to read, not a fault here. */
async function explained<T>(ask: () => Promise<T>): Promise<T> {
	try {
		return await ask();
	} catch (error) {
		throw new SandboxInputError(error instanceof Error ? error.message : String(error));
	}
}
