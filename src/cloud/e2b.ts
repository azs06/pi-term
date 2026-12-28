/*
 * E2B sandboxes (https://e2b.dev/docs): a small VM for each start, from a template built once from the image. A
 * template's own start command runs when it is built, not at each start, so the runner is started afterwards through
 * envd, E2B's daemon in the sandbox (Connect's protocol: https://connectrpc.com/docs/protocol).
 */
import type { RemoteProvider, SandboxAccount, SandboxApi, SandboxSpec, TemplateBuild } from "./providers.ts";
import { bootCommand, call, CREATE_TIMEOUT_MS, json, plain, SandboxError } from "./sandbox-http.ts";

const API = "https://api.e2b.app";
const NAME = "E2B";
const LABEL = "pi_term";
const ENVD_PORT = 49983;
/** Where the runner's output goes, for looking into a machine that never said hello. */
const LOG = "/var/log/pi-term.log";

/** What cloud/Dockerfile sets that the runner needs, said again: a template may not carry an image's variables over. */
const IMAGE_ENV = {
	PATH: "/usr/local/go/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
	PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
	AGENT_BROWSER_EXECUTABLE_PATH: "/usr/bin/chromium",
};

/**
 * Before the runner starts. The agent's commands run as an unprivileged user, which keeps the runner's credential and
 * its policy out of their reach, and E2B's template build undoes that: it empties root's password, adds a `user` with an
 * empty password and sudo without one, and leaves programs root runs (/usr/local, envd) writable by everyone. All of it is
 * put back, and a step that fails stops the start.
 */
export const HARDEN = [
	"set -eu",
	"passwd -l root >/dev/null",
	"if id user >/dev/null 2>&1; then passwd -l user >/dev/null; fi",
	"if [ -e /etc/sudoers ]; then sed -i /NOPASSWD/d /etc/sudoers; fi",
	"if [ -d /etc/sudoers.d ]; then find /etc/sudoers.d -type f -delete; fi",
	"if [ -e /etc/ssh/sshd_config ]; then sed -i -E '/^[[:space:]]*(PermitRootLogin|PermitEmptyPasswords|PasswordAuthentication)/d' /etc/ssh/sshd_config; fi",
	// Not only /usr/local: envd's own program is installed writable too.
	"find /etc /opt /usr -xdev ! -type l -perm /022 -exec chmod go-w {} +",
].join("\n");

const encoder = new TextEncoder();

/** One message in Connect's streaming framing: a flags byte, its length (big-endian), and the JSON. */
export function envelope(message: unknown): Uint8Array<ArrayBuffer> {
	const data = encoder.encode(JSON.stringify(message));
	const framed = new Uint8Array(5 + data.length);
	new DataView(framed.buffer).setUint32(1, data.length);
	framed.set(data, 5);
	return framed;
}

/** The messages of a finished stream; `end` marks the last one, which holds the stream's error if it had one. */
export function unwrap(bytes: Uint8Array): { end: boolean; message: unknown }[] {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const messages: { end: boolean; message: unknown }[] = [];
	for (let at = 0; at + 5 <= bytes.length; ) {
		const length = view.getUint32(at + 1);
		if (at + 5 + length > bytes.length) break;
		messages.push({ end: (bytes[at]! & 2) !== 0, message: JSON.parse(new TextDecoder().decode(bytes.subarray(at + 5, at + 5 + length)) || "{}") });
		at += 5 + length;
	}
	return messages;
}

type ProcessEvent = { event?: { data?: { stderr?: string; stdout?: string }; end?: { exitCode?: number; exited?: boolean; error?: string; status?: string } } };

/**
 * Why a command run through envd failed; undefined when it ended well. `exited`: it ended by itself, and said so. Without
 * that, nobody knows how far it got.
 */
export function failureOf(bytes: Uint8Array): { readonly why: string; readonly exited: boolean } | undefined {
	let output = "";
	let refusal: string | undefined;
	let ended: NonNullable<ProcessEvent["event"]>["end"];
	for (const { end, message } of unwrap(bytes)) {
		if (end) {
			const error = (message as { error?: { code?: string; message?: string } }).error;
			if (error !== undefined) refusal = error.message ?? error.code ?? "unknown error";
			continue;
		}
		const { event } = message as ProcessEvent;
		for (const part of [event?.data?.stdout, event?.data?.stderr]) if (part) output += new TextDecoder().decode(Uint8Array.from(atob(part), (c) => c.charCodeAt(0)));
		if (event?.end !== undefined) ended = event.end;
	}
	// How the command ended counts, whatever became of the stream after that.
	if (ended === undefined) return { why: refusal ?? "it did not say whether the command ended", exited: false };
	// proto3's JSON leaves out a zero.
	if ((ended.exitCode ?? 0) === 0) return undefined;
	return { why: output.trim() || ended.error || `exit ${ended.exitCode}`, exited: ended.exited === true };
}

/** The runner was surely not started: the sandbox has nothing in it, and can go at once. */
class NotStarted extends SandboxError {}

type Sandbox = { sandboxID?: unknown; envdAccessToken?: unknown; domain?: unknown };

