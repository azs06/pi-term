/*
 * Above the composer, in the chips' row (App.tsx, with ChangesChip and PublishedChip): the machine the chat's tools use,
 * a tap away from its sheet (MachineSheet.tsx). Only while several machines of the user's are paired: with one (the
 * Mac) and the cloud machine the row looks as it always did.
 */
import { useConv, useShallow, useTab } from "../../store/hooks.ts";
import { chipText, showsMachineChip } from "./machines.ts";
import { openMachineSheet } from "./sheet.ts";

export function MachineChip() {
	const tab = useTab();
	const { runners, machine, focusId } = useConv(useShallow((c) => ({ runners: c.runners, machine: c.machine, focusId: c.focusId })));
	if (tab !== "agent" || !showsMachineChip(runners, machine)) return null;
	const { name, note, state } = chipText(runners, machine!);
	return (
		<button
			type="button"
			id="machine-chip"
			className="changes-chip machine-chip"
			data-state={state}
			aria-haspopup="dialog"
			title={`This chat's tools run on ${name}${note ? ` (${note})` : ""}: move it, or choose the primary machine`}
			onClick={() => openMachineSheet(focusId)}
		>
			<span className="device-dot" data-state={state} aria-hidden="true"></span>
			<span className="machine-chip-name">{name}</span>
			{note && <span className="machine-chip-note">{note}</span>}
		</button>
	);
}
