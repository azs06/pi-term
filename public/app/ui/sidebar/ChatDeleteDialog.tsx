import { useStore } from "zustand";
import { Dialog } from "../common/Dialog.tsx";
import { chatName, deleteChat, deleting } from "./chats.ts";

/** #chat-delete: deleting a chat, confirmed, as ChatGPT and Claude do (a chat's ⋯ menu → Delete). */
export function ChatDeleteDialog() {
	const chat = useStore(deleting, (d) => d.chat);
	const open = useStore(deleting, (d) => d.open);
	return (
		<Dialog
			id="chat-delete"
			className="token chat-delete surface-raised"
			aria-labelledby="chat-delete-title"
			open={open}
			closeOnBackdrop
			onClose={(answer) => {
				// The chat the dialog was opened for; its words stay in it as it goes.
				const asked = deleting.getState().chat;
				deleting.setState({ open: false });
				if (answer === "delete" && asked) void deleteChat(asked);
			}}
		>
			<form method="dialog">
				<p id="chat-delete-title" className="token-title">Delete chat?</p>
				<p id="chat-delete-text">{chat ? `This deletes "${chatName(chat)}".` : ""}</p>
				<p className="chat-delete-note">Deleted chats are hidden now and removed from storage later.</p>
				<div className="chat-delete-actions">
					<button type="submit" value="cancel" className="ghost">Cancel</button>
					<button type="submit" value="delete" className="danger-button">Delete</button>
				</div>
			</form>
		</Dialog>
	);
}
