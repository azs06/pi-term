import { SkillInputError } from "./store.ts";

/**
 * Minimal, dependency-free ZIP reader for Cloudflare Workers & Node (Web Streams `DecompressionStream("deflate-raw")`).
 * Enforces strict zip-bomb, file count, path traversal, and symlink protections so external skill bundles can be
 * inspected and extracted safely inside the Worker.
 */

export const MAX_ZIP_COMPRESSED_BYTES = 2 * 1024 * 1024;
export const MAX_ZIP_UNCOMPRESSED_BYTES = 4 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 120;
export const MAX_ZIP_ENTRY_BYTES = 512 * 1024;

export type ZipEntry = {
	readonly path: string;
	readonly bytes: Uint8Array;
};

const SIG_EOCD = 0x06054b50;
const SIG_CD = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

const decoder = new TextDecoder();

export async function unzipEntries(archive: Uint8Array): Promise<ZipEntry[]> {
	if (archive.byteLength > MAX_ZIP_COMPRESSED_BYTES) {
		throw new SkillInputError(`ZIP archive exceeds ${Math.floor(MAX_ZIP_COMPRESSED_BYTES / 1024 / 1024)} MB limit`);
	}
	if (archive.byteLength < 22) throw new SkillInputError("Not a valid ZIP archive");

	const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
	const eocdOffset = findEocd(view, archive.byteLength);
	if (eocdOffset < 0) throw new SkillInputError("Not a valid ZIP archive (missing end of central directory)");

	const totalEntries = view.getUint16(eocdOffset + 10, true);
	const cdSize = view.getUint32(eocdOffset + 12, true);
	const cdOffset = view.getUint32(eocdOffset + 16, true);
	if (totalEntries > MAX_ZIP_ENTRIES * 2) throw new SkillInputError(`ZIP archive has too many entries (${totalEntries})`);
	if (cdOffset + cdSize > archive.byteLength) throw new SkillInputError("Corrupt ZIP central directory");

	const entries: ZipEntry[] = [];
	let totalUncompressed = 0;
	let pos = cdOffset;

	for (let i = 0; i < totalEntries; i++) {
		if (pos + 46 > archive.byteLength) throw new SkillInputError("Truncated ZIP central directory entry");
		if (view.getUint32(pos, true) !== SIG_CD) throw new SkillInputError("Invalid ZIP central directory signature");

		const flags = view.getUint16(pos + 8, true);
		const method = view.getUint16(pos + 10, true);
		const compSize = view.getUint32(pos + 20, true);
		const uncompSize = view.getUint32(pos + 24, true);
		const nameLen = view.getUint16(pos + 28, true);
		const extraLen = view.getUint16(pos + 30, true);
		const commentLen = view.getUint16(pos + 32, true);
		const externalAttr = view.getUint32(pos + 38, true);
		const localOffset = view.getUint32(pos + 42, true);

		const nameStart = pos + 46;
		const nameEnd = nameStart + nameLen;
		if (nameEnd > archive.byteLength) throw new SkillInputError("Truncated ZIP entry filename");
		const rawName = decoder.decode(archive.subarray(nameStart, nameEnd));
		pos = nameEnd + extraLen + commentLen;

		if (flags & 0x01) throw new SkillInputError("Encrypted ZIP archives are not supported");
		// Skip directories and macOS resource forks.
		if (rawName.endsWith("/")) continue;
		const normalized = rawName.replace(/\\/g, "/");
		if (normalized.startsWith("__MACOSX/") || normalized.split("/").some((seg) => seg === ".DS_Store" || seg === "__MACOSX")) continue;
		// Reject Unix symlinks (mode 0120000 in upper 16 bits of external attributes).
		const unixMode = (externalAttr >>> 16) & 0o170000;
		if (unixMode === 0o120000) throw new SkillInputError(`ZIP archive contains a symlink (${rawName}), which is not allowed`);

		if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized) || normalized.split("/").some((seg) => seg === "..")) {
			throw new SkillInputError(`ZIP entry has unsafe path: ${rawName}`);
		}
		if (entries.length >= MAX_ZIP_ENTRIES) throw new SkillInputError(`ZIP archive has more than ${MAX_ZIP_ENTRIES} files`);
		if (uncompSize > MAX_ZIP_ENTRY_BYTES) {
			throw new SkillInputError(`ZIP file ${rawName} exceeds ${Math.floor(MAX_ZIP_ENTRY_BYTES / 1024)} KB limit`);
		}

		// Locate data via local header.
		if (localOffset + 30 > archive.byteLength || view.getUint32(localOffset, true) !== SIG_LOCAL) {
			throw new SkillInputError(`Invalid ZIP local header for ${rawName}`);
		}
		const localNameLen = view.getUint16(localOffset + 26, true);
		const localExtraLen = view.getUint16(localOffset + 28, true);
		const dataStart = localOffset + 30 + localNameLen + localExtraLen;
		const dataEnd = dataStart + compSize;
		if (dataEnd > archive.byteLength) throw new SkillInputError(`Truncated ZIP data for ${rawName}`);
		const compressed = archive.subarray(dataStart, dataEnd);

		let bytes: Uint8Array;
		if (method === 0) {
			bytes = compressed.slice();
		} else if (method === 8) {
			bytes = await inflateRawCapped(compressed, MAX_ZIP_ENTRY_BYTES);
		} else {
			throw new SkillInputError(`Unsupported ZIP compression method ${method} for ${rawName}`);
		}

		totalUncompressed += bytes.byteLength;
		if (totalUncompressed > MAX_ZIP_UNCOMPRESSED_BYTES) {
			throw new SkillInputError(`ZIP uncompressed size exceeds ${Math.floor(MAX_ZIP_UNCOMPRESSED_BYTES / 1024 / 1024)} MB limit`);
		}
		entries.push({ path: normalized, bytes });
	}

	return entries;
}

function findEocd(view: DataView, length: number): number {
	const minOffset = Math.max(0, length - 65557);
	for (let i = length - 22; i >= minOffset; i--) {
		if (view.getUint32(i, true) === SIG_EOCD) return i;
	}
	return -1;
}

async function inflateRawCapped(compressed: Uint8Array, maxBytes: number): Promise<Uint8Array> {
	const stream = new Blob([compressed.slice()]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel();
				throw new SkillInputError(`Decompressed file exceeds ${Math.floor(maxBytes / 1024)} KB limit`);
			}
			chunks.push(value);
		}
	} catch (error) {
		if (error instanceof SkillInputError) throw error;
		throw new SkillInputError("Failed to decompress ZIP entry");
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}
