/* What a chat put online (GET /published), as PublishedChip.tsx shows it: the rows' words (pure, for the node tests). */
import type { GalleryItem } from "../pages/artifacts.ts";

/** A coding session's branch preview (src/published.ts BranchPreview). */
export type BranchPreview = { url: string; name: string; state: "building" | "ready" | "failed"; buildUrl?: string };
/** An artifact a chat put online: when this chat published it, and when the user hid it from the chat's strip (if they did). */
export type PublishedItem = GalleryItem & { publishedAt: number; dismissedAt?: number };
/** `pending`: a session's build runs and its preview has no URL yet. */
export type Published = { items: PublishedItem[]; preview?: BranchPreview; pending?: boolean };

/** How long a newly published artifact stays above the composer (src/published.ts AUTO_HIDE_MS): it stays in Artifacts after. */
export const AUTO_HIDE_MS = 24 * 60 * 60 * 1000;

/** Whether the strip should ask again soon: a preview is building, or a build will bring one. */
export function previewComing(data: Published | undefined): boolean {
	return data?.pending === true || data?.preview?.state === "building";
}

/** Whether the item still shows above the composer: published in the last 24 hours and not hidden by the user. */
export function onStrip(item: PublishedItem, now = Date.now()): boolean {
	return item.dismissedAt === undefined && now - item.publishedAt < AUTO_HIDE_MS;
}

/** Hidden by the user, while it would otherwise still show: the chat menu's list offers it back. */
export function hiddenRecently(item: PublishedItem, now = Date.now()): boolean {
	return item.dismissedAt !== undefined && now - item.publishedAt < AUTO_HIDE_MS;
}

/** The items the strip shows now. */
export function stripItems(data: Published | undefined, now = Date.now()): PublishedItem[] {
	return (data?.items ?? []).filter((item) => onStrip(item, now));
}

/** Whether there's a branch preview to show (one with a URL, or a build that will bring one). */
export function hasPreview(data: Published | undefined): boolean {
	return data?.preview !== undefined || data?.pending === true;
}

/** How many things the strip shows: its fresh artifacts, and a branch preview (pending counts). */
export function liveCount(data: Published | undefined, now = Date.now()): number {
	return stripItems(data, now).length + (hasPreview(data) ? 1 : 0);
}

/** When the next strip item auto-hides (ms from now), so the chip can drop it on time; none: undefined. */
export function nextHideIn(data: Published | undefined, now = Date.now()): number | undefined {
	const left = stripItems(data, now).map((item) => item.publishedAt + AUTO_HIDE_MS - now);
	return left.length ? Math.max(0, Math.min(...left)) : undefined;
}

/** The chip's words: "2 artifacts", "Preview building…", "1 artifact · Preview". */
export function chipLabel(data: Published | undefined, now = Date.now()): string {
	const count = stripItems(data, now).length;
	const parts: string[] = [];
	if (count > 0) parts.push(`${count} ${count === 1 ? "artifact" : "artifacts"}`);
	if (hasPreview(data)) parts.push(previewComing(data) && count === 0 ? "Preview building…" : "Preview");
	return parts.join(" · ");
}

/** A row's line under its name: what it is (and an app's version). Who can open it is the row's badge. */
export function publishedMeta(item: GalleryItem): string {
	if (item.kind === "file") return "Shared file";
	return `${item.demo ? "Demo" : item.kind === "page" ? "Page" : "App"} · v${item.version}`;
}

/** The preview's line: Cloudflare's, its build's state, and that anyone with the link can open it (PiTerm can't stop it). */
export function previewMeta(preview: BranchPreview): string {
	const state = preview.state === "building" ? "building" : preview.state === "failed" ? "last build failed" : "ready";
	return `Cloudflare preview · ${state} · public, managed on Cloudflare`;
}

/** A link's host and path, shortened, as the row shows it. */
export function shortUrl(url: string): string {
	try {
		const parsed = new URL(url);
		const path = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/$/, "");
		const text = `${parsed.host}${path}`;
		return text.length > 48 ? `${text.slice(0, 47)}…` : text;
	} catch {
		return url;
	}
}
