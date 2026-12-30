import { beforeAll, beforeEach, expect, it } from "vitest";
import { app } from "../../public/app/store/app.ts";
import { commit, resetBridge } from "../../public/app/store/conversation.ts";
import type { Summary } from "../../public/app/store/types.ts";

// The tracker reads the page's visibility, open dialogs and the drawer's media query: a visible page, nothing open, a
// wide screen (no drawer covers the chat).
beforeAll(() => {
	const list = { matches: true, addEventListener() {}, removeEventListener() {} };
	Object.assign(globalThis, {
		document: { visibilityState: "visible", querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} },
		matchMedia: () => list,
	});
});

const { chatSummary, summaryInputs, trackUnread, holdUnread, heldUnread } = await import("../../public/app/store/unread.ts");
const { closeMenu, openMenu, pointRect } = await import("../../public/app/ui/common/Menu.tsx");
const { hasOpenOverlay } = await import("../../public/app/ui/sidebar/drawer.tsx");
const { deriveDevices, machineMetaLine } = await import("../../public/app/ui/sidebar/Devices.tsx");
const { revealRepoInSidebar } = await import("../../public/app/ui/projects/ProjectsSection.tsx");

const row = (id: number, entryId: number, from: "user" | "assistant" = "assistant"): Summary => ({ id, kind: "thread", title: `t${id}`, updatedAt: entryId, pinned: false, busy: false, last: { text: "hi", at: entryId, from, entryId } });

beforeEach(() => {
	resetBridge({ schedule: (run) => run() });
	heldUnread.clear();
	app.setState((s) => ({ chats: { marks: {} }, session: { ...s.session, loadedFocus: undefined, connected: false }, ui: { ...s.ui, tab: "agent" } }));
});

const summaries = (list: Summary[]) => commit((s) => void (s.summaries = list), { sync: true });

it("counts nothing before the first summaries, and meets each row as read", () => {
	trackUnread();
	expect(app.getState().chats).toEqual({ marks: {} });
	summaries([row(1, 5), row(7, 3)]);
	trackUnread();
	expect(app.getState().chats.marks).toEqual({ 1: { seen: 5, n: 0 }, 7: { seen: 3, n: 0 } });
});

it("counts a reply to a chat not in sight, and keeps the marks' object while nothing changed", () => {
	summaries([row(1, 5), row(7, 3)]);
	trackUnread();
	summaries([row(1, 5), row(7, 4)]);
	trackUnread();
	const marks = app.getState().chats.marks;
	expect(marks[7]).toEqual({ seen: 3, n: 1, counted: 4 });
	trackUnread();
	expect(app.getState().chats.marks).toBe(marks);
	expect(chatSummary(7, summaryInputs(app.getState())).unread).toBe(1);
});

it("reads the chat in sight once its snapshot is shown, unless it was marked unread there", () => {
	summaries([row(1, 5)]);
	trackUnread();
	app.setState((s) => ({ session: { ...s.session, loadedFocus: 1 } }));
	summaries([row(1, 6)]);
	trackUnread();
	expect(app.getState().chats.inSight).toBe(1);
	expect(app.getState().chats.marks[1]).toEqual({ seen: 6, n: 0 });
	expect(holdUnread(1)).toBe(true);
	expect(holdUnread(1)).toBe(false);
	trackUnread();
	expect(app.getState().chats.inSight).toBeUndefined();
});

it("draws the chat shown from its own transcript: live words, busy, and no badge while in sight", () => {
	summaries([row(1, 5)]);
	app.setState((s) => ({ session: { ...s.session, loadedFocus: 1 } }));
	const inputs = { ...summaryInputs(app.getState()), last: { text: "streaming", at: undefined, from: "assistant" as const }, busy: true, inSight: 1 };
	const main = chatSummary(1, inputs);
	expect(main.last).toEqual({ text: "streaming", at: 5, from: "assistant" });
	expect(main.busy).toBe(true);
	expect(main.unread).toBe(0);
	// Another chat is the server's row as it is.
	expect(chatSummary(9, inputs, { id: 9, title: "new", kind: "thread" })).toMatchObject({ id: 9, title: "new", unread: 0 });
});

it("unfolds Projects and expands the sidebar when revealing a repo from the collapsed rail", () => {
	app.setState((s) => ({ prefs: { ...s.prefs, sidebarOpen: false, projectsOpen: false } }));
	let expanded = false;
	revealRepoInSidebar(() => {
		expanded = true;
	});
	expect(app.getState().prefs.sidebarOpen).toBe(true);
	expect(app.getState().prefs.projectsOpen).toBe(true);
	expect(expanded).toBe(true);
});

