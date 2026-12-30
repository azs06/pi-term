/*
 * Where a chat's tools run (docs/multi-device.md). A move the agent would need a card for asks the card's question here
 * first, and Move again approves it. "Automatic" has the chat follow the primary; a machine picked by name is the
 * chat's own, where it stays while that sleeps too.
 */
import { type FormEvent, useEffect } from "react";
import { useStore } from "zustand";
import { machineLabel } from "../../state.js";
import { useConv, useShallow } from "../../store/hooks.ts";
import { Dialog } from "../common/Dialog.tsx";
import { AUTO_MACHINE, canMove, chipText, sheetOptions, WORKSPACE } from "./machines.ts";
import { closeMachineSheet, machineSheet, makePrimary, submitMove } from "./sheet.ts";

export function MachineSheet() {
	const { open, picked, ask, busy, error, conversationId } = useStore(machineSheet);
	const { runners, machine, focusId } = useConv(useShallow((c) => ({ runners: c.runners, machine: c.machine, focusId: c.focusId })));
	// The chat it was opened for is no longer shown (another opened meanwhile): its machine isn't the one here.
	const shown = open && machine !== null && conversationId === focusId;
	useEffect(() => {
		if (open && !shown) closeMachineSheet();
	}, [open, shown]);
	const name = (id: string) => (id === "cloud" ? "the cloud machine" : id === WORKSPACE ? "the cloud workspace" : id === AUTO_MACHINE ? (machine?.own ? `${machineLabel(runners, machine.own)} while it's awake` : "your primary machine while it's awake") : machineLabel(runners, id));
	const options = machine ? sheetOptions(runners, machine) : [];
	// Nothing picked yet: where the chat is now.
	const chosen = picked ?? options.find((o) => o.current)?.id;
	// On a machine picked by name the chat stays while it sleeps; "Automatic" doesn't.
	const stays = picked !== undefined && !options.find((o) => o.id === picked)?.current && picked !== "cloud" && picked !== AUTO_MACHINE && picked !== WORKSPACE;
	const now = machine ? chipText(runners, machine) : undefined;
	const leavingCloud = machine?.handoff === true && picked !== undefined && picked !== "cloud" && picked !== WORKSPACE;
	const submit = (event: FormEvent) => {
		event.preventDefault();
		void submitMove(name, (id) => {
			const runner = runners.find((r) => r.runnerId === id && r.runnerId !== "cloud");
			return runner === undefined || runner.online ? "" : runner.needsUpdate ? ", once it is updated" : ", once it is awake";
		});
	};
	return (
		<Dialog id="machine-sheet" className="token machine-sheet" aria-labelledby="machine-sheet-title" open={shown} closeOnBackdrop onClose={() => closeMachineSheet()}>
			{ask ? (
				// The approval: use_machine's card, asked before the move is made.
				<form onSubmit={submit} aria-busy={busy}>
					<p id="machine-sheet-title" className="token-title">
						{ask.what}
					</p>
					{ask.detail.split("\n").map((line) => (
						<p key={line} className="machine-sheet-detail">
							{line}
						</p>
					))}
					{error && <p className="token-error">{error}</p>}
					<div className="chat-delete-actions">
						<button type="button" className="ghost" onClick={() => machineSheet.setState({ ask: undefined, error: undefined })}>
							Back
						</button>
						<button type="submit" className="primary" disabled={busy}>
							Move
						</button>
					</div>
				</form>
			) : (
				<form onSubmit={submit} aria-busy={busy}>
					<p id="machine-sheet-title" className="token-title">
						This chat's machine
					</p>
					{now && (
						<p className="machine-sheet-now">
							{now.note ? `${now.name} now (${now.note}). ` : ""}A move takes effect from the next run.
						</p>
					)}
					{machine?.locked === "project" && <p className="machine-sheet-note">A project is open, which keeps this chat on the cloud machine. Close it to move the chat.</p>}
					<div className="machine-options" role="radiogroup" aria-label="Machines">
						{options.map((option) => (
							<div key={option.id} className="machine-option" data-current={option.current ? "" : undefined} data-unavailable={option.disabled ? "" : undefined}>
								<label>
									<input type="radio" name="machine" value={option.id} checked={chosen === option.id} disabled={busy || option.disabled !== undefined} onChange={() => machineSheet.setState({ picked: option.id, error: undefined })} />
									<span className="machine-option-main">
										<span className="machine-name-line">
											<span className="machine-name">{option.name}</span>
											{option.primary && <span className="machine-tag">Primary</span>}
											{option.restricted && <span className="machine-tag machine-tag-restricted">Restricted</span>}
											{option.current && <span className="machine-tag machine-tag-current">This chat</span>}
										</span>
										<span className="machine-option-meta">{[option.disabled ?? option.state, option.version].filter(Boolean).join(" · ")}</span>
									</span>
								</label>
								{option.id !== "cloud" && option.id !== AUTO_MACHINE && option.id !== WORKSPACE && !option.primary && !option.restricted && (
									<button type="button" className="text-button machine-make-primary" disabled={busy} onClick={() => void makePrimary(option.id, option.name)}>
										Make primary
									</button>
								)}
							</div>
						))}
					</div>
					{stays && <p className="machine-sheet-note">The chat stays there while it sleeps too.</p>}
					{leavingCloud && <p className="machine-sheet-note">This chat's work is on the cloud machine, so moving it off copies that work into your workspace first. The agent asks you on a card, with what will be copied.</p>}
					{error && <p className="token-error">{error}</p>}
					<div className="chat-delete-actions">
						<button type="button" className="ghost" onClick={() => closeMachineSheet()}>
							Cancel
						</button>
						<button type="submit" className="primary" disabled={busy || !canMove(options, picked)}>
							Move
						</button>
					</div>
				</form>
			)}
		</Dialog>
	);
}
