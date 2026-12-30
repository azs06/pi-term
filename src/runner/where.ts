/** Where a new chat or coding session is to run, as the app and the API say it (docs/where-it-runs.md). */
export type Where = { readonly kind: "auto" } | { readonly kind: "sandbox" } | { readonly kind: "runner"; readonly id: string };

const RUNNER = "runner:";

/** `where` from a request: undefined when left out, "bad" when it is none of the three. */
export function parseWhere(value: unknown): Where | undefined | "bad" {
	if (value === undefined || value === null) return undefined;
	if (value === "auto" || value === "sandbox") return { kind: value };
	if (typeof value !== "string" || !value.startsWith(RUNNER)) return "bad";
	const id = value.slice(RUNNER.length);
	return id === "" || id.length > 200 ? "bad" : { kind: "runner", id };
}

/** The sandbox, as the app shows it: `reason` and `at` (its last failed start) with "failed". */
export type SandboxView = { readonly state: "ready" | "asleep" | "starting" | "restoring" | "failed"; readonly at?: number; readonly reason?: string };
