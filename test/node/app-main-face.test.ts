import { describe, expect, it } from "vitest";
import { avatarText, MAIN_CONVERSATION, mainTile } from "../../public/app/state.js";
import type { Approval, Summary } from "../../public/app/store/types.ts";
import { faceOf } from "../../public/app/ui/common/faces.ts";
import { MAIN_TAG, mainCandidate } from "../../public/app/ui/composer/mentions.ts";
import { askedByMain } from "../../public/app/ui/transcript/approvalActions.ts";
import { faceExpression, mainRun } from "../../public/app/ui/transcript/live.ts";

const mainRow = (fields: Partial<Summary> = {}): Summary => ({ id: MAIN_CONVERSATION, kind: "main", title: "", updatedAt: 1, pinned: true, busy: false, ...fields });
const scout: Summary = { id: 9, kind: "agent", title: "Scout", updatedAt: 1, pinned: false, busy: true, agent: { id: "a1", name: "Scout", avatar: "", face: "fox", paused: false, dailyUsd: null, runsPerDay: null } };
const card = (fields: Record<string, unknown>) => ({ id: "c1", what: "Run a shell command", conversationId: String(MAIN_CONVERSATION), at: 1, ...fields }) as Approval;

describe("Main's tile", () => {
	it("wears the face its row names, else the letter M", () => {
		expect(mainTile([mainRow({ face: "boo" }), scout])).toEqual({ name: "Main", face: "boo" });
		// No face, one this build doesn't draw, or no row yet (before the first frame): the M, never an agent's face.
		for (const rows of [[mainRow(), scout], [mainRow({ face: "dragon" })], [mainRow({ face: "" })], [scout], []]) {
			const tile = mainTile(rows);
			expect(tile).toEqual({ name: "Main" });
			expect(faceOf(tile)).toBeUndefined();
			expect(avatarText(tile)).toBe("M");
		}
	});
});

describe("Main's run, for its face's expression", () => {
	it("follows the same rule as its dot: waiting on you over working, working while it runs, else none", () => {
		const waiting = card({});
		expect(mainRun([mainRow()], [])).toBeUndefined();
		expect(mainRun([mainRow({ busy: true })], [])).toBe("working");
		expect(mainRun([mainRow({ busy: true })], [waiting])).toBe("waiting");
		// Its own chat's busy wins over the row while it is shown (its events are ahead of the rows).
		expect(mainRun([mainRow({ busy: true })], [], false)).toBeUndefined();
		expect(mainRun([mainRow()], [], true)).toBe("working");
		expect(mainRun([mainRow(), scout], [card({ conversationId: "9" })])).toBeUndefined();
		expect(mainRun([mainRow()], [card({ decision: "approved" })])).toBeUndefined();
		expect(mainRun([mainRow()], [card({ parkedAt: 5 })])).toBeUndefined();
		expect(faceExpression(mainRun([mainRow({ busy: true })], []))).toBe("working");
		expect(faceExpression(mainRun([mainRow()], [waiting]))).toBe("turn");
		expect(faceExpression(mainRun([mainRow()], []))).toBe("ready");
	});
});

describe("Main in the @ list", () => {
	it("is an agent row with its face, and its state's dot, word and face together", () => {
		const fox = mainCandidate({ name: "Main", face: "fox" }, "working");
		expect(fox).toMatchObject({ key: `agent:${MAIN_TAG}`, section: "Agents", label: "Main", detail: "Working", tone: "working", expression: "working", tile: { name: "Main", face: "fox" }, mention: { kind: "agent", id: MAIN_TAG, label: "Main" } });
		expect(mainCandidate({ name: "Main", face: "fox" }, "waiting")).toMatchObject({ detail: "Waiting for your approval", tone: "turn", expression: "turn" });
		const plain = mainCandidate({ name: "Main" }, undefined);
		expect(plain).not.toHaveProperty("detail");
		expect(plain).not.toHaveProperty("tone");
		expect(faceOf(plain.tile)).toBeUndefined();
		expect(avatarText(plain.tile)).toBe("M");
	});
});

describe("Main's face on an approval card", () => {
	it("is worn only on a card Main asked for, by its chat's id, never by a name", () => {
		expect(askedByMain(card({}))).toBe(true);
		expect(askedByMain(card({ kind: "agent", agent: { name: "Scout" } }))).toBe(true);
		expect(askedByMain(card({ agent: { id: "a1", name: "Scout" } }))).toBe(false);
		expect(askedByMain(card({ conversationId: "4", conversationTitle: "Main" }))).toBe(false);
		expect(askedByMain(card({ conversationId: "9" }))).toBe(false);
	});
});
