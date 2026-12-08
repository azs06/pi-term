/* Add project: a sheet, From GitHub (the repos the App can reach) or New folder (a name). */
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ago } from "../../state.js";
import { MEDIA, mediaQuery } from "../../lib/media.ts";
import { patch } from "../../store/app.ts";
import { useApp } from "../../store/hooks.ts";
import { api, qk, queryClient } from "../../store/queries.ts";
import { Dialog } from "../common/Dialog.tsx";
import { Icon } from "../common/Icon.tsx";
import { BACK_ICON, CHEVRON_RIGHT_ICON, CLOSE_ICON, type ProjectColor, SEARCH_ICON } from "../common/icons.ts";
import { goToProject, plural, refreshGit } from "./data.ts";
import { ProjectAppearanceFields } from "./ProjectIconPicker.tsx";
import { type Project, projectsQuery, type SheetRepo, type SheetRepos } from "../../store/projects.ts";

type Pane = "pick" | "github" | "folder";

const closeSheet = () => patch("ui", { projectSheet: false });

/** The repos the App can reach, listed once per opening of the sheet: { repos, truncated } or { error }. */
const reposQuery = {
	queryKey: qk.githubRepos,
	queryFn: (): Promise<SheetRepos> => api<SheetRepos>("/projects/github-repos").catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) })),
	staleTime: Number.POSITIVE_INFINITY,
	gcTime: 0,
};

/** Created: the sheet closes, the bar is listed afresh (so the page finds it), and its page opens. */
async function created(project: Project | undefined): Promise<void> {
	closeSheet();
	await refreshGit();
	if (project?.id) goToProject(project.id);
}

/** #project-sheet: Add project, from GitHub or a new folder. */
export function ProjectSheet() {
	const open = useApp((s) => s.ui.projectSheet);
	const { data: projects } = useQuery(projectsQuery);
	const [pane, setPane] = useState<Pane>("pick");
	const [filter, setFilter] = useState("");
	/** The repos are asked for (From GitHub was picked in this opening). */
	const [asked, setAsked] = useState(false);
	/** An Add's failure, said in the note until the list is drawn again. */
	const [said, setSaid] = useState<string | undefined>(undefined);
	const [error, setError] = useState<string | undefined>(undefined);
	const [creating, setCreating] = useState(false);
	const [folderIcon, setFolderIcon] = useState("");
	const [folderColor, setFolderColor] = useState<ProjectColor>("");
	const form = useRef<HTMLFormElement>(null);
	const filterField = useRef<HTMLInputElement>(null);
	const { data: repos } = useQuery({ ...reposQuery, enabled: open && asked });

	// Each opening starts on the pick, with nothing typed and the repos to be asked for again (an answer for an
	// earlier opening, still on its way, is dropped with them). Set back as it closes, so it opens already so.
	useLayoutEffect(() => {
		if (open) return void queryClient.removeQueries({ queryKey: qk.githubRepos });
		setPane("pick");
		setFilter("");
		setAsked(false);
		setSaid(undefined);
		setError(undefined);
		setFolderIcon("");
		setFolderColor("");
		form.current?.reset();
	}, [open]);

	const show = (next: Pane) => flushSync(() => setPane(next));
	const title = pane === "github" ? "From GitHub" : pane === "folder" ? "New folder" : "New project";

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const name = (event.currentTarget.elements.namedItem("name") as HTMLInputElement).value.trim();
		setError(undefined);
		if (!name) return setError("Give the folder a name.");
		setCreating(true);
		try {
			const { project } = await api<{ project?: Project }>("/projects", {
				method: "POST",
				body: JSON.stringify({
					kind: "folder",
					name,
					open: true,
					...(folderIcon && { icon: folderIcon }),
					...(folderColor && { color: folderColor }),
				}),
			});
			await created(project);
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : String(failure));
		} finally {
			setCreating(false);
		}
	};

	return (
		<Dialog open={open} onClose={closeSheet} closeOnBackdrop id="project-sheet" className="sheet modal project-sheet" aria-labelledby="project-sheet-title">
			<header className="panel-head">
				<button type="button" id="project-sheet-back" className="icon-button" aria-label="Back" title="Back" hidden={pane === "pick"} onClick={() => setPane("pick")}>
					<Icon path={BACK_ICON} size={20} />
				</button>
				<h2 id="project-sheet-title">{title}</h2>
				<button type="button" id="project-sheet-close" className="icon-button" aria-label="Close" title="Close" onClick={closeSheet}>
					<Icon path={CLOSE_ICON} size={20} />
				</button>
			</header>
			<div id="project-sheet-pick" className="settings-card" hidden={pane !== "pick"}>
				<button
					type="button"
					id="project-pick-github"
					className="setting setting-link"
					hidden={!projects?.github}
					onClick={() => {
						show("github");
						setAsked(true);
						// Straight to typing on a computer; a phone's keyboard would cover the list before it's seen.
						if (mediaQuery(MEDIA.twoPanes).matches) filterField.current?.focus();
					}}
				>
					<span className="setting-text"><span>From GitHub</span><small>A repo the PiTerm App can reach</small></span>
					<Icon path={CHEVRON_RIGHT_ICON} size={16} />
				</button>
				<button
					type="button"
					id="project-pick-folder"
					className="setting setting-link"
					hidden={!projects?.folders}
					onClick={() => {
						show("folder");
						(form.current?.elements.namedItem("name") as HTMLInputElement | null)?.focus();
					}}
				>
					<span className="setting-text"><span>New folder</span><small>Documents, PDFs, images: kept in your storage</small></span>
					<Icon path={CHEVRON_RIGHT_ICON} size={16} />
				</button>
			</div>
			<div id="project-sheet-github" className="project-sheet-github" hidden={pane !== "github"}>
				<div className="repo-search">
					<Icon path={SEARCH_ICON} size={18} />
					<label className="visually-hidden" htmlFor="project-repo-filter">Search repos</label>
					<input
						id="project-repo-filter"
						className="sheet-filter"
						type="search"
						placeholder="Search your repos"
						autoComplete="off"
						ref={filterField}
						value={filter}
						onChange={(event) => {
							setFilter(event.currentTarget.value);
							setSaid(undefined);
						}}
					/>
				</div>
				<RepoList answer={asked ? repos : undefined} asked={asked} filter={filter} said={said} onFailed={setSaid} />
			</div>
			<form id="project-folder-form" className="connector-form settings-card" noValidate hidden={pane !== "folder"} ref={form} onSubmit={(event) => void submit(event)}>
				<label>
					Name<input name="name" required maxLength={60} placeholder="Taxes 2026" autoComplete="off" />
				</label>
				<ProjectAppearanceFields
					icon={folderIcon}
					color={folderColor}
					onChange={({ icon, color }) => {
						setFolderIcon(icon);
						setFolderColor(color);
					}}
				/>
				<p id="project-folder-error" className="connector-error" role="alert" hidden={error === undefined}>
					{error}
				</p>
				<button type="submit" className="primary" disabled={creating}>
					Create and open
				</button>
			</form>
		</Dialog>
	);
}

