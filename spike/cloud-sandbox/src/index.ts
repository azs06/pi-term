import { DurableObject } from "cloudflare:workers";

type Env = { BRAIN: DurableObjectNamespace<Brain>; BOX: DurableObjectNamespace<Box>; ARTIFACTS: Artifacts; SPIKE_KEY: string };

const REPO = "notes-spike";
const AUTHOR = { name: "Md. Atiquzzaman Soikat", email: "atik.aiub@gmail.com" };

/** Stands in for AgentDO: owns SQLite, mints Artifacts tokens, and drives the sandbox. */
export class Brain extends DurableObject<Env> {
	async run(): Promise<unknown> {
		this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS log (at INTEGER, note TEXT)");
		let remote: string;
		try {
			remote = (await this.env.ARTIFACTS.create(REPO, { setDefaultBranch: "main" })).remote;
		} catch {
			remote = (await (await this.env.ARTIFACTS.get(REPO)).info()).remote;
		}
		const repo = await this.env.ARTIFACTS.get(REPO);
		const token = await repo.createToken("write", 600);
		const note = `note-${Date.now()}.md`;
		const box = await this.env.BOX.getByName("spike").gitTest(remote, token.plaintext, note, AUTHOR);
		this.ctx.storage.sql.exec("INSERT INTO log VALUES (?, ?)", Date.now(), note);
		const log = await repo.log({ limit: 3 } as never);
		await repo.revokeToken(token.id);
		return { remote, tokenExpires: token.expiresAt, box, log, sqliteRows: this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM log").one().n };
	}
}

/** The cloud machine: a container that clones the repo, writes a note as the user, and pushes. */
export class Box extends DurableObject<Env> {
	async gitTest(remote: string, token: string, note: string, author: { name: string; email: string }): Promise<unknown> {
		const container = this.ctx.container!;
		const startedAt = Date.now();
		const cold = !container.running;
		if (cold) container.start({ image: container.images.sandbox, enableInternet: true });
		await this.sh(["true"]);
		const startMs = Date.now() - startedAt;
		const host = new URL(remote);
		// Find which credential form the remote accepts.
		const forms: Record<string, string[]> = {
			"user:token": ["git", "clone", `${host.protocol}//x:${token}@${host.host}${host.pathname}`, "repo"],
			"user:encoded": ["git", "clone", `${host.protocol}//x:${encodeURIComponent(token)}@${host.host}${host.pathname}`, "repo"],
			"token@": ["git", "clone", `${host.protocol}//${token}@${host.host}${host.pathname}`, "repo"],
			bearer: ["git", "-c", `http.extraHeader=Authorization: Bearer ${token}`, "clone", remote, "repo"],
		};
		const results: Record<string, unknown> = {};
		let used: string | undefined;
		for (const [name, cmd] of Object.entries(forms)) {
			await this.sh(["rm", "-rf", "/work/repo"]);
			const r = await this.sh(cmd);
			results[name] = { exitCode: r.exitCode, stderr: redact(r.stderr, token).slice(0, 300) };
			if (r.exitCode === 0) {
				used = name;
				break;
			}
		}
		if (!used) return { cold, startMs, clone: results };
		const push = await this.sh([
			"sh",
			"-c",
			`cd repo && git checkout -B main && echo "# Spike note" > ${note} && git add ${note} && ` +
				`git -c user.name="${author.name}" -c user.email="${author.email}" commit -m "Add spike note" && ` +
				`git -c "http.extraHeader=Authorization: Bearer ${token}" push -u origin main`,
		]);
		return { cold, startMs, clone: results, used, push: { exitCode: push.exitCode, stderr: redact(push.stderr, token).slice(-400) } };
	}

	private async sh(cmd: string[]): Promise<{ exitCode: number; stderr: string }> {
		await this.ctx.container!.exec(["mkdir", "-p", "/work"]).then((p) => p.output());
		const process = await this.ctx.container!.exec(cmd, { cwd: "/work" } as never);
		const out = (await process.output()) as { exitCode: number; stderr?: Uint8Array };
		return { exitCode: out.exitCode, stderr: out.stderr ? new TextDecoder().decode(out.stderr) : "" };
	}
}

/** Hide the token and any piece of it a URL parser split off. */
function redact(text: string, token: string): string {
	let out = text.replaceAll(token, "<token>").replaceAll(encodeURIComponent(token), "<token>");
	for (const piece of token.split(/[^A-Za-z0-9_]+/)) if (piece.length >= 8) out = out.replaceAll(piece, "<token-part>");
	return out;
}

export default {
	async fetch(request, env) {
		if (request.headers.get("x-spike-key") !== env.SPIKE_KEY) return new Response("no", { status: 403 });
		return Response.json(await env.BRAIN.getByName("spike").run());
	},
} satisfies ExportedHandler<Env>;
