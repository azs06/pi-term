/* Artifacts: the apps the agent built and the files it shared (src/gallery.ts), counted in the sidebar, all on a page. */
import { useQuery } from "@tanstack/react-query";
import { memo, useEffect, useState } from "react";
import { toast } from "../../lib/toast.ts";
import { useShownAgain, useTab } from "../../store/hooks.ts";
import { api, authHeaders, qk, queryClient, sideListsReady } from "../../store/queries.ts";
import { Icon } from "../common/Icon.tsx";
import { closeMenu, MenuRow, openMenu, useArmed } from "../common/Menu.tsx";

/** One of GET /gallery's items, newest first: an app (a page if it has no script or worker), or a shared file. */
export type GalleryItem =
	| { kind: "app" | "page"; name: string; version: number; url: string; publicUrl: string | null; publicVersion?: number | null; updatedAt: number }
	| { kind: "file"; id: string; name: string; url: string; publicUrl: string | null; contentType: string; size: number; updatedAt: number };
type Kind = "all" | GalleryItem["kind"];

/**
 * The artifacts, which the sidebar counts and the page shows: asked again when a frame says they may have changed
 * (refreshSideLists), when the page shows, and when the page comes back. A failed ask keeps the list last shown.
 */
export const galleryQuery = {
	queryKey: qk.gallery,
	queryFn: async () => (await api<{ items?: GalleryItem[] }>("/gallery")).items ?? [],
	enabled: sideListsReady,
};

const ARTIFACT_KINDS: [Kind, string][] = [
	["all", "All"],
	["app", "Apps"],
	["page", "Pages"],
	["file", "Files"],
];
const ARTIFACT_ICONS: Record<GalleryItem["kind"], string> = {
	app: "M4.5 4.5h4v4h-4zM11.5 4.5h4v4h-4zM4.5 11.5h4v4h-4zM11.5 11.5h4v4h-4z",
	page: "M5.5 3h6l3.5 3.5v9a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 4 15.5v-11A1.5 1.5 0 0 1 5.5 3ZM11 3v4h4M7 10.5h6M7 13h4",
	file: "M7.5 10.5l5-5a2.1 2.1 0 0 1 3 3l-6 6a3.5 3.5 0 0 1-5-5l5.5-5.5",
};
const TRASH_ICON = "M4 6h12M8.5 6V4.5h3V6M5.5 6l.7 10a1 1 0 0 0 1 .9h5.6a1 1 0 0 0 1-.9l.7-10M8.5 9v5M11.5 9v5";
const LINK_ICON = "M8.5 11.5a3 3 0 0 0 4.2 0l2.5-2.5a3 3 0 0 0-4.2-4.2l-.8.8M11.5 8.5a3 3 0 0 0-4.2 0L4.8 11a3 3 0 0 0 4.2 4.2l.8-.8";
const EXTERNAL_ICON = "M8 5H5.5A1.5 1.5 0 0 0 4 6.5v8A1.5 1.5 0 0 0 5.5 16h8a1.5 1.5 0 0 0 1.5-1.5V12M11 4h5v5M16 4l-7 7";
const LOCK_ICON = "M5.5 9h9a1 1 0 0 1 1 1v5.5a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1V10a1 1 0 0 1 1-1ZM7 9V6.5a3 3 0 0 1 6 0V9";
const MORE_ICON = "M5 10h.01M10 10h.01M15 10h.01";

