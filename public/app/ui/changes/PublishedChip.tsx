/*
 * Above the composer: the artifacts this chat put online in the last 24 hours (GET /published, src/published.ts), and a
 * coding session's branch preview. A tap lists them in a popover: each opens, its link copies, it can be made public or
 * private, hidden from the chat (it stays in Artifacts, and the toast offers it back) or deleted (once confirmed). After
 * 24 hours an artifact leaves the strip on its own; the Artifacts page and a thread's or session's ⋯ menu still list it.
 * A branch preview is Cloudflare's: it opens and its build's page opens, and the list says it is public and PiTerm can't
 * take it down. Nothing while the chat has nothing fresh to show.
 */
import { queryOptions, useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useReducer, useRef } from "react";
import { toast } from "../../lib/toast.ts";
import { showTab } from "../../store/route.ts";
import { useConv, useTab } from "../../store/hooks.ts";
import { api, authHeaders, qk, queryClient } from "../../store/queries.ts";
import { askToConfirm } from "../common/confirm.ts";
import { Icon } from "../common/Icon.tsx";
import { ARTIFACTS_ICON, CLOUD_ICON, FILE_ICON } from "../common/icons.ts";
import { closeMenu, openMenu } from "../common/Menu.tsx";
import { setArtifactPublic } from "../pages/artifact-visibility.ts";
import { artifactDeleteAsk, publicBadge } from "../pages/artifacts.ts";
import { type BranchPreview, chipLabel, hasPreview, hiddenRecently, liveCount, nextHideIn, onStrip, previewComing, previewMeta, type Published, type PublishedItem, publishedMeta, shortUrl, stripItems } from "./published.ts";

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
	// Drawn again when the next artifact's 24 hours run out, so it leaves the strip on time.
	const [tick, redraw] = useReducer((n: number) => n + 1, 0);
	useEffect(() => {
		const wait = nextHideIn(data);
		if (wait === undefined) return;
		const timer = setTimeout(redraw, wait + 1000);
		return () => clearTimeout(timer);
	}, [data, tick]);
	const count = liveCount(data);
	if (tab !== "agent" || temp || count === 0) return null;
	const items = stripItems(data).length;
	const building = previewComing(data);
	return (
		<button
			type="button"
			className="changes-chip published-chip"
			aria-haspopup="menu"
			title="Artifacts from this chat: open, share, hide or delete"
			// Opened from the keyboard (no pointer: detail 0), focus goes to its first row; a tap leaves it where it was.
			onClick={(event) => openMenu(<PublishedList conversationId={id} mode="strip" />, event.currentTarget.getBoundingClientRect(), { focus: event.detail === 0 ? "first" : "none" })}
		>
			{items > 0 ? <Icon path={ARTIFACTS_ICON} size={16} /> : !building && <Icon path={CLOUD_ICON} size={16} />}
			<span>{chipLabel(data)}</span>
			{building && <span className="live-dot building" aria-hidden="true" />}
		</button>
	);
}

/**
 * The popover's list, read from the query so a row hidden, deleted or made public changes in place. `strip`: what the
 * chip shows (the last 24 hours, not hidden). `all`: everything this chat put online that is still there (a thread's or
 * session's ⋯ menu), a hidden one offered back while its 24 hours last.
 */
export function PublishedList({ conversationId, mode }: { conversationId: number; mode: "strip" | "all" }) {
	const { data } = useQuery(publishedQuery(conversationId));
	const items = mode === "strip" ? stripItems(data) : (data?.items ?? []);
	const preview = hasPreview(data);
	const empty = items.length === 0 && !preview;
	return (
		<div className="published-list" role="group" aria-label="Artifacts from this chat">
			<p className="published-head">Artifacts from this chat</p>
			{data?.preview ? <PreviewRow preview={data.preview} /> : data?.pending && <PendingRow />}
			{items.map((item) => (
				<ItemRow key={item.kind === "file" ? `file:${item.id}` : `app:${item.name}`} item={item} conversationId={conversationId} mode={mode} />
			))}
			{empty && <p className="published-empty">Nothing from this chat is online now.</p>}
			<div className="published-foot">
				{mode === "strip" && items.length > 0 && <span className="published-note">Auto hides in 24h</span>}
				<button
					type="button"
					className="published-all"
					role="menuitem"
					onClick={() => {
						closeMenu();
						showTab("artifacts");
					}}
				>
					All artifacts →
				</button>
			</div>
		</div>
	);
}

function Row({ icon, name, badge, meta, url, children }: { icon: string; name: string; badge?: ReactNode; meta: string; url?: string; children?: ReactNode }) {
	return (
		<div className="published-row">
			<span className="published-icon">
				<Icon path={icon} size={18} />
			</span>
			<span className="published-text">
				<span className="published-title">
					{url ? (
						<a className="published-name" role="menuitem" href={url} target="_blank" rel="noopener noreferrer" onClick={() => closeMenu()}>
							{name}
						</a>
					) : (
						<span className="published-name">{name}</span>
					)}
					{badge}
				</span>
				<span className="published-meta">{meta}</span>
				{url && <span className="published-url mono">{shortUrl(url)}</span>}
			</span>
			{children && <span className="published-actions">{children}</span>}
		</div>
	);
}

