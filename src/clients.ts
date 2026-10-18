import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { type AgentEvent, type AgentEventStream, type Conversation, type Harness, watchEvents } from "@earendil-works/pi-durable";
import { type Photo, validPhotos } from "./photos.ts";
import { cleanLabel, deviceId, type DeviceKind, deviceKind, labelFromUserAgent } from "./push/devices.ts";
import { userReaction } from "./reactions.ts";

/**
 * Live clients (web app, `pt` CLI) on hibernatable WebSockets. Each socket gets its own pi-durable event stream:
 * a snapshot of the conversation, then batches of events derived from each commit.
 *
 * Streams live in memory, so they are lost when the object hibernates. Nothing changes while it sleeps, though, and
 * whatever wakes it calls `reattach()`, which gives every open socket a fresh snapshot (clients replace their state).
 *
 * A client names its device (`?device=<id>&kind=web|pwa|pt`), and says whether it is on screen (`presence`); a device
 * is viewing while one of its sockets is visible and was heard from lately. Notifications skip devices that are viewing.
 */

export type ClientToServer =
	| { readonly type: "submit"; readonly text: string; readonly requestId?: string; readonly steer?: boolean; readonly images?: readonly Photo[] }
	| { readonly type: "abort" }
	/** React to one of the agent's replies (transcript entry `entry`), or take it back (`on: false`); no run starts. */
	| { readonly type: "react"; readonly entry: number; readonly emoji: string; readonly on: boolean; readonly key?: string; readonly requestId?: string }
	/** Ask for current runner status: a Mac falling asleep sends no event, so clients poll while visible. */
	| { readonly type: "status" }
	/** Stop a live ticker and unpin its card (src/ticker/), from its × button. */
	| { readonly type: "ticker_stop"; readonly id: string; readonly requestId?: string }
	/** Whether the client is on screen: sent on connect and whenever that changes (tab hidden, window blurred, page left). */
	| { readonly type: "presence"; readonly visible: boolean }
	| { readonly type: "configure"; readonly model?: { provider: string; modelId: string }; readonly thinkingLevel?: string };

export type RunnerStatus = {
	readonly runnerId: string;
	readonly hostname: string;
	readonly online: boolean;
	readonly models: readonly string[];
};

/** A model offered in the app's picker. */
export type ModelChoice = {
	/** `provider/modelId`. */
	readonly value: string;
	readonly label: string;
	/** Runs through the Mac's own login (a ChatGPT subscription), with a fallback while it sleeps. */
	readonly viaMac: boolean;
	/** For a model via the Mac: the models that answer instead, in order, while the Mac can't (their labels). */
	readonly fallbacks?: readonly string[];
};

export type ServerToClient =
	| {
			readonly type: "snapshot";
			readonly snapshot: AgentEvent & { type: "snapshot" };
			readonly truncated: number;
			readonly runners: readonly RunnerStatus[];
			readonly choices: readonly ModelChoice[];
	  }
	| { readonly type: "events"; readonly events: readonly AgentEvent[] }
	| { readonly type: "runners"; readonly runners: readonly RunnerStatus[]; readonly choices: readonly ModelChoice[] }
	| { readonly type: "ack"; readonly requestId?: string; readonly submissionId?: number }
	| { readonly type: "error"; readonly requestId?: string; readonly message: string }
	/** Something the user should know that is not an error of theirs, e.g. a notes sync conflict. */
	| { readonly type: "notice"; readonly message: string }
	/** Outward actions waiting for the user's approval (src/approvals/), sent on attach and whenever the list changes. */
	| { readonly type: "approvals"; readonly pending: readonly unknown[] }
	/** What memory's compactor has spent in all (dollars), outside the chat's own usage; on attach and as it grows. */
	| { readonly type: "memory_spend"; readonly usd: number }
	/** The live ticker cards (src/ticker/), on attach and whenever one changes; `now` is the server's clock, for "updated Xs ago". */
	| { readonly type: "tickers"; readonly tickers: readonly unknown[]; readonly now: number };

export const CLIENT_TAG = "client";
/** Offered by the web app; the server selects it (other offered protocols may carry a bearer token). */
export const CLIENT_SUBPROTOCOL = "pi-term";

/** The close code for a socket whose device the user removed in Settings; the client may connect again, and is then new. */
export const DEVICE_REMOVED_CLOSE = 4010;

