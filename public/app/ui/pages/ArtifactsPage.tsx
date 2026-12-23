import { PageSkeleton } from "./PageSkeleton.tsx";
import { EmptyIllustration } from "./EmptyIllustration.tsx";
import { mainLabel } from "../../state.js";
import { useQuery } from "@tanstack/react-query";
import { memo, type ReactNode, useEffect, useState } from "react";
import { useStore } from "zustand";
import { delimiterFor, parseCsv } from "../../lib/csv.ts";
import { toast } from "../../lib/toast.ts";
import { useShownAgain, useTab } from "../../store/hooks.ts";
import { authHeaders, qk, queryClient } from "../../store/queries.ts";
import { Icon } from "../common/Icon.tsx";
import { galleryQuery } from "./gallery.ts";
import { DOWNLOAD_ICON, EXTERNAL_ICON, FILE_ICON, GLOBE_ICON, LINK_ICON, LOCK_ICON, MORE_ICON, PAPERCLIP_ICON, PLUS_ICON, PROJECT_ICON_PATHS, SEARCH_ICON, TRASH_ICON } from "../common/icons.ts";
import { askToConfirm } from "../common/confirm.ts";
import { closeMenu, MenuRow, openMenu } from "../common/Menu.tsx";
import { PageHead } from "./PageHead.tsx";
import { artifactDeleteAsk, artifactMeta, extension, galleryCount, type GalleryItem, markdownExcerpt, PREVIEW_BYTES, type PreviewKind, previewKind, publicBadge, textExcerpt, wholeLines } from "./artifacts.ts";
import { downloadAppPdf, pdfStore } from "./artifact-pdf.ts";
import { setArtifactPublic } from "./artifact-visibility.ts";
import { askMain } from "./ask.ts";

export type { GalleryItem };
type Kind = "all" | GalleryItem["kind"];

const ARTIFACT_KINDS: [Kind, string][] = [
	["all", "All"],
	["app", "Apps"],
	["page", "Pages"],
	["file", "Files"],
];

const STARTERS: readonly { label: string; prompt: string; icon: string }[] = [
	{ label: "Interactive dashboard", prompt: "Build an interactive dashboard page for ", icon: PROJECT_ICON_PATHS.chart },
	{ label: "Mini web tool", prompt: "Build a small web app that ", icon: PROJECT_ICON_PATHS.code },
	{ label: "Shareable report", prompt: "Create a clean shareable report page summarizing ", icon: FILE_ICON },
];

function openTab(url: string): void {
	window.open(url, "_blank", "noopener,noreferrer");
}