function Action({ label, onClick, danger = false, title }: { label: string; onClick: () => void; danger?: boolean; title?: string }) {
	return (
		<button type="button" className={`published-action${danger ? " takes-down" : ""}`} role="menuitem" title={title} onClick={onClick}>
			{label}
		</button>
	);
}

function PreviewRow({ preview }: { preview: BranchPreview }) {
	return (
		<Row icon={CLOUD_ICON} name={preview.name.replace(/^Workers Builds:\s*/, "") || "Branch preview"} meta={previewMeta(preview)} url={preview.url}>
			<Action label="Copy link" onClick={() => void copy(preview.url)} />
			{preview.buildUrl && <Action label="Open build" title="Open the build on Cloudflare" onClick={() => open(preview.buildUrl!)} />}
		</Row>
	);
}

/** A session's build runs and its preview has no URL yet. */
function PendingRow() {
	return <Row icon={CLOUD_ICON} name="Branch preview" meta="Cloudflare preview · building…" />;
}

function ItemRow({ item, conversationId, mode }: { item: PublishedItem; conversationId: number; mode: "strip" | "all" }) {
	const shown = item.publicUrl ?? item.url;
	const badge = publicBadge(item);
	const hidden = mode === "all" && hiddenRecently(item);
	const takeDown = () => {
		closeMenu();
		askToConfirm({
			...artifactDeleteAsk(item),
			action: "Delete",
			run: async () => {
				const path = item.kind === "file" ? `/files/${item.id}` : `/apps/${encodeURIComponent(item.name)}`;
				const response = await fetch(path, { method: "DELETE", headers: authHeaders() }).catch(() => undefined);
				// Gone already counts as deleted.
				if (!response?.ok && response?.status !== 404) throw new Error(`Couldn't delete ${item.name}${response ? ` (${response.status})` : ": the server didn't answer"}.`);
				toast("info", `Deleted ${item.name}.`);
				void queryClient.invalidateQueries({ queryKey: qk.published(conversationId) });
				void queryClient.invalidateQueries({ queryKey: qk.gallery });
			},
		});
	};
	const hide = async () => {
		const strip = queryClient.getQueryData<Published>(qk.published(conversationId));
		// The last thing on the strip: the chip goes, and its popover with it.
		if (mode === "strip" && liveCount(strip) <= 1) closeMenu();
		if (!(await setHidden(conversationId, item, true))) return;
		toast("info", "Hidden from this chat. Still in Artifacts.", { label: "Bring back", run: () => void setHidden(conversationId, item, false) });
	};
	return (
		<Row
			icon={item.kind === "file" ? FILE_ICON : ARTIFACTS_ICON}
			name={item.name}
			badge={
				<span className={`tag tag-small tag-quiet published-badge${item.publicUrl ? " public" : ""}`} title={badge.title}>
					{badge.text}
				</span>
			}
			meta={hidden ? `${publishedMeta(item)} · hidden from chat` : publishedMeta(item)}
			url={shown}
		>
			<Action label={item.publicUrl ? "Copy public link" : "Copy link"} onClick={() => void copy(shown)} />
			<Action label={item.publicUrl ? "Make private" : "Make public"} onClick={() => void setArtifactPublic(item, !item.publicUrl)} />
			{onStrip(item) && <Action label="Hide" title="Hide from this chat (it stays in Artifacts)" onClick={() => void hide()} />}
			{hidden && <Action label="Bring back" title="Show it above the composer again" onClick={() => void setHidden(conversationId, item, false)} />}
			<Action label="Delete…" onClick={takeDown} danger />
		</Row>
	);
}

/**
 * Hide an artifact from this chat's strip, or bring it back (PATCH /published): at once on the page, then as the server
 * has it. By the publish it was (`at`), so hiding an old one can't hide it published again since. Nothing in R2 changes.
 */
async function setHidden(conversationId: number, item: PublishedItem, hidden: boolean): Promise<boolean> {
	const queryKey = qk.published(conversationId);
	const key = item.kind === "file" ? item.id : item.name;
	const same = (other: PublishedItem) => (item.kind === "file" ? other.kind === "file" && other.id === item.id : other.kind !== "file" && other.name === item.name) && other.publishedAt === item.publishedAt;
	queryClient.setQueryData<Published>(queryKey, (data) => {
		if (!data) return data;
		return {
			...data,
			items: data.items.map((other) => {
				if (!same(other)) return other;
				const { dismissedAt: _, ...rest } = other;
				return (hidden ? { ...rest, dismissedAt: Date.now() } : rest) as PublishedItem;
			}),
		};
	});
	try {
		await api("/published", { method: "PATCH", body: JSON.stringify({ conversation: conversationId, kind: item.kind === "file" ? "file" : "app", key, dismissed: hidden, at: item.publishedAt }) });
		return true;
	} catch {
		toast("error", hidden ? `Couldn't hide ${item.name}.` : `Couldn't bring ${item.name} back.`);
		return false;
	} finally {
		void queryClient.invalidateQueries({ queryKey });
	}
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
