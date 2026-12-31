import { contentTypeFor } from "../files/shares.ts";
import type { GitHubApp } from "../github/app.ts";
import { repoKey } from "../github/branches.ts";
import type { TrackedPr } from "../github/prs.ts";
import { deleteFile, listTrash, putFile, readFile, restoreFile } from "./files.ts";
import { fetchRepo, GitHubFailed, listInstallationRepos, listOpenPullRequests } from "./github.ts";
import { MAX_PROJECT_INSTRUCTIONS, MAX_PROJECT_NOTES, MAX_PROJECTS, type Project, PROJECT_ID, projectLimits, projectName, projectPath, type Projects, projectView, validLocalPath, validProjectColor, validProjectIcon } from "./projects.ts";

/**
 * The app's `/projects` routes (README "Projects", HTTP API). The AgentDO owns what they need (`deps`): the storage,
 * GitHub, and what opening and closing a project starts in the background.
 */

export type ProjectsRouteDeps = {
	readonly projects: Projects;
	readonly bucket?: R2Bucket;
	readonly github?: GitHubApp;
	/** The cloud machine's credential stamp while it is connected, else undefined. */
	machineStamp(): number | undefined;
	/** Open the project in the main chat (closing another): returns at once, its work goes on in the background. */
	open(id: string): Project | undefined;
	/** Close the open project, copying a folder's changes back from the cloud machine in the background. */
	close(): void;
	/** Remove the project, closing it first (without copying back: its files are kept 30 days). */
	remove(id: string): boolean;
	/** A GitHub project's coding sessions (docs/coding-sessions.md), the most recently active first. */
	sessions(project: Project): Promise<unknown[]>;
	/** Start a coding session in a GitHub project, its task (if any) its first message; throws with what was wrong. */
	startSession(project: Project, body: Record<string, unknown>): Promise<unknown>;
	/** The chats about a project (./chats.ts), the most recently active first. */
	chats(project: Project): unknown[];
	/** Send to a project from its page: a chat of its own, the message its first; throws with what was wrong. */
	ask(project: Project, body: Record<string, unknown>): Promise<unknown>;
	/** Ask Main to bring the project's notes up to date (`requestId`: a retry of the same ask); the project as marked asked. */
	askNotes(project: Project, requestId: string | undefined): Promise<Project>;
	/** Tracked pull requests for `repo` (from webhook/agent KV), used to enrich live GitHub PRs with CI/review state. */
	prs?(repo: string): readonly TrackedPr[];
	/** Where its coding sessions work on each runner, for its page (docs/folder-access.md): `{runners}`. */
	folders(project: Project): Promise<unknown>;
	/** Called when a project's folders per runner (`localPaths`, `copyOn`) change, so clients get refreshed machine availability. */
	onLocalPathChanged?(): void;
};

/** A start refused with a status of its own (what `where` names isn't there, say); any other error is a 400. */
export class StartRefused extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
	}
}

/** A runner's id, as a project's folders name it; the sandbox has no folder to choose. */
const runnerName = (raw: unknown): string | undefined => {
	const id = typeof raw === "string" ? raw.trim() : "";
	return id === "" || id === "cloud" || id.length > 64 || !/^[a-z0-9-]+$/i.test(id) ? undefined : id;
};

const fail = (error: string, status = 400) => Response.json({ error }, { status });

/** A GitHub project's sessions, and any project's chats, listed with it (GET /projects); its page asks for them all (GET /projects/:id/sessions, /chats). */
export const MAX_LISTED_SESSIONS = 20;

async function jsonBody(request: Request): Promise<Record<string, unknown> | undefined> {
	const body = await request.json().catch(() => undefined);
	return body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
}

/**
 * Add a GitHub project for a repo the pi-term App can reach, under GitHub's own spelling of its name: the app's Add
 * (POST /projects) and Main's coding_session (src/sessions/extension.ts) both come here. The project, or why not.
 */
