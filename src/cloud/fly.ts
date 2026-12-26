/*
 * Fly.io Machines (https://fly.io/docs/machines/api/): a small VM for each start, in an app of the user's that holds
 * nothing else. It starts the image itself; when the runner's process ends, the machine stops and destroys itself.
 */
import type { RemoteProvider, SandboxAccount, SandboxApi, SandboxSpec } from "./providers.ts";
import { bootCommand, call, CREATE_TIMEOUT_MS, json, SandboxError } from "./sandbox-http.ts";

const API = "https://api.machines.dev/v1";
const NAME = "Fly.io";
/** The metadata key that marks our machines. */
const LABEL = "pi_term";

/**
 * Before the runner starts: any process in a Fly machine may ask /.fly/api for identity tokens in the user's name
 * (https://fly.io/docs/security/openid-connect/), so only root gets to it, not the agent's commands.
 */
const CLOSE_FLY_API = "if [ -e /.fly ]; then chmod 700 /.fly || exit 1; fi";

function connect({ config, key, fetch }: SandboxAccount): SandboxApi {
	const app = `${API}/apps/${encodeURIComponent(config.app ?? "")}`;
	const machines = `${app}/machines`;
	// `fly tokens create` prints a token with its own scheme; any other goes as a bearer token.
	const headers = { authorization: /^FlyV1 /.test(key) ? key : `Bearer ${key}`, "content-type": "application/json" };
	return {
		async create({ label, source, env, size, deadlineS }: SandboxSpec) {
			const body = {
				region: config.region,
				config: {
					image: source,
					env,
					guest: { cpu_kind: "shared", cpus: size.vcpu, memory_mb: size.memoryMib },
					init: { exec: ["/bin/sh", "-c", `${CLOSE_FLY_API}; ${bootCommand(deadlineS)}`] },
					metadata: { [LABEL]: label },
					auto_destroy: true,
					restart: { policy: "no" },
				},
			};
			const response = await call(NAME, key, fetch, machines, { method: "POST", headers, body: JSON.stringify(body), timeoutMs: CREATE_TIMEOUT_MS });
			const { id } = await json<{ id?: unknown }>(NAME, response!);
			if (typeof id !== "string" || !id) throw new SandboxError(`${NAME} started a machine without saying which`);
			return id;
		},
		async list(label) {
			const response = await call(NAME, key, fetch, `${machines}?metadata.${LABEL}=${encodeURIComponent(label)}`, { headers });
			const found = await json<{ id: string; state?: string; config?: { metadata?: Record<string, string> } }[] | null>(NAME, response!);
			// Checked again here: what isn't surely ours is never destroyed.
			return (found ?? []).filter((each) => each.config?.metadata?.[LABEL] === label && each.state !== "destroyed" && each.state !== "destroying").map((each) => each.id);
		},
		async check() {
			// On the organisation's shared network, the agent's commands could reach every other app's private services.
			const { network } = await json<{ network?: string }>(NAME, (await call(NAME, key, fetch, app, { headers }))!);
			if (network === "default") throw new SandboxError(`This app is on your organisation's shared private network, where the agent could reach your other apps. Create another with --network, as the command here does`);
		},
		async destroy(id) {
			await call(NAME, key, fetch, `${machines}/${encodeURIComponent(id)}?force=true`, { method: "DELETE", headers, missing: true });
		},
	};
}

export const fly: RemoteProvider = {
	id: "fly",
	label: "Fly.io",
	about: "A small VM in an app on your Fly.io account",
	// Shared CPUs. A machine's disk speed goes with its CPUs, and restoring ~/cloud waits on the disk, so 4 rather than 2.
	size: { vcpu: 4, memoryMib: 4096, diskMb: 8000 },
	otherSizes: { tiny: { vcpu: 2, memoryMib: 1024, diskMb: 8000 }, large: { vcpu: 8, memoryMib: 12_288, diskMb: 8000 } },
	// Shared CPUs and memory in iad, checked 2026-12-26 (https://fly.io/docs/about/pricing/); other regions cost up to
	// about a half more. Billed all the time a machine runs, busy or not; its disk is free while it does.
	rates: { memoryGibSecond: 0.000002316, diskGbSecond: 0, vcpuSecond: 0.000000266, cpu: "provisioned" },
	lifetimeMs: 2 * 60 * 60_000,
	startsFrom: "image",
	fields: [
		{ name: "app", label: "App", placeholder: "my-sandbox", hint: "A name for a new app, for this alone.", pattern: /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/, invalid: "The app's name is lower-case letters, digits and -." },
		{ name: "region", label: "Region", placeholder: "sin", hint: "Its three-letter code, near you.", pattern: /^[a-z]{3}$/, invalid: "A region is three letters, such as sin or iad." },
	],
	key: { label: "Deploy token", placeholder: "FlyV1 fm2_…", hint: "Works for that app alone. Stored encrypted; the agent never sees it." },
	steps: [
		{ text: "Create the app, on a private network of its own so the machine can't reach your other apps.", command: "fly apps create {app} --network {app}" },
		{ text: "Create a token for that app alone.", command: "fly tokens create deploy -a {app}" },
	],
	connect,
};
