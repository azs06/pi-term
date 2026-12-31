import type { ToolCall } from "@earendil-works/pi-ai";
import { type ConversationId, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { ATTACHMENT_ID } from "../attachments.ts";
import { API_CHARS, API_SCAN_CHARS, readWindow } from "../github/extension.ts";
import type { SessionListing } from "../sessions/sessions.ts";
import { framed } from "./extension.ts";
import type { Project, ProjectKind } from "./projects.ts";

/**
 * Chats about a project (docs/coding-sessions.md §8): what the project page's box starts. One is a thread like any other
 * (`pt_conversations`, kind 'thread'), and this table is what binds it to its project. It has nothing that runs on a
 * machine, so a question never waits for one. A GitHub project's reads the repo through GitHub, and a change goes into a
 * coding session: one the user asks for in the first message starts at once (`onlyFirstMessage`); any later one is
 * proposed, and they approve it. A folder's works on its own files with project_files, and has no sessions.
 */

const MAX_ASK_CHARS = 60_000;

/** A project's chat as its page lists it. */
export type ProjectChat = { readonly conversationId: number; readonly title: string; readonly updatedAt: number };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS pt_project_chats (
	conversation_id INTEGER PRIMARY KEY,
	project_id TEXT NOT NULL,
	handed INTEGER,
	folder INTEGER
);
CREATE INDEX IF NOT EXISTS pt_project_chats_project ON pt_project_chats (project_id);
`;

/** Whether a chat's row (`p`) was handed to a session still there. */
const HANDED = "EXISTS (SELECT 1 FROM pt_conversations h WHERE h.id = p.handed AND h.kind = 'session' AND h.deleted_at IS NULL)";

export class ProjectChats {
	constructor(private readonly storage: DurableObjectStorage) {
		storage.sql.exec(SCHEMA);
		const columns = new Set(storage.sql.exec<{ name: string }>("PRAGMA table_info(pt_project_chats)").toArray().map((column) => column.name));
		for (const added of ["handed", "folder"]) if (!columns.has(added)) storage.sql.exec(`ALTER TABLE pt_project_chats ADD COLUMN ${added} INTEGER`);
	}

	add(conversationId: number, project: Pick<Project, "id" | "kind">): void {
		this.storage.sql.exec("INSERT INTO pt_project_chats (conversation_id, project_id, folder) VALUES (?, ?, ?)", conversationId, project.id, project.kind === "folder" ? 1 : 0);
	}

	/** Which kind of project a chat is about, kept with it so it still has that kind's tools once the project is removed. */
	kindOf(conversationId: number): ProjectKind | undefined {
		const row = this.storage.sql.exec<{ folder: number | null }>("SELECT folder FROM pt_project_chats WHERE conversation_id = ?", conversationId).toArray()[0];
		return row === undefined ? undefined : row.folder === 1 ? "folder" : "github";
	}

	/** The project a chat is about; none for any other conversation. */
	projectOf(conversationId: number): string | undefined {
		return this.storage.sql.exec<{ project_id: string }>("SELECT project_id FROM pt_project_chats WHERE conversation_id = ?", conversationId).toArray()[0]?.project_id;
	}

	/**
	 * The session a chat's first message went to, while that is all the chat holds: the session is listed, not the chat,
	 * whose row would only repeat it. None once the user wrote in it again, or the session was deleted.
	 */
	handedTo(conversationId: number): number | undefined {
		return this.storage.sql.exec<{ handed: number }>(`SELECT p.handed FROM pt_project_chats p WHERE p.conversation_id = ? AND ${HANDED}`, conversationId).toArray()[0]?.handed;
	}

	/** Its first message became a session's work: the first session it went to, unless the user has written more. */
	hand(conversationId: number, session: number): void {
		this.storage.sql.exec("UPDATE pt_project_chats SET handed = ? WHERE conversation_id = ? AND handed IS NULL", session, conversationId);
	}

	/** The user wrote in it again: it is listed from now on, whatever it starts. Whether it wasn't until now. */
	wrote(conversationId: number): boolean {
		const hidden = this.handedTo(conversationId) !== undefined;
		this.storage.sql.exec("UPDATE pt_project_chats SET handed = 0 WHERE conversation_id = ?", conversationId);
		return hidden;
	}

	/** A project's chats not deleted, the most recently active first, without those that only started a session (`handedTo`). */
	forProject(projectId: string): ProjectChat[] {
		return this.storage.sql
			.exec<{ id: number; title: string; updated_at: number }>(
				`SELECT c.id, c.title, c.updated_at FROM pt_project_chats p JOIN pt_conversations c ON c.id = p.conversation_id AND c.deleted_at IS NULL WHERE p.project_id = ? AND NOT ${HANDED} ORDER BY c.updated_at DESC, c.id DESC`,
				projectId,
			)
			.toArray()
			.map((row) => ({ conversationId: row.id, title: row.title, updatedAt: row.updated_at }));
	}
}

/** What the project page's box sends (POST /projects/:id/chats), checked but for its photos. Throws with what is wrong. */
export function askInput(body: Record<string, unknown>, thinkingLevels: readonly unknown[]): { text: string; requestId: string; model?: { provider: string; modelId: string }; thinkingLevel?: string } {
	if (body.text !== undefined && typeof body.text !== "string") throw new Error("text must be text.");
	const text = (body.text ?? "").trim();
	if (text.length > MAX_ASK_CHARS) throw new Error(`text is at most ${MAX_ASK_CHARS} characters.`);
	if (body.thinkingLevel !== undefined && !thinkingLevels.includes(body.thinkingLevel)) throw new Error("unknown thinking level");
	const model = body.model as { provider?: unknown; modelId?: unknown } | null | undefined;
	if (model !== undefined && (typeof model?.provider !== "string" || model.provider === "" || typeof model.modelId !== "string" || model.modelId === "")) throw new Error("model must be {provider, modelId}, both text.");
	return {
		text,
		// A client's own requestId makes a retried POST start one chat and send the question once.
		requestId: typeof body.requestId === "string" && body.requestId.length > 0 && body.requestId.length <= 100 ? body.requestId : crypto.randomUUID(),
		...(model !== undefined && { model: { provider: model.provider as string, modelId: model.modelId as string } }),
		...(body.thinkingLevel !== undefined && { thinkingLevel: body.thinkingLevel as string }),
	};
}

/**
 * The extensions of a thread's that such a chat gets, by name: none that needs a machine (files and shell, screenshots,
 * shared files, Claude Code, helpers, which would have them), and none that makes things (images, apps). Beside them come
 * the project's section and notes, coding_session, and read_attachment.
 */
export const PROJECT_CHAT_EXTENSIONS: ReadonlySet<string> = new Set([
	"web",
	"connectors",
	"browser",
	"usage",
	"chat-stand-ins",
	"result-limits",
	"approvals",
	"thread-reactions",
	"instructions",
	"skills",
	"github",
	"deploy-status",
	"code-review",
	"reminders",
	"ticker",
]);

/** Of those, what a folder's chat goes without: GitHub, deploys and code review have nothing to do with the user's files. */
export const FOLDER_CHAT_WITHOUT: ReadonlySet<string> = new Set(["github", "deploy-status", "code-review"]);

/** The tools a GitHub project's goes without: a pull request and a comment are a coding session's, and the files are a folder project's. */
export const PROJECT_CHAT_WITHOUT: ReadonlySet<string> = new Set(["github_pr", "github_comment", "project_files"]);

/** The opening lines of its project section (the project's instructions, notes and cached context follow). `asks`: approvals are on. */
export function projectChatHeader(project: Project, asks: boolean): string {
	const branch = project.context?.defaultBranch;
	return [
		`This chat is for questions about the user's project "${project.name}", the GitHub repo ${project.repo}${branch ? ` (default branch ${branch})` : ""}. Answer by reading the repo on GitHub with github_api, as it is now on the default branch unless they name another: read what the answer rests on instead of guessing, and name the files you read.`,
		"There is no machine, shell or checkout here, and a question doesn't need one. A file the user attached is read with read_attachment (there is no attachment tool in this chat, whatever the file's line says).",
		"You decide which this is: a question to answer here, or work for a coding session. When the user's first message plainly asks for a change, or for something to be run (tests, a build, a reproduction, a review), call coding_session start at once, before reading anything: the session has the checkout and reads the code itself. Give it their request in full, in their words, with the line of any file they attached.",
		`When the work comes later in the chat, call coding_session start with it in full, including what you found here: the session sees only that. ${asks ? "PiTerm shows it to the user, and it starts once they approve, so don't ask in words first." : "Tell the user first what you would have it do, and call it only once they say yes."}`,
		"A question never starts one (why something fails, how it works, whether or how a change could be made): answer it, and if a change would help, offer it at the end and leave it to them. When you can't tell whether they want an answer or the change, answer and offer.",
	].join(" ");
}

