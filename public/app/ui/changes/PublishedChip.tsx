/*
 * Above the composer: what this chat put online (GET /published, src/published.ts). The hosted apps the agent published
 * here, the files it shared here, and a coding session's branch preview. A tap lists them in a popover: each opens, its
 * link copies, and what PiTerm hosts can be made public or private and taken down (once confirmed). A branch preview is
 * Cloudflare's: it opens and its build's page opens, and the list says it is public and PiTerm can't take it down. Nothing while the chat has put
 * nothing online.
 */
import { queryOptions, useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useRef } from "react";
import { toast } from "../../lib/toast.ts";
import { appRequest, shareRequest } from "../../lib/sanitize.ts";
import { useConv, useTab } from "../../store/hooks.ts";
import { api, authHeaders, qk, queryClient } from "../../store/queries.ts";
import { askToConfirm } from "../common/confirm.ts";
import { Icon } from "../common/Icon.tsx";
import { CLOUD_ICON, EXTERNAL_ICON, FILE_ICON, GLOBE_ICON, LINK_ICON, LOCK_ICON, TRASH_ICON } from "../common/icons.ts";
import { closeMenu, openMenu } from "../common/Menu.tsx";
import { artifactDeleteAsk, type GalleryItem } from "../pages/artifacts.ts";
import { type BranchPreview, liveCount, previewComing, previewMeta, type Published, publishedMeta, shortUrl } from "./published.ts";

export const publishedQuery = (conversationId: number) =>
	queryOptions({
		queryKey: qk.published(conversationId),
		queryFn: () => api<Published>(`/published?conversation=${conversationId}`),
		staleTime: 30_000,
		// A preview still building, or a build that has no preview URL yet, is asked again until it is done.
		refetchInterval: (query) => (previewComing(query.state.data) ? 15_000 : false),
	});

export function PublishedChip() {
	const tab = useTab();
	const id = useConv((c) => c.focusId);
	const temp = useConv((c) => c.focus.kind === "temp");
	const { data } = useQuery({ ...publishedQuery(id), enabled: tab === "agent" && !temp });
	// A session's run ended: it may have pushed, and a build may be starting (other runs' ends change nothing online).
	const session = useConv((c) => c.focus.kind === "session");
	const busy = useConv((c) => session && c.busy);
	const wasBusy = useRef(busy);
	useEffect(() => {
		if (wasBusy.current && !busy && session) void queryClient.invalidateQueries({ queryKey: qk.published(id) });
		wasBusy.current = busy;
	}, [busy, session, id]);
	const count = liveCount(data);
	if (tab !== "agent" || temp || count === 0) return null;
	const building = data?.preview?.state === "building";
	return (
		<button
			type="button"
			className="changes-chip published-chip"
			aria-haspopup="menu"
			title={`${count} online from this chat: open, share or take down`}
			// Opened from the keyboard (no pointer: detail 0), focus goes to its first row; a tap leaves it where it was.
			onClick={(event) => openMenu(<PublishedList conversationId={id} />, event.currentTarget.getBoundingClientRect(), { focus: event.detail === 0 ? "first" : "none" })}
		>
			<span className={`live-dot${building ? " building" : ""}`} aria-hidden="true" />
			<span>{count} live</span>
		</button>
	);
}

/** The popover's list: read from the query, so a row taken down or made public changes in place. */
function PublishedList({ conversationId }: { conversationId: number }) {
	const { data } = useQuery(publishedQuery(conversationId));
	const items = data?.items ?? [];
	return (
		<div className="published-list" role="group" aria-label="Online from this chat">
			<p className="published-head">Online from this chat</p>
			{data?.preview && <PreviewRow preview={data.preview} />}
			{items.map((item) => (
				<ItemRow key={item.kind === "file" ? `file:${item.id}` : `app:${item.name}`} item={item} conversationId={conversationId} />
			))}
			{liveCount(data) === 0 && <p className="published-empty">Nothing online from this chat now.</p>}
		</div>
	);
}

