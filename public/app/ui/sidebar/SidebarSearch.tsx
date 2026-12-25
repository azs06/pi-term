import { useQuery } from "@tanstack/react-query";
import { MAIN_CONVERSATION, sessionHash } from "../../state.js";
import { goToChat } from "../../store/chat.ts";
import { useApp } from "../../store/hooks.ts";
import { closeDrawer } from "../../store/persist.ts";
import { projectsQuery } from "../../store/projects.ts";
import { goTo } from "../../store/route.ts";
import { useMainName } from "../agents/main.ts";
import { goToProject } from "../projects/data.ts";
import { useSearchHits } from "./ChatList.tsx";
import { chatName } from "./chats.ts";

type Result = { key: string; name: string; detail?: string; open: () => void };

export function SidebarSearch({ query, done }: { query: string; done: () => void }) {
	const main = useMainName();
	const summaries = useApp((s) => s.conv.summaries);
	const threads = useApp((s) => s.prefs.threadsOn);
	const chats = useApp((s) => s.conv.conversations);
	const { data } = useQuery(projectsQuery);
	const hits = useSearchHits(threads ? query : "");
	const lower = query.toLowerCase();
	const matches = (value: string) => value.toLowerCase().includes(lower);
	const agents: Result[] = [];
	const projects: Result[] = [];
	const sessions: Result[] = [];
	const conversations = new Map<number, Result>();
	const chat = (id: number, name: string, detail?: string) => ({ key: String(id), name, detail, open: () => goToChat(id) });
	if (matches(main)) agents.push(chat(MAIN_CONVERSATION, main));
	for (const row of summaries) {
		if (row.kind === "agent" && row.agent && matches(row.agent.name)) agents.push(chat(row.id, row.agent.name));
	}
	for (const project of data?.list ?? []) {
		if (matches(project.name) || (project.repo && matches(project.repo))) {
			projects.push({ key: project.id, name: project.name, open: () => goToProject(project.id) });
		}
		for (const session of project.sessions ?? []) {
			const name = session.title || "Untitled session";
			if (matches(name) || matches(session.branch)) {
				sessions.push({ key: String(session.conversationId), name, detail: project.name, open: () => goTo(sessionHash(session.conversationId)) });
			}
		}
	}
	if (threads) {
		for (const row of chats) {
			if (matches(chatName(row))) conversations.set(row.id, chat(row.id, chatName(row)));
		}
		for (const hit of hits ?? []) {
			if (!conversations.has(hit.conversationId)) conversations.set(hit.conversationId, chat(hit.conversationId, chatName(hit), hit.snippet));
		}
	}
	for (const project of data?.list ?? []) {
		for (const each of project.chats ?? []) {
			const name = each.title || "Untitled chat";
			if (matches(name)) conversations.set(each.conversationId, chat(each.conversationId, name, project.name));
		}
	}
	const groups = [
		{ label: "Agents", rows: agents },
		{ label: "Projects", rows: projects },
		{ label: "Sessions", rows: sessions },
		{ label: "Chats", rows: Array.from(conversations.values()) },
	].filter(({ rows }) => rows.length);
	return (
		<div className="sidebar-scroll" aria-label="Search results" role="region">
			{!groups.length && <p role="status" className="chat-empty">{threads && !hits ? "Searching…" : "No matches"}</p>}
			{groups.map(({ label, rows }) => (
				<section key={label} className="sidebar-section" aria-label={label}>
					<div className="sidebar-heading">{label}</div>
					{rows.map(({ key, name, detail, open }) => (
						<button key={key} type="button" className="nav-row" onClick={() => {
							done();
							closeDrawer();
							open();
						}}>
							<span className="agent-text">
								<span className="agent-name">{name}</span>
								{detail && <span className="agent-preview">{detail}</span>}
							</span>
						</button>
					))}
				</section>
			))}
		</div>
	);
}
