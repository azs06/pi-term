// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { receive } from "../../public/app/store/conversation.ts";
import { Row } from "../../public/app/ui/transcript/Rows.tsx";

const { send, online } = vi.hoisted(() => ({ send: vi.fn(), online: { now: true } }));
vi.mock("../../public/app/store/connection.ts", async (original) => ({ ...(await original<object>()), send, isConnected: () => online.now }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
	vi.useFakeTimers();
	send.mockClear();
	online.now = true;
	host = document.body.appendChild(document.createElement("div"));
	root = createRoot(host);
	const user = { id: 1, kind: "pi.user", conversationId: 1, model: [{ role: "user", content: "do it" }] };
	const error = { id: 2, kind: "pi.assistant", conversationId: 1, model: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "529 Overloaded" }] };
	receive({ type: "snapshot", conversationId: 1, snapshot: { entries: [user, error], runFailure: { reason: "model_error", detail: "529 Overloaded" } } } as never, { sync: true });
	act(() => root.render(createElement(Row, { id: "2:error" })));
});
afterEach(() => {
	act(() => root.unmount());
	host.remove();
	vi.useRealTimers();
});
const button = () => host.querySelector<HTMLButtonElement>(".error-card button")!;

it("says what happened and what to do, and Retry asks once, until it can be pressed again", () => {
	expect(host.querySelector(".error-label")?.textContent).toBe("The model is overloaded");
	expect(host.querySelector(".error-hint")?.textContent).toContain("pick another model");
	expect(host.querySelector(".error-details .error-text")?.textContent).toBe("529 Overloaded");
	act(() => button().click());
	expect(button().disabled).toBe(true);
	act(() => button().click());
	expect(send.mock.calls).toEqual([[{ type: "retry" }]]);
	act(() => {
		vi.advanceTimersByTime(4000);
	});
	expect(button().disabled).toBe(false);
});

it("sends nothing offline, where a kept retry could land after the chat went on", () => {
	online.now = false;
	act(() => button().click());
	expect(send).not.toHaveBeenCalled();
	expect(button().disabled).toBe(false);
});

it("becomes the card when the run ends after its entry came, and a line again as the retry starts", () => {
	const events = (list: object[]) => act(() => receive({ type: "events", conversationId: 1, events: list } as never, { sync: true }));
	expect(host.querySelector(".error-card")).not.toBeNull();
	events([{ type: "run_start", inputs: [2] }]);
	expect(host.querySelector(".error-card")).toBeNull();
	expect(host.querySelector(".error-fold")).not.toBeNull();
	events([{ type: "submission", record: { status: "unanswered", type: "continue", reason: "model_error", detail: "529 Overloaded" } }]);
	events([{ type: "run_end", inputs: [2] }]);
	expect(host.querySelector(".error-card")).not.toBeNull();
});
