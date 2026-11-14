/*
 * The "@" picker over the composer's input: the agents, chats, projects, artifacts and files a message may tag, filtered
 * by what is typed after the "@" (ui/composer/mentions.ts). The input keeps the focus: arrows move, Enter or Tab picks,
 * Escape closes; a tap picks without taking the focus from the input (the phone's keyboard stays up).
 */
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { agentRows, MAIN_CONVERSATION } from "../../state.js";
import { useConnected, useConv, useShallow } from "../../store/hooks.ts";
import { projectsQuery } from "../../store/projects.ts";
import type { BrowseFolder, BrowseRoots } from "../../store/projects.ts";
import { api, sideListsReady } from "../../store/queries.ts";
import { Avatar, Icon, FOLDER_ICON as PROJECT_FOLDER_ICON, REPO_ICON, StatusDot } from "../common/Icon.tsx";
import { galleryQuery } from "../pages/ArtifactsPage.tsx";
import { rowRun } from "../transcript/live.ts";
import { agentCandidate, type Candidate, fileQuery, MAIN_TAG, MAX_TAGGED_AGENTS, rank, type Section, type Token } from "./mentions.ts";

const ICONS: Record<Section, string> = {
	Agents: "M10 9.5a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM4.5 16.5a5.5 5.5 0 0 1 11 0",
	Chats: "M4 5.5A1.5 1.5 0 0 1 5.5 4h9A1.5 1.5 0 0 1 16 5.5v6a1.5 1.5 0 0 1-1.5 1.5H9l-3.5 3v-3h0A1.5 1.5 0 0 1 4 11.5Z",
	Projects: "M3.5 6A1.5 1.5 0 0 1 5 4.5h3l1.5 2h5.5A1.5 1.5 0 0 1 16.5 8v6.5A1.5 1.5 0 0 1 15 16H5a1.5 1.5 0 0 1-1.5-1.5Z",
	Artifacts: "M4.5 4.5h4v4h-4zM11.5 4.5h4v4h-4zM4.5 11.5h4v4h-4zM11.5 11.5h4v4h-4z",
	Files: "M5.5 3h6l3.5 3.5v9a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 4 15.5v-11A1.5 1.5 0 0 1 5.5 3ZM11 3v4h4",
};
const FOLDER_ICON = ICONS.Projects;

const BROWSE_STALE_MS = 30_000;

/**
 * What the picker offers for this token, ranked: none while it is closed (nothing is asked for then). `taggedAgents`
 * are the agents the message tags already: not offered again, and no agent at all once there are as many as one
 * message may tag (more would be shown as tagged but never get it).
 */
