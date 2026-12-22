// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { saveBlob } from "../../public/app/lib/save.ts";
import { app } from "../../public/app/store/app.ts";
import { downloadAppPdf, pdfStore } from "../../public/app/ui/pages/artifact-pdf.ts";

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
