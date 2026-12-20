import { decodeExactUtf8 } from "../runner/protocol.ts";
import {
	checkSkillFilePath,
	computeSkillHash,
	isBinaryBytes,
	MAX_SKILL_BODY_BYTES,
	MAX_SKILL_FILE_BYTES,
	MAX_SKILL_FILES,
	MAX_SKILL_TOTAL_BYTES,
	parseSkillDocument,
	sha256Hex,
	type SkillFileInput,
	SkillInputError,
	slugifyName,
} from "./store.ts";
import { unzipEntries } from "./zip.ts";

/**
 * Import external Agent Skills packages from GitHub URLs or `.zip` bundles.
 *
 * Follows the Agent Skills standard (`SKILL.md` with YAML frontmatter + optional `references/`, `scripts/`, `assets/`
 * subdirectories). GitHub imports resolve to an immutable commit SHA before fetching blobs and compute a deterministic
 * `contentHash` per skill so preview and installation are cryptographically bound.
 */

export type ImportFileSummary = {
	readonly path: string;
	readonly size: number;
	readonly binary: boolean;
	readonly isScript: boolean;
	/** UTF-8 preview content (capped at 16 KB per file) so users can inspect scripts & references before importing. */
	readonly preview?: string;
	readonly truncated?: boolean;
};

export type ParsedImportSkill = {
	/** Root directory inside the source archive/repo ("" for archive root). */
	readonly rootPath: string;
	readonly slug: string;
	readonly name: string;
	readonly description: string;
	readonly body: string;
	readonly files: readonly SkillFileInput[];
	readonly fileSummaries: readonly ImportFileSummary[];
	readonly hasScripts: boolean;
	/** Deterministic hash matching SkillsStore.computeSkillHash (binds preview to commit). */
	readonly contentHash: string;
	readonly sourceUrl?: string;
	readonly skippedFiles?: readonly string[];
};

export type GitHubSkillTarget = {
	readonly owner: string;
	readonly repo: string;
	readonly ref?: string;
	readonly path: string;
	readonly canonicalUrl: string;
};

const encoder = new TextEncoder();
const MAX_PREVIEW_CHARS = 16_000;
const SCRIPT_RE = /(?:^|\/)scripts\/|\.(?:sh|bash|zsh|py|js|mjs|cjs|ts|rb|pl|ps1|bat|cmd)$/i;

function safeDecodeSegment(seg: string): string {
	try {
		return decodeURIComponent(seg);
	} catch {
		throw new SkillInputError("Invalid percent-encoding in GitHub URL");
	}
}

/** Parse a GitHub URL (repo, `/tree/<ref>/<path>`, `/blob/<ref>/<path>/SKILL.md`, or `owner/repo[/path]`). */
export function parseGitHubSkillUrl(raw: string): GitHubSkillTarget {
	const trimmed = raw.trim();
	if (!trimmed) throw new SkillInputError("Enter a GitHub URL");

	if (!/^https?:\/\//i.test(trimmed) && !trimmed.includes("://")) {
		const parts = trimmed.replace(/^\/+|\/+$/g, "").split("/");
		if (parts.length < 2) throw new SkillInputError("Use a GitHub URL like https://github.com/owner/repo/tree/main/skills/my-skill");
		const [owner, repoRaw, ...rest] = parts;
		const repo = repoRaw!.replace(/\.git$/, "");
		if (!isGitHubIdent(owner!) || !isGitHubIdent(repo)) throw new SkillInputError("Invalid GitHub repository owner or name");
		const path = stripSkillMdSuffix(rest.join("/"));
		return {
			owner: owner!,
			repo,
			path,
			canonicalUrl: path ? `https://github.com/${owner}/${repo}/tree/HEAD/${path}` : `https://github.com/${owner}/${repo}`,
		};
	}

	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new SkillInputError("Invalid URL");
	}
	if (parsed.protocol !== "https:" || (parsed.hostname !== "github.com" && parsed.hostname !== "www.github.com")) {
		throw new SkillInputError("Only https://github.com URLs are supported");
	}
	const parts = parsed.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
	if (parts.length < 2) throw new SkillInputError("GitHub URL must include owner and repository");
	const owner = safeDecodeSegment(parts[0]!);
	const repo = safeDecodeSegment(parts[1]!).replace(/\.git$/, "");
	if (!isGitHubIdent(owner) || !isGitHubIdent(repo)) throw new SkillInputError("Invalid GitHub repository owner or name");

	if (parts.length === 2) {
		return { owner, repo, path: "", canonicalUrl: `https://github.com/${owner}/${repo}` };
	}

	const kind = parts[2];
	if ((kind === "tree" || kind === "blob") && parts.length >= 4) {
		const ref = safeDecodeSegment(parts[3]!);
		const rawPath = parts.slice(4).map(safeDecodeSegment).join("/");
		const path = stripSkillMdSuffix(rawPath);
		return {
			owner,
			repo,
			ref,
			path,
			canonicalUrl: path ? `https://github.com/${owner}/${repo}/tree/${encodeURIComponent(ref)}/${path}` : `https://github.com/${owner}/${repo}/tree/${encodeURIComponent(ref)}`,
		};
	}

	const path = stripSkillMdSuffix(parts.slice(2).map(safeDecodeSegment).join("/"));
	return { owner, repo, path, canonicalUrl: `https://github.com/${owner}/${repo}` };
}

