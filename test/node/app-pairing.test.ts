import { describe, expect, it } from "vitest";
import { claimWords, machineRows, PRESETS, typedCode } from "../../public/app/ui/settings/pairing.ts";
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
});
