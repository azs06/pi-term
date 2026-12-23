// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { qk, queryClient } from "../../public/app/store/queries.ts";
import { SkillsSection } from "../../public/app/ui/settings/SkillsSection.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("Settings -> Skills UI (DOM)", () => {
	let host: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		queryClient.clear();
		host = document.createElement("div");
		document.body.appendChild(host);
		root = createRoot(host);
	});

	afterEach(async () => {
		await act(async () => {
			root.unmount();
		});
		host.remove();
		vi.restoreAllMocks();
	});

	it("waits for detail load before mounting SkillEditor and preserves private shared=false, body, files, and expectedHash on save", async () => {
		let resolveDetail!: (res: Response) => void;
		const detailPromise = new Promise<Response>((resolve) => {
			resolveDetail = resolve;
		});
		let patchBody: Record<string, unknown> | undefined;

		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = String(input);
			if (url === "/skills" && (!init?.method || init.method === "GET")) {
				return new Response(
					JSON.stringify({
						workspace: "~/workspace",
						connectedRunners: 1,
						skills: [
							{
								slug: "private-ops",
								name: "Private Ops",
								description: "Secret runbook",
								files: [{ path: "references/runbook.md", size: 14, sha256: "abc", contentType: "text/markdown", binary: false }],
								shared: false,
								source: "app",
								contentHash: "hash-v1",
								updatedAt: 1000,
								updatedBy: "user",
							},
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url === "/skills/private-ops" && (!init?.method || init.method === "GET")) {
				return detailPromise;
			}
			if (url === "/skills/private-ops" && init?.method === "PATCH") {
				patchBody = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
				return new Response(
					JSON.stringify({
						skill: {
							slug: "private-ops",
							name: patchBody.name,
							description: patchBody.description,
							body: patchBody.body,
							shared: patchBody.shared,
							files: patchBody.files,
							source: "app",
							contentHash: "hash-v2",
							updatedAt: 2000,
							updatedBy: "user",
						},
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return new Response("not found", { status: 404 });
		});

		await act(async () => {
			root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(SkillsSection, { open: true })));
		});
		await act(async () => {
			await queryClient.refetchQueries({ queryKey: qk.skills });
			await new Promise((r) => setTimeout(r, 10));
		});

		// Click Edit -> loading skeleton appears outside SkillEditor (no blank form mounted yet!).
		const editBtn = [...host.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "Edit Private Ops");
		expect(editBtn).toBeDefined();
		await act(async () => {
			editBtn!.click();
		});
		expect(host.querySelector("form.skill-editor-card")).toBeNull();
		expect(host.textContent).toContain("Loading skill: private-ops");

		// Resolve detail fetch -> SkillEditor mounts with real skill values!
		await act(async () => {
			resolveDetail(
				new Response(
					JSON.stringify({
						skill: {
							slug: "private-ops",
							name: "Private Ops",
							description: "Secret runbook",
							body: "---\nname: Private Ops\ndescription: Secret runbook\n---\n# Real steps",
							shared: false,
							source: "app",
							contentHash: "hash-v1",
							updatedAt: 1000,
							updatedBy: "user",
							files: [
								{
									path: "references/runbook.md",
									content: "Step 1: verify",
									encoding: "utf8",
									size: 14,
									sha256: "abc",
									contentType: "text/markdown",
									binary: false,
								},
							],
						},
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
			);
			await new Promise((r) => setTimeout(r, 0));
		});

		const form = host.querySelector<HTMLFormElement>("form.skill-editor-card");
		expect(form).not.toBeNull();
		const sharedToggle = form!.querySelector<HTMLInputElement>('input[role="switch"]');
		expect(sharedToggle?.checked).toBe(false);
		expect(form!.textContent).toContain("references/runbook.md");

		// Save unchanged -> PATCH must preserve private shared=false, real body, supporting files, and expectedHash!
		await act(async () => {
			form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
			await new Promise((r) => setTimeout(r, 0));
		});

		expect(fetchMock).toHaveBeenCalled();
		expect(patchBody).toEqual({
			name: "Private Ops",
			description: "Secret runbook",
			body: "---\nname: Private Ops\ndescription: Secret runbook\n---\n# Real steps",
			shared: false,
			files: [{ path: "references/runbook.md", content: "Step 1: verify", encoding: "utf8" }],
			expectedHash: "hash-v1",
		});
	});
});
