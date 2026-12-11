import { useStore } from "zustand";
import { Dialog } from "../common/Dialog.tsx";
import { answerDelete, sheetStore } from "./sheet.ts";

export function AgentDeleteDialog() {
	const deleting = useStore(sheetStore, (s) => s.deleting);
	return (
		<Dialog id="agent-delete" className="token chat-delete" aria-labelledby="agent-delete-title" open={deleting !== undefined} onClose={(answer) => void answerDelete(answer)} closeOnBackdrop>
			<form method="dialog">
				<p id="agent-delete-title" className="token-title">
					{deleting ? `Delete ${deleting.name}?` : ""}
				</p>
				<p>Its chat, notes and schedule are deleted.</p>
				<div className="chat-delete-actions">
					<button type="submit" value="cancel" className="ghost">Cancel</button>
					<button type="submit" value="delete" className="danger-button">Delete</button>
				</div>
			</form>
		</Dialog>
	);
}
