/*
 * Settings' Deployment section (General): which commit of pi-term's main is live, and its last few Workers Builds, from
 * GET /deploys (src/deploy/status.ts). Hidden where the agent has no deploy status (no GitHub App or DEPLOY_REPO).
 */
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ago } from "../../state.js";
import { api, qk, queryClient } from "../../store/queries.ts";
import { type CheckTone, Icon, StatusIcon } from "../common/Icon.tsx";
import { EXTERNAL_ICON, REFRESH_ICON } from "../common/icons.ts";
import { type DeployBuild, deploysQuery, type DeploysAnswer } from "./types.ts";

export const STATE_WORDS: Record<DeployBuild["state"], string> = { queued: "Queued", in_progress: "Deploying", success: "Deployed", failed: "Failed", cancelled: "Cancelled", none: "No build" };

/** A build's state as a check's coloured mark: built, failed, or queued and building; none for cancelled or no build. */
export function buildTone(state: DeployBuild["state"]): CheckTone | undefined {
	return state === "success" ? "ok" : state === "failed" ? "fail" : state === "queued" || state === "in_progress" ? "run" : undefined;
}

/** A build named in another's words: its PR, else its commit. */
const ref = (build: DeployBuild) => (build.pr !== undefined ? `#${build.pr}` : build.sha.slice(0, 7));

/**
 * Where a commit of main stands, as a mark and in words, among the status's builds (newest first):
 * - one with no build of its own (Workers Builds built only the newer commit merged right after it) went out with the
 *   nearest newer build that succeeded: "Deployed with #254";
 * - one that succeeded after the build the Worker runs: built and deployed, the Worker not on it yet;
 * - else its build's state.
 */
export function buildStanding(build: DeployBuild, status: { builds?: readonly DeployBuild[]; live?: DeployBuild; guessed?: boolean }): { tone: CheckTone | undefined; words: string } {
	const builds = status.builds ?? [];
	const at = builds.findIndex((each) => each.sha === build.sha);
	if (build.state === "none" && at > 0) {
		const carried = builds
			.slice(0, at)
			.reverse()
			.find((each) => each.state === "success");
		if (carried) return { tone: "ok", words: `Deployed with ${ref(carried)}` };
	}
	const live = status.live && !status.guessed ? builds.findIndex((each) => each.sha === status.live?.sha) : -1;
	if (build.state === "success" && live > at && at >= 0) return { tone: "run", words: "Deployed, not running yet" };
	return { tone: buildTone(build.state), words: STATE_WORDS[build.state] };
}

/** A build's state in words, with its mark where it has one (as a project's Deploys list draws it). */
function BuildState({ build, status }: { build: DeployBuild; status: Parameters<typeof buildStanding>[1] }) {
	const { tone, words } = buildStanding(build, status);
	return (
		<span className={tone ? "setting-value deploy-state" : "setting-value deploy-state deploy-state-muted"}>
			{tone && <StatusIcon tone={tone} />}
			{words}
		</span>
	);
}

/** A build's name: its PR's title when it merged one, else its commit's first line. */
export const named = (build: DeployBuild) => (build.pr !== undefined ? `#${build.pr} ${build.title}` : build.title);

/** What is known of a build besides its name: its commit, and when it finished or that it hasn't. */
export function detail(build: DeployBuild): string {
	const when = build.finishedAt !== undefined ? ago(build.finishedAt) : build.state === "queued" || build.state === "in_progress" ? `committed ${ago(build.committedAt)}` : "";
	return [build.sha.slice(0, 7), when].filter(Boolean).join(" · ");
}

/** Build metadata in Settings' Deployment rows: commit SHA and optional version id in Martian Mono. */
function BuildMeta({ build, prefix, version }: { build: DeployBuild; prefix?: string; version?: boolean }) {
	const when = build.finishedAt !== undefined ? ago(build.finishedAt) : build.state === "queued" || build.state === "in_progress" ? `committed ${ago(build.committedAt)}` : "";
	return (
		<small className="deploy-meta">
			{prefix && <>{prefix} · </>}
			<span className="mono">{build.sha.slice(0, 7)}</span>
			{when && <> · {when}</>}
			{version && build.versionId && (
				<>
					{" "}
					· version <span className="mono">{build.versionId.slice(0, 8)}</span>
				</>
			)}
		</small>
	);
}