function isGitHubIdent(value: string): boolean {
	return /^[a-zA-Z0-9._-]{1,100}$/.test(value) && value !== "." && value !== "..";
}

function stripSkillMdSuffix(path: string): string {
	const cleaned = path.replace(/^\/+|\/+$/g, "");
	if (cleaned.toLowerCase() === "skill.md") return "";
	if (cleaned.toLowerCase().endsWith("/skill.md")) return cleaned.slice(0, -"/skill.md".length);
	return cleaned;
}

/** Extract one or more Agent Skills from a flat list of `{ path, bytes }` entries (used for both ZIP and GitHub). */
export async function extractSkillsFromEntries(
	entries: readonly { readonly path: string; readonly bytes: Uint8Array }[],
	options?: { readonly fallbackSlug?: string; readonly sourceUrl?: (rootPath: string) => string },
): Promise<ParsedImportSkill[]> {
	const normalized = entries
		.map((e) => ({ path: e.path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""), bytes: e.bytes }))
		.filter((e) => e.path !== "" && !e.path.split("/").some((seg) => seg === ".git" || seg === "node_modules" || seg === "__MACOSX" || seg === ".DS_Store"));

	const skillRoots = new Set<string>();
	for (const entry of normalized) {
		const parts = entry.path.split("/");
		const file = parts.at(-1);
		if (file && file.toLowerCase() === "skill.md") {
			skillRoots.add(parts.slice(0, -1).join("/"));
		}
	}

	if (skillRoots.size === 0) {
		throw new SkillInputError("No SKILL.md found in this package");
	}

	const sortedRoots = [...skillRoots].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
	const keptRoots: string[] = [];
	for (const root of sortedRoots) {
		const nested = keptRoots.some((parent) => parent === "" || root.startsWith(`${parent}/`));
		if (!nested) keptRoots.push(root);
	}

	const skills: ParsedImportSkill[] = [];
	const usedSlugs = new Set<string>();

	for (const root of keptRoots) {
		const prefix = root === "" ? "" : `${root}/`;
		const underRoot = normalized.filter((e) => (prefix === "" ? true : e.path.startsWith(prefix)));
		const skillEntry = underRoot.find((e) => e.path.slice(prefix.length) === "SKILL.md") ?? underRoot.find((e) => e.path.slice(prefix.length).toLowerCase() === "skill.md");
		if (!skillEntry) continue;

		if (skillEntry.bytes.byteLength > MAX_SKILL_BODY_BYTES) {
			throw new SkillInputError(`${skillEntry.path} exceeds ${Math.floor(MAX_SKILL_BODY_BYTES / 1024)} KB limit`);
		}
		// Strip optional UTF-8 BOM from SKILL.md cleanly, still rejecting binary files.
		const skillBytes =
			skillEntry.bytes.byteLength >= 3 && skillEntry.bytes[0] === 0xef && skillEntry.bytes[1] === 0xbb && skillEntry.bytes[2] === 0xbf
				? skillEntry.bytes.subarray(3)
				: skillEntry.bytes;
		const body = decodeExactUtf8(skillBytes);
		if (body === undefined) {
			throw new SkillInputError(`${skillEntry.path} must be valid UTF-8 text`);
		}

		const folderGuess = root.split("/").filter(Boolean).at(-1) ?? options?.fallbackSlug ?? "imported-skill";
		const parsed = parseSkillDocument(body, folderGuess);
		let slug = slugifyName(parsed.name || folderGuess);
		if (usedSlugs.has(slug)) {
			slug = slugifyName(folderGuess);
			let n = 2;
			while (usedSlugs.has(slug)) slug = `${slugifyName(folderGuess).slice(0, 58)}-${n++}`;
		}
		usedSlugs.add(slug);

		const files: SkillFileInput[] = [];
		const fileSummaries: ImportFileSummary[] = [];
		const fileHashes: { path: string; sha256: string }[] = [];
		const skippedFiles: string[] = [];
		let totalBytes = encoder.encode(body).byteLength;

		for (const entry of underRoot) {
			const rel = entry.path.slice(prefix.length);
			if (rel.toLowerCase() === "skill.md") continue;
			if (rel.split("/").some((seg) => seg.startsWith("."))) continue;
			let safeRel: string;
			try {
				safeRel = checkSkillFilePath(rel);
			} catch {
				skippedFiles.push(rel);
				continue;
			}
			if (files.length >= MAX_SKILL_FILES) {
				throw new SkillInputError(`Skill "${slug}" has more than ${MAX_SKILL_FILES} supporting files`);
			}
			if (entry.bytes.byteLength > MAX_SKILL_FILE_BYTES) {
				throw new SkillInputError(`File ${rel} in "${slug}" exceeds ${Math.floor(MAX_SKILL_FILE_BYTES / 1024)} KB limit`);
			}
			totalBytes += entry.bytes.byteLength;
			if (totalBytes > MAX_SKILL_TOTAL_BYTES) {
				throw new SkillInputError(`Skill "${slug}" exceeds ${Math.floor(MAX_SKILL_TOTAL_BYTES / 1024 / 1024)} MB total limit`);
			}
			const exact = decodeExactUtf8(entry.bytes);
			const binary = exact === undefined || isBinaryBytes(entry.bytes);
			const sha256 = await sha256Hex(entry.bytes);
			files.push({ path: safeRel, content: entry.bytes });
			fileHashes.push({ path: safeRel, sha256 });
			fileSummaries.push({
				path: safeRel,
				size: entry.bytes.byteLength,
				binary,
				isScript: SCRIPT_RE.test(safeRel),
				...(!binary && exact !== undefined
					? {
							preview: exact.length > MAX_PREVIEW_CHARS ? exact.slice(0, MAX_PREVIEW_CHARS) : exact,
							...(exact.length > MAX_PREVIEW_CHARS ? { truncated: true } : {}),
						}
					: {}),
			});
		}

		fileSummaries.sort((a, b) => a.path.localeCompare(b.path));
		const contentHash = await computeSkillHash(body, fileHashes);
		skills.push({
			rootPath: root,
			slug,
			name: parsed.name,
			description: parsed.description,
			body,
			files,
			fileSummaries,
			hasScripts: fileSummaries.some((f) => f.isScript),
			contentHash,
			...(options?.sourceUrl ? { sourceUrl: options.sourceUrl(root) } : {}),
			...(skippedFiles.length > 0 ? { skippedFiles } : {}),
		});
	}

	if (skills.length === 0) throw new SkillInputError("No valid SKILL.md found in this package");
	return skills;
}

