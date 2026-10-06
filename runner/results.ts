import { ExecutionError, FileError, type Result } from "@earendil-works/pi-durable/env";
import { encode, type ResultFrame, type WireError } from "../src/runner/protocol.ts";

function toWireError(error: unknown): WireError | undefined {
	if (error instanceof FileError) return { kind: "file", code: error.code, message: error.message, path: error.path };
	if (error instanceof ExecutionError) {
		return { kind: "exec", code: error.code, message: error.message, spillPath: error.spillPath };
	}
	return undefined;
}

export function toResultFrame(id: number, result: Result<unknown, unknown>): ResultFrame {
	if (result.ok) return { type: "result", id, ok: true, value: encode(result.value) };
	const error = toWireError(result.error);
	return error ? { type: "result", id, ok: false, error } : { type: "result", id, thrown: String(result.error) };
}

/** Arrays cross the wire with `undefined` encoded as null; methods expect undefined for omitted options. */
export function callArgs(args: unknown): unknown[] {
	return (args as unknown[]).map((arg) => (arg === null ? undefined : arg));
}
