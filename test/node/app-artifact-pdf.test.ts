// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { saveBlob } from "../../public/app/lib/save.ts";
import { app } from "../../public/app/store/app.ts";
import { qk, queryClient } from "../../public/app/store/queries.ts";
import { closeMenu, MenuHost } from "../../public/app/ui/common/Menu.tsx";
import { downloadAppPdf, pdfStore } from "../../public/app/ui/pages/artifact-pdf.ts";
import { ArtifactsPage } from "../../public/app/ui/pages/ArtifactsPage.tsx";

vi.mock("../../public/app/lib/save.ts", () => ({ saveBlob: vi.fn() }));

const toastNow = () => app.getState().ui.toast;

afterEach(() => {
	vi.unstubAllGlobals();
	vi.mocked(saveBlob).mockClear();
});

it("says it is making the PDF, asks once, and saves it as <name>.pdf", async () => {
	let answer!: (response: Response) => void;
	const fetched = vi.fn((_url: string) => new Promise<Response>((resolve) => (answer = resolve)));
	vi.stubGlobal("fetch", fetched);
	const first = downloadAppPdf("notes");
	await downloadAppPdf("notes");
	expect(pdfStore.getState().making).toEqual(["notes"]);
	expect(toastNow()).toMatchObject({ level: "info", text: "Making a PDF of notes. It downloads when ready." });
	answer(new Response("%PDF-", { headers: { "content-type": "application/pdf" } }));
	await first;
	expect(fetched).toHaveBeenCalledTimes(1);
	expect(fetched.mock.calls[0]![0]).toBe("/apps/notes/pdf");
	expect(vi.mocked(saveBlob).mock.calls[0]![1]).toBe("notes.pdf");
	expect(pdfStore.getState().making).toEqual([]);
});

it("shows the server's reason, and saves nothing that isn't a PDF", async () => {
	const answers: [() => Promise<Response>, string][] = [
		[async () => Response.json({ error: "PDF downloads aren't set up." }, { status: 501 }), "No PDF of notes. PDF downloads aren't set up."],
		[async () => new Response("<html>", { status: 502 }), "No PDF of notes. The server answered 502."],
		[async () => new Response("<html>sign in", { headers: { "content-type": "text/html" } }), "No PDF of notes. Reload the page to sign in again."],
		[async () => Promise.reject(new TypeError("offline")), "No PDF of notes. The server didn't answer."],
		[async () => Promise.reject(Object.assign(new Error("slow"), { name: "TimeoutError" })), "No PDF of notes. Making it took too long."],
	];
	for (const [respond, words] of answers) {
		vi.stubGlobal("fetch", respond);
		await downloadAppPdf("notes");
		expect(toastNow()).toMatchObject({ level: "error", text: words });
		expect(pdfStore.getState().making).toEqual([]);
	}
	expect(saveBlob).not.toHaveBeenCalled();
});

it("offers Download PDF only for an artifact the server says is worth one", async () => {
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	HTMLElement.prototype.showPopover ??= () => {};
	HTMLElement.prototype.hidePopover ??= () => {};
	const item = (name: string, extra: object) => ({ kind: "app", name, version: 1, url: `https://apps.example/${name}/`, publicUrl: null, publicVersion: null, updatedAt: 1, ...extra });
	const items = [item("trip", { pdf: true }), item("tally", {})];
	vi.stubGlobal("fetch", async () => Response.json({ items }));
	vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
	const before = app.getState();
	app.setState({ ui: { ...before.ui, tab: "artifacts" } });
	queryClient.setQueryData(qk.gallery, items);
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	try {
		await act(async () => root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(ArtifactsPage), createElement(MenuHost))));
		const rows = async (name: string) => {
			await act(async () => host.querySelector<HTMLButtonElement>(`[aria-label="More for ${name}"]`)!.click());
			const words = host.textContent!;
			await act(async () => closeMenu());
			return words;
		};
		expect(await rows("trip")).toContain("Download PDF");
		const tally = await rows("tally");
		expect(tally).toContain("Delete…");
		expect(tally).not.toContain("Download PDF");
	} finally {
		await act(async () => root.unmount());
		host.remove();
		app.setState(before);
	}
});
