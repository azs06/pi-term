import { queryOptions, useQuery } from "@tanstack/react-query";
import { type FocusEvent, type KeyboardEvent, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { toast } from "../../lib/toast.ts";
import { showTab } from "../../store/route.ts";
import { useConv, useTab } from "../../store/hooks.ts";
import { api, authHeaders, qk, queryClient } from "../../store/queries.ts";
import { askToConfirm } from "../common/confirm.ts";
import { Icon } from "../common/Icon.tsx";
import { ARTIFACTS_ICON, BACK_ICON, CHEVRON_RIGHT_ICON, GLOBE_ICON, HIDE_ICON, LINK_ICON, MORE_ICON, ROCKET_ICON, TRASH_ICON, VIEW_ICON } from "../common/icons.ts";
import { closeMenu, openMenu, placeMenu } from "../common/Menu.tsx";
import { setArtifactPublic } from "../pages/artifact-visibility.ts";
import { artifactDeleteAsk, publicBadge } from "../pages/artifacts.ts";
import { type BranchPreview, chipLabel, hasPreview, hiddenRecently, liveCount, nextHideIn, onStrip, previewComing, previewMeta, type Published, type PublishedItem, stripItems } from "./published.ts";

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
			onClick={(event) => openMenu(<PublishedList conversationId={id} mode="strip" />, event.currentTarget.getBoundingClientRect(), { focus: event.detail === 0 ? "first" : "none", prefer: "above", trigger: event.currentTarget })}
		>
			{items > 0 ? <Icon path={ARTIFACTS_ICON} size={16} /> : !building && <Icon path={ROCKET_ICON} size={16} />}
			<span>{chipLabel(data)}</span>
			{building && <span className="live-dot building" aria-hidden="true" />}
		</button>
	);
}

type FocusHint = { key?: string; prefer?: "toggle-hide" | "more" | "row" | "first" | "back" };
/**
 * Artifact rows open directly on click and drill into a vertical action menu on `⋯`.
 * `strip` shows recent, visible items. `all` includes hidden items and offers to bring
 * them back while their 24 hours last.
 */
