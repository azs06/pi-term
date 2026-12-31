/*
 * Where a chat's tools run (docs/where-it-runs.md). A move the agent would need a card for asks the card's question here
 * first, and Move again approves it. On Auto the chat goes by its agent's setting; a runner picked by name is the
 * chat's own, where it stays while that sleeps too. A sandbox being started is shown until it is ready.
 */
import { type FormEvent, useEffect, useRef } from "react";
import { useStore } from "zustand";
import { machineLabel } from "../../state.js";
import { useConv, useShallow } from "../../store/hooks.ts";
import { Dialog } from "../common/Dialog.tsx";
import { StatusIcon } from "../common/Icon.tsx";
import { checkoutWords } from "./folders.ts";
import { AUTO, canMove, currentPlace, runsOn, SANDBOX, type SandboxStart, sandboxStart, wherePlaces } from "./machines.ts";
import { PlacePicker } from "./PlacePicker.tsx";
import { closeMachineSheet, machineSheet, submitMove } from "./sheet.ts";

const START_WORDS = { starting: "Starting the sandbox… 2 to 3 minutes", restoring: "Restoring the sandbox's files…", ready: "The sandbox is ready" };

export function MachineSheet() {
	const { open, picked, ask, asked, busy, error, conversationId } = useStore(machineSheet);
	const { runners, machine, focusId } = useConv(useShallow((c) => ({ runners: c.runners, machine: c.machine, focusId: c.focusId })));
	// The chat it was opened for is no longer shown (another opened meanwhile): its machine isn't the one here.
	const shown = open && machine !== null && conversationId === focusId;
	useEffect(() => {
		if (open && !shown) closeMachineSheet();
	}, [open, shown]);
	// A dialog focuses its first control, which would be Auto wherever the chat is.
	const form = useRef<HTMLFormElement>(null);
	useEffect(() => {
		if (shown) form.current?.querySelector<HTMLInputElement>("input:checked")?.focus();
	}, [shown]);
	const start = shown ? sandboxStart(machine, asked) : undefined;
	const view = machine?.sandbox;
	// The server's first word of the start asked for here: from then on what it says is shown as it is.
	const news = asked !== undefined && !asked.seen && view !== undefined && view.state !== "asleep" && !(view.state === "failed" && view.at === asked.at);
	useEffect(() => {
		if (news) machineSheet.setState({ asked: { ...asked, seen: true } });
	}, [news, asked]);

	const runnerOf = (place: string) => runners.find((r) => `runner:${r.runnerId}` === place);
	const name = (place: string) => (place === AUTO ? "Auto" : place === SANDBOX ? "the sandbox" : machineLabel(runners, place.slice("runner:".length)));
	const options = machine ? wherePlaces(runners, machine, { session: machine.session === true }) : [];
	// Just sent there, before the server's frame says so.
	const current = asked ? SANDBOX : machine ? currentPlace(machine) : undefined;
	const now = machine ? runsOn(runners, machine) : undefined;
	const elsewhere = machine && !start && now && machine.machine !== machine.work ? now : undefined;
	const checkout = checkoutWords(machine);
	const leaving = machine?.handoff === true && picked !== undefined && picked !== SANDBOX && !(picked === AUTO && machine.place === "cloud");
	const offered = (id: string) => options.some((o) => o.id === id && o.disabled === undefined);
	const move = () =>
		void submitMove(name, (place) => {
			const runner = runnerOf(place);
			return runner === undefined || runner.online ? "" : runner.needsUpdate ? ", once it is updated" : ", once it is awake";
		});
	const submit = (event: FormEvent) => {
		event.preventDefault();
		move();
	};
	const go = (place: string) => {
		machineSheet.setState({ picked: place, error: undefined });
		move();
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
					{error && (
						<p className="token-error" role="alert">
							{error}
						</p>
					)}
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
				<form ref={form} onSubmit={submit} aria-busy={busy}>
					<p id="machine-sheet-title" className="token-title">
						Where this chat runs
					</p>
					{elsewhere && (
						<p className="machine-sheet-now">
							Now on {elsewhere.name === "Sandbox" ? "the sandbox" : elsewhere.name}
							{elsewhere.why ? ` (${elsewhere.why})` : ""}.
						</p>
					)}
					{checkout && <p className="machine-sheet-now machine-sheet-checkout">{machine?.checkout?.own ? <code>{checkout}</code> : checkout}</p>}
					{machine?.locked === "project" && <p className="machine-sheet-note">Close the open project to move this chat.</p>}
					<div role="status">{start && <Start start={start} />}</div>
					{start?.state === "failed" && offered(SANDBOX) && (
						<div className="sandbox-start-actions">
							<button type="button" disabled={busy} onClick={() => go(SANDBOX)}>
								Try again
							</button>
							{offered(AUTO) && (
								<button type="button" className="ghost" disabled={busy} onClick={() => go(AUTO)}>
									Use Auto
								</button>
							)}
						</div>
					)}
					<PlacePicker options={options} value={picked ?? current} disabled={busy} label="Where this chat runs" onChange={(id) => machineSheet.setState({ picked: id, error: undefined })} onSettings={closeMachineSheet} />
					{picked !== undefined && picked !== current && runnerOf(picked) && <p className="machine-sheet-note">The chat stays there while it sleeps too.</p>}
					{leaving && <p className="machine-sheet-note">The agent copies this chat's work out of the sandbox first, and asks you on a card.</p>}
					{error && (
						<p className="token-error" role="alert">
							{error}
						</p>
					)}
					<div className="chat-delete-actions">
						<button type="button" className="ghost" onClick={() => closeMachineSheet()}>
							{start ? "Close" : "Cancel"}
						</button>
						<button type="submit" className="primary" disabled={busy || !canMove(options, current, picked)}>
							Move
						</button>
					</div>
				</form>
			)}
		</Dialog>
	);
}

function Start({ start }: { start: SandboxStart }) {
	return (
		<p className="sandbox-start" data-state={start.state}>
			<StatusIcon tone={start.state === "failed" ? "fail" : start.state === "ready" ? "ok" : "run"} />
			<span>{start.state === "failed" ? start.reason : START_WORDS[start.state]}</span>
		</p>
	);
}