/**
 * How recently a visible socket must have been heard from to count as viewing. The app asks for runner status every 30s
 * while on screen, and `pt` attach pings every 30s (answered without waking the object), so this allows two misses.
 */
export const VIEWING_MS = 90_000;

export const deviceTag = (id: string) => `device:${id}`;

/** Kept on each client socket, so it survives hibernation. A socket without a device is an old client. */
type ClientAttachment = {
	readonly deviceId?: string;
	readonly kind?: DeviceKind;
	readonly autoLabel?: string;
	readonly visible: boolean;
	readonly heardAt: number;
	/** Set as a removed device's socket is closed, so its close doesn't write the record back. */
	readonly removed?: true;
};

/** Snapshots above this are trimmed from the oldest entries; WebSocket frames have a size limit. */
const MAX_SNAPSHOT_BYTES = 768 * 1024;

const context = BACKGROUND_CONTEXT;

function send(socket: WebSocket, message: ServerToClient): void {
	try {
		socket.send(JSON.stringify(message));
	} catch {
		// The socket closed; its close event cleans up.
	}
}

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

/** Drop the oldest entries until the snapshot fits, and report how many went. */
function fitSnapshot(snapshot: AgentEvent & { type: "snapshot" }): { snapshot: AgentEvent & { type: "snapshot" }; truncated: number } {
	let entries = snapshot.entries;
	let size = bytes(snapshot);
	if (size <= MAX_SNAPSHOT_BYTES) return { snapshot, truncated: 0 };
	const sizes = entries.map(bytes);
	let drop = 0;
	while (drop < entries.length - 1 && size > MAX_SNAPSHOT_BYTES) size -= sizes[drop++];
	entries = entries.slice(drop);
	return { snapshot: { ...snapshot, entries }, truncated: drop };
}

export class ClientHub {
	private readonly streams = new Map<WebSocket, AgentEventStream>();

	constructor(
		private readonly ctx: DurableObjectState,
		private readonly harness: () => Harness,
		private readonly conversation: () => Conversation,
		private readonly runners: () => RunnerStatus[],
		private readonly choices: () => ModelChoice[] = () => [],
	) {}

	accept(request: Request): Response {
		const [client, server] = Object.values(new WebSocketPair());
		const params = new URL(request.url).searchParams;
		const id = deviceId(params.get("device"));
		if (id === undefined) {
			this.ctx.acceptWebSocket(server, [CLIENT_TAG]);
			server.serializeAttachment({ visible: true, heardAt: Date.now() } satisfies ClientAttachment);
		} else {
			const kind = deviceKind(params.get("kind"));
			// pt names its host; a browser is known by its user agent.
			const autoLabel = cleanLabel(params.get("label"), 80) || labelFromUserAgent(request.headers.get("user-agent") ?? "");
			this.ctx.acceptWebSocket(server, [CLIENT_TAG, deviceTag(id)]);
			// Visible until it says otherwise: the app reports presence as soon as it connects.
			server.serializeAttachment({ deviceId: id, kind, autoLabel, visible: true, heardAt: Date.now() } satisfies ClientAttachment);
			this.onDevice(id, kind, autoLabel);
		}
		void this.attach(server);
		// Browsers fail the handshake unless the server picks one of the subprotocols they offered.
		const offered = (request.headers.get("sec-websocket-protocol") ?? "").split(",").map((p) => p.trim());
		const headers = offered.includes(CLIENT_SUBPROTOCOL) ? { "sec-websocket-protocol": CLIENT_SUBPROTOCOL } : undefined;
		return new Response(null, { status: 101, webSocket: client, headers });
	}

	/** Give every open client socket a fresh stream; call after the object wakes. */
	reattach(): void {
		for (const socket of this.ctx.getWebSockets(CLIENT_TAG)) {
			if (!this.streams.has(socket)) void this.attach(socket);
		}
	}

	isClient(socket: WebSocket): boolean {
		return this.ctx.getTags(socket).includes(CLIENT_TAG);
	}

	/** Set by the AgentDO: a device connected or reported presence (its record's last-seen time). */
	onDevice: (id: string, kind: DeviceKind, autoLabel: string) => void = () => {};

