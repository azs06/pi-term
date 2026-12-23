// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queryClient } from "../../public/app/store/queries.ts";
import { ConnectorsSection } from "../../public/app/ui/settings/Connectors.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SHOP = {
	name: "shop",
	url: "https://api.shop.example/v1",
	api: {},
	source: "settings",
	hasToken: true,
	credential: "token",
	tools: [
		{ name: "get", readOnly: true, ask: false },
		{ name: "send", readOnly: false, ask: true, alwaysAsks: true },
	],
};
let host: HTMLDivElement;
let root: Root;
let posted: unknown[];
let answer: () => Response;

beforeEach(async () => {
	posted = [];
	answer = () => Response.json({ server: SHOP }, { status: 201 });
	vi.stubGlobal("fetch", async (_path: string, init: RequestInit = {}) => {
		if (init.method === "POST") {
			posted.push(JSON.parse(String(init.body)));
			return answer();
		}
		return Response.json({ enabled: true, canStoreTokens: true, servers: [SHOP] });
	});
	queryClient.clear();
	host = document.body.appendChild(document.createElement("div"));
	root = createRoot(host);
	await act(async () => root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(ConnectorsSection, { open: true }))));
	await vi.waitFor(() => expect(host.querySelector(".connector")).not.toBeNull());
});
afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

const field = (name: string) => host.querySelector<HTMLInputElement>(`#api-form [name=${name}]`)!;
const type = (name: string, value: string) =>
	act(async () => {
		field(name).value = value;
		field(name).dispatchEvent(new Event("input", { bubbles: true }));
	});
const submit = () => act(async () => void host.querySelector("#api-form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));

it("shows an API as one, with no Refresh, and no Ask first box on what always asks", () => {
	const row = host.querySelector(".connector")!;
	expect(row.querySelector("small")!.textContent).toContain("API · key saved");
	expect([...row.querySelectorAll("button")].map((button) => button.textContent)).not.toContain("Refresh");
	expect([...row.querySelectorAll<HTMLInputElement>(".connector-tool input")].map((box) => [box.checked, box.disabled])).toEqual([
		[false, false],
	]);
	expect([...row.querySelectorAll(".connector-ask")].map((each) => each.textContent)).toEqual(["Ask first", "Always asks"]);
});

it("adds an API with what was typed, its name suggested from the address, and keeps the form when it is refused", async () => {
	await type("url", "https://api.staticly.example/v1");
	expect(field("name").value).toBe("staticly");
	await type("key", "abc");
	await type("test", "/me");
	answer = () => Response.json({ error: "the API refused this key (HTTP 401)" }, { status: 502 });
	await submit();
	await vi.waitFor(() => expect(host.querySelector("#api-form [role=alert]")!.textContent).toBe("The API refused this key (HTTP 401)"));
	expect(field("url").value).toBe("https://api.staticly.example/v1");
	answer = () => Response.json({ server: SHOP }, { status: 201 });
	await submit();
	await vi.waitFor(() => expect(field("url").value).toBe(""));
	expect(posted.at(-1)).toEqual({ name: "staticly", url: "https://api.staticly.example/v1", token: "abc", test: "/me", api: { header: "", docs: "" } });
});
