import { expect, it } from "vitest";
// @ts-expect-error plain JS module shared with the browser
import { answerPath, emptyState, modelGroups, modelName, modelOptions, modelsOn, pathNote, pickerChoices, pickerSignature, sessionModel, sessionModelOptions, signInBroken } from "../../public/app/state.js";

const failing = { state: "failing", reason: "refresh failed: 401" };
const choices = (signIn?: object) => [
	{ value: "openai/gpt-6.1-sol", label: "GPT-6.1 Sol", viaMac: true, fallbacks: ["Claude Sonnet 5.5"], ...(signIn && { signIn }) },
	{ value: "openai/gpt-6-luna", label: "GPT-6 Luna", viaMac: true, fallbacks: ["Claude Sonnet 5.5"], ...(signIn && { signIn }) },
	{ value: "anthropic/claude-sonnet-5-5", label: "Claude Sonnet 5.5", viaMac: false },
];
const values = (list: { value: string }[]) => list.map((choice) => choice.value);

it("hides relayed models whose sign-in on the Mac is broken, and only those", () => {
	expect(values(pickerChoices(choices(), ""))).toEqual(["openai/gpt-6.1-sol", "openai/gpt-6-luna", "anthropic/claude-sonnet-5-5"]);
	expect(values(pickerChoices(choices({ state: "ok" }), ""))).toEqual(["openai/gpt-6.1-sol", "openai/gpt-6-luna", "anthropic/claude-sonnet-5-5"]);
	expect(values(pickerChoices(choices(failing), ""))).toEqual(["anthropic/claude-sonnet-5-5"]);
	expect(values(pickerChoices(choices({ state: "signed-out" }), ""))).toEqual(["anthropic/claude-sonnet-5-5"]);
	expect(signInBroken({ viaMac: false, signIn: failing })).toBe(false); // only a model that runs on the Mac's login
});

it("keeps the current model shown, marked expired, so no one's choice changes", () => {
	const shown = pickerChoices(choices(failing), "openai/gpt-6-luna");
	expect(values(shown)).toEqual(["openai/gpt-6-luna", "anthropic/claude-sonnet-5-5"]);
	expect(shown[0]).toMatchObject({ label: "GPT-6 Luna", expired: true });
	expect(shown[1].expired).toBeUndefined();
	// Off the list (pt's /model takes any): added, and marked when its provider's sign-in is broken.
	expect(pickerChoices(choices(failing), "openai/gpt-5").at(-1)).toMatchObject({ value: "openai/gpt-5", label: "gpt-5", viaMac: true, expired: true });
	expect(pickerChoices(choices(), "deepseek/other").at(-1)).toEqual({ value: "deepseek/other", label: "other", viaMac: false });
});

it("says the fallback answers until the user signs in again, whether the Mac is up or asleep", () => {
	const state = (signIn: object | undefined, runners: object[] = []) => ({ ...emptyState(), choices: choices(signIn), agent: { model: { provider: "openai", modelId: "gpt-6.1-sol" } }, runners }) as never;
	const until = "until you sign in to ChatGPT again on the Mac (run `pi` and log in)";
	const mac = { runnerId: "mac", hostname: "m", online: true, models: [] };
	expect(answerPath(state(failing))).toEqual({ kind: "fallback", label: "GPT-6.1 Sol", standIn: "Claude Sonnet 5.5", why: "your ChatGPT sign-in on the Mac has expired", state: "sign-in expired", until, reason: "refresh failed: 401" });
	expect(answerPath(state({ state: "signed-out" }, [mac]))).toMatchObject({ why: "you're signed out of ChatGPT in pi on the Mac", state: "sign-in expired", until });
	// Never reported, or fine: as before.
	expect(answerPath(state(undefined))).toMatchObject({ state: "Mac asleep" });
	expect(answerPath(state({ state: "ok" }, [mac]))).toMatchObject({ state: "not on Mac" });
	// The Mac relaying it now wins over an older report.
	expect(answerPath(state(failing, [{ ...mac, models: ["openai/gpt-6.1-sol"] }]))).toEqual({ kind: "mac", label: "GPT-6.1 Sol" });
});

