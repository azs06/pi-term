import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { once } from "node:events";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { runtimeServer } from "./agent-runtime.ts";
import { claudeProvider } from "../src/claude-models.ts";

const bundle = await build({ entryPoints: ["test/bench/runtime-worker.ts"], bundle: true, write: false,
	platform: "node", format: "esm", external: ["cloudflare:*", "node:*"] });
const sse = [
	{ type: "message_start", message: { id: "bench", type: "message", role: "assistant", content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
	{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
	{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } },
	{ type: "content_block_stop", index: 0 },
	{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
	{ type: "message_stop" },
].map((event) => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n").join("");

async function listen(server) {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return "http://127.0.0.1:" + server.address().port;
}

async function inspector(mf) {
	const socket = new WebSocket(new URL("/core:user:bench", await mf.getInspectorURL()));
	await once(socket, "open");
	let id = 0;
	const pending = new Map();
	socket.onmessage = ({ data }) => {
		const msg = JSON.parse(data);
		pending.get(msg.id)?.(msg);
		pending.delete(msg.id);
	};
	function call(method) {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("Timeout " + method)), 5000);
			pending.set(++id, ({ result, error }) => {
				clearTimeout(timer);
				if (error) reject(new Error(error.message));
				else resolve(result);
			});
			socket.send(JSON.stringify({ id, method }));
		});
	}
	return { call, close: () => socket.close() };
}

async function run(path, workload) {
	let bytes = 0, hash, received, requests = 0;
	const provider = createServer(async (req, res) => {
		requests++;
		const digest = createHash("sha256");
		for await (const part of req) {
			bytes += part.length;
			digest.update(part);
		}
		received = performance.now();
		hash = digest.digest("hex");
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(sse);
	});
	const endpoint = await listen(provider);
	const claude = claudeProvider();
	const runtime = runtimeServer("benchmark".repeat(4), "fake", { ...claude,
		streamSimple: (model, context, options) => claude.streamSimple(model, context, { ...options,
			maxRetries: 0, fetch: (_url, init) => fetch(endpoint, { method: "POST", body: init.body }) }),
	});
	const directory = await mkdtemp(join(tmpdir(), "pi-bench-"));
	let mf, cdp;
	try {
		const origin = await listen(runtime);
		const startWorker = () => new Miniflare(convertV4MiniflareOptions({
			resourcePersistencePath: directory,
			name: "bench", cf: false, inspectorPort: 0, compatibilityDate: "2026-08-15", compatibilityFlags: ["nodejs_compat"],
			modules: true, script: bundle.outputFiles[0].text, bindings: { RUNTIME: origin, PROVIDER: endpoint },
			durableObjects: { PROBE: { className: "Probe", useSQLite: true } },
		}));
		mf = startWorker();
		const request = async (route) => {
			const response = await mf.dispatchFetch("http://bench/" + route);
			if (!response.ok) throw new Error((await response.text()).slice(0, 500));
			return response.json();
		};
		const tail = await request("seed?" + new URLSearchParams(workload));
		await mf.dispose();
		mf = startWorker();
		await mf.ready;
		cdp = await inspector(mf);
		const heap = () => cdp.call("Runtime.getHeapUsage");
		const before = await heap();
		const samples = [before];
		let done = false;
		const start = performance.now();
		const poll = (async () => {
			while (!done) {
				samples.push(await heap());
				await new Promise((resolve) => setTimeout(resolve, 2));
			}
		})();
		const result = await request(path + "?tail=" + tail).finally(() => { done = true; });
		const end = performance.now();
		await poll;
		samples.push(await heap());
		assert(hash);
		assert.equal(requests, 1);
		assert.equal(result.messages, 2 * workload.rounds + 1);
		assert(result.reads >= result.messages);
		assert(bytes >= workload.rounds * workload.size);
		const peak = Math.max(...samples.map((s) => s.usedSize));
		const backing = Math.max(...samples.map((s) => s.backingStorageSize));
		return { path, ...workload, ...result, bytes, hash, samples: samples.length, baseline: before.usedSize, peak, backing,
			delta: peak - before.usedSize, uploadMs: Math.round(received - start), totalMs: Math.round(end - start) };
	} finally {
		cdp?.close();
		await mf?.dispose();
		await rm(directory, { recursive: true, force: true });
		for (const server of [runtime, provider]) {
			server.close();
			server.closeAllConnections();
		}
	}
}

const repeats = Number(process.argv[2] ?? 3);
assert(Number.isInteger(repeats) && repeats > 0 && repeats <= 20, "Pass 1 to 20 repetitions");
const cases = [
	{ rounds: 8, size: 65536 },
	{ rounds: 256, size: 4096 },
	{ rounds: 48, size: 131072 },
	{ rounds: 24, size: 524288, image: 1 },
];
for (const workload of cases) {
	const results = [];
	for (let trial = 0; trial < repeats; trial++) {
		const pair = [];
		for (const path of trial % 2 ? ["remote", "local"] : ["local", "remote"]) {
			const sample = await run(path, workload);
			console.log(JSON.stringify({ trial, ...sample }));
			pair.push(sample);
			results.push(sample);
		}
		assert.equal(pair[0].hash, pair[1].hash, "Different provider payloads");
	}
	for (const path of ["local", "remote"]) {
		const summary = {};
		for (const key of ["peak", "delta", "backing", "queries", "reads", "uploadMs", "totalMs"]) {
			const values = results.filter((s) => s.path === path).map((s) => s[key]).sort((a, b) => a - b);
			summary[key] = (values[Math.floor(repeats / 2)] + values[Math.floor((repeats - 1) / 2)]) / 2;
		}
		console.log(JSON.stringify({ median: repeats, path, ...workload, ...summary }));
	}
}
