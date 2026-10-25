import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS module shared with the browser
import { agentAskView, INTEGRATION_USES, integrationAddButton, integrationsView, integrationUseLine, learnPluginLabels, setupChip, setupTarget, toolSummary } from "../../public/app/state.js";

// Main's link to an integration's setup (src/agents/extension.ts `setupLink`) is drawn as a "Set up X" chip that opens
// Settings there: only that exact link, to an integration this build has. Main's ask by integration reads as such.

describe("a setup link", () => {
	learnPluginLabels([
		{ id: "x", label: "X" },
		{ id: "hn", label: "Hacker News" },
	]);

	it("becomes a chip with the integration's name, for #settings/connectors/<id> exactly", () => {
		expect(setupChip("#settings/connectors/x")).toEqual({ id: "x", label: "Set up X" });
		expect(setupChip("#settings/connectors/hn")).toEqual({ id: "hn", label: "Set up Hacker News" });
	});

	it("stays a link for anything else: another page, a trailing part, another site, an id this build hasn't", () => {
		for (const href of [
			"#settings/connectors/x/",
			"#settings/connectors/x?y=1",
			"#settings/connectors/X",
			"#settings/connectors/",
			"#settings/integrations/x",
			"/#settings/connectors/x",
			"https://example.com/#settings/connectors/x",
			" #settings/connectors/x",
			"#settings/connectors/nope",
			undefined,
		]) {
			expect(setupChip(href)).toBeUndefined();
		}
		// The route still opens Settings for an id it doesn't know: the page shows what there is.
		expect(setupTarget("#settings/connectors/nope")).toBe("nope");
		expect(setupTarget("#settings")).toBeUndefined();
		// The link from before Integrations moved into Connectors still opens its page.
		expect(setupTarget("#settings/integrations/x")).toBe("x");
		expect(setupTarget("#settings/integrations/x/")).toBeUndefined();
	});

	it("reads Main's message to an agent by integration, or by agent", () => {
		// Its own step (test/node/report-card.test.ts), named for the integration until the host says which agent took it.
		expect(agentAskView({ args: { action: "message", integration: "hn", text: "Rust posts this week" }, status: "running" }).line).toBe("Asking the Hacker News agent: Rust posts this week");
		expect(agentAskView({ args: { action: "message", agentId: "a1b2c", text: "hi" }, status: "running" }, new Map([["a1b2c", "Scout"]])).line).toBe("Asking Scout: hi");
		expect(toolSummary("agents", { action: "list" })).toBe("list");
	});
});

describe("the built-in connectors before or without their list", () => {
	it("opened at a setup link while GET /plugins fails, the page says why rather than loading for good", () => {
		expect(integrationsView(undefined, undefined).wait).toBe("Loading…");
		expect(integrationsView(undefined, "500 Internal Server Error").wait).toBe("Could not load the built-in connectors: 500 Internal Server Error");
	});

	it("says what to ask Main only over integrations there are", () => {
		expect(integrationsView(undefined, undefined).intro).toBe(false);
		expect(integrationsView(undefined, "offline").intro).toBe(false);
		expect(integrationsView({ plugins: [] }, undefined).intro).toBe(false);
		expect(integrationsView({ plugins: [{ id: "x" }] }, "offline").intro).toBe(false);
		expect(integrationsView({ plugins: [{ id: "x" }] }, undefined).intro).toBe(true);
	});

	it("has no Built in group at all in a build with none, as before there were any", () => {
		expect(integrationsView({ plugins: [] }, undefined).group).toBe(false);
		expect(integrationsView(undefined, undefined).group).toBe(false);
		expect(integrationsView({ plugins: [{ id: "x" }] }, undefined).group).toBe(true);
		// Couldn't load: shown, to say why.
		expect(integrationsView(undefined, "offline").group).toBe(true);
	});
});

describe("an integration's controls in Settings", () => {
	it("adds it with a + named for it, as the sidebar's + buttons are", () => {
		expect(integrationAddButton("Hacker News")).toEqual({ label: "Add Hacker News", icon: "M10 4.5v11M4.5 10h11" });
	});

	it("offers Main, the Scout or its own agent under Used by, and says what each means", () => {
		expect(INTEGRATION_USES).toEqual([
			["main", "Main"],
			["shared", "Scout (shared)"],
			["own", "Its own agent"],
		]);
		expect(integrationUseLine("X", { use: "main", agent: null })).toBe("Main uses it directly. What it reads makes the rest of that turn ask before anything goes out.");
		expect(integrationUseLine("X", { use: "shared", agent: null })).toBe("pi-term makes Scout the first time Main asks.");
		expect(integrationUseLine("X", { use: "own", agent: null })).toBe("pi-term makes X scout the first time Main asks.");
		expect(integrationUseLine("X", { use: "own", agent: { name: "X scout 2" } })).toBe("Main hands its requests to X scout 2.");
	});
});
