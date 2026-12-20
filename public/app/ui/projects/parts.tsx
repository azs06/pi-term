import { type ComponentPropsWithoutRef, type ReactNode, useState } from "react";
import { ago, projectRows } from "../../state.js";
import { goTo } from "../../store/route.ts";
import { closeDrawer } from "../../store/persist.ts";
import { type CheckTone, Icon, StatusIcon } from "../common/Icon.tsx";
import { failed, refreshGit } from "./data.ts";
import { ChangedTree, treeStatus } from "./trees.tsx";
import type { Change, Git, GithubRepo, Project, PullRequest, Repo } from "../../store/projects.ts";

export { FOLDER_ICON, GITHUB_ICON, projectIcon, REPO_ICON } from "../common/Icon.tsx";
export {
	CHEVRON_DOWN_ICON as DOWN_ICON,
	CHEVRON_RIGHT_ICON as NEXT_ICON,
	DOWNLOAD_ICON,
	EXTERNAL_ICON,
	FILE_ICON,
	MORE_ICON,
	TRASH_ICON,
	UPLOAD_ICON,
} from "../common/icons.ts";
import { BRANCH_ICON, CHEVRON_DOWN_ICON as DOWN_ICON, CHEVRON_RIGHT_ICON as NEXT_ICON, EXTERNAL_ICON } from "../common/icons.ts";

export type ProjectRowOf = { key: string; project?: Project; repo?: Repo; ghProject?: GithubRepo };

/** state.js projectRows over the region's types: the added projects first, then the repos no project has. */
export function rowsOf(added: readonly Project[], git: Git | undefined): ProjectRowOf[] {
	return projectRows(added, git?.repos ?? [], git?.github ?? []) as ProjectRowOf[];
}

export function diffHash(repo: string, path: string): string {
	return `#diff?${new URLSearchParams({ repo, path })}`;
}

export function filesRepoHash(repo: string): string {
	return `#files?${new URLSearchParams({ repo })}`;
}

export type ChangeStat = { kind: "modified" | "added" | "renamed" | "deleted" | "untracked"; letter: string; count: number };

const STAT_ORDER: readonly { kind: ChangeStat["kind"]; letter: string }[] = [
	{ kind: "modified", letter: "M" },
	{ kind: "added", letter: "A" },
	{ kind: "renamed", letter: "R" },
	{ kind: "deleted", letter: "D" },
	{ kind: "untracked", letter: "U" },
];

/** Grouped compact git-status counts for a repo's changes strip (e.g. `1M`, `12U`). */
export function changeStats(changes: readonly Change[]): ChangeStat[] {
	const counts = new Map<ChangeStat["kind"], number>();
	for (const change of changes) {
		const kind = treeStatus(change.code);
		counts.set(kind, (counts.get(kind) ?? 0) + 1);
	}
	return STAT_ORDER.flatMap(({ kind, letter }) => {
		const count = counts.get(kind) ?? 0;
		return count > 0 ? [{ kind, letter, count }] : [];
	});
}

export function openCount(prs: readonly PullRequest[] = []): string {
	const open = prs.filter((pr) => pr.state === "open").length;
	return open ? `${open} open PR${open === 1 ? "" : "s"}` : "";
}

export function repoState(repo: Repo): [className: string, text: string] {
	const count = repo.changes.length + (repo.more ? "+" : "");
	return repo.changes.length ? ["git-dirty", `${count} changed`] : openCount(repo.prs) ? ["git-clean", openCount(repo.prs)] : ["git-clean", "clean"];
}

/** Pull requests shown under a project: the open ones first, then the latest merged or closed. */
const PRS_SHOWN = 5;
const PR_OPEN_ICON = "M6 6.75v6.5M14 13.25V8.5a2 2 0 0 0-2-2H9.5M11 5l-1.5 1.5L11 8";
const PR_MERGED_ICON = "M6 6.75v6.5M7.2 6.3c1.2 2.4 3 3.7 5.05 3.7";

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

/** `tree`: a folded sidebar row draws the changed files' tree once it is first unfolded: until then nothing needs it */
export function RepoDetails({ repo, tree = true, machine, machineName, prs, sessionPrs, openTotal, openMore, inCard = false }: { repo: Repo; tree?: boolean; machine?: string; machineName?: string; prs?: readonly PullRequest[]; sessionPrs?: ReadonlySet<number>; openTotal?: number; openMore?: boolean; inCard?: boolean }) {
	const sync = [repo.ahead ? `↑${repo.ahead}` : "", repo.behind ? `↓${repo.behind}` : ""].filter(Boolean).join(" ");
	const count = repo.changes.length + (repo.more ? "+" : "");
	// The machine's name as the user gave it with several machines (GET /git's `name`); with one, the Mac.
	const where = machine === "cloud" ? "Cloud" : machine ? (machineName ?? "Mac") : undefined;
	const prList = prs ?? repo.prs ?? [];
	const stats = inCard && repo.changes.length > 0 ? changeStats(repo.changes) : [];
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
						{repo.changes.length === 0 && <span className="repo-status-badge clean">Clean</span>}
					</div>
					{stats.length > 0 && (
						<button
							type="button"
							className="repo-changes-link"
							title={`View ${count} changed file${repo.changes.length === 1 && !repo.more ? "" : "s"} in Files`}
							onClick={() => {
								closeDrawer();
								goTo(filesRepoHash(repo.path));
							}}
						>
							<span className="repo-changes-stats mono">
								{stats.map((stat) => (
									<span key={stat.kind} className={`repo-stat repo-stat-${stat.kind}`}>
										{stat.count}
										{stat.letter}
									</span>
								))}
								{repo.more && <span className="repo-stat-more">+</span>}
							</span>
							<span className="repo-changes-cta">
								Files
								<Icon path={NEXT_ICON} />
							</span>
						</button>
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

export function CardHead({ title, count, badge, note, children }: { title: string; count?: string; badge?: ReactNode; note?: string; children?: ReactNode }) {
	return (
		<div className="project-card-head">
			<h2>
				{title}
				{count ? <span className="project-card-count">{count}</span> : null}
				{badge}
				{note ? <span className="project-card-note">{note}</span> : null}
			</h2>
			{children}
		</div>
	);
}

export function FoldToggle({ open, title, summary, controls, disabled, onToggle }: { open: boolean; title: string; summary: string; controls?: string; disabled?: boolean; onToggle: () => void }) {
	return (
		<button type="button" className="project-fold-toggle" aria-expanded={open} aria-controls={controls} disabled={disabled} data-static={disabled ? "" : undefined} onClick={onToggle}>
			<span className="project-fold-name">{title}</span>
			<span className="project-fold-summary">{summary}</span>
			<Icon path={DOWN_ICON} />
		</button>
	);
}

export function PrGlyph({ merged = false }: { merged?: boolean }) {
	return (
		<svg className="icon pr-icon" viewBox="0 0 20 20" aria-hidden="true">
			<circle cx="6" cy="5" r="1.75" />
			<circle cx="6" cy="15" r="1.75" />
			<circle cx="14" cy={merged ? 10 : 15} r="1.75" />
			<path d={merged ? PR_MERGED_ICON : PR_OPEN_ICON} />
		</svg>
	);
}

/** The merged one in ink: green is an agent working */
export function SessionPr({ repo, pr, state }: { repo?: string; pr?: number; state?: string }) {
	if (!pr) return null;
	const merged = state === "merged";
	const tone = merged ? "merged" : state === "open" ? "ready" : "done";
	const inner = (
		<>
			<PrGlyph merged={merged} />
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
