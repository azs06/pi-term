import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS module shared with the browser
import { approvalView, cloudWakeAnswerError, cloudWakeView } from "../../public/app/state.js";

// The card the agent raises to wake the cloud machine after a failed start (src/agent-do.ts `askWake`): when and why
// it failed, where tools run meanwhile, what a start costs, and Approve (wake it) / Deny (not now).

const at = Date.UTC(2026, 9, 21, 14, 5);
const card = (more: Record<string, unknown> = {}) => ({ id: "cloud-wake:9", kind: "cloud-wake", what: "Wake the cloud machine again?", detail: "", conversationId: "0", at, wake: { at, reason: "container failed to start" }, ...more });
const time = (when: number) => (when === at ? "14:05" : "?");

describe("the cloud wake card", () => {
	it("says when and why the start failed, at the device's local time, and that the Mac is asleep", () => {
		const view = cloudWakeView(card(), false, time);
		expect(view.title).toBe("Wake the cloud machine again?");
		expect(view.lines).toEqual(["It failed to start at 14:05: container failed to start.", "Your Mac is asleep, so tools can't run until it wakes or this works.", "A start bills about a minute of machine time."]);
	});

	it("says tasks run on the Mac while it is online", () => {
		expect(cloudWakeView(card(), true, time).lines[1]).toBe("Tasks run on your Mac meanwhile.");
	});

	it("offers Approve and Deny, nothing that lasts", () => {
		expect(cloudWakeView(card(), true, time).buttons).toEqual([
			{ action: "once", label: "Approve" },
			{ action: "deny", label: "Deny" },
		]);
	});

	it("keeps one full stop after a reason that has its own, and reads without a reason or a time", () => {
		expect(cloudWakeView(card({ wake: { at, reason: "no hello within 180 s." } }), true, time).lines[0]).toBe("It failed to start at 14:05: no hello within 180 s.");
		expect(cloudWakeView(card({ wake: undefined }), true, time).lines[0]).toBe("It failed to start.");
	});

	it("ends a reason that is a sentence already as it is, and closes one ending in a bracket", () => {
		expect(cloudWakeView(card({ wake: { at, reason: "is the region full?" } }), true, time).lines[0]).toBe("It failed to start at 14:05: is the region full?");
		expect(cloudWakeView(card({ wake: { at, reason: "~/cloud could not be restored (bad tar)" } }), true, time).lines[0]).toBe("It failed to start at 14:05: ~/cloud could not be restored (bad tar).");
	});

	it("says why an answer didn't go through, offline or refused", () => {
		expect(cloudWakeAnswerError(undefined)).toBe("Couldn't reach pi-term to answer the wake request. Try again.");
		expect(cloudWakeAnswerError(500)).toBe("Couldn't answer the wake request (HTTP 500). Try again.");
	});

	it("wraps a reason's long unbroken word inside the card on a phone, rather than widening the strip", () => {
		const css = readFileSync("public/app/style.css", "utf8");
		const rule = (selector: string) => {
			const from = css.indexOf(`\n${selector} {`);
			expect(from).toBeGreaterThanOrEqual(0);
			return css.slice(from, css.indexOf("}", from));
		};
		expect(rule(".approval-note")).toContain("overflow-wrap: anywhere");
		expect(rule(".approval")).toContain("min-width: 0");
	});

	it("formats the time on the device by default", () => {
		const local = new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
		expect(cloudWakeView(card(), true).lines[0]).toBe(`It failed to start at ${local}: container failed to start.`);
	});

	it("is not drawn as an agent's approval, even when an agent's chat asked", () => {
		expect(approvalView(card({ agent: { id: "a1", name: "Builder", conversationId: 7 } }), [])).toBeUndefined();
	});
});