export function ArtifactsPage() {
	const shown = useTab() === "artifacts";
	const { data, isFetching, error } = useQuery(galleryQuery);
	const artifacts = data ?? [];
	const [artifactKind, setArtifactKind] = useState<Kind>("all");
	const [search, setSearch] = useState("");
	const [publicOnly, setPublicOnly] = useState(false);
	// Listed afresh each time the page shows (an ask already going is waited for, not asked again).
	useEffect(() => {
		if (shown) void queryClient.refetchQueries({ queryKey: qk.gallery }, { cancelRefetch: false });
	}, [shown]);
	useShownAgain("artifacts", () => void queryClient.refetchQueries({ queryKey: qk.gallery }, { cancelRefetch: false }));
	const hasPublic = artifacts.some((item) => Boolean(item.publicUrl));
	const activePublicOnly = publicOnly && hasPublic;
	const wanted = search.trim().toLowerCase();
	const byVisibility = activePublicOnly ? artifacts.filter((item) => Boolean(item.publicUrl)) : artifacts;
	const bySearch = wanted ? byVisibility.filter((item) => item.name.toLowerCase().includes(wanted)) : byVisibility;
	const count = (kind: Kind) => (kind === "all" ? bySearch.length : bySearch.filter((item) => item.kind === kind).length);
	const cards = bySearch.filter((item) => artifactKind === "all" || item.kind === artifactKind);
	return (
		<section id="artifacts" className="page-view" aria-label="Artifacts" hidden={!shown}>
			<PageHead shown={shown} summary={artifacts.length ? galleryCount(artifacts) : undefined}>
				{artifacts.length > 0 && (
					<button type="button" className="primary" onClick={() => askMain("Make me a page that ")}>
						<Icon path={PLUS_ICON} size={15} />
						New page
					</button>
				)}
			</PageHead>
			{artifacts.length > 0 && (
				<div className="artifact-toolbar">
					<div className="artifact-search">
						<Icon path={SEARCH_ICON} className="icon artifact-search-icon" />
						<label className="visually-hidden" htmlFor="artifacts-search">
							Search artifacts
						</label>
						<input
							id="artifacts-search"
							className="sheet-filter"
							type="search"
							placeholder="Search artifacts…"
							value={search}
							onChange={(event) => setSearch(event.target.value)}
						/>
					</div>
					<div id="artifacts-filter" className="artifact-filter" role="group" aria-label="Show">
						{shown &&
							ARTIFACT_KINDS.filter(([kind]) => kind === "all" || artifacts.some((item) => item.kind === kind)).map(([kind, label]) => (
								<button key={kind} type="button" aria-pressed={artifactKind === kind} onClick={() => setArtifactKind(kind)}>
									{label} <span className="artifact-count">{count(kind)}</span>
								</button>
							))}
					</div>
					{hasPublic && (
						<button type="button" className="artifact-vis-btn" aria-pressed={activePublicOnly} onClick={() => setPublicOnly((was) => !was)}>
							<Icon path={GLOBE_ICON} size={14} />
							<span>Public only</span>
						</button>
					)}
				</div>
			)}
			{!data && isFetching && <PageSkeleton layout="artifacts" label="Loading artifacts" />}
			{!data && error && <p className="sheet-note" role="alert">Could not load artifacts.</p>}
			<div id="artifacts-empty" className="empty-panel" hidden={!data || artifacts.length > 0}>
				<EmptyIllustration kind="artifacts" />
				<h2 className="empty-panel-title">No artifacts yet</h2>
				<p className="empty-panel-copy">Pages, small apps, and shared files from {mainLabel()} appear here with links to open or share.</p>
				<button type="button" className="primary artifact-empty-cta" onClick={() => askMain("Make me a page that ")}>
					<Icon path={PLUS_ICON} size={15} />
					New page
				</button>
				<div className="artifact-starters" role="group" aria-label="Starter ideas">
					{STARTERS.map((starter) => (
						<button key={starter.label} type="button" className="artifact-starter" onClick={() => askMain(starter.prompt)}>
							<Icon path={starter.icon} size={14} />
							<span>{starter.label}</span>
						</button>
					))}
				</div>
			</div>
			{artifacts.length > 0 && cards.length === 0 ? (
				<div className="empty-panel is-filtered">
					<h2 className="empty-panel-title">No matching artifacts</h2>
					<p className="empty-panel-copy">Try a different search term or clear your active filters.</p>
					<button
						type="button"
						className="ghost"
						onClick={() => {
							setSearch("");
							setArtifactKind("all");
							setPublicOnly(false);
						}}
					>
						Reset filters
					</button>
				</div>
			) : (
				/* The sidebar's count is all a hidden page needs */
				<ul id="artifacts-grid" className="artifact-grid">
					{shown && cards.map((item) => <ArtifactCard key={item.kind === "file" ? `file:${item.id}` : `app:${item.name}`} item={item} />)}
				</ul>
			)}
		</section>
	);
}