export async function addGitHubProject(projects: Projects, github: GitHubApp | undefined, repo: unknown): Promise<{ project: Project } | { error: string; status: number }> {
	const refuse = (error: string, status = 400) => ({ error, status });
	if (projects.list().length >= MAX_PROJECTS) return refuse(`At most ${MAX_PROJECTS} projects: remove one first.`, 409);
	if (github === undefined) return refuse("GitHub access is not set up on this deployment.", 503);
	const key = repoKey(repo);
	if (key === undefined) return refuse("repo must be owner/name.");
	const taken = (each: string) => projects.list().some((p) => p.repo !== undefined && repoKey(p.repo) === each);
	const owner = (each: string) => each.split("/")[0] === "projects";
	if (owner(key)) return refuse(`A repo owned by "projects" would share ~/cloud/projects with folder projects.`, 409);
	if (taken(key)) return refuse(`${repo} is already a project.`, 409);
	let found: { repo: string } | undefined;
	try {
		found = await fetchRepo(github, String(repo));
	} catch (error) {
		return refuse(error instanceof GitHubFailed ? error.message : `GitHub failed: ${error instanceof Error ? error.message : String(error)}`, 502);
	}
	if (found === undefined) return refuse(`The PiTerm App can't reach ${repo}: add it at https://github.com/settings/installations`, 404);
	// GitHub's own spelling, which may differ in case (or a renamed owner's).
	const spelled = repoKey(found.repo) ?? key;
	if (owner(spelled)) return refuse(`A repo owned by "projects" would share ~/cloud/projects with folder projects.`, 409);
	if (spelled !== key && taken(spelled)) return refuse(`${found.repo} is already a project.`, 409);
	return { project: projects.create({ kind: "github", repo: found.repo, name: found.repo.split("/")[1] }) };
}

