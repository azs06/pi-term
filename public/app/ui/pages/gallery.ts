import { api, qk, sideListsReady } from "../../store/queries.ts";
import type { GalleryItem } from "./artifacts.ts";

/**
 * The artifacts, which the sidebar counts and the page shows: asked again when a frame says they may have changed
 * (refreshSideLists), when the page shows, and when the page comes back. A failed ask keeps the list last shown.
 */
export const galleryQuery = {
	queryKey: qk.gallery,
	queryFn: async () => (await api<{ items?: GalleryItem[] }>("/gallery")).items ?? [],
	enabled: sideListsReady,
};