it("says above the composer, where a phone can read it, what answers and how to sign in again, with the Mac's reason", () => {
	const state = (signIn: object | undefined) => ({ ...emptyState(), choices: choices(signIn), agent: { model: { provider: "openai", modelId: "gpt-6.1-sol" } }, runners: [] }) as never;
	expect(pathNote(answerPath(state(failing)))).toBe(
		"Your ChatGPT sign-in on the Mac has expired, so Claude Sonnet 5.5 answers until you sign in to ChatGPT again on the Mac (run `pi` and log in). The Mac said: refresh failed: 401.",
	);
	expect(pathNote(answerPath(state({ state: "signed-out" })))).toBe("You're signed out of ChatGPT in pi on the Mac, so Claude Sonnet 5.5 answers until you sign in to ChatGPT again on the Mac (run `pi` and log in).");
	// Asleep, or fine: nothing to sign in to, so nothing said there (the pill says "Mac asleep").
	expect(pathNote(answerPath(state(undefined)))).toBe("");
	expect(pathNote(answerPath(state({ state: "ok" })))).toBe("");
});

it("gives an agent's model select the same marks and an explanation, and its settings the mark", () => {
	const options = modelOptions(choices(failing), "openai/gpt-6-luna");
	expect(options.map((option: { label: string }) => option.label)).toEqual(["GPT-6 Luna · sign-in expired", "Claude Sonnet 5.5"]);
	expect(options[0].title).toBe("openai/gpt-6-luna: your ChatGPT sign-in on the Mac has expired, so Claude Sonnet 5.5 answers until you sign in to ChatGPT again on the Mac (run `pi` and log in)");
	expect(modelOptions(choices({ state: "ok" }), "")[0]).toEqual({ value: "openai/gpt-6.1-sol", label: "GPT-6.1 Sol · via Mac", title: "openai/gpt-6.1-sol: your ChatGPT login on the Mac; while the Mac can't, Claude Sonnet 5.5 answers" });
	expect(modelName(choices(failing), "openai/gpt-6-luna")).toBe("GPT-6 Luna · sign-in expired");
	expect(modelName(choices({ state: "ok" }), "openai/gpt-6-luna")).toBe("GPT-6 Luna");
	expect(modelName(choices(), "deepseek/other")).toBe("other");
	expect(modelName(choices(), "")).toBe("");
});

const SOL = "openai/gpt-6.1-sol";
const LUNA = "openai/gpt-6-luna";
const SONNET = "anthropic/claude-sonnet-5-5";
const HAIKU = "anthropic/claude-haiku-5-5";
/** The server's list with Haiku too, `off` as Settings → Models has it. */
const listed = (off: string[] = [], signIn?: object) => [...choices(signIn), { value: HAIKU, label: "Claude Haiku 5.5", viaMac: false }].map((choice) => ({ ...choice, ...(off.includes(choice.value) && { off: true }) }));

it("offers only the models that are on in Settings, and the current one in its usual place when it is off", () => {
	expect(values(pickerChoices(listed([LUNA, HAIKU]), SOL))).toEqual([SOL, SONNET]);
	expect(values(pickerChoices(listed([LUNA, HAIKU]), LUNA))).toEqual([SOL, LUNA, SONNET]);
	// Off and its sign-in broken: still the chat's, marked as it would be if it were on.
	expect(pickerChoices(listed([SOL, LUNA], failing), LUNA)).toMatchObject([{ value: LUNA, expired: true }, { value: SONNET }, { value: HAIKU }]);
	expect(modelOptions(listed([SOL, LUNA]), HAIKU).map((option: { value: string }) => option.value)).toEqual([SONNET, HAIKU]);
	expect(modelName(listed([HAIKU]), HAIKU)).toBe("Claude Haiku 5.5");
});

