/*
 * Settings → Approvals: what the user chose to always allow (src/approvals/), and the protected branches the agent may
 * not push, per repo (src/github/branches.ts).
 */
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useRef, useState } from "react";
import { api, qk, queryClient } from "../../store/queries.ts";
import { askToConfirm } from "../common/confirm.ts";
import { Icon } from "../common/Icon.tsx";
import { PLUS_ICON } from "../common/icons.ts";
import { type BranchRules, branchRulesQuery, grantsQuery, patternList } from "./types.ts";

/** The patterns every repo without its own rules uses, until the server says. */
const DEFAULTS = ["main", "master", "dev", "develop", "release/*"];

export function ApprovalsSection({ open }: { open: boolean }) {
	return (
		<section data-page="approvals" aria-labelledby="grants-title">
			<h2 id="grants-title" className="settings-head">
				Approvals
			</h2>
			<p className="sheet-note">Pushes to GitHub and pull requests don't ask: the agent pushes any branch that isn't protected, and opens pull requests for you to merge.</p>
			<Grants open={open} />
			<BranchRulesCards open={open} />
		</section>
	);
}

function Grants({ open }: { open: boolean }) {
	const { data } = useQuery(grantsQuery(open));
	const push = data?.grants?.find((grant) => grant.kind === "push");
	const revoke = () =>
		askToConfirm({
			title: "Stop allowing plain pushes?",
			body: "A plain push to another remote asks you first again, until you answer Always on one. Pushes to GitHub still don't ask.",
			action: "Stop allowing",
			run: async () => {
				await api("/approval-grants?kind=push", { method: "DELETE" });
				await queryClient.invalidateQueries({ queryKey: qk.approvalGrants });
			},
		});
	// With nothing allowed, a line under the section's own (not grey text alone in a card, which reads as a field).
	return (
		<>
			<p id="grants-none" className="sheet-note" hidden={Boolean(push)}>
				Pushes to other remotes, and force pushes, ask first. Answer Always on a plain push to stop asking.
			</p>
			<div className="settings-card" hidden={!push}>
				<div id="grant-push" className="setting">
					<span className="setting-text">
						<span>Plain pushes are always allowed</span>
						<small id="grant-push-since">{push ? `Since ${new Date(push.at).toLocaleDateString()}, on your computer and the cloud machine. A force push, a delete, or a push beside other outward commands still asks.` : ""}</small>
					</span>
					<button type="button" id="grant-push-revoke" className="ghost danger" onClick={revoke}>
						Revoke
					</button>
				</div>
			</div>
		</>
	);
}

/** The rules as the server answered a change: that answer is the list now. */
const answered = (rules: BranchRules) => queryClient.setQueryData(qk.branchRules, rules);

function BranchRulesCards({ open }: { open: boolean }) {
	const { data, error, dataUpdatedAt } = useQuery(branchRulesQuery(open));
	const defaults = data?.defaults ?? DEFAULTS;
	const add = useRef<HTMLDetailsElement>(null);
	const form = useRef<HTMLFormElement>(null);
	const [saving, setSaving] = useState(false);
	const [failure, setFailure] = useState<string>();
	const field = (name: string) => form.current?.elements.namedItem(name) as HTMLInputElement;
	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		setSaving(true);
		setFailure(undefined);
		try {
			const rules = await api<BranchRules>("/branch-rules", { method: "PUT", body: JSON.stringify({ repo: field("repo").value.trim(), protect: patternList(field("protect").value) }) });
			form.current?.reset();
			if (add.current) add.current.open = false;
			answered(rules);
		} catch (failed) {
			setFailure((failed as Error).message);
		} finally {
			setSaving(false);
		}
	};
	return (
		<>
			<div className="settings-card">
				<div className="setting">
					<span className="setting-text">
						<span>Protected branches</span>
						<small id="branch-rules-defaults">{`Every repo: its default branch, ${defaults.join(", ")}. Tags and deletes are always refused.`}</small>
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
					// A new repo starts from the defaults, to edit from there.
					if (add.current?.open && !field("protect").value) field("protect").value = defaults.join(", ");
				}}
			>
				<summary>
					<Icon path={PLUS_ICON} size={16} />
					Protect a repo's branches
				</summary>
				<form id="branch-rules-form" className="connector-form" noValidate ref={form} onSubmit={submit}>
					<label>
						Repo
						<input name="repo" required placeholder="owner/name" autoComplete="off" autoCapitalize="off" spellCheck={false} />
					</label>
					<label>
						Protected branches
						<input name="protect" required autoComplete="off" autoCapitalize="off" spellCheck={false} />
						<small>Comma-separated. * matches within one part of a name, ** across /. The repo's default branch is protected whatever this says.</small>
					</label>
					<p id="branch-rules-error" className="connector-error" role="alert" hidden={failure === undefined}>
						{failure}
					</p>
					<button type="submit" className="primary" disabled={saving}>
						Save
					</button>
				</form>
			</details>
			<p id="branch-rules-note" className="sheet-note connectors-warn" hidden={!error}>
				{error ? `Could not load protected branches: ${error.message}` : ""}
			</p>
		</>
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
		} catch (failed) {
			setFailure((failed as Error).message);
			setRunning(undefined);
		}
	};
	return (
		<li className="branch-rule">
			<span className="branch-rule-repo">{repo}</span>
			<input ref={input} defaultValue={protect.join(", ")} autoComplete="off" spellCheck={false} autoCapitalize="off" aria-label={`Protected branches in ${repo}`} />
			<button type="button" className="primary" disabled={running === "save"} onClick={() => run("save", { method: "PUT", body: JSON.stringify({ repo, protect: patternList(input.current?.value ?? "") }) })}>
				Save
			</button>
			<button
				type="button"
				className="ghost"
				disabled={running === "reset"}
				onClick={() =>
					askToConfirm({
						title: `Reset ${repo} to the defaults?`,
						body: `Its own list (${protect.join(", ")}) is deleted, and every repo's defaults protect it instead.`,
						action: "Reset",
						run: () => run("reset", { method: "DELETE" }),
					})
				}
			>
				Reset to defaults
			</button>
			<p className="connector-error" role="alert" hidden={failure === undefined}>
				{failure}
			</p>
		</li>
	);
}
