import { useStore } from "zustand";
import { confirming, confirmNow, dismissConfirm } from "./confirm.ts";
import { Dialog } from "./Dialog.tsx";
import { KeepWords } from "./KeepWords.tsx";

/** On a phone it is a bottom sheet (style.css), so a tap on the scrim cancels as a sheet's does */
export function ConfirmDialog() {
	const { ask, busy, failed } = useStore(confirming);
	return (
		<Dialog id="confirm" className="token chat-delete confirm-dialog" role="alertdialog" aria-labelledby="confirm-title" aria-describedby="confirm-text" open={ask !== undefined} onClose={dismissConfirm} closeOnBackdrop>
			<form method="dialog">
				<p id="confirm-title" className="token-title">
					<KeepWords text={ask?.title ?? ""} />
				</p>
				<p id="confirm-text">
					<KeepWords text={ask?.body ?? ""} />
				</p>
				{failed !== undefined && (
					<p className="token-error" role="alert">
						{failed}
					</p>
				)}
				<div className="chat-delete-actions">
					<button type="submit" value="cancel" className="ghost" autoFocus>
						{ask?.keep ?? "Cancel"}
					</button>
					<button type="button" className="danger-button" disabled={busy} onClick={() => void confirmNow()}>
						{ask?.action}
					</button>
				</div>
			</form>
		</Dialog>
	);
}