function RepoList({ answer, asked, filter, said, onFailed }: { answer: SheetRepos | undefined; asked: boolean; filter: string; said?: string; onFailed: (text: string) => void }) {
	let text = asked ? "Loading…" : "";
	let rows: SheetRepo[] | undefined;
	const query = filter.trim().toLowerCase();
	if (answer?.error !== undefined) text = answer.error;
	else if (answer) {
		const repos = answer.repos ?? [];
		rows = query ? repos.filter((r) => r.repo.toLowerCase().includes(query) || (r.description ?? "").toLowerCase().includes(query)) : repos;
		// While searching, how many of them match ("2 of 19 repos").
		const count = query ? `${rows.length} of ${plural(repos.length, "repo")}` : plural(repos.length, "repo");
		text = `${count} the App can reach${answer.truncated ? ", more not shown" : ""}`;
	}
	return (
		<>
			<p id="project-repo-note" className="sheet-note">
				{said ?? text}
			</p>
			<ul id="project-repo-list" className="settings-card page-list project-repos">
				{rows && (rows.length ? rows.map((r) => <RepoRow key={r.repo} r={r} onFailed={onFailed} />) : <li className="today-empty">{query ? "No repo matches." : "The PiTerm App isn't on any repo yet."}</li>)}
			</ul>
		</>
	);
}

function RepoRow({ r, onFailed }: { r: SheetRepo; onFailed: (text: string) => void }) {
	const [adding, setAdding] = useState(false);
	// The owner muted before the repo's name, as GitHub lists them.
	const slash = r.repo.indexOf("/");
	const about = [r.description, r.pushedAt && `pushed ${ago(Date.parse(r.pushedAt))}`].filter(Boolean).join(" · ");
	const badges = [r.private && "Private", r.archived && "Archived"].filter((word): word is string => Boolean(word));
	return (
		<li className="">
			<span className="setting-text">
				<span className="repo-name">
					<span className="repo-owner">{r.repo.slice(0, slash + 1)}</span>
					{r.repo.slice(slash + 1)}
				</span>
				{(badges.length > 0 || about) && (
					<small className="repo-meta">
						{badges.map((word) => (
							<span key={word} className="tag tag-quiet repo-badge">
								{word}
							</span>
						))}
						{about && <span className="">{about}</span>}
					</small>
				)}
			</span>
			<button
				type="button"
				className={r.added ? "repo-add repo-added" : "repo-add"}
				disabled={r.added || adding}
				// "Added" is the repo's state in words, not a button that is off.
				data-static={r.added ? "" : undefined}
				aria-label={r.added ? `${r.repo} is added` : `Add ${r.repo}`}
				onClick={async () => {
					setAdding(true);
					try {
						const { project } = await api<{ project?: Project }>("/projects", { method: "POST", body: JSON.stringify({ kind: "github", repo: r.repo, open: true }) });
						await created(project);
					} catch (error) {
						onFailed(error instanceof Error ? error.message : String(error));
						setAdding(false);
					}
				}}
			>
				{r.added ? "Added" : adding ? "Adding…" : "Add"}
			</button>
		</li>
	);
}
