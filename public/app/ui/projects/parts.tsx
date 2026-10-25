/* What the sidebar's Projects and a project's page both draw: a repo's state, its branch and changes, the agent's PRs, and the cards' pieces. */
import { type ComponentPropsWithoutRef, type ReactNode, useState } from "react";
import { ago, projectRows } from "../../state.js";
import { goTo } from "../../store/route.ts";
import { closeDrawer } from "../../store/persist.ts";
import { Icon } from "../common/Icon.tsx";
import { failed, refreshGit } from "./data.ts";
import { ChangedTree } from "./trees.tsx";
import type { Git, GithubRepo, Project, PullRequest, Repo } from "../../store/projects.ts";

export const FOLDER_ICON = "M3 6a1.5 1.5 0 0 1 1.5-1.5h3.2l1.6 1.8h6.2A1.5 1.5 0 0 1 17 7.8v6.7a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 14.5Z";
/** A repo: GitHub's book with its bookmark. */
export const REPO_ICON = "M5 3.5h10v13H5A1.5 1.5 0 0 1 3.5 15V5A1.5 1.5 0 0 1 5 3.5ZM3.5 15A1.5 1.5 0 0 1 5 13.5h10M7 3.5v6l1.5-1 1.5 1v-6";
export const FILE_ICON = "M5.5 3h6l3.5 3.5v9a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 4 15.5v-11A1.5 1.5 0 0 1 5.5 3ZM11 3v4h4";
export const DOWNLOAD_ICON = "M10 3.5V13M6 9l4 4 4-4M4 16.5h12";
export const UPLOAD_ICON = "M10 13V3.5M6 7.5l4-4 4 4M4 16.5h12";
export const NEXT_ICON = "M8 5l5 5-5 5";
export const TRASH_ICON = "M4 6h12M8.5 6V4.5h3V6M5.5 6l.7 10a1 1 0 0 0 1 .9h5.6a1 1 0 0 0 1-.9l.7-10M8.5 9v5M11.5 9v5";
export const MORE_ICON = "M5 10h.01M10 10h.01M15 10h.01";

/** A sidebar row of Projects (state.js projectRows): an added project with what it took in, or a clone, or a repo with PRs. */
export type ProjectRowOf = { key: string; project?: Project; repo?: Repo; ghProject?: GithubRepo };

/** state.js projectRows over the region's types: the added projects first, then the repos no project has. */
export function rowsOf(added: readonly Project[], git: Git | undefined): ProjectRowOf[] {
	return projectRows(added, git?.repos ?? [], git?.github ?? []) as ProjectRowOf[];
}

/** The diff page of one changed file (#diff?repo=…&path=…). */
export function diffHash(repo: string, path: string): string {
	return `#diff?${new URLSearchParams({ repo, path })}`;
}

export function openCount(prs: readonly PullRequest[] = []): string {
	const open = prs.filter((pr) => pr.state === "open").length;
	return open ? `${open} open PR${open === 1 ? "" : "s"}` : "";
}

/** A repo's state at the row's far edge: its changes, else its open PRs, else clean. */
export function repoState(repo: Repo): [className: string, text: string] {
	const count = repo.changes.length + (repo.more ? "+" : "");
	return repo.changes.length ? ["git-dirty", `${count} changed`] : openCount(repo.prs) ? ["git-clean", openCount(repo.prs)] : ["git-clean", "clean"];
}

/** Pull requests shown under a project: the open ones first, then the latest merged or closed. */
const PRS_SHOWN = 5;
const PR_OPEN_ICON = "M6 6.75v6.5M14 13.25V8.5a2 2 0 0 0-2-2H9.5M11 5l-1.5 1.5L11 8";
const PR_MERGED_ICON = "M6 6.75v6.5M7.2 6.3c1.2 2.4 3 3.7 5.05 3.7";

/** What a PR is waiting on, in a few words, and its tone: failed, ready, waiting, merged or done. */
function prStatus(pr: PullRequest): [tone: string, text: string] {
	if (pr.state === "merged") return ["merged", `merged ${ago(pr.updatedAt)}`];
	if (pr.state === "closed") return ["done", "closed"];
	if (pr.failing.length) return ["failed", "checks failed"];
	if (pr.review === "changes_requested") return ["waiting", "changes requested"];
	if (pr.review === "approved") return ["ready", pr.passed ? "approved, checks passed" : "approved"];
	if (pr.passed) return ["ready", "checks passed"];
	return ["done", "open"];
}