function connect({ key, fetch }: SandboxAccount): SandboxApi {
	const headers = { "x-api-key": key, "content-type": "application/json" };
	const api = async <T>(path: string, init: Parameters<typeof call>[4] = {}) => json<T>(NAME, (await call(NAME, key, fetch, `${API}${path}`, { ...init, headers }))!);

	/** Start the runner in a sandbox, as root, and leave it running. The credential goes in the process's own variables. */
	const boot = async (id: string, token: string, domain: string, { env, deadlineS }: SandboxSpec) => {
		const script = `${HARDEN}\nsetsid nohup /bin/sh -c "$PI_TERM_BOOT" >${LOG} 2>&1 </dev/null &`;
		const response = await call(NAME, key, fetch, `https://${ENVD_PORT}-${id}.${domain}/process.Process/Start`, {
			method: "POST",
			headers: {
				"content-type": "application/connect+json",
				"connect-protocol-version": "1",
				"x-access-token": token,
				authorization: `Basic ${btoa("root:")}`,
			},
			body: envelope({ process: { cmd: "/bin/bash", args: ["-c", script], envs: { ...IMAGE_ENV, ...env, PI_TERM_BOOT: bootCommand(deadlineS) } }, stdin: false }),
		});
		const failure = failureOf(new Uint8Array(await response!.arrayBuffer()));
		if (failure === undefined) return;
		// The script starts the runner last, so one that exited with a failure never got there.
		throw new (failure.exited ? NotStarted : SandboxError)(`${NAME} could not start the runner: ${plain(failure.why, key)}`);
	};

	const destroy = async (id: string) => {
		await call(NAME, key, fetch, `${API}/sandboxes/${encodeURIComponent(id)}`, { method: "DELETE", headers, missing: true });
	};

	return {
		async create(spec) {
			const sandbox = await api<Sandbox>("/v2/sandboxes", {
				method: "POST",
				timeoutMs: CREATE_TIMEOUT_MS,
				body: JSON.stringify({
					templateID: spec.source,
					timeout: spec.deadlineS,
					metadata: { [LABEL]: spec.label },
					allow_internet_access: true,
					// Nothing the agent serves there is open to the web: the runner dials out, and nothing dials in.
					network: { allowPublicTraffic: false },
				}),
			});
			const { sandboxID: id, envdAccessToken: token, domain } = sandbox;
			if (typeof id !== "string" || !/^[a-z0-9-]+$/i.test(id)) throw new SandboxError(`${NAME} started a sandbox without saying which`);
			try {
				if (typeof token !== "string" || !token) throw new NotStarted(`${NAME} gave no way into the sandbox`);
				await boot(id, token, typeof domain === "string" && domain ? domain : "e2b.app", spec);
			} catch (error) {
				// Any other failure (no answer in time, one cut short) leaves open whether the runner is up, and perhaps at work:
				// the Box looks for the sandbox, and keeps it if a run uses it.
				if (error instanceof NotStarted || (error instanceof SandboxError && error.refused)) await destroy(id).catch(() => undefined);
				// Without its status: there was a sandbox, so to the Box this isn't a refusal.
				throw new SandboxError(error instanceof Error ? error.message : String(error));
			}
			return id;
		},
		async list(label) {
			const query = new URLSearchParams({ metadata: `${LABEL}=${encodeURIComponent(label)}`, state: "running,paused", limit: "100" });
			const found = await api<{ sandboxID: string; metadata?: Record<string, string> }[]>(`/v2/sandboxes?${query}`);
			return found.filter((each) => each.metadata?.[LABEL] === label).map((each) => each.sandboxID);
		},
		destroy,
		templates: {
			async build(name, image, size) {
				const made = await api<{ templateID?: unknown; buildID?: unknown }>("/v3/templates", { method: "POST", body: JSON.stringify({ name, cpuCount: size.vcpu, memoryMB: size.memoryMib }) });
				if (typeof made.templateID !== "string" || typeof made.buildID !== "string") throw new SandboxError(`${NAME} made a template without saying which`);
				const build: TemplateBuild = { templateId: made.templateID, buildId: made.buildID };
				await call(NAME, key, fetch, `${API}/v2/templates/${encodeURIComponent(build.templateId)}/builds/${encodeURIComponent(build.buildId)}`, { method: "POST", headers, body: JSON.stringify({ fromImage: image }) });
				return build;
			},
			async status({ templateId, buildId }) {
				const response = await call(NAME, key, fetch, `${API}/templates/${encodeURIComponent(templateId)}/builds/${encodeURIComponent(buildId)}/status?limit=0`, { headers, missing: true });
				if (response === undefined) return { state: "failed", reason: "the template is gone" };
				const { status, reason } = await json<{ status?: string; reason?: { message?: string } }>(NAME, response);
				if (status === "ready") return { state: "ready" };
				if (status === "error") return { state: "failed", reason: plain(reason?.message ?? "the build failed", key) };
				return { state: "building" };
			},
		},
	};
}

export const e2b: RemoteProvider = {
	id: "e2b",
	label: "E2B",
	about: "Managed sandbox on your E2B account.",
	// 10 GB is the free disk a template gets by default.
	size: { vcpu: 2, memoryMib: 4096, diskMb: 10_000 },
	// Checked 2026-12-26 (https://e2b.dev/pricing): billed on the size, all the time a sandbox runs.
	rates: { memoryGibSecond: 0.0000045, diskGbSecond: 0, vcpuSecond: 0.000014, cpu: "provisioned" },
	// The free plan ends a sandbox after an hour: this and the time the last save may take (DEADLINE_MARGIN_MS) fit in it.
	lifetimeMs: 45 * 60_000,
	startsFrom: "template",
	fields: [],
	key: { label: "API key", placeholder: "e2b_…", hint: "Stored encrypted; the agent never sees it." },
	steps: [{ text: "Create an API key in your E2B dashboard, under API keys. A key works for its whole project, so use a project for this alone if you have others." }],
	connect,
};