function Row({ icon, name, meta, url, children }: { icon: string; name: string; meta: string; url: string; children: ReactNode }) {
	return (
		<div className="published-row">
			<span className="published-icon">
				<Icon path={icon} size={18} />
			</span>
			<span className="published-text">
				<a className="published-name" role="menuitem" href={url} target="_blank" rel="noopener noreferrer" onClick={() => closeMenu()}>
					{name}
				</a>
				<span className="published-meta">{meta}</span>
				<span className="published-url mono">{shortUrl(url)}</span>
			</span>
			<span className="published-actions">{children}</span>
		</div>
	);
}

function Action({ icon, label, onClick, danger = false }: { icon: string; label: string; onClick: () => void; danger?: boolean }) {
	return (
		<button type="button" className={`icon-button published-action${danger ? " takes-down" : ""}`} role="menuitem" aria-label={label} title={label} onClick={onClick}>
			<Icon path={icon} size={16} />
		</button>
	);
}

function PreviewRow({ preview }: { preview: BranchPreview }) {
	return (
		<Row icon={CLOUD_ICON} name={preview.name.replace(/^Workers Builds:\s*/, "") || "Branch preview"} meta={previewMeta(preview)} url={preview.url}>
			<Action icon={LINK_ICON} label="Copy link" onClick={() => void copy(preview.url)} />
			{preview.buildUrl && <Action icon={EXTERNAL_ICON} label="Open the build on Cloudflare" onClick={() => open(preview.buildUrl!)} />}
		</Row>
	);
}

function ItemRow({ item, conversationId }: { item: GalleryItem; conversationId: number }) {
	const shown = item.publicUrl ?? item.url;
	const refresh = () => {
		void queryClient.invalidateQueries({ queryKey: qk.published(conversationId) });
		void queryClient.invalidateQueries({ queryKey: qk.gallery });
	};
	const togglePublic = async () => {
		const action = item.publicUrl ? "unshare" : "share";
		const request = item.kind === "file" ? shareRequest(item.id, action) : appRequest(item.name, action);
		if (request === undefined) return;
		const response = await fetch(request.url, { method: request.method, headers: authHeaders() }).catch(() => undefined);
		if (!response?.ok) return toast("error", `Couldn't change who can open ${item.name}.`);
		toast("info", action === "share" ? `${item.name} is public: anyone with the link can open it.` : `${item.name} is private again.`);
		refresh();
	};
	const takeDown = () => {
		closeMenu();
		askToConfirm({
			...artifactDeleteAsk(item),
			title: item.kind === "file" ? `Delete ${item.name}?` : `Unpublish ${item.name}?`,
			action: item.kind === "file" ? "Delete" : "Unpublish",
			run: async () => {
				const path = item.kind === "file" ? `/files/${item.id}` : `/apps/${encodeURIComponent(item.name)}`;
				const response = await fetch(path, { method: "DELETE", headers: authHeaders() }).catch(() => undefined);
				// Gone already counts as taken down.
				if (!response?.ok && response?.status !== 404) throw new Error(`Couldn't take ${item.name} down${response ? ` (${response.status})` : ": the server didn't answer"}.`);
				toast("info", item.kind === "file" ? `Deleted ${item.name}.` : `Unpublished ${item.name}.`);
				refresh();
			},
		});
	};
	return (
		<Row icon={item.kind === "file" ? FILE_ICON : GLOBE_ICON} name={item.name} meta={publishedMeta(item)} url={shown}>
			<Action icon={LINK_ICON} label={item.publicUrl ? "Copy public link" : "Copy link"} onClick={() => void copy(shown)} />
			<Action icon={item.publicUrl ? LOCK_ICON : GLOBE_ICON} label={item.publicUrl ? "Make private" : "Make public"} onClick={() => void togglePublic()} />
			<Action icon={TRASH_ICON} label={item.kind === "file" ? "Delete" : "Unpublish"} onClick={takeDown} danger />
		</Row>
	);
}

function open(url: string): void {
	closeMenu();
	window.open(url, "_blank", "noopener,noreferrer");
}

async function copy(url: string): Promise<void> {
	try {
		await navigator.clipboard.writeText(url);
		toast("info", "Link copied.");
	} catch {
		toast("error", "Couldn't copy the link.");
	}
}
