import { createHash } from "node:crypto";

export function digest(value: unknown) {
	// SQLite round-trips may change the order of object keys. Preserve array order.
	const text = JSON.stringify(value, (_key, item) =>
		item && typeof item === "object" && !Array.isArray(item)
			? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item);
	return createHash("sha256").update(text).digest("hex");
}
