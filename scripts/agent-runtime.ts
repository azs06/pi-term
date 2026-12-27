/** Trusted inference process. It owns no conversation state and has no tools or credentials for the Worker. */
import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Message, Provider, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { claudeProvider } from "../src/claude-models.ts";
import { frame, frames, generationOptions, MAX_MESSAGES, MAX_PROGRESS, MAX_REQUEST, MEDIA, MODEL, PATH } from "../src/runtime/protocol.ts";

async function readRequest(req: IncomingMessage) {
	let count = 0;
	let options: SimpleStreamOptions | undefined;
	const messages: Message[] = [];
	for await (const line of frames(req, MAX_REQUEST)) {
		if (!line || typeof line !== "object") throw new Error("Invalid frame");
		if (!options) {
			const header = line as { count: number; options: SimpleStreamOptions };
			count = header.count;
			if (!Number.isInteger(count) || count < 1 || count > MAX_MESSAGES || !header.options) throw new Error("Invalid header");
			options = generationOptions(header.options);
		} else {
			const message = line as Message;
			if (messages.length >= count || !["system", "user", "assistant", "toolResult"].includes(message.role)) throw new Error("Invalid message");
			messages.push(message);
		}
	}
	if (!options || count !== messages.length) throw new Error("Incomplete request");
	return { messages, options };
}

export function runtimeServer(token: string, apiKey: string, provider: Provider = claudeProvider()) {
	if (token.length < 32 || !apiKey) throw new Error("Set AGENT_RUNTIME_TOKEN (at least 32 characters) and ANTHROPIC_API_KEY");
	const expected = Buffer.from("Bearer " + token);
	const model = provider.getModels().find((item) => item.id === MODEL);
	if (!model) throw new Error("Missing runtime model");
	let active = 0;
	async function run(req: IncomingMessage, res: ServerResponse) {
		const cancel = new AbortController();
		res.once("close", () => cancel.abort());
		const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(10 * 60_000)]);
		const { messages, options } = await readRequest(req);
		signal.throwIfAborted();
		res.writeHead(200, { "Content-Type": MEDIA, "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
		res.flushHeaders();
		const stream = provider.streamSimple(model!, normalizeContext({ messages }), { ...options, signal, apiKey });
		// Full snapshots are sampled, so the Worker never needs to parse partial JSON arguments or retain a delta log.
		let next = 0;
		let remaining = MAX_PROGRESS;
		for await (const event of stream) {
			signal.throwIfAborted();
			if (!remaining || !("partial" in event) || !event.partial.content.length || Date.now() < next) continue;
			next = Date.now() + 250;
			const bytes = frame({ type: "partial", message: event.partial });
			if (bytes.length > remaining) {
				remaining = 0;
				continue;
			}
			remaining -= bytes.length;
			if (!res.write(bytes)) await once(res, "drain", { signal });
		}
		const message = await stream.result();
		signal.throwIfAborted();
		res.end(frame({ type: "final", message }));
	}
	const server = createServer((req, res) => {
		const auth = Buffer.from(req.headers.authorization ?? "");
		if (req.method !== "POST" || req.url !== PATH || req.headers["content-type"] !== MEDIA ||
			auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
			res.writeHead(403, { Connection: "close" }).end();
			return;
		}
		if (active >= 4) {
			res.writeHead(503, { Connection: "close" }).end();
			return;
		}
		active++;
		void run(req, res).catch(() => {
			if (res.headersSent) res.destroy();
			else res.writeHead(400, { Connection: "close" }).end();
		}).finally(() => { active--; });
	});
	server.requestTimeout = 60_000;
	return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const server = runtimeServer(process.env.AGENT_RUNTIME_TOKEN ?? "", process.env.ANTHROPIC_API_KEY ?? "");
	server.listen(Number(process.env.PORT ?? 8789), "127.0.0.1");
}
