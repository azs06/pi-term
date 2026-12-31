// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Settings → Backup: the file is fetched with the token, then saved under the server's name for it.

const { BackupSection, backupFileName } = await import("../../public/app/ui/settings/Backup.tsx");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;
beforeEach(() => {
	host = document.body.appendChild(document.createElement("div"));
	root = createRoot(host);
});
afterEach(() => {
	act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const WHOLE = '{"backup":1}\n{"end":true,"tables":1,"rows":0,"keys":0,"files":0,"skipped":0}\n';
const gz = async (text: string) => new Uint8Array(await new Response(new Response(text).body!.pipeThrough(new CompressionStream("gzip") as never)).arrayBuffer());
const press = async (button: HTMLButtonElement) =>
	act(async () => {
		button.click();
		await new Promise((done) => setTimeout(done, 50));
	});

it("saves nothing when the backup isn't whole", async () => {
	const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
	for (const body of [await gz('{"backup":1}\n{"error":"bytes are missing from storage"}\n'), (await gz('{"backup":1}\n{"row":{"id":1}}\n')).subarray(0, 20)]) {
		vi.stubGlobal("fetch", vi.fn(async () => new Response(body)));
		act(() => root.render(createElement(BackupSection)));
		await press(host.querySelector<HTMLButtonElement>("#backup-download")!);
	}
	expect(click).not.toHaveBeenCalled();
	// And a whole one is saved by the same steps, so the two above were refused for what they are.
	const whole = await gz(WHOLE);
	vi.stubGlobal("fetch", vi.fn(async () => new Response(whole)));
	URL.createObjectURL = vi.fn(() => "blob:backup");
	URL.revokeObjectURL = vi.fn();
	act(() => root.render(createElement(BackupSection)));
	await press(host.querySelector<HTMLButtonElement>("#backup-download")!);
	expect(click).toHaveBeenCalledTimes(1);
});

it("takes the file's name from the server, and never a path", () => {
	expect(backupFileName('attachment; filename="piterm-backup-2026-12-31.jsonl.gz"')).toBe("piterm-backup-2026-12-31.jsonl.gz");
	expect(backupFileName('attachment; filename="../../etc/passwd"')).toBe("piterm-backup.jsonl.gz");
	expect(backupFileName(null)).toBe("piterm-backup.jsonl.gz");
});

it("downloads the backup and saves it as a file", async () => {
	const whole = await gz(WHOLE);
	const fetched = vi.fn(async () => new Response(whole, { headers: { "content-disposition": 'attachment; filename="piterm-backup-2026-12-31.jsonl.gz"' } }));
	vi.stubGlobal("fetch", fetched);
	URL.createObjectURL = vi.fn(() => "blob:backup");
	URL.revokeObjectURL = vi.fn();
	const saved: string[] = [];
	vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
		saved.push(this.download);
	});
	act(() => root.render(createElement(BackupSection)));
	const button = host.querySelector<HTMLButtonElement>("#backup-download")!;
	expect(button.textContent).toBe("Download");
	await press(button);
	expect(fetched).toHaveBeenCalledWith("/backup", expect.anything());
	expect(saved).toEqual(["piterm-backup-2026-12-31.jsonl.gz"]);
	expect(button.disabled).toBe(false);
});
