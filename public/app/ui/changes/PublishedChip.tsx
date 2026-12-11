/*
 * Above the composer: the artifacts this chat put online in the last 24 hours (GET /published, src/published.ts), and a
 * coding session's branch preview. A tap lists them in a popover, a menu row each; a row shows its actions in the list's
 * place: open it, copy its link, make it public or private, hide it from the chat (it stays in Artifacts, and the toast
 * offers it back) or delete it (once confirmed). After 24 hours an artifact leaves the strip on its own; the Artifacts
 * page and a thread's or session's ⋯ menu still list it. A branch preview is Cloudflare's: it opens, its link copies and
 * its build's page opens, and its badge says it is public and PiTerm can't take it down. Nothing while the chat has
 * nothing fresh to show.
 */
import { queryOptions, useQuery } from "@tanstack/react-query";
import { type ReactNode, type Ref, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { toast } from "../../lib/toast.ts";
import { showTab } from "../../store/route.ts";
import { useConv, useTab } from "../../store/hooks.ts";
import { api, authHeaders, qk, queryClient } from "../../store/queries.ts";
import { askToConfirm } from "../common/confirm.ts";
import { Icon } from "../common/Icon.tsx";
import { ARTIFACTS_ICON, BACK_ICON, CHEVRON_RIGHT_ICON, CLOUD_ICON, EXTERNAL_ICON, FILE_ICON, GLOBE_ICON, HAMMER_ICON, HIDE_ICON, LINK_ICON, LOCK_ICON, TRASH_ICON, VIEW_ICON } from "../common/icons.ts";
import { closeMenu, MenuRow, MenuSeparator, openMenu, placeMenu } from "../common/Menu.tsx";
import { setArtifactPublic } from "../pages/artifact-visibility.ts";
import { artifactDeleteAsk, publicBadge } from "../pages/artifacts.ts";
import { type BranchPreview, chipLabel, hasPreview, hiddenRecently, liveCount, nextHideIn, onStrip, previewComing, previewMeta, type Published, type PublishedItem, publishedMeta, stripItems } from "./published.ts";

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
 * The popover, read from the query so a row hidden, deleted or made public changes in place. First a list, a menu row
 * per thing; a row opens its actions in the list's place, and its first row goes back. `strip`: what the chip shows
 * (the last 24 hours, not hidden). `all`: everything this chat put online that is still there (a thread's or session's
 * ⋯ menu), a hidden one offered back while its 24 hours last.
 */
export function PublishedList({ conversationId, mode }: { conversationId: number; mode: "strip" | "all" }) {
	const { data } = useQuery(publishedQuery(conversationId));
	const items = mode === "strip" ? stripItems(data) : (data?.items ?? []);
	const [picked, pick] = useState<string>();
	const ref = useRef<HTMLDivElement>(null);
	// The row whose actions the menu shows: gone (hidden from the strip, deleted, its 24 hours up), the list again.
	const item = picked === undefined ? undefined : items.find((other) => itemKey(other) === picked);
	const preview = picked === PREVIEW_KEY ? data?.preview : undefined;
	const shown = item !== undefined || preview !== undefined ? picked : undefined;
	// The menu changes size: placed again by the chip. Focus goes to the new view's first row, or back to the row it left.
	// A row whose actions showed and that left: forgotten, so bringing it back doesn't open its actions again.
	const was = useRef(shown);
	useLayoutEffect(() => {
		if (picked !== undefined && shown === undefined) pick(undefined);
		if (was.current === shown) return;
		const left = was.current;
		was.current = shown;
		placeMenu();
		const list = ref.current;
		const row = shown === undefined && left !== undefined ? list?.querySelector<HTMLElement>(`[data-key="${CSS.escape(left)}"]`) : undefined;
		(row ?? list?.querySelector<HTMLElement>("[role='menuitem']"))?.focus({ preventScroll: true });
	}, [picked, shown]);
	const back = () => pick(undefined);
	if (item) return <ItemActions ref={ref} item={item} conversationId={conversationId} mode={mode} back={back} />;
	if (preview) return <PreviewActions ref={ref} preview={preview} back={back} />;
	const empty = items.length === 0 && !hasPreview(data);
	return (
		<div className="published-list" role="group" aria-label="Artifacts from this chat" ref={ref}>
			<p className="published-head">Artifacts from this chat</p>
			{data?.preview ? (
				<ListRow rowKey={PREVIEW_KEY} icon={CLOUD_ICON} name={previewName(data.preview)} meta={previewMeta(data.preview)} badge={<PreviewBadge />} onClick={() => pick(PREVIEW_KEY)} />
			) : (
				data?.pending && (
					// A session's build runs and its preview has no URL yet: nothing to open.
					<div className="menu-row published-row">
						<RowIcon icon={CLOUD_ICON} />
						<RowText name="Branch preview" meta="Cloudflare preview · building…" />
					</div>
				)
			)}
			{items.map((item) => (
				<ListRow
					key={itemKey(item)}
					rowKey={itemKey(item)}
					icon={itemIcon(item)}
					name={item.name}
					meta={mode === "all" && hiddenRecently(item) ? `${publishedMeta(item)} · hidden from chat` : publishedMeta(item)}
					badge={<ItemBadge item={item} />}
					onClick={() => pick(itemKey(item))}
				/>
			))}
			{empty && <p className="published-empty">Nothing from this chat is online now.</p>}
			<MenuSeparator />
			<button
				type="button"
				className="menu-row published-all"
				role="menuitem"
				onClick={() => {
					closeMenu();
					showTab("artifacts");
				}}
			>
				<span>All artifacts</span>
				<Icon path={CHEVRON_RIGHT_ICON} size={16} className="icon published-chevron" />
			</button>
		</div>
	);
}

const PREVIEW_KEY = "preview";
const itemKey = (item: PublishedItem) => (item.kind === "file" ? `file:${item.id}` : `app:${item.name}`);
const itemIcon = (item: PublishedItem) => (item.kind === "file" ? FILE_ICON : ARTIFACTS_ICON);
const previewName = (preview: BranchPreview) => preview.name.replace(/^Workers Builds:\s*/, "") || "Branch preview";

function RowIcon({ icon }: { icon: string }) {
	return (
		<span className="published-icon">
			<Icon path={icon} size={16} />
		</span>
	);
}

function RowText({ name, meta }: { name: string; meta: string }) {
	return (
		<span className="published-text">
			<span className="published-name">{name}</span>
			<span className="published-meta">{meta}</span>
		</span>
	);
}

/** A thing in the list: what it is, who can open it, and a chevron to its actions. */
function ListRow({ rowKey, icon, name, meta, badge, onClick }: { rowKey: string; icon: string; name: string; meta: string; badge: ReactNode; onClick: () => void }) {
	return (
		<button type="button" className="menu-row published-row" role="menuitem" data-key={rowKey} onClick={onClick}>
			<RowIcon icon={icon} />
			<RowText name={name} meta={meta} />
			{badge}
			<Icon path={CHEVRON_RIGHT_ICON} size={16} className="icon published-chevron" />
		</button>
	);
}

function ItemBadge({ item }: { item: PublishedItem }) {
	const badge = publicBadge(item);
	return (
		<span className={`tag tag-quiet published-badge${item.publicUrl ? " public" : ""}`} title={badge.title}>
			{badge.text}
		</span>
	);
}

/** A branch preview is Cloudflare's: anyone with its link can open it, and PiTerm can't take it down. */
function PreviewBadge() {
	return (
		<span className="tag tag-quiet published-badge public" title="Anyone with the link can open it. It's managed on Cloudflare, so PiTerm can't take it down.">
			Public
		</span>
	);
}

/** The actions' view: its first row names the thing and goes back to the list. */
function Actions({ ref, name, badge, back, children }: { ref: Ref<HTMLDivElement>; name: string; badge: ReactNode; back: () => void; children: ReactNode }) {
	return (
		<div className="published-list" role="group" aria-label={name} ref={ref}>
			<button type="button" className="menu-row published-back" role="menuitem" aria-label={`${name}: back to the list`} title="Back to the list" onClick={back}>
				<Icon path={BACK_ICON} size={16} />
				<span className="published-name">{name}</span>
				{badge}
			</button>
			<MenuSeparator />
			{children}
		</div>
	);
}

function PreviewActions({ ref, preview, back }: { ref: Ref<HTMLDivElement>; preview: BranchPreview; back: () => void }) {
	return (
		<Actions ref={ref} name={previewName(preview)} badge={<PreviewBadge />} back={back}>
			<MenuRow icon={EXTERNAL_ICON} label="Open" onClick={() => open(preview.url)} />
			<MenuRow icon={LINK_ICON} label="Copy link" onClick={() => void copy(preview.url)} />
			{preview.buildUrl && <MenuRow icon={HAMMER_ICON} label="Open build" title="Open the build on Cloudflare" onClick={() => open(preview.buildUrl!)} />}
		</Actions>
	);
}

function ItemActions({ ref, item, conversationId, mode, back }: { ref: Ref<HTMLDivElement>; item: PublishedItem; conversationId: number; mode: "strip" | "all"; back: () => void }) {
	const shown = item.publicUrl ?? item.url;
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
	// Hidden, it leaves the strip and the menu shows the list again; the last thing on the strip: the chip goes, and its popover with it.
	const hide = async () => {
		const strip = queryClient.getQueryData<Published>(qk.published(conversationId));
		if (mode === "strip" && liveCount(strip) <= 1) closeMenu();
		if (!(await setHidden(conversationId, item, true))) return;
		toast("info", "Hidden from this chat. Still in Artifacts.", { label: "Bring back", run: () => void setHidden(conversationId, item, false) });
	};
	return (
		<Actions ref={ref} name={item.name} badge={<ItemBadge item={item} />} back={back}>
			<MenuRow icon={EXTERNAL_ICON} label="Open" onClick={() => open(shown)} />
			<MenuRow icon={LINK_ICON} label={item.publicUrl ? "Copy public link" : "Copy link"} onClick={() => void copy(shown)} />
			<MenuRow icon={item.publicUrl ? LOCK_ICON : GLOBE_ICON} label={item.publicUrl ? "Make private" : "Make public"} onClick={() => void setArtifactPublic(item, !item.publicUrl)} />
			{onStrip(item) && <MenuRow icon={HIDE_ICON} label="Hide" title="Hide from this chat (it stays in Artifacts)" onClick={() => void hide()} />}
			{hidden && <MenuRow icon={VIEW_ICON} label="Bring back" title="Show it above the composer again" onClick={() => void setHidden(conversationId, item, false)} />}
			<MenuSeparator />
			<MenuRow icon={TRASH_ICON} label="Delete…" className="danger" onClick={takeDown} />
		</Actions>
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
	closeMenu();
	try {
		await navigator.clipboard.writeText(url);
		toast("info", "Link copied.");
	} catch {
		toast("error", "Couldn't copy the link.");
	}
}
