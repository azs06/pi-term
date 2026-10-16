import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { beforeEach, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { USER_EMAIL_HEADER } from "../src/auth.ts";
import { emailExtension, type EmailSender, sendError } from "../src/email/extension.ts";
import { OWNER_EMAIL_KEY, ownerAddress } from "../src/email/recipients.ts";

const OWNER = "me@example.com";
const files = env.FILES!;
type Result = { content: { text: string }[]; isError?: boolean };

/** The send_email tool with a fake sender that keeps what it was given (or throws `error`). */
function tool(owner: string | undefined, error?: unknown, others = true) {
	const sent: EmailMessageBuilder[] = [];
	const send: EmailSender = async (message) => {
		if (error !== undefined) throw error;
		sent.push(message);
		return { messageId: `<m${sent.length}@soikat.dev>` };
	};
	const ext = emailExtension({ send, from: "pi@soikat.dev", owner: () => owner, files, others });
	const run = (args: Record<string, unknown>) =>
		(ext.tools![0] as unknown as { execute: (args: unknown, api: unknown) => Promise<Result> }).execute({ subject: "Hi", text: "Hello", ...args }, { conversationId: ROOT_CONVERSATION_ID });
	return { sent, run };
}

it("sends from Pi, with replies going to the user only when someone else gets it", async () => {
	const { sent, run } = tool(OWNER);
	const mine = await run({ to: ["me"] });
	expect(mine.isError).toBeUndefined();
	expect(mine.content[0].text).toBe(`Sent to ${OWNER} (message id <m1@soikat.dev>).`);
	expect(sent[0]).toEqual({ from: { email: "pi@soikat.dev", name: "Pi" }, to: [OWNER], subject: "Hi", text: "Hello" });

	const theirs = await run({ to: ["Bob@Example.org"], cc: ["me"], html: "<p>Hello</p>" });
	expect(theirs.content[0].text).toBe(`Sent to bob@example.org, cc ${OWNER} (message id <m2@soikat.dev>).`);
	expect(sent[1]).toMatchObject({ to: ["bob@example.org"], cc: [OWNER], replyTo: OWNER, html: "<p>Hello</p>" });

	// The user's address unknown: others can still be emailed (with no Reply-To), the user can't.
	const unknown = tool(undefined);
	await unknown.run({ to: ["bob@example.org"] });
	expect(unknown.sent[0].replyTo).toBeUndefined();
	const refused = await unknown.run({ to: ["me"] });
	expect(refused.isError).toBe(true);
	expect(refused.content[0].text).toContain("signed in through Cloudflare Access");
	expect(refused.content[0].text).toContain("EMAIL_OWNER");
	expect(unknown.sent).toHaveLength(1);
});

it("refuses display names, header injection, and too many recipients", async () => {
	const { sent, run } = tool(OWNER);
	for (const to of [["Bob <bob@example.org>"], ["bob@example.org\r\nBcc: eve@example.org"], ["bob@example.org, eve@example.org"], ["bob"], ["bob@localhost"]]) {
		const result = await run({ to });
		expect(result.isError, to[0]).toBe(true);
		expect(result.content[0].text).toContain("Not a plain email address");
	}
	const subject = await run({ to: ["me"], subject: "Hi\r\nBcc: eve@example.org" });
	expect(subject.isError).toBe(true);
	expect(subject.content[0].text).toContain("one line");
	const many = await run({ to: Array.from({ length: 6 }, (_, i) => `a${i}@example.org`), cc: Array.from({ length: 5 }, (_, i) => `c${i}@example.org`) });
	expect(many.isError).toBe(true);
	expect(many.content[0].text).toContain("At most 10 recipients");
	expect(sent).toEqual([]);
});

it("attaches shared files from R2, refusing a missing one and too much in all", async () => {
	const id = "a".repeat(22);
	const big = "b".repeat(22);
	await files.put(`files/${id}/report.pdf`, new Uint8Array([1, 2, 3]), { httpMetadata: { contentType: "application/pdf" } });
	await files.put(`files/${big}/huge.bin`, new Uint8Array(3.6 * 1024 * 1024));
	const { sent, run } = tool(OWNER);

	const ok = await run({ to: ["me"], attach: [`https://pi.soikat.dev/files/${id}/report.pdf`] });
	expect(ok.isError).toBeUndefined();
	const [attachment] = sent[0].attachments!;
	expect(attachment).toMatchObject({ disposition: "attachment", filename: "report.pdf", type: "application/pdf" });
	expect([...new Uint8Array(attachment.content as ArrayBuffer)]).toEqual([1, 2, 3]);

	const missing = await run({ to: ["me"], attach: ["c".repeat(22)] });
	expect(missing.isError).toBe(true);
	expect(missing.content[0].text).toBe(`There is no shared file ${"c".repeat(22)}.`);
	const notAnId = await run({ to: ["me"], attach: ["report.pdf"] });
	expect(notAnId.content[0].text).toContain("is not a shared file's id or link");
	const tooLarge = await run({ to: ["me"], attach: [big, id] });
	expect(tooLarge.isError).toBe(true);
	expect(tooLarge.content[0].text).toContain("too much for one email");
	// Under the raw cap, but base64 and a long body together pass the 5 MiB limit.
	const near = "d".repeat(22);
	await files.put(`files/${near}/near.bin`, new Uint8Array(3.4 * 1024 * 1024));
	const longBody = await run({ to: ["me"], attach: [near], text: "x".repeat(600 * 1024) });
	expect(longBody.isError).toBe(true);
	expect(longBody.content[0].text).toContain("too much for one email");
	expect((await run({ to: ["me"], attach: [near] })).isError).toBeUndefined();
	expect(sent).toHaveLength(2);
});

it("says what Email Sending's errors mean in one line", async () => {
	const limit = Object.assign(new Error("daily sending limit exceeded"), { code: "E_DAILY_LIMIT_EXCEEDED" });
	const result = await tool(OWNER, limit).run({ to: ["me"] });
	expect(result.isError).toBe(true);
	expect(result.content[0].text).toBe("Could not send: Today's sending limit is reached; try again tomorrow (daily sending limit exceeded).");
	expect(sendError(Object.assign(new Error(""), { code: "E_RECIPIENT_SUPPRESSED" }))).toContain("suppression list");
	expect(sendError(new Error("socket closed"))).toBe("Could not send: socket closed");
});

it("with approvals off, emails only the user", async () => {
	const { sent, run } = tool(OWNER, undefined, false);
	const ext = emailExtension({ send: async () => ({ messageId: "x" }), from: "pi@soikat.dev", owner: () => OWNER, files, others: false });
	expect((ext.tools![0] as unknown as { description: string }).description).not.toContain("approval,");
	for (const args of [{ to: ["bob@example.org"] }, { to: ["me"], cc: ["bob@example.org"] }]) {
		const refused = await run(args);
		expect(refused.isError).toBe(true);
		expect(refused.content[0].text).toContain("Only the user can be emailed here");
	}
	expect(sent).toEqual([]);
	expect((await run({ to: ["me", OWNER] })).isError).toBeUndefined();
	expect(sent).toHaveLength(1);
});

it("knows the user's address from Access, else EMAIL_OWNER", () => {
	expect(ownerAddress(undefined, undefined)).toBeUndefined();
	expect(ownerAddress(undefined, " Me@Example.com ")).toBe(OWNER);
	expect(ownerAddress("access@example.com", OWNER)).toBe("access@example.com");
});

it("gives the main chat send_email, emailing the user it learned from Access without asking", async () => {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
	const sent: EmailMessageBuilder[] = [];
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return { models, model: { provider: "faux", modelId: "tools" }, email: async (message) => (sent.push(message), { messageId: "<m@soikat.dev>" }) };
	});
	const stub = env.AGENT.get(env.AGENT.idFromName("email-owner"));
	await stub.fetch("https://agent/runners", { headers: { [USER_EMAIL_HEADER]: " Me@Example.com " } });
	await stub.fetch("https://agent/runners");
	await runInDurableObject(stub, (_instance, state) => {
		expect(state.storage.kv.get(OWNER_EMAIL_KEY)).toBe(OWNER);
	});

	let seen: { content: { text?: string }[]; isError?: boolean } | undefined;
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("send_email", { to: ["me"], subject: "Report", text: "All quiet." })], { stopReason: "toolUse" }),
		(context) => {
			seen = (context.messages as { role: string }[]).findLast((m) => m.role === "toolResult") as typeof seen;
			return fauxAssistantMessage("done");
		},
	]);
	const { submissionId } = (await (await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text: "email me" }) })).json()) as { submissionId: number };
	await stub.fetch(`https://agent/wait?submission=${submissionId}`);
	expect(seen?.content.map((c) => c.text).join("")).toBe(`Sent to ${OWNER} (message id <m@soikat.dev>).`);
	expect(sent).toEqual([{ from: { email: "pi@soikat.dev", name: "Pi" }, to: [OWNER], subject: "Report", text: "All quiet." }]);
});

beforeEach(async () => {
	const listed = await files.list({ prefix: "files/" });
	if (listed.objects.length > 0) await files.delete(listed.objects.map((object) => object.key));
});
