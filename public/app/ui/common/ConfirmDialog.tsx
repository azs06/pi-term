import { useStore } from "zustand";
import { confirming, confirmNow, dismissConfirm } from "./confirm.ts";
import { Dialog } from "./Dialog.tsx";

/** #confirm: the question confirm.ts asks, in the look of a chat's delete: Cancel first (focused), then the red action. */
export function ConfirmDialog() {
	const { ask, busy, failed } = useStore(confirming);
	return (
		<Dialog id="confirm" className="token chat-delete confirm-dialog" role="alertdialog" aria-labelledby="confirm-title" aria-describedby="confirm-text" open={ask !== undefined} onClose={dismissConfirm}>
			<form method="dialog">
				<p id="confirm-title" className="token-title">
					{ask?.title}
				</p>
				<p id="confirm-text">{ask?.body}</p>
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