export function PublishedList({ conversationId, mode }: { conversationId: number; mode: "strip" | "all" }) {
	const { data } = useQuery(publishedQuery(conversationId));
	const items = mode === "strip" ? stripItems(data) : (data?.items ?? []);
	const preview = data?.preview;
	const pending = !preview && data?.pending === true;
	const [detailKey, setDetailKey] = useState<string | null>(null);
	const [togglingKeys, setTogglingKeys] = useState<ReadonlySet<string>>(() => new Set());
	const togglingRef = useRef(new Set<string>());
	const listRef = useRef<HTMLDivElement>(null);
	const focusInsideRef = useRef(false);
	const focusHintRef = useRef<FocusHint | null>(null);

	const detailItem = detailKey ? items.find((item) => itemKey(item) === detailKey) : undefined;
	const detailPreview = detailKey === PREVIEW_KEY && preview?.buildUrl ? preview : undefined;
	const activeDetailKey = detailItem ? detailKey : detailPreview ? PREVIEW_KEY : null;
	const itemSignature = items.map((item) => `${itemKey(item)}:${item.publicUrl ? 1 : 0}:${item.dismissedAt ?? 0}`).join("|");

	useLayoutEffect(() => {
		if (detailKey !== null && activeDetailKey === null) {
			setDetailKey(null);
		}
		const list = listRef.current;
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
	}, [activeDetailKey, itemSignature, preview?.url, preview?.state, pending]);

	// Only expose a full-name tooltip after the popover is open and laid out, and only when the label actually overflows.
	useEffect(() => {
		const list = listRef.current;
		if (!list) return;
		for (const el of list.querySelectorAll<HTMLElement>(".published-name[data-full-name]")) {
			const full = el.dataset.fullName ?? "";
			const target = el.closest<HTMLElement>(".published-artifact-main") ?? el;
			if (target.dataset.fixedTitle) continue;
			if (el.scrollWidth > el.clientWidth) target.title = full;
			else target.removeAttribute("title");
		}
	}, [activeDetailKey, itemSignature, preview?.name, pending]);

	const openDetail = (key: string) => {
		focusHintRef.current = { prefer: "back" };
		setDetailKey(key);
	};

	const closeDetail = () => {
		if (activeDetailKey) focusHintRef.current = { key: activeDetailKey, prefer: "more" };
		setDetailKey(null);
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

	// Single live branch preview: text-link sheet.
	if (total === 1 && preview) {
		const name = previewName(preview);
		const dotClass = previewDotClass(preview);
		return (
			<div className="published-list published-single" role="group" aria-label={name} ref={listRef} onFocusCapture={onFocusCapture} onBlurCapture={onBlurCapture}>
				<div className="published-sheet-head">
					<div className="published-sheet-top">
						<span className="published-name" data-full-name={name}>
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
						<span className="published-name" data-full-name="Branch preview">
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

	// Drill-in detail view for an artifact's actions.
	if (detailItem) {
		const key = itemKey(detailItem);
		const badge = publicBadge(detailItem);
		const busy = togglingKeys.has(key);
		const restore = mode === "all" && hiddenRecently(detailItem);
		return (
			<div className="published-list" role="group" aria-label={`More actions for ${detailItem.name}`} ref={listRef} onFocusCapture={onFocusCapture} onBlurCapture={onBlurCapture}>
				<div className="published-drill-head">
					<button type="button" className="published-back-btn" role="menuitem" data-back aria-label="Back" onClick={closeDetail}>
						<Icon path={BACK_ICON} size={14} />
					</button>
					<span className="published-name" data-full-name={detailItem.name}>
						{detailItem.name}
					</span>
				</div>
				<div className="published-drill-list">
					<button
						type="button"
						className="published-menu-row"
						role="menuitemcheckbox"
						aria-checked={Boolean(detailItem.publicUrl)}
						aria-busy={busy || undefined}
						aria-disabled={busy || undefined}
						title={badge.title}
						onClick={() => void togglePublic(detailItem)}
					>
						<Icon path={GLOBE_ICON} size={15} />
						<span>Public link</span>
						<span className="published-mini-switch" aria-hidden="true" />
					</button>
					{(onStrip(detailItem) || restore) && (
						<button
							type="button"
							className="published-menu-row"
							role="menuitem"
							data-toggle-hide={key}
							title={restore ? "Show above the composer again" : "Hide from this chat (it stays in Artifacts)"}
							onClick={() => void (restore ? bringBackItem(detailItem) : hideItem(detailItem))}
						>
							<Icon path={restore ? VIEW_ICON : HIDE_ICON} size={15} />
							<span>{restore ? "Bring back" : "Hide from chat"}</span>
						</button>
					)}
					<div className="published-menu-sep" role="separator" />
					<button type="button" className="published-menu-row published-delete" role="menuitem" aria-label="Delete…" onClick={() => deleteItem(detailItem)}>
						<Icon path={TRASH_ICON} size={15} />
						<span>Delete</span>
					</button>
				</div>
			</div>
		);
	}

	// Drill-in detail view for a branch preview's build link.
	if (detailPreview) {
		const pName = previewName(detailPreview);
		return (
			<div className="published-list" role="group" aria-label={`More actions for ${pName}`} ref={listRef} onFocusCapture={onFocusCapture} onBlurCapture={onBlurCapture}>
				<div className="published-drill-head">
					<button type="button" className="published-back-btn" role="menuitem" data-back aria-label="Back" onClick={closeDetail}>
						<Icon path={BACK_ICON} size={14} />
					</button>
					<span className="published-name" data-full-name={pName}>
						{pName}
					</span>
				</div>
				<div className="published-drill-list">
					<button
						type="button"
						className="published-menu-row"
						role="menuitem"
						aria-label={`Open build for ${pName}`}
						title="Open the build on Cloudflare"
						onClick={() => open(detailPreview.buildUrl!)}
					>
						<Icon path={ROCKET_ICON} size={15} />
						<span>Open build</span>
					</button>
				</div>
			</div>
		);
	}

	return (
		<div className="published-list" role="group" aria-label="Artifacts from this chat" ref={listRef} onFocusCapture={onFocusCapture} onBlurCapture={onBlurCapture}>
			{empty ? (
				<p className="published-empty">Nothing from this chat is online now.</p>
			) : (
				<div className="published-rows">
					{preview ? (
						(() => {
							const pName = previewName(preview);
							return (
								<div className="published-item">
									<div className="published-row" onKeyDown={moveHorizontal}>
										<button type="button" className="published-row-main" role="menuitem" data-row-key={PREVIEW_KEY} onClick={() => open(preview.url)}>
											<span className="published-name" data-full-name={pName}>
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
												className="published-more"
												role="menuitem"
												data-more-key={PREVIEW_KEY}
												aria-label={`More actions for ${pName}`}
												aria-haspopup="menu"
												title="More actions"
												onClick={() => openDetail(PREVIEW_KEY)}
											>
												<Icon path={MORE_ICON} size={14} />
											</button>
										)}
									</div>
								</div>
							);
						})()
					) : (
						pending && (
							<div className="published-row published-row-static">
								<div className="published-row-main">
									<span className="published-name" data-full-name="Branch preview">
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
						const hidden = mode === "all" && hiddenRecently(item);
						const copyLabel = item.publicUrl ? "Copy public link" : "Copy link";
						const openTitle = item.publicUrl && badge.hint ? `Open ${item.name} — ${badge.title}` : undefined;
						const visLabel = item.publicUrl ? "Public" : "Private";
						return (
							<div className="published-item" key={key}>
								<div className="published-row published-artifact" onKeyDown={moveHorizontal}>
									<button
										type="button"
										className="published-row-main published-artifact-main"
										role="menuitem"
										data-row-key={key}
										data-fixed-title={openTitle ? "1" : undefined}
										aria-label={item.publicUrl ? badge.label : `Open ${item.name}`}
										title={openTitle}
										onClick={() => open(shown)}
									>
										<span
											className={`published-dot${item.publicUrl ? " published-dot-public" : ""}`}
											title={`${visLabel} — ${badge.title}`}
											aria-label={visLabel}
											role="img"
										/>
										<span className="published-name" data-full-name={item.name}>
											{item.name}
										</span>
										{hidden && (
											<span className="published-hidden-cue" title="Hidden from chat" aria-label="Hidden from chat" role="img">
												<Icon path={HIDE_ICON} size={14} />
											</span>
										)}
									</button>
									<button type="button" className="published-icon" role="menuitem" aria-label={`${copyLabel} to ${item.name}`} title={copyLabel} onClick={() => void copy(shown)}>
										<Icon path={LINK_ICON} size={16} />
									</button>
									<button
										type="button"
										className="published-more"
										role="menuitem"
										data-more-key={key}
										aria-label={`More actions for ${item.name}`}
										aria-haspopup="menu"
										title="More actions"
										onClick={() => openDetail(key)}
									>
										<Icon path={MORE_ICON} size={14} />
									</button>
								</div>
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
const previewDotClass = (preview: BranchPreview) => (preview.state === "building" ? "published-dot-building" : preview.state === "failed" ? "published-dot-failed" : "published-dot-public");

function escapeAttr(value: string): string {
	return typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(value) : value.replace(/["\\]/g, "\\$&");
}

function resolveFocusTarget(list: HTMLElement, hint: FocusHint | null): HTMLElement | null {
	if (hint?.prefer === "back") {
		const back = list.querySelector<HTMLElement>("[data-back]");
		if (back) return back;
	}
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