	/**
	 * The devices viewing now: a visible socket heard from within VIEWING_MS (a message, or a ping the runtime answered).
	 * `undefined` in the set stands for an old client without a device id; a socket with no attachment at all, from
	 * before devices, counts as viewing, since there is nothing to judge it by.
	 */
	viewing(now = Date.now()): Set<string | undefined> {
		const out = new Set<string | undefined>();
		for (const socket of this.ctx.getWebSockets(CLIENT_TAG)) {
			const attachment = socket.deserializeAttachment() as ClientAttachment | null;
			if (attachment === null) {
				out.add(undefined);
				continue;
			}
			const pinged = this.ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime() ?? 0;
			if (attachment.visible && now - Math.max(attachment.heardAt, pinged) < VIEWING_MS) out.add(attachment.deviceId);
		}
		return out;
	}

	/** Whether any device (or old client) is viewing: an answer on screen there needs no notification. */
	anyViewing(): boolean {
		return this.viewing().size > 0;
	}

	/** The devices with a socket open, and when each was last heard from. */
	online(): Map<string, number> {
		const out = new Map<string, number>();
		for (const socket of this.ctx.getWebSockets(CLIENT_TAG)) {
			const attachment = socket.deserializeAttachment() as ClientAttachment | null;
			if (attachment?.deviceId === undefined) continue;
			const heard = Math.max(attachment.heardAt, this.ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime() ?? 0);
			out.set(attachment.deviceId, Math.max(out.get(attachment.deviceId) ?? 0, heard));
		}
		return out;
	}

	/** Close a removed device's sockets. Its client may reconnect; that registers it again, as a new device. */
	disconnectDevice(id: string): void {
		for (const socket of this.ctx.getWebSockets(deviceTag(id))) {
			try {
				const attachment = socket.deserializeAttachment() as ClientAttachment | null;
				if (attachment !== null) socket.serializeAttachment({ ...attachment, removed: true } satisfies ClientAttachment);
				socket.close(DEVICE_REMOVED_CLOSE, "device removed");
			} catch {
				// Already closing.
			}
		}
	}

	/** Note that the socket was heard from, and what a presence message says; any message shows the client is there. */
	private heard(socket: WebSocket, visible?: boolean): void {
		const attachment = socket.deserializeAttachment() as ClientAttachment | null;
		if (attachment === null) return;
		socket.serializeAttachment({ ...attachment, heardAt: Date.now(), ...(visible !== undefined && { visible }) } satisfies ClientAttachment);
		if (visible !== undefined && attachment.deviceId !== undefined && !attachment.removed) this.onDevice(attachment.deviceId, attachment.kind ?? "web", attachment.autoLabel ?? "Browser");
	}

	broadcastApprovals(pending: readonly unknown[]): void {
		for (const socket of this.ctx.getWebSockets(CLIENT_TAG)) send(socket, { type: "approvals", pending });
	}

	/** Set by the AgentDO: the approvals waiting now, for a client that attaches. */
	pendingApprovals: () => readonly unknown[] = () => [];

	/** Set by the AgentDO: what memory's compactor has spent, for a client that attaches. */
	memorySpend: () => number = () => 0;

	broadcastMemorySpend(): void {
		const usd = this.memorySpend();
		for (const socket of this.ctx.getWebSockets(CLIENT_TAG)) send(socket, { type: "memory_spend", usd });
	}

	/** Set by the AgentDO: the live ticker cards, for a client that attaches. */
	tickers: () => readonly unknown[] = () => [];

	/** Set by the AgentDO: stops a ticker from the app. */
	stopTicker: (id: string) => Promise<unknown> = async () => undefined;

	broadcastTickers(): void {
		const tickers = this.tickers();
		for (const socket of this.ctx.getWebSockets(CLIENT_TAG)) send(socket, { type: "tickers", tickers, now: Date.now() });
	}

	broadcastNotice(message: string): void {
		for (const socket of this.ctx.getWebSockets(CLIENT_TAG)) send(socket, { type: "notice", message });
	}

	broadcastRunners(): void {
		const runners = this.runners();
		const choices = this.choices();
		for (const socket of this.ctx.getWebSockets(CLIENT_TAG)) send(socket, { type: "runners", runners, choices });
	}

