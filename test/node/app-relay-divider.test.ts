import { expect, it } from "vitest";
import { answerPath, emptyState, relayName, transcript } from "../../public/app/state.js";

/*
 * The model divider with relaying machines (docs/multi-device.md, PR 3): the machine that relayed an answer is named
 * only with several machines of the user's, and a fallback says why from the relay's structured reasons.
 */

const CHOICES = [
	{ value: "openai/gpt-6.1-sol", label: "GPT-6.1 Sol", viaMac: true, fallbacks: ["Claude Sonnet 5.5"] },
	{ value: "anthropic/claude-sonnet-5-5", label: "Claude Sonnet 5.5", viaMac: false },
];
const MAC = { runnerId: "mac", hostname: "mac-host", name: "Mac", online: true, models: ["openai/gpt-6.1-sol"] };
const WORK = { runnerId: "work", hostname: "work-host", name: "Work laptop", online: true, models: ["openai/gpt-6.1-sol"] };
const CLOUD = { runnerId: "cloud", hostname: "cloud", online: true, models: [] };

const reply = (id: number, provider: string, model: string, extra: object = {}) => ({
	id,
	kind: "pi.assistant",
	model: [{ role: "assistant", provider, model, content: [{ type: "text", text: `from ${model}` }], stopReason: "stop", ...extra }],
});
const shown = (runners: object[], entries: object[]) =>
	transcript({ ...emptyState(), choices: CHOICES, runners, entries } as never).map((item: { kind: string; text?: string }) => (item.kind === "divider" ? item.text : item.kind));

it("names the relaying machine only with several of the user's machines", () => {
	const both = [reply(1, "openai", "gpt-6.1-sol", { relayedBy: "mac" }), reply(2, "openai", "gpt-6.1-sol", { relayedBy: "work" }), reply(3, "openai", "gpt-6.1-sol", { relayedBy: "work" })];
	expect(shown([MAC, WORK, CLOUD], both)).toEqual(["assistant", "Now answering: GPT-6.1 Sol via Work laptop", "assistant", "assistant"]);
	// One Mac and the cloud machine: nothing new, even between answers from before relayedBy and after.
	const one = [reply(1, "openai", "gpt-6.1-sol"), reply(2, "openai", "gpt-6.1-sol", { relayedBy: "mac" })];
	expect(shown([MAC, CLOUD], one)).toEqual(["assistant", "assistant"]);
	expect(relayName({ ...emptyState(), runners: [MAC, CLOUD] } as never, "mac")).toBeUndefined();
	expect(relayName({ ...emptyState(), runners: [MAC, WORK] } as never, "work")).toBe("Work laptop");
});

it("says why a fallback answered from the structured reasons, naming the machine with several", () => {
	const quiet = { fallback: { requested: "openai/gpt-6.1-sol", reasons: ["x"], why: [{ model: "openai/gpt-6.1-sol", code: "timeout", machine: "work" }] } };
	const none = { fallback: { requested: "openai/gpt-6.1-sol", reasons: ["x"], why: [{ model: "openai/gpt-6.1-sol", code: "no-relay" }] } };
	const failed = { fallback: { requested: "openai/gpt-6.1-sol", reasons: ["x"], why: [{ model: "openai/gpt-6.1-sol", code: "failed", machine: "mac", detail: "usage limit reached" }] } };
	expect(shown([MAC, WORK], [reply(1, "anthropic", "claude-sonnet-5-5", quiet)])[0]).toBe("Claude Sonnet 5.5 answered for GPT-6.1 Sol: Work laptop didn't answer (asleep?)");
	expect(shown([MAC, WORK], [reply(1, "anthropic", "claude-sonnet-5-5", none)])[0]).toBe("Claude Sonnet 5.5 answered for GPT-6.1 Sol: none of your machines was relaying it");
	// With one Mac, as before.
	expect(shown([MAC], [reply(1, "anthropic", "claude-sonnet-5-5", none)])[0]).toBe("Claude Sonnet 5.5 answered for GPT-6.1 Sol: the Mac was asleep or not relaying it");
	expect(shown([MAC], [reply(1, "anthropic", "claude-sonnet-5-5", failed)])[0]).toBe("Claude Sonnet 5.5 answered for GPT-6.1 Sol: it failed: usage limit reached");
});

it("predicts the relay from any of the user's machines that relays the model, never the cloud machine or a Restricted one", () => {
	const state = (runners: object[]) => ({ ...emptyState(), choices: CHOICES, agent: { model: { provider: "openai", modelId: "gpt-6.1-sol" } }, runners }) as never;
	// With several machines, the one relaying it is named (the picker's "via Work laptop").
	expect(answerPath(state([{ ...MAC, online: false }, WORK]))).toEqual({ kind: "mac", label: "GPT-6.1 Sol", machine: "work", via: "Work laptop" });
	expect(answerPath(state([{ ...MAC, online: false }, { ...WORK, restricted: true }]))).toMatchObject({ kind: "fallback", state: "Mac asleep" });
	expect(answerPath(state([{ ...MAC, online: false }, { ...CLOUD, models: ["openai/gpt-6.1-sol"] }]))).toMatchObject({ kind: "fallback" });
	// The Mac Restricted and awake, listing the model: the server never relays through it, so a fallback answers.
	expect(answerPath(state([{ ...MAC, restricted: true }]))).toMatchObject({ kind: "fallback", state: "not on Mac" });
	expect(answerPath(state([{ ...MAC, restricted: true }, { ...WORK, online: false }]))).toMatchObject({ kind: "fallback" });
});

it("says why another model answered for one called with the Worker's key, in plain words", () => {
	const refused = { fallback: { requested: "anthropic/claude-sonnet-5-5", reasons: ["x"], why: [{ model: "anthropic/claude-sonnet-5-5", code: "failed", detail: "400 Your credit balance is too low to access the Anthropic API." }] } };
	const odd = { fallback: { requested: "anthropic/claude-sonnet-5-5", reasons: ["x"], why: [{ model: "anthropic/claude-sonnet-5-5", code: "failed", detail: "something new" }] } };
	expect(shown([MAC], [reply(1, "openai", "gpt-6.1-sol", refused)])[0]).toBe("GPT-6.1 Sol answered for Claude Sonnet 5.5: the provider account is out of credit");
	expect(shown([MAC], [reply(1, "openai", "gpt-6.1-sol", odd)])[0]).toBe("GPT-6.1 Sol answered for Claude Sonnet 5.5: it failed: something new");
});