export function useCandidates(token: Token | undefined, taggedAgents: readonly string[]): Candidate[] {
	const open = token !== undefined;
	const query = token?.query ?? "";
	const { summaries, approvals, conversations, focusId } = useConv(useShallow((c) => ({ summaries: c.summaries, approvals: c.approvals, conversations: c.conversations, focusId: c.focusId })));
	const connected = useConnected();
	// The sidebar's lists, as it has them (asked for once the socket is open, as it asks).
	const projects = useQuery({ ...projectsQuery, enabled: () => open && sideListsReady() }).data;
	const artifacts = useQuery({ ...galleryQuery, enabled: () => open && sideListsReady() }).data;
	// Files: the agent's folders on the connected machine, the first (the workspace) unless a path is typed.
	const roots = useQuery({ queryKey: ["mention-browse", ""], queryFn: () => api<BrowseRoots>("/browse"), enabled: open && connected, staleTime: BROWSE_STALE_MS, retry: false }).data;
	const files = fileQuery(query, roots?.roots[0]?.path);
	const listing = useQuery({ queryKey: ["mention-browse", files?.folder ?? ""], queryFn: () => api<BrowseFolder>(`/browse?path=${encodeURIComponent(files?.folder ?? "")}`), enabled: open && connected && files !== undefined, staleTime: BROWSE_STALE_MS, retry: false }).data;

	return useMemo(() => {
		if (!open) return [];
		const all: Candidate[] = [];
		const shownAgent = summaries.find((row) => row.id === focusId)?.agent?.id;
		const more = taggedAgents.length < MAX_TAGGED_AGENTS;
		// Main, from any other chat: it gets the message in its own chat, and its answer comes back here as an agent's.
		if (more && focusId !== MAIN_CONVERSATION && !taggedAgents.includes(MAIN_TAG)) all.push({ key: `agent:${MAIN_TAG}`, section: "Agents", label: "Main", tile: { name: "Main" }, mention: { kind: "agent", id: MAIN_TAG, label: "Main" } });
		// In the sidebar's order, each with its row's state (state.js agentRows, live.ts rowRun).
		for (const row of more ? agentRows(summaries, approvals) : []) {
			const agent = row.agent;
			if (agent === undefined || agent.id === shownAgent || taggedAgents.includes(agent.id)) continue;
			all.push(agentCandidate(agent, rowRun(row)));
		}
		for (const chat of conversations) {
			// Not the chat shown, Main, agents' chats (tagged as agents), or a new chat with nothing said in it yet.
			if (chat.id === focusId || chat.id === MAIN_CONVERSATION || (chat.kind !== "thread" && chat.kind !== "session") || (!chat.title && chat.last === undefined)) continue;
			const label = chat.title || "New chat";
			all.push({ key: `chat:${chat.id}`, section: "Chats", label, mention: { kind: "chat", id: chat.id, label } });
		}
		for (const project of projects?.list ?? []) {
			all.push({ key: `project:${project.id}`, section: "Projects", label: project.name, detail: project.repo ?? "folder", icon: project.repo ? REPO_ICON : PROJECT_FOLDER_ICON, mention: { kind: "project", id: project.id, label: project.name, ...(project.repo && { repo: project.repo }) } });
		}
		for (const item of artifacts ?? []) {
			all.push({ key: `artifact:${item.kind}:${item.name}:${item.url}`, section: "Artifacts", label: item.name, detail: item.kind, mention: { kind: "artifact", label: item.name, url: item.url, what: item.kind } });
		}
		if (files !== undefined && listing !== undefined && listing.path !== undefined) {
			const prefix = files.prefix.toLowerCase();
			for (const entry of listing.entries) {
				if (!entry.name.toLowerCase().startsWith(prefix)) continue;
				const label = `${files.base}${entry.name}`;
				const folder = entry.kind === "directory";
				all.push({ key: `file:${entry.path}`, section: "Files", label: folder ? `${label}/` : label, detail: folder ? "folder" : undefined, folder, ...(!folder && { mention: { kind: "file", label, path: entry.path, ...(roots?.machine && { machine: roots.machine }) } }) });
			}
		}
		return rank(all, query);
	}, [open, query, taggedAgents, summaries, approvals, conversations, focusId, projects, artifacts, files?.prefix, files?.base, listing, roots?.machine]);
}

/** The picker's id, and each row's, for the input's aria-controls and aria-activedescendant. */
export const MENU_ID = "mention-menu";
export const rowId = (index: number) => `mention-row-${index}`;

export function MentionMenu({ candidates, active, onPick, onHover }: { candidates: readonly Candidate[]; active: number; onPick: (candidate: Candidate) => void; onHover: (index: number) => void }) {
	if (candidates.length === 0) return null;
	return (
		<div id={MENU_ID} className="mention-menu" role="listbox" aria-label="Tag something">
			{candidates.map((candidate, index) => (
				<div key={candidate.key} role="presentation">
					{(index === 0 || candidates[index - 1]?.section !== candidate.section) && (
						<div className="mention-section" role="presentation">
							{candidate.section}
						</div>
					)}
					<div
						id={rowId(index)}
						role="option"
						aria-selected={index === active}
						className="mention-row"
						// Keeps the focus (and a phone's keyboard) in the input.
						onPointerDown={(event) => event.preventDefault()}
						onMouseMove={() => index !== active && onHover(index)}
						onClick={() => onPick(candidate)}
					>
						{candidate.tile ? <Avatar agent={candidate.tile} expression={candidate.expression} className="agent-avatar mention-avatar" /> : <Icon path={candidate.icon ?? (candidate.folder ? FOLDER_ICON : ICONS[candidate.section])} size={18} />}
						<span className="mention-label">{candidate.label}</span>
						{candidate.detail && (
							<span className="mention-detail">
								{candidate.tone && <StatusDot tone={candidate.tone} />}
								{candidate.detail}
							</span>
						)}
					</div>
				</div>
			))}
		</div>
	);
}
