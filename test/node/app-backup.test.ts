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

it("takes the file's name from the server, and never a path", () => {
	expect(backupFileName('attachment; filename="piterm-backup-2026-12-31.jsonl.gz"')).toBe("piterm-backup-2026-12-31.jsonl.gz");
	expect(backupFileName('attachment; filename="../../etc/passwd"')).toBe("piterm-backup.jsonl.gz");
	expect(backupFileName(null)).toBe("piterm-backup.jsonl.gz");
});

it("downloads the backup and saves it as a file", async () => {
	const fetched = vi.fn(async () => new Response("bytes", { headers: { "content-disposition": 'attachment; filename="piterm-backup-2026-12-31.jsonl.gz"' } }));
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
	await act(async () => {
		button.click();
		await new Promise((done) => setTimeout(done, 0));
	});
	expect(fetched).toHaveBeenCalledWith("/backup", expect.anything());
	expect(saved).toEqual(["piterm-backup-2026-12-31.jsonl.gz"]);
	expect(button.disabled).toBe(false);
});
