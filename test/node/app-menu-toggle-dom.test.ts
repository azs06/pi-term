// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAIN_CONVERSATION } from "../../public/app/state.js";
import { patch } from "../../public/app/store/app.ts";
import { commit, resetBridge } from "../../public/app/store/conversation.ts";
import { agentsQuery, queryClient } from "../../public/app/store/queries.ts";
import { BarAgent } from "../../public/app/ui/agents/BarAgent.tsx";
import { closeMenu, isMenuOpen, MenuHost, openMenu, pointRect } from "../../public/app/ui/common/Menu.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

function installPopoverPolyfill(popover: HTMLElement): void {
	let open = false;
	const origMatches = popover.matches.bind(popover);
	popover.matches = ((selector: string) => (selector === ":popover-open" ? open : origMatches(selector))) as typeof popover.matches;
	(popover as HTMLElement & { showPopover(): void }).showPopover = () => {
		open = true;
	};
	(popover as HTMLElement & { hidePopover(): void }).hidePopover = () => {
		if (!open) return;
		open = false;
		const event = new Event("toggle") as Event & { newState: string };
		event.newState = "closed";
		popover.dispatchEvent(event);
	};
}

/** Simulates a browser click on `target`, including popover="auto" light-dismiss during pointerdown. */
function browserClick(target: HTMLElement, popover: HTMLElement): void {
	act(() => {
		target.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }));
		if (popover.matches(":popover-open") && !popover.contains(target)) {
			(popover as HTMLElement & { hidePopover(): void }).hidePopover();
		}
		target.dispatchEvent(new Event("pointerup", { bubbles: true, cancelable: true }));
		target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
	});
}

beforeEach(() => {
	resetBridge();
	queryClient.clear();
	queryClient.setQueryData(agentsQuery.queryKey, { agents: [], offered: [], plugins: [], connectors: [] });
	patch("ui", { tab: "agent" });
	commit(
		(state) => {
			state.focusId = MAIN_CONVERSATION;
			state.focus = { kind: "main", title: "Main" };
			state.summaries = [{ id: MAIN_CONVERSATION, kind: "main", title: "Main", updatedAt: 1, pinned: true, busy: false }];
		},
		{ sync: true },
	);
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	act(() => {
		root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(BarAgent), createElement(MenuHost)));
	});
	const popover = host.querySelector<HTMLElement>(".message-menu");
	if (!popover) throw new Error("expected .message-menu");
	installPopoverPolyfill(popover);
});

afterEach(() => {
	act(() => {
		closeMenu();
		root.unmount();
	});
	host.remove();
});

describe("BarAgent dropdown toggle and hover chevron", () => {
	it("renders a down chevron and toggles the menu closed on a second click even after popover light-dismiss", () => {
		const bar = host.querySelector<HTMLElement>("#bar-agent")!;
		const name = host.querySelector<HTMLElement>("#bar-agent-name")!;
		const popover = host.querySelector<HTMLElement>(".message-menu")!;

		expect(bar.querySelector(".bar-agent-chevron")).not.toBeNull();
		expect(bar.getAttribute("aria-expanded")).toBe("false");
		expect(isMenuOpen()).toBe(false);

		browserClick(name, popover);
		expect(isMenuOpen()).toBe(true);
		expect(bar.getAttribute("aria-expanded")).toBe("true");

		// Second click on the trigger (after light-dismiss on pointerdown) keeps it closed instead of reopening.
		browserClick(name, popover);
		expect(isMenuOpen()).toBe(false);
		expect(bar.getAttribute("aria-expanded")).toBe("false");

		browserClick(bar, popover);
		expect(isMenuOpen()).toBe(true);
		expect(bar.getAttribute("aria-expanded")).toBe("true");
	});
});

it("chooses the entrance from the side where the menu actually fits", () => {
	const popover = host.querySelector<HTMLElement>(".message-menu")!;
	const show = (y: number) => {
		act(() => openMenu(createElement("button", null, "Action"), pointRect(40, y)));
	};
	show(20);
	expect(popover.hasAttribute("data-below")).toBe(true);
	act(() => closeMenu());
	show(innerHeight - 1);
	expect(popover.hasAttribute("data-below")).toBe(false);
});
