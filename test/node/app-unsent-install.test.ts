import { expect, it, vi } from "vitest";
import { app, newDraft, patch } from "../../public/app/store/app.ts";
import { swapDraft } from "../../public/app/store/chat.ts";
import { commit, resetBridge } from "../../public/app/store/conversation.ts";
import { DRAFT_PREFIX, installUnsent } from "../../public/app/store/unsent.ts";

/* A file of its own: installUnsent's subscription lasts as long as the module, and would write during other tests. */

it("keeps the draft of the chat left when the composer swaps to the next chat's empty one", async () => {
	const items = new Map<string, string>();
	vi.stubGlobal("localStorage", {
		get length() {
			return items.size;
		},
		key: (i: number) => [...items.keys()][i] ?? null,
		getItem: (k: string) => items.get(k) ?? null,
		setItem: (k: string, v: string) => void items.set(k, v),
		removeItem: (k: string) => void items.delete(k),
	});
	vi.stubGlobal("addEventListener", () => {});
	vi.stubGlobal("document", { visibilityState: "visible", addEventListener() {} });
	resetBridge({ schedule: () => {} });
	installUnsent();
	const keptMain = () => JSON.parse(items.get(`${DRAFT_PREFIX}1`) ?? "null")?.text;
	patch("composer", { draft: { ...newDraft(), text: "for Main" } });
	// The pause after typing.
	await new Promise((resolve) => setTimeout(resolve, 450));
	expect(keptMain()).toBe("for Main");
	// openChat: the composer first (empty: chat 7 has no draft), then the focus.
	swapDraft(7);
	commit((s) => {
		s.focusId = 7;
		s.focus = { kind: "thread", title: "" };
	});
	expect(app.getState().composer.draft.text).toBe("");
	await Promise.resolve();
	expect(keptMain()).toBe("for Main");
	vi.unstubAllGlobals();
});