/**
 * The same for a folder's chat (its instructions, notes and file list follow). `hasCloud`: the main chat can open the
 * folder on the cloud machine, which is where what this chat can't do is done.
 */
export function folderChatHeader(project: Project, hasCloud: boolean): string {
	return [
		`This chat is about the user's project "${framed(project.name)}", a folder of their files kept in PiTerm's storage. project_files lists, reads, views and writes them, and works on this folder only. Read what an answer rests on instead of guessing, and name the files you used.`,
		"Write a file when they ask for one, or for a change to one; a question only needs an answer. To change a file, read all of it first: write replaces the whole text (the old copy is kept 30 days).",
		`There is no machine or shell here, and nothing here waits for one. project_files reads text and shows images: it can't open or change a PDF, a Word document, a spreadsheet or another binary file. When the request needs that, say so plainly${hasCloud ? `, and tell them "Open in chat" on the project's page has the main chat work on the folder with the cloud machine` : ""}.`,
		"A file the user attached to a message is read with read_attachment (there is no attachment tool in this chat, whatever the file's line says). It isn't in the folder: they add it there with Upload on the project's page, or you write a text one when they ask.",
	].join(" ");
}

/**
 * Whether a chat's history holds nothing but the user's first message and the model's words: no second message, and no
 * tool's result, so nothing the repo, a page or a file says has been read. A coding session started then is what the
 * user's own message asked for, and needs no card. `more`: there is history past these entries.
 */
