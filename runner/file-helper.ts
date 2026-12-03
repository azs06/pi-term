/**
 * Serves the runner's file methods from inside the same confinement as shell commands (the macOS sandbox, bubblewrap
 * on Linux, or the commands' user in the cloud container), over the IPC channel the runner starts it with. The runner checks every path
 * first; running the operation here makes the kernel enforce the rules too, so a symlink a command swaps in between
 * that check and the operation still cannot reach a protected file.
 */
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT, withCancel } from "@earendil-works/chord/context";
import type { BinaryReader, DirReader, Result, TextLineReader } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { type CallFrame, type CancelFrame, decode, READER_METHODS, type ReaderHandle, type ReaderMethod, type ResultFrame } from "../src/runner/protocol.ts";
import { callArgs, toResultFrame } from "./results.ts";
import type { HelperMethod } from "./confined-files.ts";
import { copyNew, type Destination, downloadFile, type HashedFile, hashFile, readPointerFiles } from "./media-files.ts";
import { readRange, uploadFile } from "./upload.ts";

const MAX_CACHED_ENVS = 64;

const envs = new Map<string, NodeExecutionEnv>();
type AnyReader = TextLineReader | BinaryReader | DirReader;
const readers = new Map<number, AnyReader>();
/** The methods each reader method calls, after its handle: none of them is a `close`, served apart. */
const READER_CALLS: Readonly<Record<Exclude<ReaderMethod, "reader.close">, string>> = {
	"reader.readLine": "readLine",
	"reader.info": "info",
	"reader.read": "read",
	"reader.scanLines": "scanLines",
	"reader.next": "next",
};
const inflight = new Map<number, (reason: string) => void>();
let nextReader = 1;

function envFor(cwd: string): NodeExecutionEnv {
	let env = envs.get(cwd);
	if (env !== undefined) envs.delete(cwd);
	else {
		env = new NodeExecutionEnv({ cwd });
		if (envs.size >= MAX_CACHED_ENVS) envs.delete(envs.keys().next().value!);
	}
	envs.set(cwd, env);
	return env;
}

async function serve(frame: CallFrame, context: Context): Promise<ResultFrame> {
	const args = callArgs(decode(frame.args));
	if ((READER_METHODS as readonly string[]).includes(frame.method)) {
		const handle = (args[0] as ReaderHandle).$reader;
		const reader = readers.get(handle);
		if (reader === undefined) return { type: "result", id: frame.id, thrown: `unknown reader ${handle}` };
		if (frame.method === "reader.close") {
			readers.delete(handle);
			await reader.close(context);
			return { type: "result", id: frame.id, ok: true, value: null };
		}
		// A method of another kind of reader (a line read from a binary reader) is not there.
		const call = (reader as unknown as Record<string, unknown>)[READER_CALLS[frame.method as Exclude<ReaderMethod, "reader.close">]];
		if (typeof call !== "function") return { type: "result", id: frame.id, thrown: `reader ${handle} has no ${frame.method}` };
		return toResultFrame(frame.id, await (call as (...params: unknown[]) => Promise<Result<unknown, unknown>>).call(reader, ...args.slice(1), context));
	}
	const env = envFor(frame.cwd);
	if (frame.method === "openTextLineReader" || frame.method === "openBinaryReader" || frame.method === "openDirReader") {
		const result =
			frame.method === "openTextLineReader"
				? await env.openTextLineReader(args[0] as string, context)
				: frame.method === "openBinaryReader"
					? await env.openBinaryReader(args[0] as string, args[1] as { noFollow?: boolean } | undefined, context)
					: await env.openDirReader(args[0] as string, context);
		if (!result.ok) return toResultFrame(frame.id, result);
		const handle = nextReader++;
		readers.set(handle, result.value);
		return { type: "result", id: frame.id, ok: true, value: { $reader: handle } satisfies ReaderHandle };
	}
	if (frame.method === "exec") return { type: "result", id: frame.id, thrown: "the file helper does not run commands" };
	if (frame.method === "readRange") {
		const [path, offset, length] = args as [string, number, number];
		const absolute = await env.absolutePath(path, context);
		if (!absolute.ok) return toResultFrame(frame.id, absolute);
		return toResultFrame(frame.id, await readRange(absolute.value, offset, length));
	}
	// Notes media (runner/media.ts): asked by the runner itself, never by the agent.
	const own = frame.method as HelperMethod;
	if (own === "hashFile" || own === "downloadFile" || own === "readPointerFiles") {
		const [path, url, expected, destination] = (own === "downloadFile" ? [args[1], args[0], args[2], args[3] ?? null] : [args[0]]) as [string, string, HashedFile, Destination];
		const absolute = await env.absolutePath(path, context);
		if (!absolute.ok) return toResultFrame(frame.id, absolute);
		if (own === "hashFile") return toResultFrame(frame.id, await hashFile(absolute.value));
		if (own === "readPointerFiles") return toResultFrame(frame.id, await readPointerFiles(absolute.value));
		return toResultFrame(frame.id, await downloadFile(url, absolute.value, expected, destination, context.abortSignal));
	}
	if (own === "copyFile") {
		const [from, to] = args as [string, string];
		const source = await env.absolutePath(from, context);
		if (!source.ok) return toResultFrame(frame.id, source);
		const target = await env.absolutePath(to, context);
		if (!target.ok) return toResultFrame(frame.id, target);
		return toResultFrame(frame.id, await copyNew(source.value, target.value));
	}
	if (frame.method === "uploadFile") {
		const [path, url, partSize] = args as [string, string, number];
		const absolute = await env.absolutePath(path, context);
		if (!absolute.ok) return toResultFrame(frame.id, absolute);
		return toResultFrame(frame.id, await uploadFile(absolute.value, url, partSize, context.abortSignal));
	}
	const method = env[frame.method as Exclude<typeof frame.method, ReaderMethod>] as (...params: unknown[]) => Promise<Result<unknown, unknown>>;
	if (typeof method !== "function") return { type: "result", id: frame.id, thrown: `unknown method ${frame.method}` };
	return toResultFrame(frame.id, await method.call(env, ...args, context));
}

process.on("message", async (frame: CallFrame | CancelFrame) => {
	if (frame.type === "cancel") {
		inflight.get(frame.id)?.("cancelled by the agent");
		return;
	}
	const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
	inflight.set(frame.id, cancel);
	let reply: ResultFrame;
	try {
		reply = await serve(frame, context);
	} catch (error) {
		reply = { type: "result", id: frame.id, thrown: error instanceof Error ? error.message : String(error) };
	} finally {
		inflight.delete(frame.id);
	}
	process.send?.(reply);
});

// The runner went away (or replaced this helper): nothing more will be asked.
process.on("disconnect", () => process.exit(0));
