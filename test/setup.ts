import { reset } from "cloudflare:test";
import { beforeEach } from "vitest";

/**
 * A retry (CI only, vitest.config.ts) starts from empty storage. Most tests give their object a fixed name, so what the
 * failed try left there (a chat already deleted, a machine still connected, a run still waiting) would fail each retry too.
 */
beforeEach(async ({ task }) => {
	if ((task.result?.retryCount ?? 0) > 0) await reset();
});
