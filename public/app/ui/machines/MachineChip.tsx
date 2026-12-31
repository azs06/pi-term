import { useConv, useShallow, useTab } from "../../store/hooks.ts";
import { checkoutWords, whyWords } from "./folders.ts";
import { chipText, showsMachineChip } from "./machines.ts";
import { openMachineSheet } from "./sheet.ts";

export function MachineChip() {
	const tab = useTab();
	const { runners, machine, focusId } = useConv(useShallow((c) => ({ runners: c.runners, machine: c.machine, focusId: c.focusId })));
	if (tab !== "agent" || !showsMachineChip(runners, machine)) return null;
	const { name, note, state } = chipText(runners, machine!);
	const checkout = checkoutWords(machine);
	const words = [name, note, checkout].filter(Boolean).join(", ");
	// In fewer words than the sheet, so it fits a phone.
	const why = !note && checkout && machine?.checkout?.own === false && machine.checkout.why ? (machine.checkout.why === "dirty" ? "your folder has changes" : whyWords(machine.checkout.why)) : undefined;
	return (
		<button
			type="button"
			id="machine-chip"
			className="changes-chip machine-chip"
			data-state={state}
			aria-haspopup="dialog"
			aria-label={`Where this chat runs: ${words}`}
			title={checkout ? `Where this chat runs: ${words}` : "Where this chat runs"}
			onClick={() => openMachineSheet(focusId)}
		>
			<span className="device-dot" data-state={state} aria-hidden="true"></span>
			<span className="machine-chip-name">{name}</span>
			{note && <span className="machine-chip-note">{note}</span>}
			{!note && checkout && <span className="machine-chip-note machine-chip-checkout">{checkoutWords(machine, true)}</span>}
			{why && <span className="machine-chip-why">{why}</span>}
		</button>
	);
}
