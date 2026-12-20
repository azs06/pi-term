import { createHash, createHmac } from "node:crypto";
import type { McpCallResult } from "../mcp/client.ts";
import type { UsageCall } from "./ledger.ts";

// One dedicated conversation works on one attempt. Its persisted window starts AFTER
// the claim reply and freezes BEFORE the terminal MCP request, including on lost replies.
type Call = [string, string, number, number, number, number, number, number];
type Window = {
	job: string;
	requestId: string;
	attempt: number;
	expires: number;
	calls: Call[];
	waiting?: boolean;
	unknown?: boolean;
	frozen?: string;
	closed?: boolean;
};
type Args = Record<string, unknown>;
type Send = (args: Args) => Promise<McpCallResult>;
const keyOf = (conversation: number) => "factory-meter:" + conversation;

export class FactoryMeter {
	private readonly kv: Pick<SyncKvStorage, "get" | "put">;
	private readonly key: string;
	private readonly enabled: (conversation: number) => boolean;
	private readonly busy = new Set<number>();

	constructor(kv: Pick<SyncKvStorage, "get" | "put">, key: string, enabled: (conversation: number) => boolean) {
		this.kv = kv;
		this.key = key;
		this.enabled = enabled;
	}

	// Side work and compaction have independent request lifetimes. Never guess their share.
	incomplete(conversation: number) {
		const id = keyOf(conversation);
		const window = this.kv.get<Window>(id);
		if (window && !window.frozen) this.kv.put(id, { ...window, unknown: true });
	}

	before(conversation: number) {
		const id = keyOf(conversation);
		const window = this.kv.get<Window>(id);
		if (!window || window.frozen || window.expires <= Date.now()) return;
		if (window.waiting || !this.enabled(conversation)) window.unknown = true;
		window.waiting = true;
		this.kv.put(id, window);
	}

	after(conversation: number, call: UsageCall | undefined) {
		const id = keyOf(conversation);
		const window = this.kv.get<Window>(id);
		if (!window || window.frozen || window.expires <= Date.now()) return;
		const cash = Math.round((call?.cost ?? NaN) * 1e9);
		const api = Math.round((call?.listCost ?? call?.cost ?? NaN) * 1e9);
		if (
			!call?.id || (call.machine && call.listCost === undefined) || !/^[a-zA-Z0-9_.:/-]{1,192}$/.test(call.id) ||
			!/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/.test(call.model) ||
			![call.input, call.output, call.cacheRead, call.cacheWrite, cash, api].every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 1e14) ||
			call.input + call.output + call.cacheRead + call.cacheWrite === 0 || !api || cash > api
		) {
			window.unknown = true;
		} else {
			const row: Call = [call.model, call.id, call.input, call.output, call.cacheRead, call.cacheWrite, cash, api];
			const prior = window.calls.find((c) => c[0] === call.model && c[1] === call.id);
			if (prior) {
				if (JSON.stringify(prior) !== JSON.stringify(row)) window.unknown = true;
			} else if (!window.waiting || window.calls.length >= 64) window.unknown = true;
			else window.calls.push(row);
		}
		window.waiting = false;
		this.kv.put(id, window);
	}

	async tool(conversation: number, url: string, name: string, args: Args, send: Send): Promise<McpCallResult> {
		if (url !== "https://factory.soikat.dev/mcp" || !this.enabled(conversation) || !["factory_claim", "factory_finish", "factory_fail"].includes(name)) {
			return send(args);
		}
		if (this.busy.has(conversation)) throw Error("One Factory operation at a time");
		this.busy.add(conversation);
		try {
			const id = keyOf(conversation);
			const window = this.kv.get<Window>(id);
			const requestId = args.requestId;
			if (typeof requestId !== "string" || Object.hasOwn(args, "_factoryMeter")) throw Error("Invalid Factory request");
			if (name === "factory_claim") {
				if (window && !window.closed && window.expires > Date.now() && window.requestId !== requestId) throw Error("Finish the current Factory attempt first");
				const reply = await send({ ...args, _factoryMeter: "v1" });
				if (!reply.isError) {
					const claim = JSON.parse(String(reply.content?.[0]?.text)) as Partial<Window> & { meterStarted?: boolean };
					// An interrupted claim replay without matching local state cannot prove coverage.
					if (claim.meterStarted && typeof claim.job === "string" && typeof claim.attempt === "number" && typeof claim.expires === "number") {
						this.kv.put<Window>(id, { job: claim.job, attempt: claim.attempt, expires: claim.expires, requestId, calls: [] });
					}
				}
				return reply;
			}
			const field = name === "factory_finish" ? "result" : "reason";
			// Never let model-supplied usage stand in for measurements.
			const close: Args = { requestId, job: args.job, [field]: args[field] };
			if (!window || window.requestId !== requestId || window.job !== args.job) return await send(close);
			const value = args[field];
			if (typeof value !== "string" || !value.trim() || value.includes("\0") || value.length > (field === "result" ? 12000 : 500)) {
				throw Error("Invalid Factory outcome");
			}
			const payload = JSON.stringify(["factory-v1", name, window.job, requestId, args[field], window.attempt, window.calls]);
			const fingerprint = createHash("sha256").update(payload).digest("hex");
			if (window.frozen && window.frozen !== fingerprint) throw Error("Retry the original Factory outcome unchanged");
			window.frozen = fingerprint;
			if (!window.waiting && !window.unknown && window.calls.length) {
				close._factoryMeter = { attempt: window.attempt, calls: window.calls, signature: createHmac("sha256", this.key).update(payload).digest("hex") };
			}
			this.kv.put(id, window);
			const reply = await send(close);
			if (!reply.isError) this.kv.put(id, { ...window, closed: true });
			return reply;
		} finally {
			this.busy.delete(conversation);
		}
	}
}
