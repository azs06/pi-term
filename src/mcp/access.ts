/**
 * Who may operate the user's agents from outside, over MCP (docs/integrations.md "PiTerm as an MCP server"): one record
 * per client the user connected in Settings (Claude Code, say). It holds what that client may reach, chosen by the user:
 * every agent or only those picked, Main apart from both, and which actions. Its token is its only credential, kept as a
 * hash and shown once. src/mcp/server.ts speaks the protocol; the AgentDO delivers.
 */

/** Where clients connect: under the `/runner` Access bypass, as event sources are, so the owner adds no Access app. */
export const MCP_PATH = "/runner/mcp";
export const MCP_MAX_BODY = 64 * 1024;
export const MCP_CLIENTS_MAX = 20;
export const MCP_NAME_CHARS = 40;
/** The shape of a token: what isn't one is refused before it reaches the AgentDO. */
export const MCP_TOKEN = /^ptmcp_([0-9a-f]{10})_([0-9a-f]{64})$/;
/** "Last used" is written at most this often. */
const SEEN_MS = 60_000;

export type McpAction = "message" | "pause" | "resume";
export const MCP_ACTIONS: readonly McpAction[] = ["message", "pause", "resume"];

/** What a client may reach. `all`: every agent, those made later too, never Main; else only `agents`. */
export type McpReach = { readonly all: boolean; readonly agents: readonly string[]; readonly main: boolean; readonly can: Readonly<Record<McpAction, boolean>> };
export type McpClientRecord = McpReach & { readonly id: string; readonly name: string; readonly hash: string; readonly createdAt: number; readonly lastAt?: number };
export type McpClientView = Omit<McpClientRecord, "hash">;

export class McpAccessError extends Error {
	constructor(
		message: string,
		readonly status = 400,
	) {
		super(message);
	}
}

const PREFIX = "mcp-client:";
const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const random = (bytes: number) => hex(crypto.getRandomValues(new Uint8Array(bytes)));
const hashOf = async (token: string) => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))));

/** Whether an id is a client's: an agent's is never of this form, and Main's is "main". */
export const isMcpClient = (id: string) => /^mcp-[0-9a-f]{10}$/.test(id);

export function mayReach(client: McpReach, agentId: string): boolean {
	if (agentId === "main") return client.main;
	return client.all || client.agents.includes(agentId);
}

export class McpAccess {
	constructor(
		private readonly kv: Pick<SyncKvStorage, "get" | "put" | "delete" | "list">,
		private readonly now: () => number = Date.now,
	) {}

	get(id: string): McpClientRecord | undefined {
		return this.kv.get<McpClientRecord>(`${PREFIX}${id}`);
	}

	list(): McpClientRecord[] {
		return Array.from(this.kv.list<McpClientRecord>({ prefix: PREFIX }), ([, record]) => record).sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
	}

	views(): McpClientView[] {
		return this.list().map(({ hash: _hash, ...view }) => view);
	}

	/** A new client and its token, which is not kept. Unless told otherwise it reaches nobody, and may not resume. */
	async add(input: unknown, agentIds: ReadonlySet<string>): Promise<{ readonly client: McpClientRecord; readonly token: string }> {
		const given = this.check(input, agentIds);
		if (given.name === undefined) throw new McpAccessError("give it a name");
		const tail = random(5);
		const id = `mcp-${tail}`;
		const token = `ptmcp_${tail}_${random(32)}`;
		const hash = await hashOf(token);
		// Checked after the wait, with nothing between it and the write: two at once can't both take a name.
		this.room(given.name);
		if (this.list().length >= MCP_CLIENTS_MAX) throw new McpAccessError(`at most ${MCP_CLIENTS_MAX} clients can be connected`, 409);
		const client: McpClientRecord = {
			id,
			name: given.name,
			hash,
			all: given.all ?? false,
			agents: given.agents ?? [],
			main: given.main ?? false,
			can: { message: true, pause: true, resume: false, ...given.can },
			createdAt: this.now(),
		};
		this.kv.put(`${PREFIX}${id}`, client);
		return { client, token };
	}