	async message(socket: WebSocket, data: string | ArrayBuffer): Promise<void> {
		let message: ClientToServer;
		try {
			message = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));
		} catch {
			this.heard(socket);
			return send(socket, { type: "error", message: "malformed message" });
		}
		if (message?.type === "presence") return this.heard(socket, message.visible === true);
		this.heard(socket);
		const requestId = "requestId" in message ? message.requestId : undefined;
		try {
			const conversation = this.conversation();
			if (message.type === "submit") {
				const photos = validPhotos(message.images);
				if (typeof message.text !== "string" || (message.text.trim() === "" && photos.length === 0)) throw new Error("empty message");
				const content = photos.length > 0 ? await this.prepareInput(message.text, photos) : message.text;
				const submission = await conversation.submit(
					{ type: "input", content, requestId, whenBusy: message.steer ? "steer" : undefined },
					context,
				);
				await this.onSubmitted();
				await this.afterSubmit(message.text, requestId);
				return send(socket, { type: "ack", requestId, submissionId: submission.id as unknown as number });
			}
			if (message.type === "react") {
				await userReaction(conversation, message.entry, message.emoji, message.on, message.key, context);
				return send(socket, { type: "ack", requestId });
			}
			if (message.type === "ticker_stop") {
				await this.stopTicker(String(message.id));
				return send(socket, { type: "ack", requestId });
			}
			if (message.type === "status") return send(socket, { type: "runners", runners: this.runners(), choices: this.choices() });
			if (message.type === "abort") {
				await conversation.abort(context);
				return send(socket, { type: "ack" });
			}
			if (message.type === "configure") {
				await conversation.configure({ model: message.model, thinkingLevel: message.thinkingLevel as never }, context);
				return send(socket, { type: "ack" });
			}
			send(socket, { type: "error", message: `unknown message type` });
		} catch (error) {
			send(socket, { type: "error", requestId, message: error instanceof Error ? error.message : String(error) });
		}
	}

	/** Set by the AgentDO: the content of a message with photos (described first for a model that can't see them). */
	prepareInput: (text: string, photos: readonly Photo[]) => Promise<string | (TextContent | ImageContent)[]> = async (text, photos) => [
		{ type: "text", text },
		...photos.map((p) => ({ type: "image" as const, data: p.data, mimeType: p.mimeType })),
	];

	/** Set by the AgentDO: sees each message the user sent, once admitted (a forget confirmation). */
	afterSubmit: (text: string, requestId?: string) => Promise<unknown> | undefined = () => undefined;

	/** Set by the AgentDO: notices waiting for the next client to attach (a forget's outcome, after the restart). */
	takeNotices: () => string[] = () => [];

	/** Set by the AgentDO: keeps the object alive while the run it just admitted is working. */
	onSubmitted: () => Promise<void> = async () => {};

	closed(socket: WebSocket): void {
		// Its close is when it was last seen: a session open for hours sends no presence, and only presence touches the record.
		const attachment = socket.deserializeAttachment() as ClientAttachment | null;
		if (attachment?.deviceId !== undefined && !attachment.removed) this.onDevice(attachment.deviceId, attachment.kind ?? "web", attachment.autoLabel ?? "Browser");
		const stream = this.streams.get(socket);
		this.streams.delete(socket);
		void stream?.stop();
	}

	private async attach(socket: WebSocket): Promise<void> {
		try {
			const stream = await watchEvents(this.harness(), this.conversation().id, context);
			this.streams.set(socket, stream);
			const { snapshot, truncated } = fitSnapshot(stream.snapshot);
			send(socket, { type: "snapshot", snapshot, truncated, runners: this.runners(), choices: this.choices() });
			for (const message of this.takeNotices()) send(socket, { type: "notice", message });
			send(socket, { type: "approvals", pending: this.pendingApprovals() });
			send(socket, { type: "memory_spend", usd: this.memorySpend() });
			send(socket, { type: "tickers", tickers: this.tickers(), now: Date.now() });
			stream.start(async (events) => {
				// A stream that fell behind restarts from a snapshot; resend it trimmed like the first, then what follows.
				const restart = events.findLastIndex((event) => event.type === "snapshot");
				if (restart >= 0) {
					const fitted = fitSnapshot(events[restart] as AgentEvent & { type: "snapshot" });
					send(socket, { type: "snapshot", snapshot: fitted.snapshot, truncated: fitted.truncated, runners: this.runners(), choices: this.choices() });
				}
				const rest = events.slice(restart + 1);
				if (rest.length > 0) send(socket, { type: "events", events: rest });
			});
		} catch (error) {
			send(socket, { type: "error", message: `could not attach: ${error instanceof Error ? error.message : String(error)}` });
		}
	}
}
