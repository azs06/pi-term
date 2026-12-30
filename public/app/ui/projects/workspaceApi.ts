import { MAX_ATTACHMENT_BYTES } from "../../lib/files.ts";
import { authHeaders } from "../../store/queries.ts";

export const CLOUD_ROOT = "/home/pi/workspace";

export type WorkspaceEntry = {
	readonly name: string;
	readonly path: string;
	readonly kind: string;
	readonly size?: number;
	readonly mtimeMs?: number;
};

export type WorkspaceList = {
	readonly path: string;
	readonly entries: readonly WorkspaceEntry[];
	readonly more: boolean;
	readonly hasDeleted?: boolean;
};

export type WorkspaceRead = {
	readonly path: string;
	readonly text: string;
	readonly size: number;
	readonly mtimeMs: number;
};

export type WorkspaceSaveResult = {
	readonly path: string;
	readonly size?: number;
	readonly mtimeMs?: number;
};

export type WorkspaceVersion = {
	readonly id: number;
	readonly path: string;
	readonly size: number;
	readonly at: number;
	readonly by: string;
	readonly how: "replaced" | "deleted";
	readonly batch: string;
};

export type WorkspaceDeletedBatch = {
	readonly batch: string;
	readonly at: number;
	readonly by: string;
	readonly count: number;
	readonly sample: readonly string[];
	readonly id?: number;
	readonly size?: number;
};

export class WorkspaceConflictError extends Error {
	constructor(message: string) {
		super(message);
	}
}

export function workspaceRawUrl(path: string, download = false): string {
	const params = new URLSearchParams({ path });
	if (download) params.set("download", "1");
	return `/workspace/raw?${params.toString()}`;
}

/** Whether a request was refused because of what is there already ("EEXIST"), or still inside ("ENOTEMPTY"). */
export function refusedFor(error: unknown, code: "EEXIST" | "ENOTEMPTY"): boolean {
	return error instanceof Error && (error as { code?: unknown }).code === code;
}

async function readJson<T>(response: Response): Promise<T> {
	const body = (await response.json().catch(() => ({}))) as { error?: string; code?: string };
	if (!response.ok) {
		if (response.status === 409 && body.code === "CONFLICT") throw new WorkspaceConflictError(body.error ?? "Changed since opened");
		throw Object.assign(new Error(body.error ?? `${response.status}`), { code: body.code });
	}
	return body as T;
}

export async function workspaceList(path = CLOUD_ROOT): Promise<WorkspaceList> {
	const response = await fetch(`/workspace/list?${new URLSearchParams({ path }).toString()}`, { headers: authHeaders() });
	return readJson<WorkspaceList>(response);
}

export async function workspaceRead(path: string): Promise<WorkspaceRead> {
	const response = await fetch(`/workspace/read?${new URLSearchParams({ path }).toString()}`, { headers: authHeaders() });
	return readJson<WorkspaceRead>(response);
}

export async function workspaceSave(
	path: string,
	content: string | Blob | Uint8Array,
	options: { exclusive?: boolean; parents?: boolean; expected?: { mtimeMs: number; size: number } } = {},
): Promise<WorkspaceSaveResult> {
	const byteLength = typeof content === "string" ? new TextEncoder().encode(content).byteLength : content instanceof Blob ? content.size : content.byteLength;
	if (byteLength > MAX_ATTACHMENT_BYTES) throw new Error("Files up to 95 MB only.");
	const params = new URLSearchParams({ path });
	if (options.exclusive) params.set("exclusive", "1");
	if (options.parents) params.set("parents", "1");
	const extra: Record<string, string> = {
		"content-type": typeof content === "string" ? "text/plain; charset=utf-8" : "application/octet-stream",
	};
	if (options.expected) {
		extra["x-expected-mtime"] = String(options.expected.mtimeMs);
		extra["x-expected-size"] = String(options.expected.size);
	}
	const body: BodyInit = content instanceof Uint8Array ? (content as Uint8Array<ArrayBuffer>) : content;
	const response = await fetch(`/workspace/file?${params.toString()}`, { method: "PUT", headers: authHeaders(extra), body });
	return readJson<WorkspaceSaveResult>(response);
}

export async function workspaceMkdir(path: string, recursive = false): Promise<{ path: string }> {
	const response = await fetch("/workspace/mkdir", {
		method: "POST",
		headers: authHeaders({ "content-type": "application/json" }),
		body: JSON.stringify({ path, recursive }),
	});
	return readJson<{ path: string }>(response);
}

export async function workspaceRename(from: string, to: string): Promise<{ from: string; to: string }> {
	const response = await fetch("/workspace/rename", {
		method: "POST",
		headers: authHeaders({ "content-type": "application/json" }),
		body: JSON.stringify({ from, to }),
	});
	return readJson<{ from: string; to: string }>(response);
}

export async function workspaceDelete(path: string, recursive = false): Promise<{ deleted: boolean; batch: string }> {
	const params = new URLSearchParams({ path });
	if (recursive) params.set("recursive", "1");
	const response = await fetch(`/workspace/file?${params.toString()}`, { method: "DELETE", headers: authHeaders() });
	return readJson<{ deleted: boolean; batch: string }>(response);
}

export async function workspaceVersions(path: string): Promise<readonly WorkspaceVersion[]> {
	const response = await fetch(`/workspace/versions?${new URLSearchParams({ path }).toString()}`, { headers: authHeaders() });
	return (await readJson<{ versions: WorkspaceVersion[] }>(response)).versions;
}

export async function workspaceReadVersion(id: number): Promise<{ version: WorkspaceVersion; text: string }> {
	const response = await fetch(`/workspace/version?${new URLSearchParams({ id: String(id) }).toString()}`, { headers: authHeaders() });
	return readJson<{ version: WorkspaceVersion; text: string }>(response);
}

export async function workspaceDeleted(path = CLOUD_ROOT): Promise<readonly WorkspaceDeletedBatch[]> {
	const response = await fetch(`/workspace/deleted?${new URLSearchParams({ path }).toString()}`, { headers: authHeaders() });
	return (await readJson<{ batches: WorkspaceDeletedBatch[] }>(response)).batches;
}

export async function workspaceRestore(id: number): Promise<{ path: string }> {
	const response = await fetch("/workspace/restore", {
		method: "POST",
		headers: authHeaders({ "content-type": "application/json" }),
		body: JSON.stringify({ id }),
	});
	return readJson<{ path: string }>(response);
}

export async function workspaceRestoreBatch(batch: string): Promise<{ paths: string[] }> {
	const response = await fetch("/workspace/restore-batch", {
		method: "POST",
		headers: authHeaders({ "content-type": "application/json" }),
		body: JSON.stringify({ batch }),
	});
	return readJson<{ paths: string[] }>(response);
}
