/* What the sidebar's Projects and a project's page both draw: a repo's state, its branch and changes, the agent's PRs, and the cards' pieces. */
import { type ComponentPropsWithoutRef, type ReactNode, useState } from "react";
import { ago, projectRows } from "../../state.js";
import { goTo } from "../../store/route.ts";
import { closeDrawer } from "../../store/persist.ts";
import { type CheckTone, Icon, StatusIcon } from "../common/Icon.tsx";
import { failed, refreshGit } from "./data.ts";
import { ChangedTree } from "./trees.tsx";
import type { Git, GithubRepo, Project, PullRequest, Repo } from "../../store/projects.ts";

// A folder and a repo: one drawing each wherever a project shows (common/Icon.tsx), the @ picker too.
export { FOLDER_ICON, GITHUB_ICON, projectIcon, REPO_ICON } from "../common/Icon.tsx";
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
const BRANCH_ICON = "M6 4.25a1.75 1.75 0 1 0 0 3.5 1.75 1.75 0 0 0 0-3.5ZM6 12.25a1.75 1.75 0 1 0 0 3.5 1.75 1.75 0 0 0 0-3.5ZM14 5.25a1.75 1.75 0 1 0 0 3.5 1.75 1.75 0 0 0 0-3.5ZM6 7.75v4.5M14 8.75v1a2.75 2.75 0 0 1-2.75 2.75H7.75";

/** What a PR is waiting on, in a few words, and its tone: failed, ready, waiting, merged or done. */
/** A PR state's tone (prStatus) as a check's coloured mark: none for a merged, closed or plain open one. */
export function prCheckTone(tone: string): CheckTone | undefined {
	return tone === "failed" ? "fail" : tone === "ready" ? "ok" : tone === "waiting" ? "wait" : undefined;
}

export function prStatus(pr: PullRequest): [tone: string, text: string] {
	if (pr.state === "merged") return ["merged", `merged ${ago(pr.updatedAt)}`];
	if (pr.state === "closed") return ["done", "closed"];
	if (pr.failing.length) return ["failed", "checks failed"];
	if (pr.review === "changes_requested") return ["waiting", "changes requested"];
	if (pr.review === "approved") return ["ready", pr.passed ? "approved, checks passed" : "approved"];
	if (pr.passed) return ["ready", "checks passed"];
	return ["done", "open"];
}

/**
 * `sessionPrs`: the PRs a coding session's row already shows with its state, marked so a project page's rail can leave
 * them out (CSS) and list only the rest.
 */
export function PullRequestList({ repo, prs, sessionPrs, openTotal, openMore }: { repo: string; prs: readonly PullRequest[]; sessionPrs?: ReadonlySet<number>; openTotal?: number; openMore?: boolean }) {
	if (!prs.length) return <p className="project-note">No pull requests yet.</p>;
	// The server lists them newest first.
	const ordered = [...prs.filter((pr) => pr.state === "open"), ...prs.filter((pr) => pr.state !== "open")];
	// The first five, and, for a project page's rail (which leaves out the ones a session's row shows), the first five of
	// the others too: those past the five are marked `pr-extra`, drawn in the rail only (style.css).
	const first = ordered.slice(0, PRS_SHOWN);
	const others = sessionPrs ? ordered.filter((pr) => !sessionPrs.has(pr.number)).slice(0, PRS_SHOWN) : [];
	const shown = ordered.filter((pr) => first.includes(pr) || others.includes(pr));
	const openCountShown = openTotal ?? ordered.filter((pr) => pr.state === "open").length;
	return (
		<>
			{/* The rail's heading (style.css shows it there only): the PRs no session's row already shows. */}
			{sessionPrs && (
				<h3 className="pr-list-head">
					<span>Other pull requests</span>
					{openCountShown > 0 && (
						<span className="repo-count">
							{openCountShown}
							{openMore ? "+" : ""} open
						</span>
					)}
				</h3>
			)}
			<ul className="pr-list" aria-label={`Pull requests in ${repo}`}>
				{shown.map((pr) => {
					const [tone, text] = prStatus(pr);
					const check = prCheckTone(tone);
					const merged = pr.state === "merged";
					return (
						<li key={pr.url} className={[sessionPrs?.has(pr.number) && "pr-has-session", !first.includes(pr) && "pr-extra"].filter(Boolean).join(" ") || undefined}>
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
										<span className="pr-number">#{pr.number}</span> · {check && <StatusIcon tone={check} />}
										<span className="pr-state">{text}</span>
									</span>
								</span>
							</a>
						</li>
					);
				})}
			</ul>
			<a className="project-more" href={`https://github.com/${repo}/pulls`} target="_blank" rel="noopener noreferrer">
				All on GitHub
				<Icon path={EXTERNAL_ICON} />
			</a>
		</>
	);
}

/**
 * A clone's branch, its changed files and pull requests, under its row (its own, or an added project's). `tree`: the
 * changed files' tree is drawn (a folded sidebar row draws it once it is first unfolded: until then nothing needs it).
 * `inCard`: structured Repository card layout on the project page.
 */
