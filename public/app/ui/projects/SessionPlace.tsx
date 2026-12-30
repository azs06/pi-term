/* Where a project's next coding sessions run (docs/where-it-runs.md), picked in its task box and kept for the project. */
import { useEffect, useMemo, useRef, useState } from "react";
import { useConv, useSandbox } from "../../store/hooks.ts";
import type { Project } from "../../store/projects.ts";
import { Dialog } from "../common/Dialog.tsx";
import { AUTO, wherePlaces } from "../machines/machines.ts";
import { PlacePicker } from "../machines/PlacePicker.tsx";
import { clearSessionError, local, placePicked, startSession, unfitRunners, useLocal, withKey } from "./data.ts";

export function SessionPlace({ project, busy }: { project: Project; busy: boolean }) {
	const { id } = project;
	const runners = useConv((c) => c.runners);
	const sandbox = useSandbox();
	const cloud = useConv((c) => (c.machine ? c.machine.cloud === true : undefined));
	const stored = useLocal((s) => s.sessionPlaces[id]);
	const [open, setOpen] = useState(false);
	const options = useMemo(() => wherePlaces(runners, undefined, { session: true, sandbox, unfit: unfitRunners(project, runners) }), [runners, sandbox, project]);
	const value = placePicked(stored, runners, cloud) || AUTO;
	const picked = options.find((o) => o.id === value);
	// A dialog focuses its first control, which would be Auto whatever is picked.
	const body = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (open) body.current?.querySelector<HTMLInputElement>("input:checked")?.focus();
	}, [open]);
	// Nothing to pick besides Auto, or not known yet.
	if (value === AUTO && !cloud && !options.some((o) => o.group === "runner")) return null;
	const name = picked?.name ?? "Auto";
	const title = `Where coding sessions in ${project.name} run`;
	const close = () => setOpen(false);
	return (
		<>
			<button type="button" className="session-place" aria-haspopup="dialog" aria-label={`${title}: ${name}`} title={title} disabled={busy} onClick={() => setOpen(true)}>
				<span className="session-place-name">{name}</span>
			</button>
			<Dialog className="token machine-sheet" aria-label={title} open={open} closeOnBackdrop onClose={close}>
				{open && (
					<div ref={body}>
						<p className="token-title">Where coding sessions run</p>
						<PlacePicker
							options={options}
							value={value}
							label={title}
							onChange={(place) => {
								clearSessionError(id);
								local.setState((s) => ({ sessionPlaces: withKey(s.sessionPlaces, id, place === AUTO ? undefined : place) }));
							}}
							onSettings={close}
						/>
						{value !== AUTO && <p className="machine-sheet-note">Send starts a chat, which doesn’t use this.</p>}
						<div className="chat-delete-actions">
							<button type="button" className="ghost" onClick={close}>
								Done
							</button>
							<button
								type="button"
								className="primary"
								disabled={busy || picked?.disabled !== undefined}
								onClick={() => {
									close();
									void startSession(project, local.getState().sessionDrafts[id] ?? "");
								}}
							>
								Start coding session
							</button>
						</div>
					</div>
				)}
			</Dialog>
		</>
	);
}
