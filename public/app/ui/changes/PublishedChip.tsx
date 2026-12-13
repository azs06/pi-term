import { queryOptions, useQuery } from "@tanstack/react-query";
import { type FocusEvent, type KeyboardEvent, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { toast } from "../../lib/toast.ts";
import { showTab } from "../../store/route.ts";
import { useConv, useTab } from "../../store/hooks.ts";
import { api, authHeaders, qk, queryClient } from "../../store/queries.ts";
import { askToConfirm } from "../common/confirm.ts";
import { Icon } from "../common/Icon.tsx";
import { ARTIFACTS_ICON, CHEVRON_RIGHT_ICON, CLOUD_ICON, MORE_ICON } from "../common/icons.ts";
import { closeMenu, openMenu, placeMenu } from "../common/Menu.tsx";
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

type FocusHint = { key?: string; prefer?: "toggle-hide" | "more" | "row" | "first" };
type MoreAnchor = { key: string; top: number; listHeight: number };

/**
 * The popover, read from the query so a row hidden, deleted or made public changes in place. A single artifact shows as
 * a quiet text-link sheet (header + Open / Copy link / ⋯ / All ›); several items show as a compact list with inline
 * Copy and ⋯ trays so secondary actions open in place without swapping the card. `strip`: what the chip shows (the last
 * 24 hours, not hidden). `all`: everything this chat put online that is still there (a thread's or session's ⋯ menu),
 * a hidden one offered back while its 24 hours last.
 */
export function PublishedList({ conversationId, mode }: { conversationId: number; mode: "strip" | "all" }) {
	const { data } = useQuery(publishedQuery(conversationId));
	const items = mode === "strip" ? stripItems(data) : (data?.items ?? []);
	const preview = data?.preview;
	const pending = !preview && data?.pending === true;
	const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(() => new Set());
	const [below, setBelow] = useState(false);
	const [togglingKeys, setTogglingKeys] = useState<ReadonlySet<string>>(() => new Set());
	const togglingRef = useRef(new Set<string>());
	const listRef = useRef<HTMLDivElement>(null);
	const focusInsideRef = useRef(false);
	const focusHintRef = useRef<FocusHint | null>(null);
	const anchorRef = useRef<MoreAnchor | null>(null);

	// Keep DOM tray placement synced with MenuHost's data-below attribute so visual and keyboard orders match.
	useLayoutEffect(() => {
		const menu = listRef.current?.closest(".message-menu");
		if (!menu) return;
		const sync = () => setBelow(menu.hasAttribute("data-below"));
		sync();
		if (typeof MutationObserver === "undefined") return;
		const observer = new MutationObserver(sync);
		observer.observe(menu, { attributes: true, attributeFilter: ["data-below"] });
		return () => observer.disconnect();
	}, []);

	const presentKeys = new Set<string>(items.map(itemKey));
	if (preview) presentKeys.add(PREVIEW_KEY);
	const activeExpanded = new Set<string>();
	for (const key of expandedKeys) {
		if (presentKeys.has(key)) activeExpanded.add(key);
	}

	const expandedSignature = [...activeExpanded].sort().join("|");
	const itemSignature = items.map((item) => `${itemKey(item)}:${item.publicUrl ? 1 : 0}:${item.dismissedAt ?? 0}`).join("|");

	useLayoutEffect(() => {
		if (activeExpanded.size !== expandedKeys.size) {
			setExpandedKeys(activeExpanded);
		}
		const list = listRef.current;
		const anchor = anchorRef.current;
		if (anchor && list) {
			anchorRef.current = null;
			const btn = list.querySelector<HTMLElement>(`[data-more-key="${escapeAttr(anchor.key)}"]`);
			if (btn) {
				const isBelow = list.closest(".message-menu")?.hasAttribute("data-below") ?? below;
				const heightGrow = list.getBoundingClientRect().height - anchor.listHeight;
				// Above the anchor, placeMenu() shifts the menu up by heightGrow; compensate any remaining shift via scrollTop.
				const expectedTop = btn.getBoundingClientRect().top - (isBelow ? 0 : heightGrow);
				const delta = expectedTop - anchor.top;
				if (Math.abs(delta) > 0.5 && list.scrollHeight > list.clientHeight) {
					list.scrollTop += delta;
				}
			}
		}
		placeMenu();
		if (!list) return;
		const hint = focusHintRef.current;
		const active = document.activeElement;
		// Only recover focus when an in-place unmount dropped it to <body> / null — never steal focus from another control.
		const dropped = focusInsideRef.current && (!active || active === document.body);
		if (!hint && !dropped) return;
		focusHintRef.current = null;
		const target = resolveFocusTarget(list, hint);
		if (target) target.focus({ preventScroll: true });
	}, [expandedSignature, itemSignature, preview?.url, preview?.state, pending]);

	const toggleExpanded = (key: string, button: HTMLButtonElement) => {
		const list = listRef.current;
		if (list) {
			anchorRef.current = { key, top: button.getBoundingClientRect().top, listHeight: list.getBoundingClientRect().height };
		}
		setExpandedKeys((current) => {
			const next = new Set(current);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			return next;
		});
	};

	const togglePublic = async (item: PublishedItem) => {
		const key = itemKey(item);
		if (togglingRef.current.has(key)) return;
		togglingRef.current.add(key);
		setTogglingKeys(new Set(togglingRef.current));
		try {
			const changed = await setArtifactPublic(item, !item.publicUrl);
			if (changed) {
				// Stay busy until the refreshed query delivers the updated visibility label.
				await queryClient.refetchQueries({ queryKey: qk.published(conversationId), type: "active" });
			}
		} finally {
			togglingRef.current.delete(key);
			setTogglingKeys(new Set(togglingRef.current));
		}
	};

	const hideItem = async (item: PublishedItem) => {
		const key = itemKey(item);
		const strip = queryClient.getQueryData<Published>(qk.published(conversationId));
		const closing = mode === "strip" && liveCount(strip) <= 1;
		if (closing) {
			closeMenu();
		} else if (mode === "all") {
			focusHintRef.current = { key, prefer: "toggle-hide" };
		} else {
			const idx = items.findIndex((other) => itemKey(other) === key);
			const next = items[idx + 1] ?? items[idx - 1];
			focusHintRef.current = next ? { key: itemKey(next), prefer: "row" } : { prefer: "first" };
		}
		if (!(await setHidden(conversationId, item, true))) return;
		toast("info", "Hidden from this chat. Still in Artifacts.", { label: "Bring back", run: () => void setHidden(conversationId, item, false) });
	};

	const bringBackItem = async (item: PublishedItem) => {
		focusHintRef.current = { key: itemKey(item), prefer: "toggle-hide" };
		await setHidden(conversationId, item, false);
	};

	const deleteItem = (item: PublishedItem) => {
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

	const openAll = () => {
		closeMenu();
		showTab("artifacts");
	};

	const onFocusCapture = () => {
		focusInsideRef.current = true;
	};

	const onBlurCapture = (event: FocusEvent<HTMLDivElement>) => {
		const next = event.relatedTarget as Node | null;
		// Focus moved intentionally to another element outside the list (such as the composer): clear tracking.
		if (next && !listRef.current?.contains(next)) {
			focusInsideRef.current = false;
		}
	};

	const total = items.length + (preview || pending ? 1 : 0);

	// Single artifact: quiet text-link sheet. Header status is plain text so initial focus always lands on Open.
	if (total === 1 && items.length === 1) {
		const item = items[0]!;
		const key = itemKey(item);
		const shown = item.publicUrl ?? item.url;
		const badge = publicBadge(item);
		const behindHint = behindVersionText(item, badge);
		const meta = behindHint ? `${itemMeta(item, mode)} · ${behindHint}` : itemMeta(item, mode);
		const isOpen = activeExpanded.has(key);
		const busy = togglingKeys.has(key);
		const tray = isOpen ? (
			<ItemTray
				item={item}
				itemKeyValue={key}
				mode={mode}
				busy={busy}
				onTogglePublic={() => void togglePublic(item)}
				onHide={() => void hideItem(item)}
				onBringBack={() => void bringBackItem(item)}
				onDelete={() => deleteItem(item)}
			/>
		) : null;
		const bar = (
			<div className="published-bar" onKeyDown={moveHorizontal}>
				<div className="published-acts">
					<button type="button" className="published-txt-btn published-open" role="menuitem" data-row-key={key} aria-label={`Open ${item.name}`} title={behindHint ? badge.title : undefined} onClick={() => open(shown)}>
						Open
					</button>
					<button
						type="button"
						className="published-txt-btn"
						role="menuitem"
						aria-label={item.publicUrl ? `Copy public link to ${item.name}` : `Copy link to ${item.name}`}
						onClick={() => void copy(shown)}
					>
						{item.publicUrl ? "Copy public link" : "Copy link"}
					</button>
					<button
						type="button"
						className={`published-more${isOpen ? " published-more-active" : ""}`}
						role="menuitem"
						data-more-key={key}
						aria-label={`More actions for ${item.name}`}
						aria-expanded={isOpen}
						title="More actions"
						onClick={(event) => toggleExpanded(key, event.currentTarget)}
					>
						<Icon path={MORE_ICON} size={14} />
					</button>
				</div>
				<button type="button" className="published-txt-btn published-all-inline" role="menuitem" aria-label="All artifacts" onClick={openAll}>
					<span>All</span>
					<Icon path={CHEVRON_RIGHT_ICON} size={14} />
				</button>
			</div>
		);
		return (
			<div className="published-list published-single" role="group" aria-label={item.name} ref={listRef} onFocusCapture={onFocusCapture} onBlurCapture={onBlurCapture}>
				<div className="published-sheet-head">
					<div className="published-sheet-top">
						<span className="published-name" title={item.name}>
							{item.name}
						</span>
						<span className={`published-vis${item.publicUrl ? " published-vis-public" : ""}`} title={badge.title}>
							<span className={`published-dot${item.publicUrl ? " published-dot-public" : ""}`} aria-hidden="true" />
							<span>{badge.text}</span>
						</span>
					</div>
					<span className="published-meta" title={behindHint ? badge.title : undefined}>
						{meta}
					</span>
				</div>
				{!below && tray}
				<div className="published-divider" role="separator" />
				{bar}
				{below && tray}
			</div>
		);
	}

	// Single live branch preview: text-link sheet.
	if (total === 1 && preview) {
		const name = previewName(preview);
		const dotClass = previewDotClass(preview);
		return (
			<div className="published-list published-single" role="group" aria-label={name} ref={listRef} onFocusCapture={onFocusCapture} onBlurCapture={onBlurCapture}>
				<div className="published-sheet-head">
					<div className="published-sheet-top">
						<span className="published-name" title={name}>
							{name}
						</span>
						<span className="published-vis published-vis-public" title="Anyone with the link can open it. It's managed on Cloudflare, so PiTerm can't take it down.">
							<span className={`published-dot ${dotClass}`} aria-hidden="true" />
							<span>Public</span>
						</span>
					</div>
					<span className="published-meta">{previewMeta(preview)}</span>
				</div>
				<div className="published-divider" role="separator" />
				<div className="published-bar" onKeyDown={moveHorizontal}>
					<div className="published-acts">
						<button type="button" className="published-txt-btn published-open" role="menuitem" data-row-key={PREVIEW_KEY} aria-label={`Open ${name}`} onClick={() => open(preview.url)}>
							Open
						</button>
						<button type="button" className="published-txt-btn" role="menuitem" aria-label={`Copy link to ${name}`} onClick={() => void copy(preview.url)}>
							Copy link
						</button>
						{preview.buildUrl && (
							<button type="button" className="published-txt-btn" role="menuitem" aria-label={`Open build for ${name}`} title="Open the build on Cloudflare" onClick={() => open(preview.buildUrl!)}>
								Build
							</button>
						)}
					</div>
					<button type="button" className="published-txt-btn published-all-inline" role="menuitem" aria-label="All artifacts" onClick={openAll}>
						<span>All</span>
						<Icon path={CHEVRON_RIGHT_ICON} size={14} />
					</button>
				</div>
			</div>
		);
	}

	// Single pending preview (no URL yet): status sheet + All artifacts.
	if (total === 1 && pending) {
		return (
			<div className="published-list published-single" role="group" aria-label="Branch preview" ref={listRef} onFocusCapture={onFocusCapture} onBlurCapture={onBlurCapture}>
				<div className="published-sheet-head">
					<div className="published-sheet-top">
						<span className="published-name" title="Branch preview">
							Branch preview
						</span>
						<span className="published-vis">
							<span className="published-dot published-dot-building" aria-hidden="true" />
							<span>Building</span>
						</span>
					</div>
					<span className="published-meta">Cloudflare preview · building…</span>
				</div>
				<div className="published-divider" role="separator" />
				<AllArtifactsRow onClick={openAll} />
			</div>
		);
	}

	const empty = items.length === 0 && !hasPreview(data);

	return (
		<div className="published-list" role="group" aria-label="Artifacts from this chat" ref={listRef} onFocusCapture={onFocusCapture} onBlurCapture={onBlurCapture}>
			{empty ? (
				<p className="published-empty">Nothing from this chat is online now.</p>
			) : (
				<div className="published-rows">
					{preview ? (
						(() => {
							const pName = previewName(preview);
							const pOpen = activeExpanded.has(PREVIEW_KEY);
							const pTray =
								pOpen && preview.buildUrl ? (
									<div className="published-tray published-tray-inset" role="group" aria-label={`More actions for ${pName}`} onKeyDown={moveHorizontal}>
										<div className="published-acts">
											<button
												type="button"
												className="published-txt-btn"
												role="menuitem"
												aria-label={`Open build for ${pName}`}
												title="Open the build on Cloudflare"
												onClick={() => open(preview.buildUrl!)}
											>
												Open build
											</button>
										</div>
									</div>
								) : null;
							return (
								<div className={`published-item${pOpen ? " published-item-open" : ""}`}>
									{!below && pTray}
									<div className="published-row" onKeyDown={moveHorizontal}>
										<button type="button" className="published-row-main" role="menuitem" data-row-key={PREVIEW_KEY} onClick={() => open(preview.url)}>
											<span className="published-name" title={pName}>
												{pName}
											</span>
											<span className="published-row-meta">
												<span className={`published-dot ${previewDotClass(preview)}`} aria-hidden="true" />
												<span className="published-meta">{previewMeta(preview)}</span>
											</span>
										</button>
										<button type="button" className="published-txt-btn published-row-copy" role="menuitem" aria-label={`Copy link to ${pName}`} onClick={() => void copy(preview.url)}>
											Copy
										</button>
										{preview.buildUrl && (
											<button
												type="button"
												className={`published-more${pOpen ? " published-more-active" : ""}`}
												role="menuitem"
												data-more-key={PREVIEW_KEY}
												aria-label={`More actions for ${pName}`}
												aria-expanded={pOpen}
												title="More actions"
												onClick={(event) => toggleExpanded(PREVIEW_KEY, event.currentTarget)}
											>
												<Icon path={MORE_ICON} size={14} />
											</button>
										)}
									</div>
									{below && pTray}
								</div>
							);
						})()
					) : (
						pending && (
							<div className="published-row published-row-static">
								<div className="published-row-main">
									<span className="published-name" title="Branch preview">
										Branch preview
									</span>
									<span className="published-row-meta">
										<span className="published-dot published-dot-building" aria-hidden="true" />
										<span className="published-meta">Cloudflare preview · building…</span>
									</span>
								</div>
							</div>
						)
					)}
					{items.map((item) => {
						const key = itemKey(item);
						const shown = item.publicUrl ?? item.url;
						const badge = publicBadge(item);
						const isOpen = activeExpanded.has(key);
						const busy = togglingKeys.has(key);
						const summary = behindVersionText(item, badge) ?? badge.text;
						const tray = isOpen ? (
							<ItemTray
								item={item}
								itemKeyValue={key}
								mode={mode}
								inset
								busy={busy}
								onTogglePublic={() => void togglePublic(item)}
								onHide={() => void hideItem(item)}
								onBringBack={() => void bringBackItem(item)}
								onDelete={() => deleteItem(item)}
							/>
						) : null;
						return (
							<div className={`published-item${isOpen ? " published-item-open" : ""}`} key={key}>
								{!below && tray}
								<div className="published-row" onKeyDown={moveHorizontal}>
									<button type="button" className="published-row-main" role="menuitem" data-row-key={key} title={badge.title} onClick={() => open(shown)}>
										<span className="published-name" title={item.name}>
											{item.name}
										</span>
										<span className="published-row-meta">
											<span className={`published-dot${item.publicUrl ? " published-dot-public" : ""}`} aria-hidden="true" />
											<span className="published-meta">
												{itemMeta(item, mode)} · {summary}
											</span>
										</span>
									</button>
									<button
										type="button"
										className="published-txt-btn published-row-copy"
										role="menuitem"
										aria-label={item.publicUrl ? `Copy public link to ${item.name}` : `Copy link to ${item.name}`}
										title={item.publicUrl ? "Copy public link" : "Copy link"}
										onClick={() => void copy(shown)}
									>
										Copy
									</button>
									<button
										type="button"
										className={`published-more${isOpen ? " published-more-active" : ""}`}
										role="menuitem"
										data-more-key={key}
										aria-label={`More actions for ${item.name}`}
										aria-expanded={isOpen}
										title="More actions"
										onClick={(event) => toggleExpanded(key, event.currentTarget)}
									>
										<Icon path={MORE_ICON} size={14} />
									</button>
								</div>
								{below && tray}
							</div>
						);
					})}
				</div>
			)}
			<div className="published-divider" role="separator" />
			<AllArtifactsRow onClick={openAll} />
		</div>
	);
}

const PREVIEW_KEY = "preview";
const itemKey = (item: PublishedItem) => (item.kind === "file" ? `file:${item.id}` : `app:${item.name}`);
const previewName = (preview: BranchPreview) => preview.name.replace(/^Workers Builds:\s*/, "") || "Branch preview";
const itemMeta = (item: PublishedItem, mode: "strip" | "all") => (mode === "all" && hiddenRecently(item) ? `${publishedMeta(item)} · hidden from chat` : publishedMeta(item));
const previewDotClass = (preview: BranchPreview) => (preview.state === "building" ? "published-dot-building" : preview.state === "failed" ? "published-dot-failed" : "published-dot-public");

function behindVersionText(item: PublishedItem, badge: ReturnType<typeof publicBadge>): string | undefined {
	if (!badge.hint || item.kind === "file" || typeof item.publicVersion !== "number") return undefined;
	return `Public link on v${item.publicVersion}`;
}

function escapeAttr(value: string): string {
	return typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(value) : value.replace(/["\\]/g, "\\$&");
}

function resolveFocusTarget(list: HTMLElement, hint: FocusHint | null): HTMLElement | null {
	const key = hint?.key ? escapeAttr(hint.key) : undefined;
	if (key) {
		if (hint?.prefer === "toggle-hide") {
			const toggle = list.querySelector<HTMLElement>(`[data-toggle-hide="${key}"]`);
			if (toggle) return toggle;
		}
		if (hint?.prefer === "row") {
			const row = list.querySelector<HTMLElement>(`[data-row-key="${key}"]`);
			if (row) return row;
		}
		const more = list.querySelector<HTMLElement>(`[data-more-key="${key}"]`);
		if (more) return more;
	}
	return list.querySelector<HTMLElement>("button:not(:disabled, [hidden])");
}

function moveHorizontal(event: KeyboardEvent<HTMLElement>): void {
	if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
	const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled, [hidden])")];
	const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
	if (index === -1 || buttons.length < 2) return;
	event.preventDefault();
	event.stopPropagation();
	const step = event.key === "ArrowRight" ? 1 : -1;
	buttons[(index + step + buttons.length) % buttons.length]?.focus();
}

function AllArtifactsRow({ onClick }: { onClick: () => void }) {
	return (
		<button type="button" className="published-all-foot" role="menuitem" onClick={onClick}>
			<span>All artifacts</span>
			<Icon path={CHEVRON_RIGHT_ICON} size={14} className="icon published-chevron" />
		</button>
	);
}

function ItemTray({
	item,
	itemKeyValue,
	mode,
	inset = false,
	busy,
	onTogglePublic,
	onHide,
	onBringBack,
	onDelete,
}: {
	item: PublishedItem;
	itemKeyValue: string;
	mode: "strip" | "all";
	inset?: boolean;
	busy: boolean;
	onTogglePublic: () => void;
	onHide: () => void;
	onBringBack: () => void;
	onDelete: () => void;
}) {
	const hidden = mode === "all" && hiddenRecently(item);
	return (
		<div className={`published-tray${inset ? " published-tray-inset" : ""}`} role="group" aria-label={`More actions for ${item.name}`} onKeyDown={moveHorizontal}>
			<div className="published-acts">
				<button type="button" className="published-txt-btn" role="menuitem" aria-busy={busy || undefined} aria-disabled={busy || undefined} onClick={onTogglePublic}>
					{item.publicUrl ? "Make private" : "Make public"}
				</button>
				{onStrip(item) && (
					<button type="button" className="published-txt-btn" role="menuitem" data-toggle-hide={itemKeyValue} title="Hide from this chat (it stays in Artifacts)" onClick={onHide}>
						Hide
					</button>
				)}
				{hidden && (
					<button type="button" className="published-txt-btn" role="menuitem" data-toggle-hide={itemKeyValue} title="Show it above the composer again" onClick={onBringBack}>
						Bring back
					</button>
				)}
			</div>
			<button type="button" className="published-txt-btn published-delete" role="menuitem" onClick={onDelete}>
				Delete…
			</button>
		</div>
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
		toast("success", "Link copied.");
	} catch {
		toast("error", "Couldn't copy the link.");
	}
}
