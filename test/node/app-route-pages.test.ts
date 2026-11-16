// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it } from "vitest";
import { app } from "../../public/app/store/app.ts";
import { applyRoute, closePage, entryBehind, goBack, goTo, installRouter, replaceUrl, setLeaveGuard, showTab } from "../../public/app/store/route.ts";
import { confirming, confirmNow, dismissConfirm } from "../../public/app/ui/common/confirm.ts";

/** jsdom has no Navigation API: these run the fallback, what an entry pushed here remembers (history.state.from). */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(() => {
	history.replaceState(null, "", "/");
	app.setState((s) => ({ ui: { ...s.ui, tab: "agent" } }));
	addEventListener("hashchange", applyRoute);
	addEventListener("popstate", applyRoute);
});
afterEach(() => {
	setLeaveGuard(undefined);
	dismissConfirm();
	removeEventListener("hashchange", applyRoute);
	removeEventListener("popstate", applyRoute);
});

it("shows Settings in the chat's place at its section, and keeps the section when the tab is shown again", () => {
	replaceUrl("#settings/connectors");
	applyRoute();
	expect(app.getState().ui.tab).toBe("settings");
	showTab("settings");
	expect(location.hash).toBe("#settings/connectors");
	replaceUrl("#settings/approvals");
	applyRoute();
	expect(location.hash).toBe("#settings/approvals");
	expect(app.getState().ui.tab).toBe("settings");
});

it("puts the newer form of an old integrations link, or General for a section it doesn't know, in the URL", () => {
	replaceUrl("#settings/integrations/reddit");
	applyRoute();
	expect(location.hash).toBe("#settings/connectors/reddit");
	expect(app.getState().ui.tab).toBe("settings");
	replaceUrl("#settings/nope");
	applyRoute();
	expect(location.hash).toBe("#settings");
});

it("shows an agent's page in the chat's place, and leaves it for a view", () => {
	replaceUrl("#a/a92ce/configure");
	applyRoute();
	expect(app.getState().ui.tab).toBe("agent-page");
	showTab("today");
	expect(location.hash).toBe("#today");
	expect(app.getState().ui.tab).toBe("today");
});

it("goes Back to the page behind when it is the one asked for, else replaces this entry with it", async () => {
	replaceUrl("#settings/connectors");
	goTo("#settings/connectors/x");
	expect(entryBehind()).toBe("#settings/connectors");
	goBack("#settings/connectors");
	await settle();
	expect(location.hash).toBe("#settings/connectors");
	// Opened from its link: nothing of this app behind it, so Back to Connectors is in its place.
	history.replaceState(null, "", "/#settings/connectors/x");
	goBack("#settings/connectors");
	expect(location.hash).toBe("#settings/connectors");
	expect(history.length).toBeGreaterThan(0);
});

it("asks before a way off a page with unsaved edits, puts the page back, and goes on once discarded", () => {
	replaceUrl("#a/a92ce/configure");
	applyRoute();
	let dirty = true;
	let discarded = 0;
	setLeaveGuard({ at: "a/a92ce", unsaved: () => (dirty ? "its name" : undefined), discard: () => ((dirty = false), discarded++) });
	// A sidebar row (a view, replaced in this entry's place).
	showTab("today");
	expect(location.hash).toBe("#a/a92ce/configure");
	expect(app.getState().ui.tab).toBe("agent-page");
	const ask = confirming.getState().ask;
	expect(ask?.title).toBe("Discard your changes?");
	expect(ask?.body).toContain("You changed its name");
	expect(ask?.action).toBe("Discard");
	expect(ask?.keep).toBe("Keep editing");
	// Keep editing: nothing moves.
	dismissConfirm();
	expect(location.hash).toBe("#a/a92ce/configure");
	// Again, then Discard: where it was going.
	showTab("today");
	void confirmNow();
	expect(discarded).toBe(1);
	expect(location.hash).toBe("#today");
	expect(app.getState().ui.tab).toBe("today");
});

it("keeps the entry behind when the browser's Back is refused, and goes there once discarded", async () => {
	replaceUrl("#today");
	applyRoute();
	goTo("#a/a92ce/configure");
	await settle();
	let dirty = true;
	setLeaveGuard({ at: "a/a92ce", unsaved: () => (dirty ? "its name" : undefined), discard: () => (dirty = false) });
	// Its other tab is the same page: no asking.
	replaceUrl("#a/a92ce");
	expect(confirming.getState().ask).toBeUndefined();
	replaceUrl("#a/a92ce/configure");
	// The browser's Back, then Keep editing: the page is back on its own entry, and Today is still behind it.
	history.back();
	await settle();
	expect(location.hash).toBe("#a/a92ce/configure");
	expect(confirming.getState().ask?.title).toBe("Discard your changes?");
	dismissConfirm();
	expect(entryBehind()).toBe("#today");
	// Back again, then Discard: Today.
	history.back();
	await settle();
	expect(location.hash).toBe("#a/a92ce/configure");
	void confirmNow();
	await settle();
	expect(location.hash).toBe("#today");
});

it("puts an agent's page in the place of its old edit link (Main's too), with no entry of its own", () => {
	replaceUrl("#a/a92ce/edit");
	applyRoute();
	expect(location.hash).toBe("#a/a92ce");
	replaceUrl("#a/main/configure");
	applyRoute();
	expect(location.hash).toBe("#a/main");
});

it("lets a page drawn over it, and a way off with nothing typed, through without asking", () => {
	replaceUrl("#a/a92ce/configure");
	applyRoute();
	setLeaveGuard({ at: "a/a92ce", unsaved: () => "its name", discard: () => {} });
	replaceUrl("#diff?repo=a&path=b");
	expect(location.hash).toBe("#diff?repo=a&path=b");
	expect(confirming.getState().ask).toBeUndefined();
	replaceUrl("#a/a92ce/configure");
	setLeaveGuard({ at: "a/a92ce", unsaved: () => undefined, discard: () => {} });
	showTab("today");
	expect(location.hash).toBe("#today");
	expect(confirming.getState().ask).toBeUndefined();
});

it("closes a page opened from its link over Settings back onto Settings' section, not General", async () => {
	replaceUrl("#settings/connectors");
	applyRoute();
	location.hash = "#diff?repo=a&path=b";
	await settle();
	expect(app.getState().ui.tab).toBe("settings");
	closePage("diff");
	expect(location.hash).toBe("#settings/connectors");
});

// Last: installRouter's listeners stay.
it("asks the browser before a reload or close with unsaved edits, and not without", () => {
	installRouter();
	replaceUrl("#a/a92ce/configure");
	setLeaveGuard({ at: "a/a92ce", unsaved: () => "its tools", discard: () => {} });
	const asked = new Event("beforeunload", { cancelable: true });
	dispatchEvent(asked);
	expect(asked.defaultPrevented).toBe(true);
	setLeaveGuard(undefined);
	const free = new Event("beforeunload", { cancelable: true });
	dispatchEvent(free);
	expect(free.defaultPrevented).toBe(false);
});
