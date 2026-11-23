import { expect, it } from "vitest";
import { FIRST_SNAPSHOT_BYTES, snapshotParts } from "../src/clients.ts";

type Snapshot = Parameters<typeof snapshotParts>[0];
const snapshot = (count: number, text = "x".repeat(200)): Snapshot =>
	({ type: "snapshot", entries: Array.from({ length: count }, (_, i) => ({ id: i + 1, kind: "message", data: { text } })), tools: [], inbox: [] }) as unknown as Snapshot;

it("sends a small snapshot whole, in one frame", () => {
	const small = snapshot(5);
	expect(snapshotParts(small)).toEqual([{ snapshot: small, partial: false, left: 0 }]);
});

it("sends a large one's newest entries first, within the limit and marked partial, then the whole", () => {
	const large = snapshot(2000);
	const [first, second] = snapshotParts(large);
	expect(first?.partial).toBe(true);
	expect(JSON.stringify(first?.snapshot).length).toBeLessThanOrEqual(FIRST_SNAPSHOT_BYTES);
	const ids = first?.snapshot.entries.map((e) => (e as { id: number }).id) ?? [];
	// The newest, in order, up to the last.
	expect(ids.at(-1)).toBe(2000);
	expect(ids).toEqual(ids.toSorted((a, b) => a - b));
	expect(first?.left).toBe(2000 - ids.length);
	expect(second).toEqual({ snapshot: large, partial: false, left: 0 });
});

it("keeps at least the newest entry in the first frame, however large", () => {
	const huge = snapshot(3, "y".repeat(FIRST_SNAPSHOT_BYTES));
	const [first] = snapshotParts(huge);
	expect(first?.partial).toBe(true);
	expect(first?.snapshot.entries).toHaveLength(1);
});
