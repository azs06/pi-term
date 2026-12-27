/** Trusted inference process. It owns no conversation state and has no tools or credentials for the Worker. */
import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Message, Provider, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { RuntimeScheduler, schedule } from "./runtime-scheduler.ts";
import { RuntimeRounds } from "./runtime-rounds.ts";
import { claudeProvider } from "../src/claude-models.ts";
import { readBlocks } from "../src/runtime/blocks.ts";
import { ATTEMPT_HEADER, EXPIRES_HEADER, LEASE_MS, type Attempt, type Constraints, type Boundary, SCHEDULE_PATH, type Round, frame, frames, generationOptions, MAX_FRAME, MAX_MESSAGES, MAX_PROGRESS, MAX_REQUEST, MEDIA, MODEL, PATH, SUMMARY_CHARS, SUMMARY_PATH } from "../src/runtime/protocol.ts";

async function readRequest(req: IncomingMessage) {
	let count = 0;
	let round: Round | undefined;
	let constraints: Constraints | undefined;
	let options: SimpleStreamOptions | undefined;
	const messages: Message[] = [];
	const input = frames(req, MAX_REQUEST);
	for await (const line of input) {
		if (!line || typeof line !== "object") throw new Error("Invalid frame");
		if (!options) {
			const header = line as { count: number; constraints?: Constraints; round?: Round; options: SimpleStreamOptions };
			count = header.count;
			round = header.round;
			constraints = header.constraints;
			if (!Number.isInteger(count) || count < 1 || count > MAX_MESSAGES || !header.options) throw new Error("Invalid header");
			options = generationOptions(header.options);
		} else {
			const message = "blocks" in line ? await readBlocks(line, input) : line as Message;
			if (messages.length >= count || !["system", "user", "assistant", "toolResult"].includes(message.role)) throw new Error("Invalid message");
			messages.push(message);
		}
	}
	if (!options || count !== messages.length) throw new Error("Incomplete request");
	return { messages, options, round, constraints };
}

/** Reassemble one exact user message, including surrogate pairs split between chunks. */
async function readSummary(req: IncomingMessage) {
	const input = frames(req, MAX_REQUEST);
	const { value } = await input.next();
	const header = value as { system: Message; options: SimpleStreamOptions; timestamp: number; chars: number };
	if (header?.system?.role !== "system" || !header.options || !Number.isFinite(header.timestamp) ||
		!Number.isInteger(header.chars) || header.chars <= 0 || header.chars > MAX_REQUEST) throw new Error("Invalid summary header");
	let left = header.chars;
	const parts: string[] = [];
	for await (const part of input) {
		if (typeof part !== "string" || !left || part.length !== Math.min(left, SUMMARY_CHARS)) throw new Error("Invalid summary chunk");
		parts.push(part);
		left -= part.length;
	}
	if (left) throw new Error("Incomplete summary");
	const user: Message = { role: "user", timestamp: header.timestamp, content: [{ type: "text", text: parts.join("") }] };
	return { messages: [header.system, user], options: generationOptions(header.options) };
}

export function runtimeServer(token: string, apiKey: string, provider: Provider = claudeProvider()) {
	if (token.length < 32 || !apiKey) throw new Error("Set AGENT_RUNTIME_TOKEN (at least 32 characters) and ANTHROPIC_API_KEY");
	const expected = Buffer.from("Bearer " + token);
	const model = provider.getModels().find((item) => item.id === MODEL);
	if (!model) throw new Error("Missing runtime model");
	// Process-local replay protection. Retain only opaque IDs until expiry, never prompts or replies.
	const seen = new Map<string, number>();
	const rounds = new RuntimeRounds();
	const scheduler = new RuntimeScheduler();
	let active = 0;
	async function run(req: IncomingMessage, res: ServerResponse, attempt: Attempt) {
		const cancel = new AbortController();
		res.once("close", () => cancel.abort());
		const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(Math.max(0, attempt.expires - Date.now()))]);
		// Control decisions never queue behind provider calls or hold a slot during approvals.
		if (req.url === SCHEDULE_PATH) {
			const input = frames(req, MAX_FRAME);
			const first = await input.next();
			if (first.done || !(await input.next()).done) throw new Error("Invalid schedule");
			signal.throwIfAborted();
			if (Date.now() >= attempt.expires) throw new Error("Schedule expired");
			const decision = schedule(first.value as Boundary);
			res.writeHead(200, { "Content-Type": MEDIA, "Cache-Control": "no-store" });
			res.end(frame({ attempt: attempt.id, ...decision }));
			return;
		}
		await scheduler.run(signal, () => generateStep(req, res, attempt, signal));
	}
	async function generateStep(req: IncomingMessage, res: ServerResponse, attempt: Attempt, signal: AbortSignal) {
		const summary = req.url === SUMMARY_PATH;
		const input = await (summary ? readSummary(req) : readRequest(req));
		const { messages, options } = input;
		signal.throwIfAborted();
		if (Date.now() >= attempt.expires) throw new Error("Runtime attempt expired during upload");
		async function generate() {
			res.writeHead(200, { "Content-Type": MEDIA, "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
			res.flushHeaders();
			const stream = provider.streamSimple(model!, normalizeContext({ messages }), { ...options, signal, apiKey });
			// Full snapshots are sampled, so the Worker never needs to parse partial JSON arguments or retain a delta log.
			let next = 0;
			let remaining = MAX_PROGRESS;
			for await (const event of stream) {
				signal.throwIfAborted();
				if (summary || !remaining || !("partial" in event) || !event.partial.content.length || Date.now() < next) continue;
				next = Date.now() + 250;
				const bytes = frame({ attempt: attempt.id, type: "partial", message: event.partial });
				if (bytes.length > remaining) {
					remaining = 0;
					continue;
				}
				remaining -= bytes.length;
				if (!res.write(bytes)) await once(res, "drain", { signal });
			}
			const message = await stream.result();
			signal.throwIfAborted();
			return message;
		}
		const decision = "round" in input
			? await rounds.advance(input.round, options.sessionId, messages, signal, generate)
			: { type: "final", message: await generate() };
		res.end(frame({ attempt: attempt.id, ...decision,
			plan: "constraints" in input && input.constraints ? scheduler.plan(decision.message, input.constraints) : undefined }));
	}
	const server = createServer((req, res) => {
		const auth = Buffer.from(req.headers.authorization ?? "");
		if (req.method !== "POST" || (req.url !== PATH && req.url !== SUMMARY_PATH && req.url !== SCHEDULE_PATH) || req.headers["content-type"] !== MEDIA ||
			auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
			res.writeHead(403, { Connection: "close" }).end();
			return;
		}
		const id = req.headers[ATTEMPT_HEADER];
		const expires = Number(req.headers[EXPIRES_HEADER]);
		const now = Date.now();
		if (typeof id !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id) ||
			!Number.isSafeInteger(expires) || expires <= now || expires > now + LEASE_MS + 5_000) {
			res.writeHead(400, { Connection: "close" }).end();
			return;
		}
		for (const [key, until] of seen) if (until <= now) seen.delete(key);
		if (seen.has(id)) {
			res.writeHead(409, { Connection: "close" }).end();
			return;
		}
		if (active >= (req.url === SCHEDULE_PATH ? 24 : 20) || seen.size >= 4096) {
			res.writeHead(503, { Connection: "close" }).end();
			return;
		}
		seen.set(id, expires);
		active++;
		void run(req, res, { id, expires }).catch(() => {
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
