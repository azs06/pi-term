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

/** How Telegram's API is reached to register the webhook. A test supplies its own. */
export const telegramApi: { fetch: typeof fetch } = { fetch: (input, init) => fetch(input, init) };

const REGISTERED_KEY = "telegram-webhook-registered";

/**
 * Tells Telegram where the bot's updates go and the secret to send with each, when the bot, the secret or the address
 * is not what was last registered: a secret or token changed in Settings needs no `setWebhook` by hand. What was
 * registered is kept as a hash, never the values. Returns whether Telegram was told; it throws when Telegram refuses or
 * can't be reached (nothing is recorded, so the next start tries again), with no token or secret in what it says.
 */
export async function registerWebhook(kv: { get<T>(key: string): T | undefined; put(key: string, value: unknown): void }, bot: { readonly token: string; readonly secret: string; readonly publicUrl: string }): Promise<boolean> {
	const url = new URL("/telegram/webhook", bot.publicUrl);
	// Telegram calls only HTTPS, and takes as a secret only these characters.
	if (url.protocol !== "https:" || !/^[A-Za-z0-9_-]{1,256}$/.test(bot.secret)) return false;
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([bot.token, bot.secret, url.href])));
	const stamp = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
	if (kv.get<string>(REGISTERED_KEY) === stamp) return false;
	let response: Response;
	try {
		response = await telegramApi.fetch(`https://api.telegram.org/bot${bot.token}/setWebhook`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: url.href, secret_token: bot.secret }) });
	} catch {
		// The failure's own words may hold the address asked, which holds the token.
		throw new Error("Telegram could not be reached");
	}
	if (!response.ok) throw new Error(`Telegram answered ${response.status}`);
	kv.put(REGISTERED_KEY, stamp);
	return true;
}

export class Telegram {
	constructor(private readonly config: TelegramConfig) {}

	get chatId(): string {
		return this.config.chatId;
	}

	/** Never throws: a failed message must not fail what it reports. */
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