it("offers an agent's own list in place of Settings', also a model that is off there, but none whose sign-in is broken", () => {
	expect(values(pickerChoices(listed([HAIKU]), SONNET, [HAIKU, SONNET]))).toEqual([SONNET, HAIKU]);
	expect(values(pickerChoices(listed([HAIKU]), SOL, [HAIKU]))).toEqual([SOL, HAIKU]);
	expect(values(pickerChoices(listed([], failing), "", [SOL, HAIKU]))).toEqual([HAIKU]);
	expect(modelOptions(listed([HAIKU]), "", [HAIKU]).map((option: { value: string }) => option.value)).toEqual([HAIKU]);
	// None of its own: Settings'.
	for (const none of [undefined, null]) expect(values(pickerChoices(listed([HAIKU]), "", none))).toEqual([SOL, LUNA, SONNET]);
});

it("goes to the next wider list when a key taken away leaves none of one, so there is always one to pick", () => {
	expect(values(modelsOn(listed([HAIKU]), ["google/gemini-4-neon"]))).toEqual([SOL, LUNA, SONNET]);
	expect(values(modelsOn(listed([SOL, LUNA, SONNET, HAIKU])))).toEqual([SOL, LUNA, SONNET, HAIKU]);
});

it("offers a coding session the models that are on, and forgets a pick turned off since", () => {
	expect(sessionModelOptions(listed([LUNA, HAIKU]), SONNET, "Main").map((option: { value: string }) => option.value)).toEqual(["", SOL]);
	expect(sessionModel(SOL, listed(), SONNET)).toBe(SOL);
	expect(sessionModel(SOL, listed([SOL]), SONNET)).toBe("");
});

it("lists the models for Settings under their provider's name, with who is on each and why one isn't offered now", () => {
	const row = (id: number, value: string, more: object) => ({ id, model: { provider: value.split("/")[0], modelId: value.split("/")[1] }, ...more });
	const rows = [row(1, SONNET, { kind: "main" }), row(2, SONNET, { kind: "thread", title: "A chat" }), row(3, HAIKU, { kind: "agent", agent: { id: "a1", name: "Scout" } }), row(4, SONNET, { kind: "agent", agent: { id: "a2", name: "Rex" } })];
	expect(modelGroups(listed([HAIKU]), rows)).toEqual([
		{ name: "ChatGPT", models: [{ value: SOL, label: "GPT-6.1 Sol", on: true, users: [] }, { value: LUNA, label: "GPT-6 Luna", on: true, users: [] }] },
		{ name: "Claude", models: [{ value: SONNET, label: "Claude Sonnet 5.5", on: true, users: ["Main", "Rex"] }, { value: HAIKU, label: "Claude Haiku 5.5", on: false, users: ["Scout"] }] },
	]);
	expect(modelGroups(listed([], failing), [])[0].models[0]).toMatchObject({ on: true, broken: "your ChatGPT sign-in on the Mac has expired" });
	expect(modelGroups([], rows)).toEqual([]);
	// A provider with no name here yet is still listed, by its id.
	expect(modelGroups([{ value: "newco/m1", label: "M1", viaMac: false }], [])[0].name).toBe("newco");
});

it("redraws the top bar's select when only the Mac's reason changes, so its tooltip isn't stale", () => {
	const state = (signIn: object) => ({ ...emptyState(), choices: choices(signIn), agent: { model: { provider: "openai", modelId: "gpt-6.1-sol" } }, runners: [] }) as never;
	const signature = (signIn: object) => {
		const s = state(signIn);
		return pickerSignature(pickerChoices(choices(signIn), "openai/gpt-6.1-sol"), "openai/gpt-6.1-sol", answerPath(s));
	};
	// Still failing, still the same choices and fallback: only the reason differs, and the tooltip shows it.
	expect(signature(failing)).not.toBe(signature({ state: "failing", reason: "refresh failed: 403" }));
	expect(signature(failing)).toBe(signature({ ...failing }));
	expect(signature(failing)).not.toBe(signature({ state: "signed-out" }));
});