export function PullRequestList({ repo, prs }: { repo: string; prs: readonly PullRequest[] }) {
	if (!prs.length) return <p className="project-note">No pull requests from the agent yet.</p>;
	// The server lists them newest first.
	const shown = [...prs.filter((pr) => pr.state === "open"), ...prs.filter((pr) => pr.state !== "open")].slice(0, PRS_SHOWN);
	return (
		<>
			<ul className="pr-list" aria-label={`Pull requests in ${repo}`}>
				{shown.map((pr) => {
					const [tone, text] = prStatus(pr);
					const merged = pr.state === "merged";
					return (
						<li key={pr.url}>
							<a className={`pr-row pr-${tone}`} href={pr.url} target="_blank" rel="noopener noreferrer" title={`${pr.title} (#${pr.number}, ${text}): opens on GitHub`}>
								<svg className="icon pr-icon" viewBox="0 0 20 20" aria-hidden="true">
									<circle cx="6" cy="5" r="1.75" />
									<circle cx="6" cy="15" r="1.75" />
									<circle cx="14" cy={merged ? 10 : 15} r="1.75" />
									<path d={merged ? PR_MERGED_ICON : PR_OPEN_ICON} />
								</svg>
								<span className="pr-text">
									<span className="pr-title">{pr.title}</span>
									<span className="pr-meta">
										<span className="pr-number">#{pr.number}</span> · <span className="pr-state">{text}</span>
									</span>
								</span>
							</a>
						</li>
					);
				})}
			</ul>
			<a className="project-more" href={`https://github.com/${repo}/pulls`} target="_blank" rel="noopener noreferrer">
				All on GitHub
			</a>
		</>
	);
}

/**
 * A clone's branch, its changed files and the agent's PRs, under its row (its own, or an added project's). `tree`: the
 * changed files' tree is drawn (a folded sidebar row draws it once it is first unfolded: until then nothing needs it).
 */
export function RepoDetails({ repo, tree = true }: { repo: Repo; tree?: boolean }) {
	const sync = [repo.ahead ? `↑${repo.ahead}` : "", repo.behind ? `↓${repo.behind}` : ""].filter(Boolean).join(" ");
	const count = repo.changes.length + (repo.more ? "+" : "");
	return (
		<>
			<p className="project-branch">
				<span className="git-branch">{repo.branch ?? "detached"}</span>
				{sync ? ` ${sync}` : null}
				{repo.changes.length ? ` · ${count} changed file${repo.changes.length === 1 && !repo.more ? "" : "s"}` : null}
			</p>
			{repo.changes.length > 0 && tree && (
				<ChangedTree
					changes={repo.changes}
					onPick={(path) => {
						closeDrawer();
						goTo(diffHash(repo.path, path));
					}}
				/>
			)}
			{repo.changes.length > 0 && repo.more && <p className="git-more">… more not shown</p>}
			{repo.github && <PullRequestList repo={repo.github} prs={repo.prs ?? []} />}
		</>
	);
}

/**
 * A project's action from its button: it waits while it runs, a failure becomes a notice, then the bar is listed
 * afresh. `run` answering false: nothing changed (a download, a view), so no refresh.
 */
export function ProjectButton({ run, disabled, children, ref, ...rest }: { run: () => Promise<unknown>; children?: ReactNode; ref?: React.Ref<HTMLButtonElement> } & Omit<ComponentPropsWithoutRef<"button">, "onClick" | "children">) {
	const [busy, setBusy] = useState(false);
	return (
		<button
			type="button"
			ref={ref}
			disabled={busy || disabled}
			{...rest}
			onClick={async () => {
				setBusy(true);
				let changed = true;
				try {
					if ((await run()) === false) changed = false;
				} catch (error) {
					failed(error);
				} finally {
					setBusy(false);
				}
				if (changed) await refreshGit();
			}}
		>
			{children}
		</button>
	);
}

/** A card's head: its name, then what sits at its far end (a link, a button, a time). */
export function CardHead({ title, children }: { title: string; children?: ReactNode }) {
	return (
		<div className="project-card-head">
			<h2>{title}</h2>
			{children}
		</div>
	);
}

/** On a phone, a folded card's row: its name, a summary and a chevron; a tap unfolds the card under it. */
export function FoldToggle({ open, title, summary, onToggle }: { open: boolean; title: string; summary: string; onToggle: () => void }) {
	return (
		<button type="button" className="project-fold-toggle" aria-expanded={open} onClick={onToggle}>
			<span className="project-fold-name">{title}</span>
			<span className="project-fold-summary">{summary}</span>
			<Icon path={NEXT_ICON} />
		</button>
	);
}

export function TextButton({ className = "", children, ...rest }: Omit<ComponentPropsWithoutRef<"button">, "className"> & { className?: string }) {
	return (
		<button type="button" className={`text-button ${className}`.trim()} {...rest}>
			{children}
		</button>
	);
}