export async function projectsRoute(request: Request, url: URL, deps: ProjectsRouteDeps): Promise<Response> {
	const { projects, bucket, github } = deps;
	const [, , id, part, sub] = url.pathname.split("/");
	const view = async (project: Project) =>
		projectView(project, {
			open: projects.openId() === project.id,
			machine: projects.machine(project.id),
			stamp: deps.machineStamp(),
			...(project.kind === "folder" && bucket !== undefined && { listing: await projects.files(project.id) }),
		});
	const withSessions = async (project: Project) => ({ ...(await view(project)), ...(project.kind === "github" && { sessions: (await deps.sessions(project)).slice(0, MAX_LISTED_SESSIONS) }), chats: deps.chats(project).slice(0, MAX_LISTED_SESSIONS) });

	if (id === undefined || id === "") {
		if (request.method === "GET") {
			const list = projects.list();
			return Response.json({
				projects: await Promise.all(list.map(withSessions)),
				open: projects.openId() ?? null,
				github: github !== undefined,
				folders: bucket !== undefined,
				limits: { instructions: MAX_PROJECT_INSTRUCTIONS, notes: MAX_PROJECT_NOTES, fileBytes: projectLimits.fileBytes, folderBytes: projectLimits.folderBytes, folderFiles: projectLimits.folderFiles },
			});
		}
		if (request.method !== "POST") return fail("Use GET or POST here.", 405);
		const body = await jsonBody(request);
		if (body === undefined) return fail("Send a JSON object.");
		let project: Project;
		if (body.kind === "github") {
			const added = await addGitHubProject(projects, github, body.repo);
			if ("error" in added) return fail(added.error, added.status);
			project = added.project;
		} else if (body.kind === "folder") {
			if (projects.list().length >= MAX_PROJECTS) return fail(`At most ${MAX_PROJECTS} projects: remove one first.`, 409);
			if (bucket === undefined) return fail("File storage is not set up on this deployment.", 503);
			const name = projectName(body.name);
			if (typeof name !== "string") return fail(name.error);
			let icon: string | undefined;
			if (body.icon !== undefined) {
				const checked = validProjectIcon(body.icon);
				if (typeof checked !== "string") return fail(checked.error);
				if (checked !== "") icon = checked;
			}
			let color: string | undefined;
			if (body.color !== undefined) {
				const checked = validProjectColor(body.color);
				if (typeof checked !== "string") return fail(checked.error);
				if (checked !== "") color = checked;
			}
			project = projects.create({ kind: "folder", name, ...(icon !== undefined && { icon }), ...(color !== undefined && { color }) });
		} else {
			return fail('kind must be "github" or "folder".');
		}
		if (body.open === true && project.kind === "folder") project = deps.open(project.id) ?? project;
		return Response.json({ project: await view(project) }, { status: 201 });
	}

	if (id === "github-repos" && part === undefined) {
		if (request.method !== "GET") return fail("Use GET here.", 405);
		if (github === undefined) return fail("GitHub access is not set up on this deployment.", 503);
		try {
			const { repos, truncated } = await listInstallationRepos(github);
			const added = new Set(projects.list().flatMap((p) => (p.repo === undefined ? [] : [repoKey(p.repo)])));
			return Response.json({ repos: repos.map((repo) => ({ ...repo, added: added.has(repoKey(repo.repo)) })), truncated });
		} catch (error) {
			return fail(error instanceof GitHubFailed ? error.message : `GitHub failed: ${error instanceof Error ? error.message : String(error)}`, 502);
		}
	}

	const project = PROJECT_ID.test(id) ? projects.get(id) : undefined;
	if (project === undefined) return fail("There is no such project.", 404);

	if (part === undefined) {
		if (request.method === "DELETE") {
			deps.remove(project.id);
			return Response.json({ removed: true });
		}
		if (request.method !== "PUT" && request.method !== "PATCH") return fail("Use PATCH, PUT or DELETE here.", 405);
		const body = await jsonBody(request);
		if (body === undefined) return fail("Send a JSON object.");
		const change: { name?: string; icon?: string; color?: string; instructions?: string; localPaths?: Readonly<Record<string, string>>; copyOn?: readonly string[] } = {};
		if (body.name !== undefined) {
			if (project.kind !== "folder") return fail("A GitHub project is named after its repo.");
			const name = projectName(body.name);
			if (typeof name !== "string") return fail(name.error);
			change.name = name;
		}
		if (body.icon !== undefined) {
			const icon = validProjectIcon(body.icon);
			if (typeof icon !== "string") return fail(icon.error);
			change.icon = icon;
		}
		if (body.color !== undefined) {
			const color = validProjectColor(body.color);
			if (typeof color !== "string") return fail(color.error);
			change.color = color;
		}
		if (body.instructions !== undefined) {
			if (typeof body.instructions !== "string") return fail("instructions must be text.");
			if (body.instructions.length > MAX_PROJECT_INSTRUCTIONS) return fail(`Instructions are at most ${MAX_PROJECT_INSTRUCTIONS.toLocaleString("en-US")} characters.`);
			change.instructions = body.instructions;
		}
		if (body.localPath !== undefined) {
			if (project.kind !== "github") return fail("Local paths are for GitHub projects.");
			const entry = body.localPath as { runnerId?: unknown; path?: unknown } | null;
			if (entry === null || typeof entry !== "object") return fail("localPath must be { runnerId, path }.");
			const runnerId = runnerName(entry.runnerId);
			if (runnerId === undefined) return fail("localPath.runnerId must name one of your machines.");
			const next: Record<string, string> = { ...(project.localPaths ?? {}) };
			if (entry.path === null || entry.path === "") {
				delete next[runnerId];
			} else {
				const checked = validLocalPath(entry.path);
				if (typeof checked !== "string") return fail(checked.error);
				next[runnerId] = checked;
			}
			change.localPaths = next;
		}
		if (body.localPaths !== undefined) {
			if (project.kind !== "github") return fail("Local paths are for GitHub projects.");
			if (body.localPaths === null || typeof body.localPaths !== "object" || Array.isArray(body.localPaths)) return fail("localPaths must be {<machine id>: <path>}.");
			const next: Record<string, string> = {};
			for (const [key, path] of Object.entries(body.localPaths)) {
				const runnerId = runnerName(key);
				if (runnerId === undefined) return fail("localPaths must name your machines.");
				const checked = validLocalPath(path);
				if (typeof checked !== "string") return fail(checked.error);
				next[runnerId] = checked;
			}
			change.localPaths = next;
		}
		if (body.copyOn !== undefined) {
			if (project.kind !== "github") return fail("copyOn is for GitHub projects.");
			const ids = Array.isArray(body.copyOn) ? body.copyOn.map(runnerName) : [undefined];
			if (ids.length > 64 || !ids.every((each) => each !== undefined)) return fail("copyOn must be a list of your machines' ids.");
			change.copyOn = [...new Set(ids)];
		}
		// The agent's notes, corrected by the user: against the revision the page read (notesRevision), so an edit made over
		// notes the agent rewrote meanwhile is refused rather than dropping its update (409, with the notes as they are).
		if (body.notes !== undefined) {
			if (typeof body.notes !== "string") return fail("notes must be text.");
			if (body.notes.length > MAX_PROJECT_NOTES) return fail(`Notes are at most ${MAX_PROJECT_NOTES.toLocaleString("en-US")} characters.`);
			if (body.notesRevision !== undefined && !Number.isSafeInteger(body.notesRevision)) return fail("notesRevision must be a whole number.");
			const saved = projects.setNotes(project.id, body.notes.trim(), "user", body.notesRevision as number | undefined);
			if (saved === "conflict") return Response.json({ error: "The agent changed the notes since you opened them: copy your changes, and edit them again.", project: await view(projects.get(project.id)!) }, { status: 409 });
		}
		const updated = projects.update(project.id, change)!;
		if (change.localPaths !== undefined || change.copyOn !== undefined) deps.onLocalPathChanged?.();
		return Response.json({ project: await view(updated) });
	}

	if (part === "open" && sub === undefined) {
		if (request.method !== "POST") return fail("Use POST here.", 405);
		if (project.kind !== "folder") return fail("A GitHub project isn't opened in the chat: questions about it get chats of their own, and its work coding sessions, both started on its page.");
		const opened = deps.open(project.id) ?? project;
		return Response.json({ open: project.id, project: await view(opened) });
	}
	if (part === "close" && sub === undefined) {
		if (request.method !== "POST") return fail("Use POST here.", 405);
		if (projects.openId() === project.id) deps.close();
		return Response.json({ open: null });
	}

	// "Ask Main to update" the agent's notes: a request into the main chat, which rewrites them with project_notes.
	if (part === "notes" && sub === undefined) {
		if (request.method !== "POST") return fail("Use POST here.", 405);
		const body = (await jsonBody(request)) ?? {};
		if (body.requestId !== undefined && (typeof body.requestId !== "string" || body.requestId.trim() === "" || body.requestId.length > 100)) return fail("requestId must be text, 1 to 100 characters.");
		return Response.json({ project: await view(await deps.askNotes(project, body.requestId as string | undefined)) }, { status: 202 });
	}

	if (part === "folders" && sub === undefined) {
		if (request.method !== "GET") return fail("Use GET here.", 405);
		if (project.kind !== "github") return fail("Only a GitHub project's coding sessions work in folders on your machines.");
		return Response.json(await deps.folders(project));
	}

	// Coding sessions: GitHub projects only (a folder has no branches, docs/coding-sessions.md §0).
	if (part === "sessions" && sub === undefined) {
		if (project.kind !== "github") return fail("Coding sessions are for GitHub projects: a folder project has chats, and is opened in the main chat.");
		if (request.method === "GET") return Response.json({ sessions: await deps.sessions(project) });
		if (request.method !== "POST") return fail("Use GET or POST here.", 405);
		const body = await jsonBody(request);
		if (body === undefined) return fail("Send a JSON object.");
		try {
			return Response.json(await deps.startSession(project, body), { status: 201 });
		} catch (error) {
			return fail(error instanceof Error ? error.message : String(error), error instanceof StartRefused ? error.status : 400);
		}
	}

	// Chats about it: a GitHub project's read the repo through GitHub, a folder's work on its files in R2.
	if (part === "chats" && sub === undefined) {
		if (request.method === "GET") return Response.json({ chats: deps.chats(project) });
		if (request.method !== "POST") return fail("Use GET or POST here.", 405);
		if (project.kind === "github" && github === undefined) return fail("GitHub access is not set up on this deployment.", 503);
		if (project.kind === "folder" && bucket === undefined) return fail("File storage is not set up on this deployment.", 503);
		const body = await jsonBody(request);
		if (body === undefined) return fail("Send a JSON object.");
		try {
			return Response.json(await deps.ask(project, body), { status: 201 });
		} catch (error) {
			return fail(error instanceof Error ? error.message : String(error), error instanceof StartRefused ? error.status : 400);
		}
	}

	// Live open pull requests for a GitHub project, enriched with webhook-tracked CI/review state and recent merges.
	if (part === "prs" && sub === undefined) {
		if (request.method !== "GET") return fail("Use GET here.", 405);
		if (project.kind !== "github" || !project.repo) return fail("Pull requests are for GitHub projects.");
		const tracked = deps.prs?.(project.repo) ?? [];
		if (github === undefined) {
			const openCount = tracked.filter((pr) => pr.state === "open").length;
			return Response.json({ openCount, more: false, live: false, prs: tracked });
		}
		try {
			const live = await listOpenPullRequests(github, project.repo);
			const byNumber = new Map(tracked.map((pr) => [pr.number, pr]));
			const liveNumbers = new Set(live.prs.map((pr) => pr.number));
			const merged = [
				...live.prs.map((pr) => {
					const known = byNumber.get(pr.number);
					return {
						repo: project.repo!,
						number: pr.number,
						title: pr.title,
						url: pr.url,
						head: pr.head,
						state: "open" as const,
						failing: known?.failing ?? [],
						passed: known?.passed ?? false,
						review: known?.review ?? ("none" as const),
						openedAt: known?.openedAt ?? pr.updatedAt,
						updatedAt: pr.updatedAt,
					};
				}),
				...tracked.filter((pr) => !liveNumbers.has(pr.number) && (pr.state !== "open" || live.more)),
			];
			return Response.json({ openCount: live.prs.length, more: live.more, live: true, prs: merged });
		} catch (error) {
			return fail(error instanceof GitHubFailed ? error.message : `GitHub failed: ${error instanceof Error ? error.message : String(error)}`, 502);
		}
	}

	if (part !== "files" && part !== "file" && part !== "trash") return fail("Not found.", 404);
	if (project.kind !== "folder") return fail("A GitHub project has no files here: its code is in the repo.");
	if (bucket === undefined) return fail("File storage is not set up on this deployment.", 503);

	if (part === "files" && sub === undefined) {
		if (request.method !== "GET") return fail("Use GET here.", 405);
		const listing = await projects.files(project.id);
		return Response.json({ files: listing.files, bytes: listing.bytes });
	}
	if (part === "trash" && sub === undefined) {
		if (request.method !== "GET") return fail("Use GET here.", 405);
		return Response.json({ files: await listTrash(bucket, project.id) });
	}
	if (part === "trash" && sub === "restore") {
		if (request.method !== "POST") return fail("Use POST here.", 405);
		const body = await jsonBody(request);
		if (body === undefined) return fail("Send a JSON object.");
		const restored = await restoreFile(bucket, project.id, body.key, await projects.files(project.id));
		projects.changed(project.id);
		return "error" in restored ? fail(restored.error, restored.status) : Response.json({ file: restored.file });
	}
	if (part !== "file" || sub !== undefined) return fail("Not found.", 404);

	const path = projectPath(url.searchParams.get("path"));
	if (path === undefined) return fail("That is not a file path in a folder (no leading /, no empty parts, \"..\", names starting with \".\", or node_modules and __pycache__ folders).");
	if (request.method === "GET") {
		const object = await readFile(bucket, project.id, path);
		if (object === null) return fail(`There is no ${path} in ${project.name}.`, 404);
		return new Response(object.body, {
			headers: {
				"content-type": contentTypeFor(path),
				"content-length": String(object.size),
				"content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(path.split("/").at(-1)!)}`,
				"x-content-type-options": "nosniff",
			},
		});
	}
	if (request.method === "PUT") return receiveProjectFile(request, projects, bucket, project.id, path, "user");
	if (request.method === "DELETE") {
		const deleted = await deleteFile(bucket, project.id, path);
		projects.changed(project.id);
		return deleted ? Response.json({ deleted: true }) : fail(`There is no ${path} in ${project.name}.`, 404);
	}
	return fail("Use GET, PUT or DELETE here.", 405);
}

/** A file's body from the app or the cloud machine, streamed into R2 (as attachments are, src/attachments.ts). */
export async function receiveProjectFile(request: Request, projects: Projects, bucket: R2Bucket, id: string, path: string, by: "user" | "machine"): Promise<Response> {
	const header = request.headers.get("content-length");
	const length = Number(header);
	if (header === null || !Number.isSafeInteger(length) || length < 0) return fail("The upload needs its length (content-length).", 411);
	if (length > projectLimits.fileBytes) return fail(`A file is at most ${Math.floor(projectLimits.fileBytes / 1024 / 1024)} MB.`, 413);
	const stream = request.body ?? new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
	const written = await putFile(bucket, id, path, { stream, length }, by, await projects.files(id));
	projects.changed(id);
	if ("error" in written) return fail(written.error, written.status);
	return Response.json(by === "machine" ? { md5: written.file.md5 } : { file: written.file });
}
