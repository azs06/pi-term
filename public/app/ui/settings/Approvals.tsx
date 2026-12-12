import { toast } from "../../lib/toast.ts";
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useRef, useState } from "react";
import { api, qk, queryClient } from "../../store/queries.ts";
import { askToConfirm } from "../common/confirm.ts";
import { Icon } from "../common/Icon.tsx";
import { CLOSE_ICON, GITHUB_ICON, LOCK_ICON, PIN_ICON, PLUS_ICON, PROJECT_ICON_PATHS, REPO_ICON, TRASH_ICON, UPLOAD_ICON } from "../common/icons.ts";
import { type BranchRules, branchRulesQuery, type CiRepository, ciReposQuery, DEFAULT_GIT_POLICY, type GitPolicy, gitPolicyQuery, type Grant, grantsQuery, patternList } from "./types.ts";

/** Built-in default protected branch patterns (matches src/github/git-proxy.ts DEFAULT_PROTECTED). */
const BUILTIN_DEFAULTS = ["main", "master", "dev", "develop", "release/*"];

const formatDate = (value: number | string) => new Date(value).toLocaleDateString();
const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((item, i) => item === b[i]);

export function ApprovalsSection({ open }: { open: boolean }) {
	const { data: policyData } = useQuery(gitPolicyQuery(open));
	const policy = policyData ?? DEFAULT_GIT_POLICY;
	const [policyBusy, setPolicyBusy] = useState(false);
	const [policyError, setPolicyError] = useState<string>();

	const updatePolicy = async (patch: Partial<GitPolicy>) => {
		setPolicyBusy(true);
		setPolicyError(undefined);
		try {
			const next = await api<GitPolicy>("/git-policy", { method: "PUT", body: JSON.stringify(patch) });
			queryClient.setQueryData(qk.gitPolicy, next);
			toast("success", "Git policy saved.");
		} catch (failed) {
			setPolicyError((failed as Error).message);
		} finally {
			setPolicyBusy(false);
		}
	};

	return (
		<div className="git-settings" data-page="approvals">
			<SecurityAndApprovals open={open} policy={policy} policyBusy={policyBusy} policyError={policyError} updatePolicy={updatePolicy} />
			<ProtectedBranches open={open} policy={policy} policyBusy={policyBusy} updatePolicy={updatePolicy} />
			<CiAccess open={open} />
		</div>
	);
}

