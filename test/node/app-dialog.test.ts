import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Dialog } from "../../public/app/ui/common/Dialog.tsx";

// A dialog floats, so Dialog draws it on .surface-raised itself (tokens.css re-themes every role inside); a viewer that
// is a page of its own says surface="page" and keeps the page's roles.
it("draws a dialog on the raised surface, and a whole-screen viewer on the page", () => {
	const raised = renderToStaticMarkup(createElement(Dialog, { open: false, className: "token chat-delete" }));
	expect(raised).toContain('class="token chat-delete surface-raised"');
	const bare = renderToStaticMarkup(createElement(Dialog, { open: false }));
	expect(bare).toContain('class="surface-raised"');
	const page = renderToStaticMarkup(createElement(Dialog, { open: false, surface: "page", className: "sheet page viewer" }));
	expect(page).toContain('class="sheet page viewer"');
	expect(page).not.toContain("surface-raised");
	expect(page).not.toContain("surface=");
});
