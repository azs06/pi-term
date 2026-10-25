/** #agent-delete: deleting an agent, confirmed. Stub: the region's static markup from index.html until it is ported. */
export function AgentDeleteDialog() {
	return (
		<dialog id="agent-delete" className="token chat-delete" aria-labelledby="agent-delete-title">
			<form method="dialog">
				<p id="agent-delete-title" className="token-title"></p>
				<p>Its chat, notes and schedule are deleted.</p>
				<div className="chat-delete-actions">
					<button type="submit" value="cancel" className="ghost">Cancel</button>
					<button type="submit" value="delete" className="danger-button">Delete</button>
				</div>
			</form>
		</dialog>
	);
}
