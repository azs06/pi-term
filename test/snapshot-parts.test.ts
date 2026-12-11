import { expect, it } from "vitest";
import { FIRST_SNAPSHOT_BYTES, snapshotParts } from "../src/clients.ts";

type Snapshot = Parameters<typeof snapshotParts>[0];
const snapshot = (count: number, text = "x".repeat(200)): Snapshot =>
	({ type: "snapshot", entries: Array.from({ length: count }, (_, i) => ({ id: i + 1, kind: "message", data: { text } })), tools: [], inbox: [] }) as unknown as Snapshot;

it("sends a small snapshot whole, in one frame", () => {
	const small = snapshot(5);
	expect(snapshotParts(small)).toEqual([{ snapshot: small, partial: false, left: 0 }]);
});

it("keeps at least the newest entry in the first frame, however large", () => {
	const huge = snapshot(3, "y".repeat(FIRST_SNAPSHOT_BYTES));
	const [first] = snapshotParts(huge);
	expect(first?.partial).toBe(true);
	expect(first?.snapshot.entries).toHaveLength(1);
});
