/*
 * Where a project's coding sessions work on each runner (docs/folder-access.md): the user's folder, or a copy. The server
 * says which (GET /projects/<id>/folders); one without that route leaves what the project itself says.
 */
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { machineLabel, ownMachines } from "../../state.js";
import { useConv } from "../../store/hooks.ts";
import type { Project } from "../../store/projects.ts";
import { api, qk, queryClient } from "../../store/queries.ts";
import { copyWords, whyWords } from "../machines/folders.ts";
import { projectFoldersQuery, refetchProjects, type RunnerFolderUse } from "./data.ts";
import { CardHead } from "./parts.tsx";

export function ProjectFolders({ project }: { project: Project }) {
	const runners = useConv((c) => c.runners);
	const { data, isPending } = useQuery(projectFoldersQuery(project.id));
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<{ runnerId: string; text: string }>();
	useEffect(() => setFailure(undefined), [project.id]);

	const answers = new Map(data?.map((each) => [each.runnerId, each]));
	const rows = ownMachines([...runners]).filter((r) => !r.restricted && (r.online || r.state !== "never" || answers.has(r.runnerId)));
	if (rows.length === 0) return null;

	// One change at a time: each sends the whole list, so a second would be made from the one before the first.
	const change = async (runnerId: string, body: Pick<Project, "copyOn" | "localPaths">) => {
		setBusy(true);
		setFailure(undefined);
		try {
			await api(`/projects/${project.id}`, { method: "PATCH", body: JSON.stringify(body) });
			await Promise.all([refetchProjects(), queryClient.refetchQueries({ queryKey: qk.project(project.id, "folders") })]);
		} catch (failed) {
			setFailure({ runnerId, text: (failed as Error).message });
		} finally {
			setBusy(false);
		}
	};
	return (
		<>
			<CardHead title="Folders" />
			<ul className="project-folders">
				{rows.map(({ runnerId, online }) => (
					<FolderRow
						key={runnerId}
						name={machineLabel([...runners], runnerId)}
						online={online}
						saved={project.localPaths?.[runnerId]}
						answer={answers.get(runnerId)}
						// What a session would use isn't guessed before the server says, nor for a runner it knows nothing of.
						known={data === null}
						asking={isPending}
						busy={busy}
						failure={failure?.runnerId === runnerId ? failure.text : undefined}
						onCopy={(on) => {
							const others = (project.copyOn ?? []).filter((id) => id !== runnerId);
							void change(runnerId, { copyOn: on ? [...others, runnerId] : others });
						}}
						onPick={(path) => void change(runnerId, { localPaths: { ...project.localPaths, [runnerId]: path } })}
					/>
				))}
			</ul>
		</>
	);
}

type RowProps = {
	name: string;
	online: boolean;
	/** The folder set on the project for this runner. */
	saved?: string;
	answer?: RunnerFolderUse;
	/** The server has no such route: `saved`, else a copy, is all there is. */
	known: boolean;
	asking: boolean;
	busy: boolean;
	failure?: string;
	onCopy: (on: boolean) => void;
	onPick: (path: string) => void;
};

function FolderRow({ name, online, saved, answer, known, asking, busy, failure, onCopy, onPick }: RowProps) {
	const copy = answer?.copy === true;
	const folder = copy ? undefined : answer ? answer.folder : saved;
	const clones = answer?.clones ?? [];
	const paths = [...new Set([...(folder ? [folder] : []), ...clones.map((clone) => clone.path)])];
	const unguarded = answer !== undefined && !answer.guardsGit && !folder && !copy;
	// A runner that could guard git but doesn't now says why; an update wouldn't change it.
	const off = unguarded && answer.why !== undefined && answer.why !== "outdated" ? answer.why : undefined;
	const old = unguarded && off === undefined;
	const choice = !copy && !unguarded && paths.length > 1;
	const picked = folder ?? (saved !== undefined && paths.includes(saved) ? saved : "");
	const reason = (path: string) => {
		const clone = clones.find((each) => each.path === path);
		return clone?.why ?? (clone?.dirty ? "dirty" : undefined);
	};
	const looked = picked ? [picked] : paths;
	// The reason all of them share.
	const reasons = new Set(looked.map(reason));
	const words = answer || known ? copyWords(off ? off : !copy && !old && reasons.size === 1 ? [...reasons][0] : undefined) : online && asking ? "…" : undefined;
	return (
		<li className="project-folder">
			<span className="project-folder-main">
				<span className="project-folder-runner">
					{name}
					{!online && <span className="project-folder-state"> asleep</span>}
				</span>
				{choice && (
					<select className="project-folder-choice" aria-label={`Folder on ${name}`} value={picked} disabled={busy} onChange={(event) => onPick(event.currentTarget.value)}>
						{!picked && (
							<option value="" disabled>
								Choose a folder
							</option>
						)}
						{paths.map((path) => {
							const why = clones.find((clone) => clone.path === path)?.why;
							return (
								<option key={path} value={path} disabled={why !== undefined}>
									{why ? `${path} (${whyWords(why) ?? "a copy"})` : path}
								</option>
							);
						})}
					</select>
				)}
				{folder ? !choice && <code className="project-folder-path">{folder}</code> : words && <span className="project-folder-copy">{words}</span>}
				{old && (
					<small className="project-folder-state">
						Update it to work in your folder: <code>pt update</code>
					</small>
				)}
			</span>
			{answer && !unguarded && (
				<label className="project-folder-switch">
					<span aria-hidden="true">Always use a copy</span>
					<input type="checkbox" className="switch" role="switch" aria-label={`Always use a copy on ${name}`} checked={copy} disabled={busy} onChange={(event) => onCopy(event.currentTarget.checked)} />
				</label>
			)}
			{failure && (
				<small className="folder-error" role="alert">
					{failure}
				</small>
			)}
		</li>
	);
}
