import { env } from "cloudflare:workers";
import { createEnvConformance } from "@earendil-works/pi-durable/testing";
import { describe, expect, it } from "vitest";
import { WorkspaceEnv } from "../src/workspace/env.ts";

const cases = createEnvConformance({
	assertions: {
		ok: (value, message) => expect(value, message).toBeTruthy(),
		strictEqual: (actual, expected) => expect(actual).toBe(expected),
		deepEqual: (actual, expected) => expect(actual).toEqual(expected),
		partialDeepEqual: (actual, expected) => expect(actual).toMatchObject(expected as object),
		greaterThan: (actual, expected) => expect(actual).toBeGreaterThan(expected),
		rejects: async (operation, message) => void (await expect(operation).rejects.toThrow(message)),
	},
	withEnv: (use) => use(new WorkspaceEnv(env.WORKSPACE!.get(env.WORKSPACE!.newUniqueId()), () => "test")),
});

describe("the cloud workspace is an execution environment", () => {
	// Nothing in a run watches files, and a machine can't either (src/runner/remote-env.ts).
	for (const each of cases.filter(({ name }) => !name.startsWith("watch"))) it(each.name, () => each.run(), each.timeoutMs);
});