const ArtifactCard = memo(function ArtifactCard({ item }: { item: GalleryItem }) {
	const meta = artifactMeta(item);
	const [deleting, setDeleting] = useState(false);
	const badge = publicBadge(item);
	const makingPdf = useStore(pdfStore, (s) => item.kind !== "file" && s.making.includes(item.name));
	return (
		<li className="artifact-card">
			<a className="artifact-card-link" href={item.url} target="_blank" rel="noopener noreferrer" data-type={item.kind === "file" ? item.contentType : undefined} title={`${item.name}, ${meta}, opens the private version`}>
				<Preview item={item} />
				<span className="artifact-text">
					<span className="artifact-name">{item.name}</span>
					<span className="artifact-meta">{meta}</span>
					{(makingPdf || badge.hint) && <span className="artifact-hint">{makingPdf ? "Making PDF…" : badge.hint}</span>}
				</span>
			</a>
			{/* A sibling of the card's link (links don't nest): the public version, in its own tab. */}
			{item.publicUrl ? (
				<a className="artifact-public" href={item.publicUrl} target="_blank" rel="noopener noreferrer" aria-label={badge.label} title={badge.title}>
					<span className="artifact-live-dot" aria-hidden="true" />
					<span className="artifact-chip-text">{badge.text}</span>
					<Icon path={EXTERNAL_ICON} />
				</a>
			) : (
				<span className="artifact-private" title={badge.title}>
					<Icon path={LOCK_ICON} />
					{badge.text}
				</span>
			)}
			<div className="artifact-card-actions">
				<button
					type="button"
					className="icon-button artifact-copy"
					aria-label={item.publicUrl ? `Copy public link for ${item.name}` : `Copy link for ${item.name}`}
					title={item.publicUrl ? "Copy public link" : "Copy link"}
					onClick={async () => {
						try {
							await navigator.clipboard.writeText(item.publicUrl ?? item.url);
							toast("success", item.publicUrl ? "Public link copied." : "Link copied.");
						} catch {
							toast("error", "Could not copy the link.");
						}
					}}
				>
					<Icon path={LINK_ICON} size={15} />
				</button>
				<button
					type="button"
					className="icon-button artifact-more"
					aria-label={`More for ${item.name}`}
					aria-haspopup="menu"
					title={item.kind !== "file" && item.pdf ? "Open, copy link, download PDF, make public or private, delete" : "Open, copy link, make public or private, delete"}
					disabled={deleting}
					onClick={(event) => openMenu(<ArtifactMenu item={item} setDeleting={setDeleting} />, event.currentTarget.getBoundingClientRect())}
				>
					<Icon path={MORE_ICON} />
				</button>
			</div>
		</li>
	);
});

/**
 * A file's first PREVIEW_BYTES: by a Range request when it is larger (the file route answers one with a 206), else the
 * whole small file, never a range past its end.
 */
async function readStart(url: string, size: number): Promise<string> {
	const response = await fetch(url, { headers: authHeaders(size > PREVIEW_BYTES ? { range: `bytes=0-${PREVIEW_BYTES - 1}` } : {}) });
	if (!response.ok) throw new Error(`${response.status}`);
	return (await response.text()).slice(0, PREVIEW_BYTES);
}