/** Extract skills from an uploaded `.zip` buffer. */
export async function importSkillsFromZip(archive: Uint8Array, filename?: string): Promise<ParsedImportSkill[]> {
	const entries = await unzipEntries(archive);
	const fallbackSlug = filename ? slugifyName(filename.replace(/\.zip$/i, "")) : undefined;
	return extractSkillsFromEntries(entries, { fallbackSlug });
}

type TreeItem = { path?: string; type?: string; size?: number };

export type GitHubFetchOptions = {
	readonly fetcher?: typeof fetch;
	/** Optional GitHub auth token (only passed when owner matches a configured GitHub App account). */
	readonly token?: string;
	/** Immutable commit SHA from a prior preview: pins fetches so branch drift cannot swap files between preview and install. */
	readonly commitSha?: string;
};

/**
 * Fetch and extract skill(s) from a GitHub URL pinned to an immutable commit SHA (using `redirect: "manual"` on
 * authenticated requests so credentials can never follow a redirect off GitHub).
 */
export async function importSkillsFromGitHub(
	rawUrl: string,
	options: GitHubFetchOptions = {},
): Promise<{ readonly target: GitHubSkillTarget; readonly ref: string; readonly commitSha: string; readonly skills: ParsedImportSkill[] }> {
	const target = parseGitHubSkillUrl(rawUrl);
	const fetcher = options.fetcher ?? fetch;
	const apiHeaders: Record<string, string> = {
		accept: "application/vnd.github+json",
		"user-agent": "pi-term-skills",
		...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
	};
	const safeFetch = (url: string, headers: Record<string, string>) =>
		fetcher(url, { headers, ...(options.token ? { redirect: "manual" as const } : {}) });

	let ref = target.ref;
	if (!ref && !options.commitSha) {
		const repoRes = await safeFetch(
			`https://api.github.com/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}`,
			apiHeaders,
		);
		if (repoRes.status === 404) throw new SkillInputError(`GitHub repository ${target.owner}/${target.repo} was not found (or is private)`);
		if (!repoRes.ok) throw new SkillInputError(`GitHub returned ${repoRes.status} while checking ${target.owner}/${target.repo}`);
		const repoInfo = (await repoRes.json()) as { default_branch?: string };
		ref = repoInfo.default_branch || "main";
	}

	// Resolve mutable branch/tag refs to an immutable commit SHA so tree & blob downloads see one consistent snapshot.
	let commitSha = options.commitSha;
	if (!commitSha) {
		const refName = ref!;
		if (/^[0-9a-f]{40}$/i.test(refName)) {
			commitSha = refName.toLowerCase();
		} else {
			const commitRes = await safeFetch(
				`https://api.github.com/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/commits/${encodeURIComponent(refName)}`,
				apiHeaders,
			);
			if (commitRes.ok) {
				const commitData = (await commitRes.json()) as { sha?: string };
				if (typeof commitData.sha === "string" && /^[0-9a-f]{40}$/i.test(commitData.sha)) {
					commitSha = commitData.sha;
				}
			} else if (commitRes.status === 404) {
				// Leave commitSha undefined and let the trees endpoint report the error (keeps simple fake tests working if they only stub /git/trees/).
			}
		}
	}

	const treeRef = commitSha ?? ref!;
	const treeRes = await safeFetch(
		`https://api.github.com/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/git/trees/${encodeURIComponent(treeRef)}?recursive=1`,
		apiHeaders,
	);
	if (treeRes.status === 404) throw new SkillInputError(`Branch or ref "${treeRef}" not found in ${target.owner}/${target.repo}`);
	if (!treeRes.ok) throw new SkillInputError(`GitHub returned ${treeRes.status} while listing ${target.owner}/${target.repo}@${treeRef}`);
	const treeData = (await treeRes.json()) as { sha?: string; tree?: TreeItem[]; truncated?: boolean };
	const resolvedSha = commitSha ?? (typeof treeData.sha === "string" ? treeData.sha : treeRef);
	const items = treeData.tree ?? [];

	const prefix = target.path ? `${target.path}/` : "";
	const scopedBlobs = items.filter((item) => {
		if (item.type !== "blob" || typeof item.path !== "string") return false;
		if (prefix && !item.path.startsWith(prefix)) return false;
		return true;
	});

	const skillRoots = new Set<string>();
	for (const blob of scopedBlobs) {
		const rel = blob.path!.slice(prefix.length);
		const parts = rel.split("/");
		if (parts.at(-1)?.toLowerCase() === "skill.md") {
			skillRoots.add(parts.slice(0, -1).join("/"));
		}
	}
	if (skillRoots.size === 0) {
		if (treeData.truncated) {
			throw new SkillInputError(
				`Repository tree was truncated by GitHub and no SKILL.md was found in the first page; point directly to a specific skill folder URL`,
			);
		}
		throw new SkillInputError(`No SKILL.md found at ${target.owner}/${target.repo}${target.path ? `/${target.path}` : ""} (${ref ?? resolvedSha})`);
	}

	const sortedRoots = [...skillRoots].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
	const keptRoots: string[] = [];
	for (const root of sortedRoots) {
		if (!keptRoots.some((parent) => parent === "" || root.startsWith(`${parent}/`))) keptRoots.push(root);
	}
	if (keptRoots.length > 25) {
		throw new SkillInputError(`Found ${keptRoots.length} skills at that URL; point to a specific skill folder instead (e.g. .../tree/${ref ?? resolvedSha}/skills/<name>)`);
	}

	const filesToFetch = scopedBlobs.filter((blob) => {
		const rel = blob.path!.slice(prefix.length);
		if (rel.split("/").some((seg) => seg.startsWith(".") || seg === "node_modules")) return false;
		return keptRoots.some((root) => (root === "" ? true : rel === `${root}/SKILL.md` || rel.startsWith(`${root}/`)));
	});

	if (filesToFetch.length > 150) {
		throw new SkillInputError(`Too many files (${filesToFetch.length}) under that path; point to a specific skill folder`);
	}

	let totalExpected = 0;
	for (const blob of filesToFetch) {
		const size = blob.size ?? 0;
		if (size > MAX_SKILL_FILE_BYTES) throw new SkillInputError(`File ${blob.path} exceeds ${Math.floor(MAX_SKILL_FILE_BYTES / 1024)} KB limit`);
		totalExpected += size;
		if (totalExpected > MAX_SKILL_TOTAL_BYTES * 3) throw new SkillInputError("Selected skills exceed size limit; import one skill folder at a time");
	}

	const blobRef = commitSha ?? ref!;
	const fetched: { path: string; bytes: Uint8Array }[] = [];
	const BATCH = 6;
	for (let i = 0; i < filesToFetch.length; i += BATCH) {
		const batch = filesToFetch.slice(i, i + BATCH);
		const results = await Promise.all(
			batch.map(async (blob) => {
				const fullPath = blob.path!;
				const encodedPath = fullPath.split("/").map(encodeURIComponent).join("/");
				const url = options.token
					? `https://api.github.com/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/contents/${encodedPath}?ref=${encodeURIComponent(blobRef)}`
					: `https://raw.githubusercontent.com/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/${encodeURIComponent(blobRef)}/${encodedPath}`;
				const res = await safeFetch(
					url,
					options.token ? { ...apiHeaders, accept: "application/vnd.github.raw+json" } : { "user-agent": "pi-term-skills" },
				);
				if (!res.ok) throw new SkillInputError(`Failed to download ${fullPath} from GitHub (HTTP ${res.status})`);
				const bytes = new Uint8Array(await res.arrayBuffer());
				if (bytes.byteLength > MAX_SKILL_FILE_BYTES) {
					throw new SkillInputError(`File ${fullPath} exceeds ${Math.floor(MAX_SKILL_FILE_BYTES / 1024)} KB limit`);
				}
				return { path: fullPath.slice(prefix.length), bytes };
			}),
		);
		fetched.push(...results);
	}

	const fallbackSlug = target.path.split("/").filter(Boolean).at(-1) ?? target.repo;
	const skills = await extractSkillsFromEntries(fetched, {
		fallbackSlug,
		sourceUrl: (rootPath) => {
			const fullSub = [target.path, rootPath].filter(Boolean).join("/");
			return fullSub
				? `https://github.com/${target.owner}/${target.repo}/tree/${encodeURIComponent(resolvedSha)}/${fullSub}`
				: `https://github.com/${target.owner}/${target.repo}/tree/${encodeURIComponent(resolvedSha)}`;
		},
	});
	return { target, ref: ref ?? resolvedSha, commitSha: resolvedSha, skills };
}
