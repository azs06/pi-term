/**
 * Telegram as a second way to reach pi-term: the user messages their own bot, and pi-term answers there; scheduled-job
 * reports, GitHub cards, reminders, and approvals arrive there too. Only the user's own chat (TELEGRAM_CHAT_ID) is
 * heard. Telegram calls the webhook with the secret it was given (`secret_token` at setWebhook); the Worker checks it.
 */

export type TelegramConfig = { readonly token: string; readonly chatId: string; readonly fetch?: typeof fetch };

/** Telegram's limit is 4096 characters a message; split longer text on line breaks where possible. */
export function chunks(text: string, size = 4000): string[] {
	const out: string[] = [];
	let rest = text.trim();
	while (rest.length > size) {
		const cut = rest.lastIndexOf("\n", size) > size / 2 ? rest.lastIndexOf("\n", size) : size;
		out.push(rest.slice(0, cut).trimEnd());
		rest = rest.slice(cut).trimStart();
	}
	if (rest) out.push(rest);
	return out;
}

/** What the user wrote, if this update is a text message in their own chat. */
export function incomingText(update: unknown, chatId: string): { updateId: number; text: string } | { updateId: number; other: string } | undefined {
	const u = update as { update_id?: number; message?: { chat?: { id?: number | string; type?: string }; text?: string; photo?: unknown; voice?: unknown; document?: unknown } };
	const message = u?.message;
	// Anything not a message object (null, say) is an update to ignore: thrown on, the Worker's 500 would have Telegram
	// send it again and again.
	if (typeof u?.update_id !== "number" || typeof message !== "object" || message === null) return undefined;
	if (String(message.chat?.id) !== chatId || message.chat?.type !== "private") return undefined;
	if (typeof message.text === "string" && message.text.trim() !== "") return { updateId: u.update_id, text: message.text };
	return { updateId: u.update_id, other: message.photo ? "photo" : message.voice ? "voice message" : message.document ? "file" : "message" };
}

/** Constant-time comparison of the webhook's secret header. */
export function secretMatches(given: string | null, expected: string): boolean {
	if (given === null || given.length !== expected.length) return false;
	let diff = 0;
	for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
	return diff === 0;
}

export class Telegram {
	constructor(private readonly config: TelegramConfig) {}

	get chatId(): string {
		return this.config.chatId;
	}

	/** Send text to the user's chat, in parts if long. Never throws: a failed message must not fail what it reports. */
	async send(text: string): Promise<boolean> {
		const fetcher = this.config.fetch ?? ((input, init) => fetch(input, init));
		let ok = true;
		for (const part of chunks(text)) {
			try {
				const response = await fetcher(`https://api.telegram.org/bot${this.config.token}/sendMessage`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ chat_id: this.config.chatId, text: part, link_preview_options: { is_disabled: true } }),
				});
				if (!response.ok) {
					ok = false;
					console.warn(`telegram: ${response.status} ${(await response.text()).slice(0, 200)}`);
				}
			} catch (error) {
				ok = false;
				console.warn(`telegram: ${String(error)}`);
			}
		}
		return ok;
	}
}
