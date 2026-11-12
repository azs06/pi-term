/* What an artifact's card says (ArtifactsPage.tsx): its kind and age, its public badge, and what deleting it loses. */

/** One of GET /gallery's items, newest first: an app (a page if it has no script or worker), or a shared file. */
export type GalleryItem =
	| { kind: "app" | "page"; name: string; version: number; url: string; publicUrl: string | null; publicVersion?: number | null; updatedAt: number }
	| { kind: "file"; id: string; name: string; url: string; publicUrl: string | null; contentType: string; size: number; updatedAt: number };

const KIND_NAMES: Record<GalleryItem["kind"], string> = { app: "App", page: "Page", file: "File" };

export function sinceText(at: number, now = Date.now()): string {
	const minutes = Math.max(0, Math.round((now - at) / 60_000));
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes}m ago`;
	if (minutes < 48 * 60) return `${Math.round(minutes / 60)}h ago`;
	return `${Math.round(minutes / 1440)}d ago`;
}

/** The card's line under its name: what it is and when it last changed ("App · 2h ago"). */
export function artifactMeta(item: GalleryItem, now = Date.now()): string {
	return `${KIND_NAMES[item.kind]} · ${sinceText(item.updatedAt, now)}`;
}

/**
 * The badge on the card's corner, and a hint under its line when the public link is behind: an app's public link stays
 * on the version the user approved, so "Public · v3" with "Latest is v4" (the tooltip and `label`, for a screen reader,
 * say the rest).
 */
export function publicBadge(item: GalleryItem): { text: string; hint?: string; label: string; title: string } {
	if (!item.publicUrl) return { text: "Private", label: `${item.name} is private`, title: "Only you can open it" };
	const behind = item.kind !== "file" && typeof item.publicVersion === "number" && item.publicVersion < item.version ? item.publicVersion : undefined;
	if (behind === undefined || item.kind === "file") return { text: "Public", label: `Open the public version of ${item.name}`, title: "Anyone with the link can open it" };
	return {
		text: `Public · v${behind}`,
		hint: `Latest is v${item.version}`,
		label: `Open the public version of ${item.name}, v${behind}. The latest is v${item.version}, not public yet`,
		title: `The public link shows v${behind}. The latest, v${item.version}, is only yours until you publish it.`,
	};
}

/** The question before deleting it, and what goes with it. */
export function artifactDeleteAsk(item: GalleryItem): { title: string; body: string } {
	const link = item.publicUrl ? " and its public link stops working" : "";
	const body = item.kind === "file" ? `The file is deleted${link}. This can't be undone.` : `Every version is deleted${link}. This can't be undone.`;
	return { title: `Delete ${item.name}?`, body };
}
