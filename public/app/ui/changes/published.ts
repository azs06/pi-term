/* What a chat put online (GET /published), as PublishedChip.tsx shows it: the rows' words (pure, for the node tests). */
import type { GalleryItem } from "../pages/artifacts.ts";

/** A coding session's branch preview (src/published.ts BranchPreview). */
export type BranchPreview = { url: string; name: string; state: "building" | "ready" | "failed"; buildUrl?: string };
/** `pending`: a session's build runs and its preview has no URL yet. */
export type Published = { items: GalleryItem[]; preview?: BranchPreview; pending?: boolean };

/** Whether the strip should ask again soon: a preview is building, or a build will bring one. */
export function previewComing(data: Published | undefined): boolean {
	return data?.pending === true || data?.preview?.state === "building";
}

/** How many things are online, for the chip. */
export function liveCount(data: Published | undefined): number {
	return (data?.items.length ?? 0) + (data?.preview ? 1 : 0);
}

/** A row's line under its name: what it is, and who can open it. */
export function publishedMeta(item: GalleryItem): string {
	if (item.kind === "file") return item.publicUrl ? "Shared file · public link" : "Shared file · only you";
	const behind = item.publicUrl && typeof item.publicVersion === "number" && item.publicVersion < item.version ? ` (v${item.publicVersion})` : "";
	return `${item.demo ? "Demo" : item.kind === "page" ? "Page" : "App"} · v${item.version} · ${item.publicUrl ? `public${behind}` : "only you"}`;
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
