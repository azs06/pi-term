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