	/** Change what a client may do. What isn't given stays. */
	update(id: string, input: unknown, agentIds: ReadonlySet<string>): McpClientRecord {
		const known = this.get(id);
		if (known === undefined) throw new McpAccessError("unknown client", 404);
		const given = this.check(input, agentIds, known.agents);
		if (given.name !== undefined) this.room(given.name, id);
		const next: McpClientRecord = { ...known, ...given, can: { ...known.can, ...given.can } };
		this.kv.put(`${PREFIX}${id}`, next);
		return next;
	}

	remove(id: string): boolean {
		return this.kv.delete(`${PREFIX}${id}`);
	}

	/** An agent was deleted: it goes from every list it is on. */
	forget(agentId: string): void {
		for (const client of this.list()) if (client.agents.includes(agentId)) this.kv.put(`${PREFIX}${client.id}`, { ...client, agents: client.agents.filter((id) => id !== agentId) });
	}

	/** The client whose token this is, noted as used now. */
	async verify(token: string): Promise<McpClientRecord | undefined> {
		const match = MCP_TOKEN.exec(token);
		if (match === null) return undefined;
		const hash = await hashOf(token);
		// Read after the wait: a client removed meanwhile is refused.
		const client = this.get(`mcp-${match[1]}`);
		// Hashes of a random 256-bit secret: how far two agree says nothing useful of the secret.
		if (client === undefined || client.hash !== hash) return undefined;
		const now = this.now();
		if (now - (client.lastAt ?? 0) < SEEN_MS) return client;
		const seen = { ...client, lastAt: now };
		this.kv.put(`${PREFIX}${client.id}`, seen);
		return seen;
	}

	private room(name: string, except?: string): void {
		if (this.list().some((client) => client.id !== except && client.name.toLowerCase() === name.toLowerCase())) throw new McpAccessError(`there is already a client named ${name}`, 409);
	}

	private check(input: unknown, agentIds: ReadonlySet<string>, had: readonly string[] = []): { name?: string; all?: boolean; agents?: string[]; main?: boolean; can?: Partial<Record<McpAction, boolean>> } {
		if (typeof input !== "object" || input === null || Array.isArray(input)) throw new McpAccessError("send a JSON object");
		const { name, all, agents, main, can } = input as Record<string, unknown>;
		const out: ReturnType<McpAccess["check"]> = {};
		if (name !== undefined) {
			// It heads its messages, in brackets: one line, with none of its own.
			const clean = typeof name === "string" ? name.replace(/[[\]\s]+/g, " ").trim() : "";
			if (clean === "" || clean.length > MCP_NAME_CHARS) throw new McpAccessError(`give it a name of at most ${MCP_NAME_CHARS} characters`);
			out.name = clean;
		}
		for (const [key, value] of [["all", all], ["main", main]] as const) {
			if (value === undefined) continue;
			if (typeof value !== "boolean") throw new McpAccessError(`${key} must be true or false`);
			out[key] = value;
		}
		if (agents !== undefined) {
			if (!Array.isArray(agents) || agents.some((id) => typeof id !== "string")) throw new McpAccessError("agents must be a list of agent ids");
			const ids = [...new Set(agents as string[])];
			const unknown = ids.find((id) => !agentIds.has(id) && !had.includes(id));
			if (unknown !== undefined) throw new McpAccessError(`there is no agent ${unknown}`);
			out.agents = ids.filter((id) => agentIds.has(id));
		}
		if (can !== undefined) {
			if (typeof can !== "object" || can === null || Object.entries(can).some(([key, value]) => !MCP_ACTIONS.includes(key as McpAction) || typeof value !== "boolean")) throw new McpAccessError(`can must be ${MCP_ACTIONS.join(", ")}, each true or false`);
			out.can = can as Partial<Record<McpAction, boolean>>;
		}
		return out;
	}
}