function SecurityAndApprovals({
	open,
	policy,
	policyBusy,
	policyError,
	updatePolicy,
}: {
	open: boolean;
	policy: GitPolicy;
	policyBusy: boolean;
	policyError: string | undefined;
	updatePolicy: (patch: Partial<GitPolicy>) => Promise<void>;
}) {
	const { data } = useQuery(grantsQuery(open));
	const grants = data?.grants ?? [];
	const push = grants.find((grant) => grant.kind === "push");
	const others = grants.filter((grant) => grant.kind !== "push");
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<string>();

	const togglePush = async (allow: boolean) => {
		setBusy(true);
		setFailure(undefined);
		try {
			const res = allow
				? await api<{ grants?: Grant[] }>("/approval-grants", { method: "PUT", body: JSON.stringify({ kind: "push" }) })
				: await api<{ grants?: Grant[] }>("/approval-grants?kind=push", { method: "DELETE" });
			if (res?.grants) queryClient.setQueryData(qk.approvalGrants, { grants: res.grants });
			else await queryClient.invalidateQueries({ queryKey: qk.approvalGrants });
			toast("success", "Push approval saved.");
		} catch (failed) {
			setFailure((failed as Error).message);
		} finally {
			setBusy(false);
		}
	};

	const revokeGrant = (grant: Grant) => {
		const name = grant.label ?? grant.kind;
		askToConfirm({
			title: `Revoke “${name}”?`,
			body: "Agents will ask for approval before running this action again.",
			action: "Revoke",
			run: async () => {
				await api(`/approval-grants?kind=${encodeURIComponent(grant.kind)}`, { method: "DELETE" });
				await queryClient.invalidateQueries({ queryKey: qk.approvalGrants });
			},
		});
	};

	const errorText = failure ?? policyError;
	return (
		<section aria-labelledby="grants-title">
			<h2 id="grants-title" className="settings-head">
				Security &amp; approvals
			</h2>
			<p className="sheet-note">Control which Git actions agents run automatically and which require approval.</p>
			<div className="settings-card">
				<label className="setting">
					<span className="setting-icon-tile" data-online={policy.autoGithubPush ? "true" : undefined} aria-hidden="true">
						<Icon path={GITHUB_ICON} size={18} />
					</span>
					<span className="setting-text">
						<span>Auto-allow GitHub pushes</span>
						<small>Push to non-protected GitHub branches and open pull requests without asking.</small>
					</span>
					<input
						type="checkbox"
						id="policy-auto-github"
						className="switch"
						role="switch"
						checked={policy.autoGithubPush}
						disabled={policyBusy}
						onChange={(event) => void updatePolicy({ autoGithubPush: event.currentTarget.checked })}
					/>
				</label>
				<label id="grant-push" className="setting">
					<span className="setting-icon-tile" data-online={push ? "true" : undefined} aria-hidden="true">
						<Icon path={UPLOAD_ICON} size={18} />
					</span>
					<span className="setting-text">
						<span>Plain pushes to other remotes</span>
						<small id="grant-push-since">
							{push
								? `Pre-approved since ${formatDate(push.at)}. Non-force pushes to non-GitHub remotes skip approval.`
								: "Ask before pushing to non-GitHub remotes. Enable to pre-approve non-force pushes."}
						</small>
					</span>
					<input
						type="checkbox"
						id="grant-push-toggle"
						className="switch"
						role="switch"
						checked={Boolean(push)}
						disabled={busy}
						onChange={(event) => void togglePush(event.currentTarget.checked)}
					/>
				</label>
				<label className="setting">
					<span className="setting-icon-tile" data-online={policy.allowTags ? "true" : undefined} aria-hidden="true">
						<Icon path={PIN_ICON} size={18} />
					</span>
					<span className="setting-text">
						<span>Allow tag pushes</span>
						<small>Let agents push Git tags (refs/tags/*) through the GitHub proxy.</small>
					</span>
					<input
						type="checkbox"
						id="policy-allow-tags"
						className="switch"
						role="switch"
						checked={policy.allowTags}
						disabled={policyBusy}
						onChange={(event) => void updatePolicy({ allowTags: event.currentTarget.checked })}
					/>
				</label>
				<label className="setting">
					<span className="setting-icon-tile" data-online={policy.allowDeletes ? "true" : undefined} aria-hidden="true">
						<Icon path={TRASH_ICON} size={18} />
					</span>
					<span className="setting-text">
						<span>Allow branch deletes</span>
						<small>Let agents delete non-protected branches on GitHub.</small>
					</span>
					<input
						type="checkbox"
						id="policy-allow-deletes"
						className="switch"
						role="switch"
						checked={policy.allowDeletes}
						disabled={policyBusy}
						onChange={(event) => void updatePolicy({ allowDeletes: event.currentTarget.checked })}
					/>
				</label>
				<div className="setting">
					<span className="setting-icon-tile" aria-hidden="true">
						<Icon path={LOCK_ICON} size={18} />
					</span>
					<span className="setting-text">
						<span>Force pushes</span>
						<small>Force pushes always require explicit approval before running.</small>
					</span>
					<span className="setting-policy-pill">Always ask</span>
				</div>
				{others.map((grant) => (
					<div key={grant.kind} className="setting">
						<span className="setting-icon-tile" data-online="true" aria-hidden="true">
							<Icon path={PROJECT_ICON_PATHS.shield} size={18} />
						</span>
						<span className="setting-text">
							<span>{grant.label ?? grant.kind}</span>
							<small>{`Pre-approved since ${formatDate(grant.at)}.`}</small>
						</span>
						<button type="button" className="ghost danger" onClick={() => revokeGrant(grant)}>
							Revoke
						</button>
					</div>
				))}
			</div>
			<p className="sheet-note connectors-warn" role="alert" hidden={errorText === undefined}>
				{errorText ?? ""}
			</p>
		</section>
	);
}

/** The rules as the server answered a change: that answer is the list now. */
const answered = (rules: BranchRules) => queryClient.setQueryData(qk.branchRules, rules);

function ProtectedBranches({
	open,
	policy,
	policyBusy,
	updatePolicy,
}: {
	open: boolean;
	policy: GitPolicy;
	policyBusy: boolean;
	updatePolicy: (patch: Partial<GitPolicy>) => Promise<void>;
}) {
	const { data, error, dataUpdatedAt } = useQuery(branchRulesQuery(open));
	const defaults = data?.defaults ?? BUILTIN_DEFAULTS;
	const isCustomDefaults = !sameList(defaults, BUILTIN_DEFAULTS);
	const add = useRef<HTMLDetailsElement>(null);
	const form = useRef<HTMLFormElement>(null);
	const patternInput = useRef<HTMLInputElement>(null);
	const [saving, setSaving] = useState(false);
	const [savingDefaults, setSavingDefaults] = useState(false);
	const [defaultsError, setDefaultsError] = useState<string>();
	const [failure, setFailure] = useState<string>();
	const field = (name: string) => form.current?.elements.namedItem(name) as HTMLInputElement;

	const saveDefaults = async (next: string[]) => {
		setSavingDefaults(true);
		setDefaultsError(undefined);
		try {
			const rules = await api<BranchRules>("/branch-rules", { method: "PUT", body: JSON.stringify({ defaults: next }) });
			answered(rules);
			toast("success", "Branch rules saved.");
			return true;
		} catch (failed) {
			setDefaultsError((failed as Error).message);
			return false;
		} finally {
			setSavingDefaults(false);
		}
	};

	const addDefaultPattern = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const added = patternList(patternInput.current?.value ?? "");
		if (added.length === 0) return;
		const next = [...new Set([...defaults, ...added])];
		if (await saveDefaults(next) && patternInput.current) patternInput.current.value = "";
	};

	const removeDefaultPattern = (pattern: string) => {
		void saveDefaults(defaults.filter((item) => item !== pattern));
	};

	const resetDefaultPatterns = async () => {
		setSavingDefaults(true);
		setDefaultsError(undefined);
		try {
			const rules = await api<BranchRules>("/branch-rules?defaults=1", { method: "DELETE" });
			answered(rules);
			toast("success", "Branch rules saved.");
		} catch (failed) {
			setDefaultsError((failed as Error).message);
		} finally {
			setSavingDefaults(false);
		}
	};

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		setSaving(true);
		setFailure(undefined);
		try {
			const rules = await api<BranchRules>("/branch-rules", { method: "PUT", body: JSON.stringify({ repo: field("repo").value.trim(), protect: patternList(field("protect").value) }) });
			form.current?.reset();
			if (add.current) add.current.open = false;
			answered(rules);
			toast("success", "Branch rules saved.");
		} catch (failed) {
			setFailure((failed as Error).message);
		} finally {
			setSaving(false);
		}
	};
	return (
		<section aria-labelledby="branches-title">
			<h2 id="branches-title" className="settings-head">
				Protected branches
			</h2>
			<p className="sheet-note">Block direct pushes to protected branch patterns across all repositories or customize per repo.</p>
			<div className="settings-card">
				<label className="setting">
					<span className="setting-icon-tile" data-online={policy.protectDefaultBranch ? "true" : undefined} aria-hidden="true">
						<Icon path={PROJECT_ICON_PATHS.shield} size={18} />
					</span>
					<span className="setting-text">
						<span>Protect default branch</span>
						<small>Always block pushes to each repository's default branch regardless of pattern lists.</small>
					</span>
					<input
						type="checkbox"
						id="policy-protect-default"
						className="switch"
						role="switch"
						checked={policy.protectDefaultBranch}
						disabled={policyBusy}
						onChange={(event) => void updatePolicy({ protectDefaultBranch: event.currentTarget.checked })}
					/>
				</label>
				<div className="setting branch-defaults-row">
					<span className="setting-text">
						<span className="branch-defaults-head">
							<span>Default patterns</span>
							{isCustomDefaults && (
								<button type="button" className="ghost branch-defaults-reset" disabled={savingDefaults} onClick={() => void resetDefaultPatterns()}>
									Reset to defaults
								</button>
							)}
						</span>
						<span id="branch-rules-defaults" className="branch-chips" aria-label="Default protected branch patterns">
							{defaults.length === 0 ? (
								<small>No default branch patterns.</small>
							) : (
								defaults.map((pattern) => (
									<span key={pattern} className="branch-chip">
										<code>{pattern}</code>
										<button
											type="button"
											className="branch-chip-remove"
											disabled={savingDefaults}
											aria-label={`Remove ${pattern}`}
											onClick={() => removeDefaultPattern(pattern)}
										>
											<Icon path={CLOSE_ICON} size={12} />
										</button>
									</span>
								))
							)}
						</span>
						<form className="branch-defaults-add" onSubmit={(event) => void addDefaultPattern(event)}>
							<input
								ref={patternInput}
								type="text"
								placeholder="Add pattern (e.g. staging, prod/*)"
								autoComplete="off"
								autoCapitalize="off"
								spellCheck={false}
								aria-label="Add default protected branch pattern"
								disabled={savingDefaults}
							/>
							<button type="submit" className="ghost" disabled={savingDefaults}>
								Add
							</button>
						</form>
						{defaultsError !== undefined && (
							<p className="connector-error" role="alert">
								{defaultsError}
							</p>
						)}
					</span>
				</div>
				<ul id="branch-rules-list" className="branch-rules">
					{/* Drawn afresh from each answer, as the server has the patterns. */}
					{data?.repos.map(({ repo, protect }) => <BranchRule key={`${dataUpdatedAt}:${repo}`} repo={repo} protect={protect} />)}
				</ul>
			</div>
			<details
				id="branch-rules-add"
				className="connector-add settings-card"
				ref={add}
				onToggle={() => {
					if (add.current?.open && !field("protect").value) field("protect").value = defaults.join(", ");
				}}
			>
				<summary>
					<span className="setting-icon-tile setting-icon-add" aria-hidden="true">
						<Icon path={PLUS_ICON} size={18} />
					</span>
					Add repository override
				</summary>
				<form id="branch-rules-form" className="connector-form" noValidate ref={form} onSubmit={submit}>
					<label>
						Repository
						<input name="repo" required placeholder="owner/name" autoComplete="off" autoCapitalize="off" spellCheck={false} />
					</label>
					<label>
						Protected branches
						<input name="protect" required autoComplete="off" autoCapitalize="off" spellCheck={false} />
						<small>Comma-separated patterns (* within one segment, ** across /).</small>
					</label>
					<p id="branch-rules-error" className="connector-error" role="alert" hidden={failure === undefined}>
						{failure}
					</p>
					<button type="submit" className="primary" disabled={saving}>
						Save override
					</button>
				</form>
			</details>
			<p id="branch-rules-note" className="sheet-note connectors-warn" hidden={!error}>
				{error ? `Could not load protected branches: ${error.message}` : ""}
			</p>
		</section>
	);
}

function BranchRule({ repo, protect }: { repo: string; protect: string[] }) {
	const input = useRef<HTMLInputElement>(null);
	const [running, setRunning] = useState<"save" | "reset">();
	const [failure, setFailure] = useState<string>();
	const run = async (button: "save" | "reset", init: RequestInit) => {
		setRunning(button);
		setFailure(undefined);
		try {
			answered(await api<BranchRules>(init.method === "DELETE" ? `/branch-rules?repo=${encodeURIComponent(repo)}` : "/branch-rules", init));
			toast("success", "Branch rules saved.");
		} catch (failed) {
			setFailure((failed as Error).message);
			setRunning(undefined);
		}
	};
	return (
		<li className="branch-rule">
			<span className="branch-rule-repo">{repo}</span>
			<input ref={input} defaultValue={protect.join(", ")} autoComplete="off" spellCheck={false} autoCapitalize="off" aria-label={`Protected branches in ${repo}`} />
			<button type="button" className="primary" aria-busy={running === "save" || undefined} disabled={running === "save"} onClick={() => run("save", { method: "PUT", body: JSON.stringify({ repo, protect: patternList(input.current?.value ?? "") }) })}>
				Save
			</button>
			<button
				type="button"
				className="ghost"
				disabled={running === "reset"}
				onClick={() =>
					askToConfirm({
						title: `Reset ${repo} to defaults?`,
						body: `Removes the custom patterns (${protect.join(", ")}) and applies the default rules instead.`,
						action: "Reset",
						run: () => run("reset", { method: "DELETE" }),
					})
				}
			>
				Reset
			</button>
			<p className="connector-error" role="alert" hidden={failure === undefined}>
				{failure}
			</p>
		</li>
	);
}

function CiAccess({ open }: { open: boolean }) {
	const { data } = useQuery(ciReposQuery(open));
	const repos = data ?? [];
	const [revoking, setRevoking] = useState<string>();
	const [failure, setFailure] = useState<string>();

	const revoke = (entry: CiRepository) => {
		askToConfirm({
			title: `Revoke CI access for ${entry.repo}?`,
			body: "Agents will ask for approval before reading GitHub Actions workflows or logs in this repository.",
			action: "Revoke",
			run: async () => {
				setRevoking(entry.repo);
				setFailure(undefined);
				try {
					await api(`/github-ci?repo=${encodeURIComponent(entry.repo)}`, { method: "DELETE" });
					await queryClient.invalidateQueries({ queryKey: qk.githubCi });
				} catch (failed) {
					setFailure((failed as Error).message);
				} finally {
					setRevoking(undefined);
				}
			},
		});
	};

	return (
		<section aria-labelledby="ci-title">
			<h2 id="ci-title" className="settings-head">
				CI &amp; workflow access
			</h2>
			<p className="sheet-note">Repositories where agents can inspect GitHub Actions workflows and logs.</p>
			<div id="ci-repos-list" className="settings-card">
				{repos.length === 0 ? (
					<div className="setting">
						<span className="setting-icon-tile" aria-hidden="true">
							<Icon path={REPO_ICON} size={18} />
						</span>
						<span className="setting-text">
							<span>No repositories approved yet</span>
							<small>Agents will ask before reading workflows or CI logs for a repository.</small>
						</span>
					</div>
				) : (
					repos.map((entry) => {
						const wfCount = Array.isArray(entry.workflows) ? entry.workflows.length : 0;
						const meta = [wfCount > 0 ? `${wfCount} workflow${wfCount === 1 ? "" : "s"}` : "", `Approved ${formatDate(entry.at)}`].filter(Boolean).join(" · ");
						return (
							<div key={entry.repo} className="setting">
								<span className="setting-icon-tile" data-online="true" aria-hidden="true">
									<Icon path={REPO_ICON} size={18} />
								</span>
								<span className="setting-text">
									<span className="branch-rule-repo">{entry.repo}</span>
									<small>{meta}</small>
								</span>
								<button type="button" className="ghost danger" disabled={revoking === entry.repo} onClick={() => revoke(entry)}>
									Revoke
								</button>
							</div>
						);
					})
				)}
			</div>
			<p className="sheet-note connectors-warn" role="alert" hidden={failure === undefined}>
				{failure ?? ""}
			</p>
		</section>
	);
}