export function RepoDetails({ repo, tree = true, machine, prs, sessionPrs, openTotal, openMore, inCard = false }: { repo: Repo; tree?: boolean; machine?: string; prs?: readonly PullRequest[]; sessionPrs?: ReadonlySet<number>; openTotal?: number; openMore?: boolean; inCard?: boolean }) {
	const sync = [repo.ahead ? `↑${repo.ahead}` : "", repo.behind ? `↓${repo.behind}` : ""].filter(Boolean).join(" ");
	const count = repo.changes.length + (repo.more ? "+" : "");
	const where = machine === "cloud" ? "Cloud" : machine ? "Mac" : undefined;
	const prList = prs ?? repo.prs ?? [];
	return (
		<>
			{inCard ? (
				<div className="repo-checkout">
					<div className="repo-subhead">
						<h3>{machine === "cloud" ? "Cloud checkout" : "Local checkout"}</h3>
						{where && (
							<span className="repo-where-path mono" title={`${repo.path} on ${machine}`}>
								{where} · {repo.path}
							</span>
						)}
					</div>
					<div className="repo-branch-bar">
						<span className="repo-branch-pill" title={`Checked out branch: ${repo.branch ?? "detached"}`}>
							<Icon path={BRANCH_ICON} />
							<span className="mono">{repo.branch ?? "detached"}</span>
							{sync ? <span className="repo-sync mono">{sync}</span> : null}
						</span>
						<span className={repo.changes.length ? "repo-status-badge dirty" : "repo-status-badge clean"}>
							{repo.changes.length ? `${count} changed` : "Clean"}
						</span>
					</div>
					{repo.changes.length > 0 && tree && (
						<div className="repo-changes-box">
							<ChangedTree
								changes={repo.changes}
								onPick={(path) => {
									closeDrawer();
									goTo(diffHash(repo.path, path));
								}}
							/>
							{repo.more && <p className="git-more">… more not shown</p>}
						</div>
					)}
				</div>
			) : (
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
				</>
			)}
			{repo.github && <PullRequestList repo={repo.github} prs={prList} sessionPrs={sessionPrs} openTotal={openTotal} openMore={openMore} />}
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
export function CardHead({ title, count, note, children }: { title: string; count?: string; note?: string; children?: ReactNode }) {
	return (
		<div className="project-card-head">
			<h2>
				{title}
				{count ? <span className="project-card-count">{count}</span> : null}
				{/* What is said of the card as a whole ("updated 17d ago"), by its name. */}
				{note ? <span className="project-card-note">{note}</span> : null}
			</h2>
			{children}
		</div>
	);
}

/** A chevron pointing down: a row that unfolds in place (it turns up once open). */
export const DOWN_ICON = "M5 8l5 5 5-5";

/**
 * On a phone, a folded card's row: its name, a summary and a down chevron; a tap unfolds the card under it, in place
 * (`controls`: the id of what it unfolds).
 */
export function FoldToggle({ open, title, summary, controls, disabled, onToggle }: { open: boolean; title: string; summary: string; controls?: string; disabled?: boolean; onToggle: () => void }) {
	return (
		<button type="button" className="project-fold-toggle" aria-expanded={open} aria-controls={controls} disabled={disabled} onClick={onToggle}>
			<span className="project-fold-name">{title}</span>
			<span className="project-fold-summary">{summary}</span>
			<Icon path={DOWN_ICON} />
		</button>
	);
}

/** A link that leaves the app: a box with an arrow out of its corner. */
export const EXTERNAL_ICON = "M8 5H5.5A1.5 1.5 0 0 0 4 6.5v8A1.5 1.5 0 0 0 5.5 16h8a1.5 1.5 0 0 0 1.5-1.5V12M11 4h5v5M16 4l-7 7";

/**
 * A session's PR, as the PR list draws one (its icon, its number and state in words, the merged one in ink: green is
 * an agent working), and a link to it on GitHub, in a new tab, its arrow out of a box saying it leaves the app. None
 * without a PR; "#183" alone when its state isn't known.
 */
export function SessionPr({ repo, pr, state }: { repo?: string; pr?: number; state?: string }) {
	if (!pr) return null;
	const merged = state === "merged";
	const tone = merged ? "merged" : state === "open" ? "ready" : "done";
	const inner = (
		<>
			<svg className="icon pr-icon" viewBox="0 0 20 20" aria-hidden="true">
				<circle cx="6" cy="5" r="1.75" />
				<circle cx="6" cy="15" r="1.75" />
				<circle cx="14" cy={merged ? 10 : 15} r="1.75" />
				<path d={merged ? PR_MERGED_ICON : PR_OPEN_ICON} />
			</svg>
			<span className="mono">#{pr}</span>
			{state ? <span className="pr-state"> {state}</span> : null}
		</>
	);
	if (!repo) return <span className={`session-pr pr-${tone}`}>{inner}</span>;
	return (
		<a
			className={`session-pr session-pr-link pr-${tone}`}
			href={`https://github.com/${repo}/pull/${pr}`}
			target="_blank"
			rel="noopener noreferrer"
			title={`PR #${pr}${state ? ` (${state})` : ""}: opens on GitHub`}
			aria-label={`PR #${pr}${state ? ` ${state}` : ""} on GitHub (opens in a new tab)`}
		>
			{inner}
			<Icon path={EXTERNAL_ICON} className="icon session-pr-out" />
		</a>
	);
}

export function TextButton({ className = "", children, ...rest }: Omit<ComponentPropsWithoutRef<"button">, "className"> & { className?: string }) {
	return (
		<button type="button" className={`text-button ${className}`.trim()} {...rest}>
			{children}
		</button>
	);
}
