import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID as main, type EntryId } from "@earendil-works/pi-durable";
import { deriveContext } from "../../node_modules/@earendil-works/pi-durable/dist/harness/context.js";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openDurableObjectStorage } from "../../src/storage/do-sqlite.ts";
import { claudeProvider } from "../../src/claude-models.ts";
import { mainTranscript } from "../../src/runtime/transcript.ts";
import { remoteGeneration } from "../../src/runtime/client.ts";
import { MODEL } from "../../src/runtime/protocol.ts";

type Env = { PROBE: DurableObjectNamespace; RUNTIME: string; PROVIDER: string };
const provider = claudeProvider();
const model = provider.getModels().find((m) => m.id === MODEL)!;

export class Probe extends DurableObject<Env> {
	async fetch(request: Request) {
		const { pathname, searchParams } = new URL(request.url);
		const storage = this.ctx.storage;
		const sql = storage.sql;
		let reads = 0, queries = 0;
		// The serial adapter consumes each cursor before the next statement. Reading
		// rowsRead at exec time would count only the first row of a multi-row scan.
		let last: { readonly rowsRead: number } | undefined;
		function count() {
			if (last) reads += last.rowsRead;
			last = undefined;
		}
		const measured = new Proxy(sql, {
			get(target, prop) {
				if (prop !== "exec") return Reflect.get(target, prop, target);
				return (query: string, ...args: SqlStorageValue[]) => {
					count();
					last = target.exec(query, ...args);
					queries++;
					return last;
				};
			},
		});
		const db = await openDurableObjectStorage(new Proxy(storage, {
			get(target, prop) {
				if (prop === "sql") return measured;
				const value = Reflect.get(target, prop, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		}));
		if (pathname === "/seed") {
			const rounds = Number(searchParams.get("rounds"));
			const size = Number(searchParams.get("size"));
			const image = searchParams.has("image");
			// Seed the pinned adapter's read tables only. The measured run never writes.
			sql.exec("INSERT OR IGNORE INTO conversations (id, record) VALUES (?, ?)", main, JSON.stringify({ id: main }));
			let id = 1;
			function add(message: unknown) {
				const record = JSON.stringify({ id: ++id, conversationId: main, kind: "bench", model: [message] });
				sql.exec("INSERT INTO entries (id, conversation_id, commit_seq, record) VALUES (?, ?, 1, ?)", id, main, record);
			}
			add({ role: "user", content: "Inspect the files.", timestamp: 1 });
			for (let i = 0; i < rounds; i++) {
				const call = "tool_" + i;
				add({ ...fauxAssistantMessage([fauxToolCall("read", { path: "file-" + i }, { id: call })], { stopReason: "toolUse" }),
					api: model.api, model: model.id, provider: model.provider, timestamp: 2 * i + 2 });
				const value = String.fromCharCode(65 + i % 26).repeat(size);
				add({ role: "toolResult", toolName: "read", toolCallId: call, isError: false, timestamp: 2 * i + 3,
					content: [image ? { type: "image", data: value, mimeType: "image/png" } : { type: "text", text: value }] });
			}
			await storage.sync();
			return Response.json(id);
		}
		count();
		queries = reads = 0;
		const tail = Number(searchParams.get("tail")) as EntryId;
		const remote = pathname === "/remote";
		const view = await (remote ? mainTranscript(db, ctx, tail) : deriveContext(db, main, { tail, head: undefined }, ctx));
		const messages = [...view.messages];
		const options = { sessionId: "benchmark", maxTokens: 128 };
		const answer = remote ? remoteGeneration({
			origin: "https://runtime.invalid", token: "benchmark".repeat(4),
			fetch: (url, init) => fetch(this.env.RUNTIME + new URL(String(url)).pathname, init),
			constraints: { serial: [], retryBaseMs: 2000 },
		}, model, { messages }, options) : provider.streamSimple(model, normalizeContext({ messages }), {
			...options, apiKey: "fake", maxRetries: 0, fetch: (_url, init) => fetch(this.env.PROVIDER, { method: "POST", body: init?.body }),
		});
		const result = await answer.result();
		if (result.stopReason !== "stop") throw new Error(result.errorMessage ?? "Unexpected provider response");
		count();
		if (!result.content.some((part) => part.type === "text" && part.text === "OK")) throw new Error("Missing benchmark answer");
		return Response.json({ queries, reads, messages: messages.length });
	}
}

export default {
	fetch(request: Request, env: Env) {
		return env.PROBE.get(env.PROBE.idFromName("main")).fetch(request);
	},
};
