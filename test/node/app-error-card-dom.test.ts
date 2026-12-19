// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ErrorCard } from "../../public/app/ui/common/ErrorCard.tsx";

/* The card a part shows when it couldn't be drawn: PiTerm's mark, the sentence, the error apart, the buttons on a row. */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
});

it("sets the error's own words apart from the sentence, with the buttons on their own row", () => {
	act(() => root.render(createElement(ErrorCard, { title: "Something went wrong showing the project.", detail: "Cannot read properties of null", className: "guard-page" }, createElement("button", { type: "button" }, "Try again"))));
	const card = host.querySelector(".guard.guard-page[role=alert]");
	expect(card?.querySelector(".guard-mark")).not.toBeNull();
	expect(card?.querySelector(".guard-title")?.textContent).toBe("Something went wrong showing the project.");
	expect(card?.querySelector("code.guard-detail")?.textContent).toBe("Cannot read properties of null");
	expect(card?.querySelector(".guard-actions button")?.textContent).toBe("Try again");
});

it("leaves out the detail and the button row when there are none", () => {
	act(() => root.render(createElement(ErrorCard, { title: "This chat couldn't be loaded." })));
	expect(host.querySelector(".guard-detail")).toBeNull();
	expect(host.querySelector(".guard-actions")).toBeNull();
	expect(host.querySelector(".guard")?.className).toBe("guard");
});
