/** #chat-delete: deleting a chat, confirmed. Stub: the region's static markup from index.html until it is ported. */
export function ChatDeleteDialog() {
	return (
		<dialog id="chat-delete" className="token chat-delete" aria-labelledby="chat-delete-title">
			<form method="dialog">
				<p id="chat-delete-title" className="token-title">Delete chat?</p>
				<p id="chat-delete-text"></p>
				<p className="chat-delete-note">Deleted chats are hidden now and removed from storage later.</p>
				<div className="chat-delete-actions">
					<button type="submit" value="cancel" className="ghost">Cancel</button>
					<button type="submit" value="delete" className="danger-button">Delete</button>
				</div>
			</form>
		</dialog>
	);
}
