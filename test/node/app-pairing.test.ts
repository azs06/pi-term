import { describe, expect, it } from "vitest";
import { claimWords, machineRows, pairCommands, PRESETS, typedCode } from "../../public/app/ui/settings/pairing.ts";
import type { Runner } from "../../public/app/store/types.ts";

describe("Settings → Add machine", () => {
	it("reads a code as the server will, and waits for a whole one", () => {
		expect(typedCode("abcd2345")).toBe("ABCD-2345");
		expect(typedCode(" abcd - 2345 ")).toBe("ABCD-2345");
		expect(typedCode("oi1l-0000")).toBe("0111-0000");
		for (const text of ["", "ABCD-234", "ABCD-23456", "ABCU-2345"]) expect(typedCode(text)).toBeUndefined();
	});

	it("says what the machine called itself and where it asked from, beside where the user is", () => {
		const claim = { code: "ABCD-2345", host: "studio", os: "linux", address: "198.51.100.9", country: "RU", createdAt: 0, expiresAt: 600_000, approved: false };
		expect(claimWords({ ...claim, you: { address: "203.0.113.7", country: "BD" } }, 180_000)).toEqual({ said: "studio · Linux", from: "Asked 3m ago from 198.51.100.9 (RU)", you: "You are at 203.0.113.7 (BD)", same: false });
		expect(claimWords({ ...claim, you: { address: "198.51.100.9" } }, 0)).toMatchObject({ from: "Asked just now from 198.51.100.9 (RU)", you: "The same address as you", same: true });
		expect(claimWords({ code: "ABCD-2345", createdAt: 0, expiresAt: 1, approved: false }, 0)).toEqual({ said: "It didn't say", from: "Asked just now from an unknown address", same: false });
	});

	it("offers both presets, Personal first, and lists the user's machines without the cloud machine", () => {
		expect(PRESETS.map((preset) => preset.value)).toEqual(["personal", "restricted"]);
		const runners: Runner[] = [
			{ runnerId: "mac", hostname: "mac-host", online: true, models: [], primary: true, os: "darwin" },
			{ runnerId: "studio", hostname: "studio", name: "Studio", online: false, models: [], restricted: true, os: "linux", state: "never" },
			{ runnerId: "cloud", hostname: "cloud", online: false, models: [] },
		];
		expect(machineRows(runners)).toEqual([
			{ id: "mac", name: "Mac", about: "Primary · Personal · macOS · online" },
			{ id: "studio", name: "Studio", about: "Restricted · Linux · never connected" },
		]);
	});

	it("shows granted folders read-only and notes when a Personal machine lacks a coding-session folder", () => {
		const runners: Runner[] = [
			{
				runnerId: "mac",
				hostname: "mac-host",
				online: true,
				models: [],
				primary: true,
				os: "darwin",
				folders: [
					{ path: "~/workspace", access: "read-write" },
					{ path: "~/code/pi-term", access: "read" },
				],
				canHostSessions: false,
			},
			{
				runnerId: "studio",
				hostname: "studio",
				name: "Studio",
				online: true,
				models: [],
				os: "linux",
				folders: [
					{ path: "~/workspace", access: "read-write" },
					{ path: "~/pi-term-sessions", access: "read-write" },
				],
				canHostSessions: true,
			},
			{
				runnerId: "office",
				hostname: "office",
				name: "Office",
				online: true,
				models: [],
				restricted: true,
				os: "linux",
				folders: [{ path: "~/workspace", access: "read-write" }],
				canHostSessions: false,
			},
		];
		const rows = machineRows(runners);
		expect(rows[0]).toMatchObject({
			id: "mac",
			folders: "Folders: ~/workspace (read-write), ~/code/pi-term (read)",
		});
		expect(rows[0]!.sessionHint).toContain("--grant");
		expect(rows[1]).toEqual({
			id: "studio",
			name: "Studio",
			about: "Personal · Linux · online",
			folders: "Folders: ~/workspace (read-write), ~/pi-term-sessions (read-write)",
		});
		expect(rows[2]).toEqual({
			id: "office",
			name: "Office",
			about: "Restricted · Linux · online",
			folders: "Folders: ~/workspace (read-write)",
		});
		// Most-specific-grant-wins keeps narrower read grants read-only even inside a read-write parent.
		const overlapping = machineRows([
			{
				runnerId: "mac",
				hostname: "mac-host",
				online: true,
				models: [],
				primary: true,
				os: "darwin",
				folders: [
					{ path: "~/code", access: "read-write" },
					{ path: "~/code/pi-term", access: "read" },
				],
				canHostSessions: true,
			},
		]);
		expect(overlapping[0]!.folders).toBe("Folders: ~/code (read-write), ~/code/pi-term (read)");
	});
});

it("gives a release's own install command and pt onboard, and until there is one the checkout's command", () => {
	const address = "https://pi.example.com";
	expect(pairCommands({ version: null }, address)).toEqual({ pair: "PI_TERM_URL=https://pi.example.com ./runner/install.sh --pair" });
	expect(pairCommands({ version: "0.2.0", repo: "example/pt" }, address)).toEqual({
		install: "curl -fsSL https://github.com/example/pt/releases/download/pt-v0.2.0/install.sh | sh",
		pair: "pt onboard https://pi.example.com",
	});
});