/** An app's or page's name as a title on its tile: "kyoto-itinerary" as "Kyoto itinerary". */
function titleOf(name: string): string {
	const words = name.replace(/[-_]+/g, " ").trim();
	return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * A card's preview (artifacts.ts previewKind): a picture, the first lines of a small text file, the corner of a CSV's
 * table, or a tile drawn for its kind. All drawn as text (never the file's HTML), and decorative: the card's name says
 * what it is.
 */
function Preview({ item }: { item: GalleryItem }) {
	const kind = previewKind(item);
	const textual = item.kind === "file" && (kind === "markdown" || kind === "table" || kind === "text");
	const { data: start } = useQuery({
		queryKey: ["artifact-preview", item.kind === "file" ? item.id : item.name, item.updatedAt],
		queryFn: () => readStart(item.url, item.kind === "file" ? item.size : 0),
		enabled: textual,
		staleTime: Number.POSITIVE_INFINITY,
		gcTime: 30 * 60_000,
		retry: false,
	});
	const loaded = useLoaded(kind === "image" ? item.url : undefined);
	// Until a picture or text loads (or if it won't), a file shows its tile: the space never jumps.
	let shown: PreviewKind = kind;
	let body: ReactNode;
	if (kind === "image" && loaded) body = <img src={item.url} alt="" loading="lazy" decoding="async" />;
	else if (textual && start !== undefined) body = <TextPreview kind={kind} name={item.name} text={wholeLines(start, item.size > PREVIEW_BYTES)} />;
	else if (kind === "app" || kind === "page") body = <SiteTile kind={kind} name={item.name} />;
	else if (kind === "pdf") body = <PdfTile />;
	else {
		shown = "file";
		body = <FileTile name={item.name} />;
	}
	return (
		<span className="artifact-preview" data-preview={shown} aria-hidden="true">
			{body}
		</span>
	);
}

function TextPreview({ kind, name, text }: { kind: PreviewKind; name: string; text: string }) {
	if (kind === "markdown")
		return (
			<span className="preview-md">
				{markdownExcerpt(text).map((line, i) => (
					<span key={i} className={line.heading ? "preview-h" : undefined}>
						{line.text}
					</span>
				))}
			</span>
		);
	if (kind === "table") {
		const { rows } = parseCsv(text, { delimiter: delimiterFor(name), limit: 7 });
		// Three columns at most: enough to read as a table on a phone's half-width card.
		const columns = Math.min(3, Math.max(1, ...rows.map((row) => row.length)));
		return (
			<span className="preview-table" style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, auto))` }}>
				{rows.flatMap((row, r) =>
					Array.from({ length: columns }, (_, c) => (
						<span key={`${r}:${c}`} className={r === 0 ? "preview-th" : undefined}>
							{row[c] ?? ""}
						</span>
					)),
				)}
			</span>
		);
	}
	return (
		<span className="preview-code">
			{textExcerpt(text).map((line, i) => (
				<span key={i}>{line || " "}</span>
			))}
		</span>
	);
}

function SiteTile({ kind, name }: { kind: "app" | "page"; name: string }) {
	return (
		<span className="tile-window" data-kind={kind}>
			<span className="tile-bar">
				<i></i>
				<i></i>
				<i></i>
			</span>
			<span className="tile-content">
				<span className="tile-title">{titleOf(name)}</span>
				{kind === "page" ? (
					<>
						<span className="tile-line"></span>
						<span className="tile-line"></span>
						<span className="tile-line short"></span>
						<span className="tile-picture"></span>
					</>
				) : (
					<>
						<span className="tile-field"></span>
						<span className="tile-field"></span>
						<span className="tile-buttons">
							<span className="tile-button"></span>
							<span className="tile-button quiet"></span>
						</span>
					</>
				)}
			</span>
		</span>
	);
}

function PdfTile() {
	return (
		<span className="tile-sheet">
			<span className="tile-line"></span>
			<span className="tile-line"></span>
			<span className="tile-line short"></span>
			<span className="tile-kind">PDF</span>
		</span>
	);
}

function FileTile({ name }: { name: string }) {
	const ext = extension(name);
	return (
		<span className="tile-file">
			<Icon path={PAPERCLIP_ICON} />
			{ext && <span className="tile-ext">.{ext}</span>}
		</span>
	);
}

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

function ArtifactMenu({ item, setDeleting }: { item: GalleryItem; setDeleting: (on: boolean) => void }) {
	async function remove() {
		setDeleting(true);
		const path = item.kind === "file" ? `/files/${item.id}` : `/apps/${encodeURIComponent(item.name)}`;
		const response = await fetch(path, { method: "DELETE", headers: authHeaders() }).catch(() => undefined);
		setDeleting(false);
		// Gone already (deleted elsewhere, or by the agent) counts as deleted. By what the delete named (a file's id, an
		// app's name), not by object: the list may have been fetched afresh while the dialog was open.
		if (!response?.ok && response?.status !== 404) throw new Error(`Could not delete ${item.name}${response ? ` (${response.status})` : ": the server didn't answer"}.`);
		const same = (other: GalleryItem) => (item.kind === "file" ? other.kind === "file" && other.id === item.id : other.kind !== "file" && other.name === item.name);
		queryClient.setQueryData<GalleryItem[]>(qk.gallery, (list) => list?.filter((other) => !same(other)));
		// The chat that published it no longer lists it.
		void queryClient.invalidateQueries({ queryKey: ["published"] });
		toast("info", `Deleted ${item.name}.`);
	}
	return (
		<>
			{item.publicUrl ? (
				<MenuRow
					icon={GLOBE_ICON}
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
						toast("success", item.publicUrl ? "Public link copied." : "Link copied.");
					} catch {
						toast("error", "Could not copy the link.");
					}
				}}
			/>
			{item.kind !== "file" && item.pdf && <PdfRow name={item.name} />}
			<MenuRow
				icon={item.publicUrl ? LOCK_ICON : GLOBE_ICON}
				label={item.publicUrl ? "Make private" : "Make public"}
				onClick={() => {
					closeMenu();
					void setArtifactPublic(item, !item.publicUrl);
				}}
			/>
			<MenuRow
				icon={TRASH_ICON}
				label="Delete…"
				className="danger"
				onClick={() => {
					closeMenu();
					askToConfirm({ ...artifactDeleteAsk(item), action: "Delete", run: remove });
				}}
			/>
		</>
	);
}

/** An app or page as a PDF of its current version (artifact-pdf.ts), only where the agent offers one (src/apps/store.ts offersPdf); the card says while it is being made. */
function PdfRow({ name }: { name: string }) {
	const making = useStore(pdfStore, (s) => s.making.includes(name));
	return (
		<MenuRow
			icon={DOWNLOAD_ICON}
			label={making ? "Making PDF…" : "Download PDF"}
			disabled={making}
			onClick={() => {
				closeMenu();
				void downloadAppPdf(name);
			}}
		/>
	);
}