it("defers drawer Escape while a popover menu or dialog is open", () => {
	closeMenu();
	expect(hasOpenOverlay()).toBe(false);
	openMenu("devices", pointRect(0, 0), { closeOnMove: true });
	expect(hasOpenOverlay()).toBe(true);
	closeMenu();
	expect(hasOpenOverlay()).toBe(false);
	const fakeDoc = {
		querySelector: (selector: string) => (selector === "dialog[open]" ? {} : null),
		querySelectorAll: () => [],
	} as unknown as Document;
	expect(hasOpenOverlay(fakeDoc)).toBe(true);
});

it("closes an open menu on a second click of its trigger and reopens on a third", () => {
	closeMenu();
	const trigger = { contains: (other: unknown) => other === trigger } as unknown as HTMLElement;
	openMenu("main", pointRect(0, 0), { trigger });
	expect(hasOpenOverlay()).toBe(true);
	openMenu("main", pointRect(0, 0), { trigger });
	expect(hasOpenOverlay()).toBe(false);
	openMenu("main", pointRect(0, 0), { trigger });
	expect(hasOpenOverlay()).toBe(true);
	closeMenu();
});

it("derives live device states across Mac, sandbox, and connection transitions", () => {
	const runners = [
		{ runnerId: "mac", hostname: "MacBook-Pro", online: true, models: [] },
		{ runnerId: "cloud", hostname: "cloud-1", online: false, models: [] },
	];
	expect(deriveDevices(runners, true)).toEqual([
		{ id: "mac", name: "Mac", hostname: "MacBook-Pro", state: "online", label: "online" },
		{ id: "cloud", name: "Sandbox", hostname: "cloud-1", state: "offline", label: "stopped" },
	]);
	// Disconnecting switches every runner to checking; with no local machine ever connected, it shows the sandbox alone (no phantom Mac).
	expect(deriveDevices(runners, false).map((d) => [d.id, d.state, d.label])).toEqual([
		["mac", "unknown", "checking"],
		["cloud", "unknown", "checking"],
	]);
	expect(deriveDevices([], true)).toEqual([{ id: "cloud", name: "Sandbox", state: "offline", label: "stopped" }]);
	expect(deriveDevices([], false)).toEqual([{ id: "cloud", name: "Sandbox", state: "unknown", label: "checking" }]);
});

it("hides never-connected machines, marks previously-connected offline ones as disconnected, and drops redundant hostnames", () => {
	// A pre-provisioned or newly paired machine that has never connected is hidden from the sidebar (stays in Settings → Runners).
	const neverMac = [{ runnerId: "mac", hostname: "mac", online: false, models: [], primary: true, state: "never" as const }];
	expect(deriveDevices(neverMac, true)).toEqual([{ id: "cloud", name: "Sandbox", state: "offline", label: "stopped" }]);

	// Once a machine has connected before, going offline shows "disconnected"; a second never-connected machine is omitted.
	const runners = [
		{ runnerId: "mac", hostname: "MacBook-Pro", online: false, models: [], primary: true, state: "asleep" as const },
		{ runnerId: "work", hostname: "Work PC", online: false, models: [], name: "Work PC", state: "never" as const, restricted: true },
	];
	expect(deriveDevices(runners, true)).toEqual([
		{ id: "mac", name: "Mac", hostname: "MacBook-Pro", state: "offline", label: "disconnected" },
	]);

	// Redundant hostnames matching the machine's name or id (case-insensitively) are omitted from the subtitle.
	expect(machineMetaLine({ id: "mac", name: "Mac", hostname: "mac", state: "offline", label: "disconnected" })).toBeUndefined();
	expect(machineMetaLine({ id: "cloud", name: "Sandbox", hostname: "cloud", state: "offline", label: "stopped" })).toBeUndefined();
	expect(machineMetaLine({ id: "mac", name: "Studio", hostname: "mac", state: "offline", label: "disconnected" })).toBeUndefined();
	expect(machineMetaLine({ id: "mac", name: "Mac", hostname: "MacBook-Pro", state: "offline", label: "disconnected" })).toBe("MacBook-Pro");
	expect(machineMetaLine({ id: "box", name: "Linux box", hostname: "box.lan", state: "offline", label: "disconnected", platform: "Linux", seen: "last seen 3h ago" })).toBe("Linux · last seen 3h ago · box.lan");
});