export function onlyFirstMessage(entries: readonly { readonly kind: string; readonly head?: unknown; readonly model?: readonly { readonly role: string }[] }[], more: boolean): boolean {
	if (more || entries.some((entry) => entry.head !== undefined)) return false;
	const roles = entries.flatMap((entry) => (entry.model ?? []).map((message) => message.role));
	return roles.filter((role) => role === "user").length === 1 && !roles.includes("toolResult");
}

/**
 * What the user is asked before a project's chat starts a session or sends a message into one: the repo's words are read
 * there, so the user's own yes comes first, over the whole task. None for a call the tool refuses anyway, or a read.
 * (A session their first message asked for isn't asked about: `onlyFirstMessage`, which the caller checks.)
 */
export function sessionProposal(call: Pick<ToolCall, "name" | "arguments">, project: Project, session: (id: number) => SessionListing | undefined): { what: string; detail: string } | undefined {
	if (call.name !== "coding_session") return undefined;
	const args = (call.arguments ?? {}) as Record<string, unknown>;
	const words = (value: unknown) => (typeof value === "string" ? value.trim() : "");
	if (args.action === "start") {
		const task = words(args.task);
		if (task === "" || !namesProject(project, words(args.project))) return undefined;
		const on = typeof args.pr === "number" ? `, on PR #${args.pr}` : words(args.branch) !== "" ? `, on ${words(args.branch)}` : "";
		const title = words(args.title);
		return { what: "Start a coding session", detail: `${project.repo}${on}${title === "" ? "" : `: ${title}`}\n\n${task}` };
	}
	if (args.action === "continue" && typeof args.session === "number") {
		const found = session(args.session);
		const message = words(args.message);
		if (message === "" || found?.projectId !== project.id) return undefined;
		return { what: "Send this to a coding session", detail: `${found.title || "Untitled session"} (${found.repo} · ${found.branch})\n\n${message}` };
	}
	return undefined;
}

/** Whether a coding_session call's `project` is this one: named by its name, repo or id, or left out. */
export function namesProject(project: Project, name: string): boolean {
	const wanted = name.toLowerCase();
	return wanted === "" || wanted === project.name.toLowerCase() || wanted === project.repo?.toLowerCase() || name === project.id;
}

const ReadParameters = Type.Object({
	id: Type.String({ description: "The attachment's id, from the user's message" }),
	offset: Type.Optional(Type.Integer({ minimum: 0, description: "Character offset to continue from" })),
});

/** A text file the user attached, read from storage: `attachment` (src/attachments.ts) saves one onto a machine instead. */
export function attachmentReadsExtension(bucket: R2Bucket, inFolder: (conversationId: ConversationId) => boolean) {
	const out = (text: string, isError = false) => ({ output: [{ type: "text" as const, text }], ...(isError && { isError: true }) });
	const read = defineTool({
		name: "read_attachment",
		description: "Read a text file the user attached to their message (it names the id): a log, a config, some code. A picture they sent is in the message itself.",
		parameters: ReadParameters,
		replay: "safe",
		async execute(args, api) {
			const found = ATTACHMENT_ID.test(args.id) ? (await bucket.list({ prefix: `attachments/${args.id}/`, limit: 1 })).objects[0] : undefined;
			const object = found === undefined ? null : await bucket.get(found.key);
			if (object === null) return out(`There is no attachment ${args.id}.`, true);
			const name = object.key.split("/").at(-1)!;
			const offset = args.offset ?? 0;
			const { part, total } = await readWindow(object.body, offset, API_CHARS, API_SCAN_CHARS);
			if (part.includes("\u0000")) return out(`${name} isn't text, so it can't be read here. ${inFolder(api.conversationId) ? "Tell the user: this chat has no machine to open it on." : "A coding session can save it onto its machine and open it: name it in the task as the user's message does, with its id."}`, true);
			const next = offset + part.length;
			const more = total === undefined ? `\n\n[More follows: call again with offset ${next}]` : total > next ? `\n\n[${total - next} more characters: call again with offset ${next}]` : offset > 0 && part === "" ? `\n\n[${name} has only ${total} characters.]` : "";
			return out(`${name}:\n${part}${more}`);
		},
	});
	return defineExtension({ name: "attachment-reads", tools: [read] });
}