function sinceText(at: number): string {
	const minutes = Math.max(0, Math.round((Date.now() - at) / 60_000));
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes}m ago`;
	if (minutes < 48 * 60) return `${Math.round(minutes / 60)}h ago`;
	return `${Math.round(minutes / 1440)}d ago`;
}

/** "App · v4 · 2h ago", "Shared file · 5d ago". */
function artifactMeta(item: GalleryItem): string {
	const kind = item.kind === "file" ? "Shared file" : item.kind === "page" ? "Page" : "App";
	return [kind, item.kind === "file" ? "" : `v${item.version}`, sinceText(item.updatedAt)].filter(Boolean).join(" · ");
}

/** An app's public link is pinned to the version the user approved: when that is older than the current one, both versions. */
function olderPublicVersion(item: GalleryItem): { published: number; current: number } | undefined {
	if (item.kind === "file" || !item.publicUrl || typeof item.publicVersion !== "number" || item.publicVersion >= item.version) return undefined;
	return { published: item.publicVersion, current: item.version };
}

/** Open a link in a new tab, without handing the page to it (the ⋯ menu's Open rows). */
function openTab(url: string): void {
	window.open(url, "_blank", "noopener,noreferrer");
}

/** #artifacts: the apps the agent built and the files it shared. */
export function ArtifactsPage() {
	const shown = useTab() === "artifacts";
	const { data: artifacts = [] } = useQuery(galleryQuery);
	/** The page's filter: all, app, page, or file. */
	const [artifactKind, setArtifactKind] = useState<Kind>("all");
	// Listed afresh each time the page shows (an ask already going is waited for, not asked again).
	useEffect(() => {
		if (shown) void queryClient.refetchQueries({ queryKey: qk.gallery }, { cancelRefetch: false });
	}, [shown]);
	useShownAgain("artifacts", () => void queryClient.refetchQueries({ queryKey: qk.gallery }, { cancelRefetch: false }));
	const count = (kind: Kind) => (kind === "all" ? artifacts.length : artifacts.filter((item) => item.kind === kind).length);
	const cards = artifacts.filter((item) => artifactKind === "all" || item.kind === artifactKind);
	return (
		<section id="artifacts" className="page-view" aria-label="Artifacts" hidden={!shown}>
			{/* Nothing to filter yet: no "All 0" over an empty page. */}
			<div id="artifacts-filter" className="artifact-filter" role="group" aria-label="Show" hidden={artifacts.length === 0}>
				{shown &&
					ARTIFACT_KINDS.filter(([kind]) => kind === "all" || count(kind) > 0).map(([kind, label]) => (
						<button key={kind} type="button" aria-pressed={artifactKind === kind} onClick={() => setArtifactKind(kind)}>
							{label} <span className="artifact-count">{count(kind)}</span>
						</button>
					))}
			</div>
			<p id="artifacts-empty" className="page-empty" hidden={artifacts.length > 0}>
				Apps the agent builds and files it shares show up here. Ask: make me a page that…
			</p>
			{/* Drawn only while the page shows, as before: the sidebar's count is all a hidden page needs. */}
			<ul id="artifacts-grid" className="artifact-grid">
				{shown && cards.map((item) => <ArtifactCard key={item.kind === "file" ? `file:${item.id}` : `app:${item.name}`} item={item} />)}
			</ul>
		</section>
	);
}

/** #artifacts-count: how many, after Artifacts in the sidebar's views. */
export function ArtifactsCount() {
	const { data: artifacts = [] } = useQuery(galleryQuery);
	return <span id="artifacts-count" className="nav-hint">{artifacts.length ? String(artifacts.length) : ""}</span>;
}

const ArtifactCard = memo(function ArtifactCard({ item }: { item: GalleryItem }) {
	const meta = artifactMeta(item);
	const [deleting, setDeleting] = useState(false);
	const picture = item.kind === "file" && item.contentType.startsWith("image/");
	const loaded = useLoaded(picture ? item.url : undefined);
	const older = olderPublicVersion(item);
	return (
		<li className="artifact-card">
			<a className="artifact-card-link" href={item.url} target="_blank" rel="noopener noreferrer" data-type={item.kind === "file" ? item.contentType : undefined} title={`${item.name}, ${meta}, opens the private version`}>
				<span className="artifact-preview">
					{/* A shared picture shows itself; anything else, or a picture that won't load, keeps its kind's icon. */}
					{loaded ? <img src={item.url} alt="" loading="lazy" decoding="async" /> : <Icon path={ARTIFACT_ICONS[item.kind]} />}
				</span>
				<span className="artifact-text">
					<span className="artifact-name">{item.name}</span>
					<span className="artifact-meta">{meta}</span>
				</span>
			</a>
			{/* A sibling of the card's link (links don't nest): the public version, in its own tab. */}
			{item.publicUrl ? (
				<a
					className="artifact-public"
					href={item.publicUrl}
					target="_blank"
					rel="noopener noreferrer"
					aria-label={`Open the public version of ${item.name}${older ? `, v${older.published}, older than the current v${older.current}` : ""}`}
					title={older ? `The public link shows v${older.published}; the private one is the current v${older.current}` : "Open the public version"}
				>
					<span className="artifact-chip-text">{older ? `Public shows v${older.published} of ${older.current}` : "Public"}</span>
					<Icon path={EXTERNAL_ICON} />
				</a>
			) : (
				<span className="artifact-private">
					<Icon path={LOCK_ICON} />
					Private
				</span>
			)}
			<button
				type="button"
				className="icon-button artifact-more"
				aria-label={`More for ${item.name}`}
				aria-haspopup="menu"
				title="Open, copy link, delete"
				disabled={deleting}
				onClick={(event) => openMenu(<ArtifactMenu item={item} setDeleting={setDeleting} />, event.currentTarget.getBoundingClientRect())}
			>
				<Icon path={MORE_ICON} />
			</button>
		</li>
	);
});

/** Whether the picture at `url` has loaded (none asked: false). It goes in the card only then, in its icon's place. */
function useLoaded(url: string | undefined): boolean {
	const [loaded, setLoaded] = useState(false);
	useEffect(() => {
		setLoaded(false);
		if (!url) return;
		const probe = new Image();
		probe.decoding = "async";
		probe.onload = () => setLoaded(true);
		probe.src = url;
		return () => {
			probe.onload = null;
		};
	}, [url]);
	return loaded;
}

/** A delete already sent, by artifact: a second tap while it runs does nothing. */
const deletingNow = new Set<string>();

/**
 * An artifact's ⋯ menu, at its card's foot: it opens the public version (when there is one) or the private one in a new tab, copies the public link when there is one (else the private one), and
 * deletes it for good. Delete's first tap arms it (it turns red and says so), a second within a few seconds deletes.
 * An app goes with every version and its public link; a file with its public link.
 */
function ArtifactMenu({ item, setDeleting }: { item: GalleryItem; setDeleting: (on: boolean) => void }) {
	const [armed, arm, disarm] = useArmed();
	const key = item.kind === "file" ? `file:${item.id}` : `app:${item.name}`;
	async function remove() {
		if (deletingNow.has(key)) return;
		if (!armed) {
			arm();
			toast("info", `Choose Confirm delete to delete ${item.name}.`);
			return;
		}
		disarm();
		closeMenu();
		deletingNow.add(key);
		setDeleting(true);
		const path = item.kind === "file" ? `/files/${item.id}` : `/apps/${encodeURIComponent(item.name)}`;
		const response = await fetch(path, { method: "DELETE", headers: authHeaders() }).catch(() => undefined);
		deletingNow.delete(key);
		setDeleting(false);
		// Gone already (deleted elsewhere, or by the agent) counts as deleted. By what the delete named (a file's id, an
		// app's name), not by object: the list may have been fetched afresh while the menu was open.
		if (response?.ok || response?.status === 404) {
			const same = (other: GalleryItem) => (item.kind === "file" ? other.kind === "file" && other.id === item.id : other.kind !== "file" && other.name === item.name);
			queryClient.setQueryData<GalleryItem[]>(qk.gallery, (list) => list?.filter((other) => !same(other)));
			toast("info", `Deleted ${item.name}.`);
		} else toast("error", `Could not delete ${item.name}.`);
	}
	return (
		<>
			{item.publicUrl ? (
				<MenuRow
					icon={EXTERNAL_ICON}
					label="Open public version"
					onClick={() => {
						closeMenu();
						openTab(item.publicUrl!);
					}}
				/>
			) : null}
			<MenuRow
				icon={EXTERNAL_ICON}
				label={item.publicUrl ? "Open private version" : "Open"}
				onClick={() => {
					closeMenu();
					openTab(item.url);
				}}
			/>
			<MenuRow
				icon={LINK_ICON}
				label={item.publicUrl ? "Copy public link" : "Copy link"}
				onClick={async () => {
					closeMenu();
					try {
						await navigator.clipboard.writeText(item.publicUrl ?? item.url);
						toast("info", item.publicUrl ? "Public link copied." : "Link copied.");
					} catch {
						toast("error", "Could not copy the link.");
					}
				}}
			/>
			<MenuRow icon={TRASH_ICON} label={armed ? "Confirm delete" : "Delete"} className="danger" data-armed={armed ? "true" : undefined} onClick={() => void remove()} />
		</>
	);
}
