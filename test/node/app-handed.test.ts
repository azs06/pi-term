// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";

vi.mock("../../public/app/store/route.ts", () => ({ here: () => "/", replaceUrl: (url: string) => history.replaceState(null, "", url), applyRoute: vi.fn() }));
const { app } = await import("../../public/app/store/app.ts");
const { chatAsked, installHanded } = await import("../../public/app/store/handed.ts");
installHanded();

let next = 50;
let id = 0;
const show = (focusId: number, handed?: number) => app.setState((s) => ({ conv: { ...s.conv, focusId, summaries: [{ id, kind: "thread", title: "", updatedAt: 1, pinned: false, busy: false, project: "g", ...(handed && { handed }) }] as never } }));
const type = (text: string) => app.setState((s) => ({ composer: { ...s.composer, draft: { ...s.composer.draft, text } } }));

beforeEach(() => {
	id = next++;
	type("");
	show(1);
	location.hash = `#c/${id}`;
});

it("goes on to the session as the chat on screen starts it", () => {
	show(id);
	expect(location.hash).toBe(`#c/${id}`);
	show(id, 40);
	expect(location.hash).toBe("#s/40");
});

it("does so for a chat just asked whose session started before it showed", () => {
	chatAsked(id);
	show(1, 40);
	expect(location.hash).toBe(`#c/${id}`);
	show(id, 40);
	expect(location.hash).toBe("#s/40");
});

it("leaves a chat opened later, one being written in, and another page alone", () => {
	show(id, 40);
	expect(location.hash).toBe(`#c/${id}`);
	show(id);
	type("Also");
	show(id, 41);
	expect(location.hash).toBe(`#c/${id}`);
	type("");
	show(id);
	location.hash = "#today";
	show(id, 42);
	expect(location.hash).toBe("#today");
});
