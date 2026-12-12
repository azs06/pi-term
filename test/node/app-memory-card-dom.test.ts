// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { app } from "../../public/app/store/app.ts";
import { resetBridge } from "../../public/app/store/conversation.ts";
import type { AskItem } from "../../public/app/store/types.ts";
import { Row } from "../../public/app/ui/transcript/Rows.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const question = "What do you remember about Lisbon?";
let host: HTMLElement;
let root: Root;

beforeEach(() => {
	resetBridge();
	host = document.createElement("ol");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
});

function show(update: Partial<AskItem>) {
	const item: AskItem = { id: "lookup", kind: "ask", question, status: "done", ...update };
	act(() => {
		app.setState(({ conv }) => ({
			conv: { ...conv, focus: { kind: "agent", title: "Trip helper", agentId: "trip" }, items: new Map([["lookup", item]]) },
		}));
		root.render(createElement(Row, { id: "lookup" }));
	});
	return host.querySelector("details")!;
}

it("keeps the question as the preview and preserves manual expansion through streaming and completion", () => {
	const card = show({ status: "pending" });
	expect(card.open).toBe(false);
	expect(card.querySelector(".ask-dots")).not.toBeNull();
	card.querySelector("summary")!.click();
	expect(show({ status: "running", output: "First" }).open).toBe(true);
	expect(show({ result: "**May** is the plan." }).open).toBe(true);
	expect(card.querySelector(".ask-preview")?.textContent).toBe(question);
	expect(card.querySelector('[role="status"]')?.textContent).toBe("Answered");
	expect(card.querySelector(".ask-answer strong")?.textContent).toBe("May");
	expect([...card.querySelectorAll(".ask-turn-actor")].map((el) => el.textContent)).toEqual(["Trip helper", "Main's memory"]);
	expect(card.querySelectorAll(".ask-turn > .ask-tile")).toHaveLength(2);
});

it("leaves completed lookups collapsed and distinguishes empty answers from failures", () => {
	for (const [result, isError, label] of [["Reply", false, "Answered"], ["  ", false, "No answer"], ["Timeout", true, "Failed"]] as const) {
		const card = show({ result, isError });
		expect(card.open).toBe(false);
		expect(card.querySelector(".ask-preview")?.textContent).toBe(question);
		expect(card.querySelector('[role="status"]')?.textContent).toBe(label);
	}
	expect(host.querySelector(".ask-answer .body")?.textContent).toContain("Timeout");
});