export function DeploySection({ open }: { open: boolean }) {
	const query = useQuery(deploysQuery(open));
	const [checking, setChecking] = useState(false);
	const answer = query.data;
	if (answer?.configured === false) return null;

	async function checkAgain() {
		setChecking(true);
		try {
			queryClient.setQueryData(qk.deploys, await api<DeploysAnswer>("/deploys?fresh=1"));
		} catch {
			await query.refetch();
		} finally {
			setChecking(false);
		}
	}

	const status = answer?.configured === true && answer.builds !== undefined ? answer : undefined;
	const builds = status?.builds ?? [];
	const live = status?.live;
	const newest = builds[0];
	// The newest commit's build, when it isn't the live one and hasn't simply succeeded: deploying now, or failed.
	const pending = newest !== undefined && newest.sha !== live?.sha && newest.state !== "success" ? newest : undefined;
	const failedCheck = query.isError || Boolean(answer?.error);
	const livePill =
		live !== undefined ? (
			<span className="deploy-live-pill" data-guessed={status?.guessed ? "" : undefined}>
				{!status?.guessed && <span className="deploy-live-dot" aria-hidden="true" />}
				{status?.guessed ? "Latest success" : "Live"}
			</span>
		) : null;
	const liveContent = live !== undefined ? (
		<>
			<span className="setting-text">
				<span className="deploy-title" title={named(live)}>
					{named(live)}
				</span>
				<BuildMeta build={live} version />
			</span>
			{live.url ? (
				<span className="deploy-row-end">
					{livePill}
					<Icon path={EXTERNAL_ICON} className="icon deploy-out" />
				</span>
			) : (
				livePill
			)}
		</>
	) : status?.running !== undefined ? (
		<>
			<span className="setting-text">
				<span className="deploy-title">A version none of the recent builds deployed</span>
				<small className="deploy-meta">
					version <span className="mono">{status.running.id.slice(0, 8)}</span> · deployed by hand or from an older build
				</small>
			</span>
			<span className="deploy-live-pill">
				<span className="deploy-live-dot" aria-hidden="true" />
				Live
			</span>
		</>
	) : failedCheck ? (
		<>
			<span className="setting-text">
				<span className="deploy-title">Couldn't check</span>
				<small className="deploy-error">{answer?.error ?? (query.error as Error | null)?.message ?? "Could not reach deploy status"}</small>
			</span>
			<span className="setting-value deploy-state deploy-state-fail">
				<StatusIcon tone="fail" />
				Error
			</span>
		</>
	) : (
		<span className="setting-text">
			<span className="deploy-title">{status ? "Unknown" : "Checking…"}</span>
			<small className="deploy-meta">Workers Builds of {status?.repo ?? "main"}</small>
		</span>
	);
	return (
		<section id="setting-deploys" data-page="general" aria-labelledby="deploys-title">
			<div className="settings-sec-head">
				<h2 id="deploys-title" className="settings-head">
					Deployment
				</h2>
				<button type="button" className="deploy-check" aria-label="Check deploys again" title="Check again" disabled={checking || !open} aria-busy={checking || undefined} onClick={() => void checkAgain()}>
					<Icon path={REFRESH_ICON} size={16} className="icon icon-spin" />
				</button>
			</div>
			<div className="settings-card">
				{live?.url ? (
					<a className="setting setting-link deploy-live" href={live.url} target="_blank" rel="noopener noreferrer">
						{liveContent}
					</a>
				) : (
					<div className="setting deploy-live">{liveContent}</div>
				)}
				{pending !== undefined && (
					<a className="setting setting-link deploy-build" href={pending.url} target="_blank" rel="noopener noreferrer" data-state={pending.state}>
						<span className="setting-text">
							<span className="deploy-title" title={named(pending)}>
								{named(pending)}
							</span>
							<BuildMeta build={pending} prefix="Newest on main" />
						</span>
						<span className="deploy-row-end">
							<BuildState build={pending} status={status ?? {}} />
							<Icon path={EXTERNAL_ICON} className="icon deploy-out" />
						</span>
					</a>
				)}
				{builds
					.filter((build) => build !== pending && build.sha !== live?.sha)
					.map((build) => (
						<a key={build.sha} className="setting setting-link deploy-build" href={build.url} target="_blank" rel="noopener noreferrer" data-state={build.state}>
							<span className="setting-text">
								<span className="deploy-title" title={named(build)}>
									{named(build)}
								</span>
								<BuildMeta build={build} />
							</span>
							<span className="deploy-row-end">
								<BuildState build={build} status={status ?? {}} />
								<Icon path={EXTERNAL_ICON} className="icon deploy-out" />
							</span>
						</a>
					))}
			</div>
		</section>
	);
}
