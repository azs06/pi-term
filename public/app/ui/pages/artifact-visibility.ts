/* Who can open an artifact: make it public or private (the chat's strip, PublishedChip, and the Artifacts page's ⋯ menu). */
import { appRequest, shareRequest } from "../../lib/sanitize.ts";
import { toast } from "../../lib/toast.ts";
import { authHeaders, refreshPublished } from "../../store/queries.ts";
import type { GalleryItem } from "./artifacts.ts";

/**
 * Make an artifact public (`share`: an app's public link moves to its latest version) or private again (`unshare`), then
 * ask the strips and the Artifacts page again. Says what happened in a toast; false when it didn't.
 */
export async function setArtifactPublic(item: GalleryItem, makePublic: boolean): Promise<boolean> {
	const action = makePublic ? "share" : "unshare";
	const request = item.kind === "file" ? shareRequest(item.id, action) : appRequest(item.name, action);
	if (request === undefined) return false;
	const response = await fetch(request.url, { method: request.method, headers: authHeaders() }).catch(() => undefined);
	if (!response?.ok) {
		toast("error", `Couldn't change who can open ${item.name}.`);
		return false;
	}
	toast("info", makePublic ? `${item.name} is public: anyone with the link can open it.` : `${item.name} is private again.`);
	refreshPublished();
	return true;
}
