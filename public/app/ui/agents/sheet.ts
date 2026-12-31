/*
 * What is open is this file's store, not a component's state (it is still called the sheet, from when it was one): a
 * pause or a delete from an agent's menu reaches the page open on that agent, and every async answer checks the sheet
 * it was asked for is still the one open (`key`).
 */
import { queryOptions } from "@tanstack/react-query";
import { createStore } from "zustand/vanilla";
import {
	agentChanges,
	agentErrorField,
	agentErrorText,
	agentFormFields,
	agentGrantsPath,
	agentPageHash,
	agentPayload,
	agentTextConflict,
	clampThinkingLevelForModel,
	rebaseFields,
	triggerErrors,
	mainFormFields,
	mainLabel,
	mainName,
	mainPayload,
	MAIN_CONVERSATION,
	modelOptions,
	pickerChoices,
	providerImageInfo,
	unsavedWords,
} from "../../state.js";
import { toast } from "../../lib/toast.ts";
import type { AgentSheetTarget } from "../../store/app.ts";
import { goToChat, pickerModel } from "../../store/chat.ts";
import { current } from "../../store/conversation.ts";
import { agentsQuery, api, type ApiError, qk, queryClient } from "../../store/queries.ts";
import { goTo } from "../../store/route.ts";
import type { Approval, State } from "../../store/types.ts";
import type { AgentTrigger, TriggersAnswer } from "../settings/types.ts";
import { type Agent, agentsChanged, dropRecord, grantsKey, putRecord, recordOf, syncAgentSummary, words } from "./agents.ts";

/** `triggers`: what wakes it, once read (readTriggers): kept apart from its record on the server, one form with it here. */
export type Fields = ReturnType<typeof agentFormFields> & { triggers?: AgentTrigger[] };
/** Main's proposal (an `agent` approval card): what it proposes, and the code its card is answered by. */
export type Proposal = Approval & { code: string; agent?: Partial<Agent> & { brief?: string; connectors?: string[] } };
export type Grant = { kind: string; label?: string; at?: number };

/**
 * `reloading`: the record is read again for a new brief.
 * `proposal`: the New agent form opened from Main's card (its Edit), whose Create answers that card.
 * `pristine`: the fields as the page was opened or last saved, so leaving with others typed asks first (state.js
 * unsavedWords) and the Save bar says what changed (changedLine); the brief and notes are sent only when they differ
 * from it, with it as what they replace (state.js agentChanges). A record read again moves the fields left untouched
 * (state.js rebaseFields).
 * `theirs`: a brief or notes written on the server while they were being typed over, which a save found (shown by the field).
 * `top` is bumped to put the sheet back at its top after the next paint; `focus` names what to focus then.
 */
export type Sheet = {
	key: number;
	mode: "new" | "settings";
	id?: string;
	record?: Agent;
	proposal?: Proposal;
	/**
	 * The brief Main's proposal came with, kept after its card goes (expired, answered elsewhere): sent back as it was,
	 * it is said to be Main's (`briefBy: "main"`), never stored as the user's words.
	 */
	proposalBrief?: string;
	fields: Fields;
	pristine?: Fields;
	errors: Record<string, string>;
	requestId?: string;
	busy: boolean;
	/** Main's page opened before its row came: the first row replaces what it shows whole (followMainRow). */
	waiting?: boolean;
	picking: boolean;
	theirs?: { brief?: string; notes?: string };
	reloading?: boolean;
	/** Its record is gone (GET /agents/<id> said 404): deleted, or never there. */
	gone?: boolean;
	briefOpen?: boolean;
	/** Its event triggers as the server has them, with the sources there are and its last events; "failed" when they couldn't be read. */
	events?: TriggersAnswer | "failed";
	/** Set when changing the model in the form clamped a previously chosen reasoning level to fit the new model. */
	clampedThinking?: { from: string; to: string; model: string };
	/** Stashed provider imageGen value when temporarily switching away to another model provider in the same edit. */
	stashedImageGen?: { providerId: string; value: boolean | null };
	top: number;
	focus?: { selector: string; seq: number };
};

/** The sheet open, the agent #agent-delete asks about, and the agent just made (its page shows its chat in its place). */
type SheetUi = { sheet?: Sheet; deleting?: { id: string; name: string }; created?: { conversationId?: number } };
export const sheetStore = createStore<SheetUi>(() => ({}));

let keys = 0;
let focusSeq = 0;
const shown = (): Sheet | undefined => sheetStore.getState().sheet;
export const isOpen = (key: number): boolean => shown()?.key === key;

export function change(key: number, edit: Partial<Sheet> | ((sheet: Sheet) => Partial<Sheet>)): boolean {
	const sheet = shown();
	if (sheet?.key !== key) return false;
	sheetStore.setState({ sheet: { ...sheet, ...(typeof edit === "function" ? edit(sheet) : edit) } });
	return true;
}

export function setField<K extends keyof Fields>(key: number, field: K, value: Fields[K]): void {
	change(key, (sheet) => ({
		fields: { ...sheet.fields, [field]: value },
		...(field === "thinkingLevel" ? { clampedThinking: undefined } : {}),
	}));
}

/** Change the model field, clamp an unsupported reasoning level, and reset/restore provider image gen across providers. */
export function setModelField(key: number, modelValue: string): void {
	change(key, (sheet) => {
		const { level, clampedFrom } = clampThinkingLevelForModel(current().choices, modelValue, sheet.fields.thinkingLevel ?? "");
		const hasImageGen = "imageGen" in sheet.fields;
		let imagePatch: { imageGen?: boolean | null } = {};
		let stashedImageGen = sheet.stashedImageGen;
		if (hasImageGen) {
			const prevId = providerImageInfo(sheet.fields.model)?.id;
			const nextId = providerImageInfo(modelValue)?.id;
			if (prevId !== nextId) {
				if (nextId && stashedImageGen?.providerId === nextId) {
					imagePatch = { imageGen: stashedImageGen.value };
					stashedImageGen = undefined;
				} else {
					if (prevId && sheet.fields.imageGen !== null && stashedImageGen === undefined) {
						stashedImageGen = { providerId: prevId, value: sheet.fields.imageGen };
					}
					imagePatch = { imageGen: null };
				}
			}
		}
		return {
			fields: { ...sheet.fields, model: modelValue, thinkingLevel: level, ...imagePatch },
			clampedThinking: clampedFrom ? { from: clampedFrom, to: level, model: modelValue } : undefined,
			stashedImageGen,
		};
	});
}

/** Toggle provider-paired image generation (Nano Banana 3 / GPT Image); turning it on also enables the `images` tool. */
export function setImageGenField(key: number, enabled: boolean): void {
	change(key, (sheet) => ({
		fields: {
			...sheet.fields,
			imageGen: enabled,
			...(enabled && !sheet.fields.extensions.includes("images") ? { extensions: [...sheet.fields.extensions, "images"] } : {}),
		},
		stashedImageGen: undefined,
	}));
}

/** Update extensions; disabling `images` also clears provider-paired image generation, and enabling a scout plugin switches `skillMode` off `"shared"`. */
export function setExtensionsField(key: number, extensions: string[]): void {
	const pluginIds = ((queryClient.getQueryData(agentsQuery.queryKey)?.plugins as { id?: string }[] | undefined) ?? []).map((p) => p.id).filter(Boolean);
	const isScoutNow = extensions.some((ext) => pluginIds.includes(ext));
	change(key, (sheet) => ({
		fields: {
			...sheet.fields,
			extensions,
			...(!extensions.includes("images") && sheet.fields.imageGen !== null ? { imageGen: null } : {}),
			...(isScoutNow && sheet.fields.skillMode === "shared" ? { skillMode: "none" } : {}),
		},
		...(!extensions.includes("images") ? { stashedImageGen: undefined } : {}),
	}));
}

/** Focus what `selector` finds in the form once it is drawn. */
export const focusOn = (selector: string): Pick<Sheet, "focus"> => ({ focus: { selector, seq: ++focusSeq } });

/** An agent's standing grants (GET /agents/<id>/grants): read once per opening, and again after a revoke or an "Always allow". */
export const grantsQuery = (id: string) =>
	queryOptions({
		queryKey: grantsKey(id),
		queryFn: async (): Promise<Grant[]> => (await api<{ grants?: Grant[] }>(agentGrantsPath(id))).grants ?? [],
		staleTime: Number.POSITIVE_INFINITY,
		// A failed read stays failed until the sheet is opened again, as its note says (not on going back from Edit).
		retryOnMount: false,
	});

/**
 * The models offered (the picker's list, `own` when the form gives the agent one), the agent's model kept when it isn't
 * on it or its sign-in on the Mac is broken.
 */
export function agentModels(choices: State["choices"], picked: string, record: Agent | undefined, own?: readonly string[] | null): [value: string, label: string, title?: string][] {
	const options = modelOptions(choices, picked, own);
	// The agent's saved model stays offered while another is picked, so the pick can be taken back.
	const saved = record?.model ? `${record.model.provider}/${record.model.modelId}` : "";
	if (saved && !options.some((option) => option.value === saved)) options.push(...modelOptions(choices, saved).filter((option) => option.value === saved));
	const list: [string, string, string?][] = options.map(({ value, label, title }) => [value, label, title]);
	if (!picked) list.unshift(["", "Pick a model"]);
	return list;
}

/** Main's page's id (#a/main): never an agent's (src/agents/agents.ts newId). */
export const MAIN_ID = "main";

/** Main as its page reads it, from its row in the summaries (it has no agent record): its name, face, model and reasoning level. */
export function mainRecord(): Agent {
	const row = current().summaries.find((r) => r.kind === "main") as { face?: string; avatar?: string; place?: string; model?: { provider: string; modelId: string }; thinkingLevel?: string } | undefined;
	return {
		id: MAIN_ID,
		name: mainName(current().summaries),
		extensions: [],
		...(row?.face ? { face: row.face } : {}),
		...(row?.avatar ? { avatar: row.avatar } : {}),
		...(row?.place ? { place: row.place } : {}),
		...(row?.model ? { model: row.model } : {}),
		...(row?.thinkingLevel ? { thinkingLevel: row.thinkingLevel } : {}),
	} as Agent;
}

const fieldsOf = (sheet: Pick<Sheet, "id" | "record">): Fields => (sheet.id === MAIN_ID ? (mainFormFields(sheet.record) as unknown as Fields) : agentFormFields(sheet.record));

/**
 * The page's record read again (another device's save, a new brief, Main's row): shown, and the fields left untouched
 * follow it (state.js rebaseFields); what is typed stays, with what it started from, so a save says what it replaces.
 */
function takeRecord(sheet: Sheet, record: Agent): Partial<Sheet> {
	const fresh = fieldsOf({ id: sheet.id, record });
	return { record, ...rebaseFields(sheet.fields, sheet.pristine ?? sheet.fields, fresh) };
}

/** Main's page follows its row as the rows come (another device's rename, or the first rows after a cold link). */
export function followMainRow(): void {
	const sheet = shown();
	if (sheet?.id !== MAIN_ID || !current().summaries.some((r) => r.kind === "main")) return;
	const record = mainRecord();
	// The first rows after a cold link: what the page was opened with was a guess ("Main"), so they replace it whole.
	if (sheet.waiting) {
		const fields = fieldsOf({ id: MAIN_ID, record });
		return void change(sheet.key, { record, fields, pristine: fields, busy: false, waiting: false });
	}
	// A save is out: it reads the row when it ends, against what it sent (saved), so a field put back meanwhile stays put back.
	if (sheet.busy) return;
	change(sheet.key, takeRecord(sheet, record));
}

/** Open the sheet on `target` (its page, AgentPage), drawn at once and filled in as its reads come back. */
export async function openAgentSheet(target: AgentSheetTarget): Promise<void> {
	const listed = queryClient.getQueryState(agentsQuery.queryKey);
	// What this deployment offers an agent isn't known yet, or changed since (Settings' integrations): asked first.
	const unknown = listed?.data === undefined || listed.isInvalidated;
	const key = ++keys;
	// One sheet for the form and settings: each opens at its top, not where the other was scrolled to.
	const top = (shown()?.top ?? 0) + 1;
	let sheet: Sheet;
	if (target.mode === "proposal") {
		// Main's proposal, prefilled (agentFormFields reads it as a record); Create agent answers its card.
		const proposal = target.approval as Proposal;
		const fields = agentFormFields(proposal.agent);
		const pluginIds = ((queryClient.getQueryData(agentsQuery.queryKey)?.plugins as { id?: string }[] | undefined) ?? []).map((p) => p.id).filter(Boolean);
		if (fields.extensions.some((ext: string) => pluginIds.includes(ext)) && fields.skillMode === "shared") fields.skillMode = "none";
		sheet = { key, mode: "new", proposal, ...(proposal.agent?.brief ? { proposalBrief: proposal.agent.brief } : {}), fields, pristine: fields, errors: {}, busy: unknown, picking: false, top };
	} else if (target.mode === "settings" && target.agentId === MAIN_ID) {
		// Main's page: what it has is on its row, so nothing is read; until the rows come (a link opened cold), it waits for
		// them (followMainRow), so an edit never starts from "Main" while it has another name.
		const record = mainRecord();
		const waiting = !current().summaries.some((r) => r.kind === "main");
		const fields = fieldsOf({ id: MAIN_ID, record });
		sheetStore.setState({ sheet: { key, mode: "settings", id: MAIN_ID, record, fields, pristine: fields, errors: {}, busy: waiting, waiting, picking: false, top } });
		return;
	} else if (target.mode === "settings") {
		const record = recordOf(target.agentId);
		const fields = agentFormFields(record);
		sheet = { key, mode: "settings", id: target.agentId, record, fields, pristine: fields, errors: {}, busy: true, picking: false, top };
	} else {
		const choices = current().choices;
		const fields = agentFormFields(undefined);
		// The picker's model, unless its sign-in on the Mac is broken (kept there as the current one): then the first offered.
		const model = pickerModel();
		const picked = model ? `${model.provider}/${model.modelId}` : "";
		fields.model = picked && !pickerChoices(choices, picked).find((choice) => choice.value === picked)?.expired ? picked : (pickerChoices(choices, "")[0]?.value ?? "");
		// A start: the web, which most agents watch. Anything else is a tap away.
		fields.extensions = ["web"];
		// Its tile starts plain, as Main's is (ink on paper): a colour is the person's choice, a tap away, never one the
		// app picks for them.
		// A new agent's form is the user's approval (docs/threads.md §18.2); one requestId per form, so a double tap or a
		// retry after a dropped reply makes one agent.
		sheet = { key, mode: "new", fields, pristine: fields, errors: {}, requestId: crypto.randomUUID(), busy: unknown, picking: false, top };
	}
	// Its grants are read afresh each opening, before anything draws the last opening's; a failed read says so in its
	// section, not "Nothing yet." (which would hide a grant still in force).
	if (sheet.id !== undefined) queryClient.removeQueries({ queryKey: grantsKey(sheet.id), exact: true });
	sheetStore.setState({ sheet });
	if (sheet.id !== undefined) void readTriggers(key, sheet.id);
	try {
		if (sheet.mode === "settings" && sheet.id !== undefined) {
			const id = sheet.id;
			const [record] = await Promise.all([
				api<Agent>(`/agents/${encodeURIComponent(id)}`),
				queryClient.prefetchQuery(grantsQuery(id)),
				unknown ? queryClient.fetchQuery(agentsQuery) : undefined,
			]);
			putRecord(record);
			// Its fields as read now; anything typed while it was read (from the list's copy) stays.
			if (!change(key, (now) => takeRecord(now, record))) return;
		} else if (unknown) await queryClient.fetchQuery(agentsQuery);
	} catch (error) {
		// Deleted (a link to it, or Back to its page after a delete): its page gives way (AgentPage).
		if ((error as ApiError).status === 404 && sheet.mode === "settings") change(key, { gone: true });
		else change(key, { errors: { form: `Couldn't load the agent: ${words(error)}` } });
	}
	change(key, { busy: false });
}

const triggersPath = (id: string, rest = "") => `/agents/${encodeURIComponent(id)}/triggers${rest}`;
const sameTriggers = (a: Fields | undefined, b: Fields | undefined) => JSON.stringify(a?.triggers) === JSON.stringify(b?.triggers);

/** Its triggers as the server has them now: what they start from, and the fields too unless changed from `since`. */
function takeTriggers(sheet: Sheet, read: TriggersAnswer, since: Fields | undefined = sheet.pristine): Partial<Sheet> {
	return {
		events: read,
		pristine: { ...(sheet.pristine ?? sheet.fields), triggers: read.triggers },
		...(sameTriggers(sheet.fields, since) ? { fields: { ...sheet.fields, triggers: read.triggers } } : {}),
	};
}

export async function readTriggers(key: number, id: string): Promise<void> {
	try {
		const read = await api<TriggersAnswer>(triggersPath(id));
		// An older server, which doesn't know the route, answers without them: then there is nothing to show.
		if (Array.isArray(read?.triggers) && Array.isArray(read?.sources)) change(key, (sheet) => takeTriggers(sheet, read));
	} catch {
		change(key, { events: "failed" });
	}
}

/** "Send test": an event made up for one saved trigger. The answer lists it with what became of it. */
export async function testTrigger(key: number, id: string, { source, type }: AgentTrigger): Promise<void> {
	const read = await api<TriggersAnswer>(triggersPath(id, "/test"), { method: "POST", body: JSON.stringify({ source, type }) });
	change(key, (sheet) => takeTriggers(sheet, read));
	void queryClient.invalidateQueries({ queryKey: qk.events });
}

export function closeSheet(): void {
	if (shown()) sheetStore.setState({ sheet: undefined });
}

export function sheetUnsaved(sheet: Sheet | undefined = shown()): string | undefined {
	if (!sheet) return undefined;
	return unsavedWords(sheet.fields, sheet.pristine);
}

export function discardSheetEdits(): void {
	const sheet = shown();
	if (sheet) change(sheet.key, { fields: sheet.pristine ?? sheet.fields, theirs: undefined, clampedThinking: undefined, stashedImageGen: undefined, errors: {} });
}


/** Pause or resume (PATCH {paused}): the row and the bar follow from the server's next rows. */
export async function pauseAgent(id: string, paused: boolean): Promise<void> {
	try {
		const record = await api<Agent>(`/agents/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ paused }) });
		putRecord(record);
		syncAgentSummary(record);
		agentsChanged();
		toast("info", paused ? `Paused ${record.name}. It still answers when you write to it.` : `Resumed ${record.name}.`);
		const sheet = shown();
		if (sheet?.id === id) change(sheet.key, { record });
	} catch (error) {
		toast("error", `Could not ${paused ? "pause" : "resume"} the agent: ${words(error)}`);
	}
}

/** "Continue once" over the spend limit, or whether that limit holds the user's own messages (src/agents/caps.ts). */
export async function agentLimitAction(id: string, action: "continue-once" | "holds-user", method: "POST" | "PUT", body?: unknown): Promise<void> {
	try {
		const record = await api<Agent>(`/agents/${encodeURIComponent(id)}/${action}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
		putRecord(record);
		syncAgentSummary(record);
		const sheet = shown();
		if (sheet?.id === id) change(sheet.key, { record });
	} catch (error) {
		toast("error", words(error));
	}
}

export function confirmAgentDelete(id: string, name: string): void {
	sheetStore.setState({ deleting: { id, name } });
}

export async function answerDelete(answer: string): Promise<void> {
	const asked = sheetStore.getState().deleting;
	if (asked) sheetStore.setState({ deleting: undefined });
	if (!asked || answer !== "delete") return;
	const { id, name } = asked;
	if (shown()?.id === id) closeSheet();
	const conversationId = recordOf(id)?.conversationId ?? current().summaries.find((r) => r.agent?.id === id)?.id;
	if (conversationId !== undefined && current().focusId === conversationId) goToChat(MAIN_CONVERSATION);
	try {
		await api(`/agents/${encodeURIComponent(id)}`, { method: "DELETE" });
		dropRecord(id);
		agentsChanged();
		toast("info", `Deleted ${name}.`);
	} catch (error) {
		if ((error as ApiError).status === 404) return dropRecord(id);
		toast("error", `Could not delete ${name}: ${words(error)}`);
	}
}

/** The brief's time on the agent's live row (summaries frame), which moves when Main sets a new one. */
export function liveBriefAt(id: string | undefined): number | undefined {
	return (current().summaries.find((r) => r.agent?.id === id)?.agent as { briefAt?: number } | undefined)?.briefAt;
}

export function refreshBriefShown(): void {
	const sheet = shown();
	if (sheet?.mode !== "settings" || !sheet.record || sheet.reloading || sheet.id === undefined) return;
	const briefAt = liveBriefAt(sheet.id);
	if (briefAt === undefined || briefAt === sheet.record.briefAt) return;
	const { key, id } = sheet;
	change(key, { reloading: true });
	api<Agent>(`/agents/${encodeURIComponent(id)}`)
		.then((record) => {
			putRecord(record);
			change(key, (now) => takeRecord(now, record));
		})
		.catch(() => {})
		.finally(() => {
			change(key, { reloading: false });
			// A newer brief came while this read was out: read once more
			if (liveBriefAt(id) !== briefAt) refreshBriefShown();
		});
}

/** "Ask Main to refresh" (POST /agents/<id>/brief): the record says it was asked, and the brief comes with a later row. */
export async function askBrief(key: number, id: string): Promise<void> {
	const updated = await api<Agent>(`/agents/${encodeURIComponent(id)}/brief`, { method: "POST", body: JSON.stringify({ requestId: crypto.randomUUID() }) });
	putRecord(updated);
	agentsChanged();
	toast("info", `Asked ${mainLabel()}. The brief updates here once it writes it.`);
	change(key, (now) => takeRecord(now, updated));
}

/** A kept version of an agent's notes, and a tidy waiting for an answer (src/agents/notes.ts). */
export type NotesVersion = { at: number; by: "agent" | "user" | "tidy" | "restore"; notes: string };
export type NotesTidy = { at: number; before: string; notes: string; conflicts: string[]; restoredLinks: string[] };
export type NotesUpkeep = { agent: Agent; near: boolean; history: NotesVersion[]; tidy: NotesTidy | null; /** How long a tidy has been under way (ms). */ tidying?: number | null; /** Why the last tidy left nothing to review. */ tidyError?: string | null };

export const notesUpkeepPath = (id: string, rest = "") => `/agents/${encodeURIComponent(id)}/notes${rest}`;

/**
 * Upkeep of an agent's notes on the server (tidy, apply, discard, restore): what it answers with is the page's record
 * now, so the notes field follows it.
 */
export async function notesUpkeep(key: number, id: string, rest: string, method: "POST" | "DELETE", body?: unknown): Promise<NotesUpkeep> {
	const upkeep = await api<NotesUpkeep>(notesUpkeepPath(id, rest), { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
	putRecord(upkeep.agent);
	agentsChanged();
	change(key, (now) => takeRecord(now, upkeep.agent));
	return upkeep;
}

/** Revoke one of an agent's standing grants, then read them again (a failure of either is the caller's to show). */
/** What may be always allowed besides what is: read as "Add" opens, since it follows the tools it has saved. */
export type GrantOptions = { options: { key: string; label: string }[]; comments: boolean };
export async function grantOptions(id: string): Promise<GrantOptions> {
	const { options = [], comments = false } = await api<Partial<GrantOptions>>(agentGrantsPath(id));
	return { options, comments };
}

export async function addGrant(id: string, kind: string): Promise<void> {
	const { grants = [] } = await api<{ grants?: Grant[] }>(agentGrantsPath(id), { method: "PUT", body: JSON.stringify({ kind }) });
	queryClient.setQueryData(grantsKey(id), grants);
}

export async function revokeGrant(id: string, kind: string): Promise<void> {
	await api(agentGrantsPath(id, kind), { method: "DELETE" });
	await queryClient.fetchQuery({ ...grantsQuery(id), staleTime: 0 });
}

/**
 * Saved: the record the server gave back is the page's, and what was saved is what the fields start from now; a field
 * typed into again while the save was out keeps that.
 */
function saved(key: number, sent: Fields, record: Agent): void {
	change(key, (now) => {
		const fresh = fieldsOf({ id: now.id, record });
		const fields = { ...fresh };
		for (const field of Object.keys(now.fields) as (keyof Fields)[]) if (JSON.stringify(now.fields[field]) !== JSON.stringify(sent[field])) (fields as Record<string, unknown>)[field] = now.fields[field];
		// Not in the record: they are saved on their own, before it (submitSheet).
		if (now.pristine?.triggers) {
			fresh.triggers = now.pristine.triggers;
			fields.triggers = now.fields.triggers;
		}
		return { busy: false, record, fields, pristine: fresh, theirs: undefined, clampedThinking: undefined, stashedImageGen: undefined, errors: {} };
	});
}

/**
 * Main's Save: its name, face and where it works (PATCH /main), then its model (its chat's, as the model picker sets it: POST
 * /configure), each only when changed. Its row comes back with the summaries, which its page reads.
 */
async function submitMain(sheet: Sheet): Promise<void> {
	const { key } = sheet;
	const { errors, body, model, thinkingLevel } = mainPayload(sheet.fields, sheet.pristine);
	if (!body) return void change(key, { errors, ...focusOn("[aria-invalid='true']") });
	change(key, { errors, busy: true });
	/** What PATCH /main stored, should the model after it fail: the page starts from that now, so an edit made since stays one. */
	let stored: Partial<Fields> = {};
	/** The same as its row will say it, which may come later than the failure. */
	let row: Partial<Agent> = {};
	try {
		if (Object.keys(body).length > 0) await api("/main", { method: "PATCH", body: JSON.stringify(body) });
		stored = Object.fromEntries(Object.keys(body).map((field) => [field, sheet.fields[field as keyof Fields]]));
		row = {
			...("name" in body ? { name: (body.name as string | null) ?? "Main" } : {}),
			...("face" in body ? { face: (body.face as string | null) ?? undefined } : {}),
			...("avatar" in body ? { avatar: (body.avatar as string | null) ?? undefined } : {}),
			...("place" in body ? { place: (body.place as string | null) ?? undefined } : {}),
		} as Partial<Agent>;
		if (model || thinkingLevel !== undefined) {
			await api("/configure", {
				method: "POST",
				body: JSON.stringify({ ...(model ? { model } : {}), ...(thinkingLevel !== undefined ? { thinkingLevel } : {}) }),
			});
		}
		if (!isOpen(key)) return;
		const record = {
			...mainRecord(),
			...row,
			...(model ? { model } : {}),
			...(thinkingLevel !== undefined ? { thinkingLevel: thinkingLevel ?? undefined } : {}),
		} as Agent;
		saved(key, sheet.fields, record);
		if (Object.keys(body).length > 0 || model || thinkingLevel !== undefined) toast("success", "Saved.");
	} catch (error) {
		const message = (error as Error)?.message ?? String(error);
		const field = agentErrorField(message);
		change(key, (now) => ({ ...takeRecord({ ...now, pristine: { ...(now.pristine ?? now.fields), ...stored } }, { ...mainRecord(), ...row } as Agent), busy: false, errors: { [field === "name" || field === "face" || field === "place" || field === "model" || field === "thinkingLevel" ? field : "form"]: agentErrorText(message) } }));
	}
}

export async function submitSheet(): Promise<void> {
	const sheet = shown();
	if (!sheet || sheet.busy) return;
	const { key } = sheet;
	if (sheet.id === MAIN_ID) return await submitMain(sheet);
	const { errors: wrong, body } = agentPayload(sheet.fields);
	const triggers = sameTriggers(sheet.fields, sheet.pristine) ? undefined : sheet.fields.triggers;
	const triggersWrong = triggers === undefined ? {} : triggerErrors(triggers, typeof sheet.events === "object" ? sheet.events.sources : []);
	const errors = { ...wrong, ...triggersWrong };
	if (!body || Object.keys(triggersWrong).length > 0) {
		change(key, { errors, ...(errors.avatar || errors.face ? { picking: true } : {}), ...focusOn("[aria-invalid='true']") });
		return;
	}
	change(key, { errors, busy: true });
	const settings = sheet.mode === "settings";
	if (triggers !== undefined && sheet.id !== undefined) {
		try {
			const read = await api<TriggersAnswer>(triggersPath(sheet.id), { method: "PUT", body: JSON.stringify({ triggers }) });
			change(key, (now) => takeTriggers(now, read, sheet.fields));
			void queryClient.invalidateQueries({ queryKey: qk.events });
		} catch (error) {
			if (!isOpen(key)) return toast("error", `Couldn't save what wakes the agent: ${words(error)}`);
			return void change(key, { busy: false, errors: { triggers: `Couldn't save: ${words(error)}` } });
		}
	}
	// Main's proposal's brief, sent back as Main wrote it: Main's (its card answered or gone, the form a plain create now).
	if (!settings && sheet.proposalBrief !== undefined && typeof body.brief === "string" && body.brief !== "" && body.brief === sheet.proposalBrief.trim()) body.briefBy = "main";
	try {
		// Settings sends only what was changed here (state.js agentChanges): the rest stays as the server has it now.
		const changes = settings ? agentChanges(sheet.record, body, sheet.pristine) : undefined;
		if (changes && Object.keys(changes).length === 0) {
			saved(key, sheet.fields, sheet.record as Agent);
			if (triggers !== undefined) toast("success", "Saved.");
			return;
		}
		// Main's proposal is answered by its card's route, which makes the agent with Main's brief (docs/threads.md §18.2).
		const record = settings
			? await api<Agent>(`/agents/${encodeURIComponent(sheet.id ?? "")}`, { method: "PATCH", body: JSON.stringify(changes) })
			: sheet.proposal
				? (await api<{ agent: Agent }>(`/agents/drafts/${encodeURIComponent(sheet.proposal.code)}`, { method: "POST", body: JSON.stringify({ decision: "approve", agent: { ...body, connectors: sheet.proposal.agent?.connectors ?? [] } }) })).agent
				: await api<Agent>("/agents", { method: "POST", body: JSON.stringify({ ...body, requestId: sheet.requestId }) });
		putRecord(record);
		if (settings) syncAgentSummary(record);
		agentsChanged();
		if (!isOpen(key)) return;
		if (settings) {
			saved(key, sheet.fields, record);
			toast("success", "Saved.");
		} else {
			// Its chat, in the form's place: the page does it (AgentPage), as only it knows where the form was opened from.
			sheetStore.setState({ sheet: undefined, created: { conversationId: record.conversationId } });
		}
	} catch (error) {
		if (!isOpen(key)) return toast("error", `Couldn't save the agent: ${words(error)}`);
		// Main's proposal expired or was answered elsewhere: the form stays, and Create makes it as the user's own.
		if (sheet.proposal && (error as ApiError).status === 404) {
			change(key, { busy: false, proposal: undefined, requestId: crypto.randomUUID(), errors: { form: `${mainLabel()}'s proposal expired or was answered elsewhere. Create agent makes this one as yours, with the brief as it is here.` } });
			return;
		}
		// Main wrote a brief, or the agent its notes, since the edit began: shown by their fields, the edit kept, and a
		// second Save replaces them with what was typed.
		if (settings && agentTextConflict(error)) return void (await rebaseTexts(key, sheet.id ?? ""));
		const message = (error as Error)?.message;
		const field = agentErrorField(message);
		change(key, {
			busy: false,
			errors: { [field]: agentErrorText(message ?? String(error)) },
			...(field === "avatar" || field === "face" ? { picking: true } : {}),
			...focusOn("[aria-invalid='true']"),
		});
	}
}

/**
 * After a save refused for a brief or notes written meanwhile: the record read again and taken as any newer record is
 * (takeRecord: every field left untouched, on either tab, takes its value, so the next save can't put back an old limit
 * or model). A brief or notes typed over keeps what was typed, the newer text shown by it, and becomes what the next
 * Save replaces (its `before`), with a word that Save does so.
 */
export async function rebaseTexts(key: number, id: string): Promise<void> {
	const record = await api<Agent>(`/agents/${encodeURIComponent(id)}`).catch(() => undefined);
	if (!record) return void change(key, { busy: false, errors: { form: "Couldn't save: it changed meanwhile, and reading it again failed. Try again." } });
	putRecord(record);
	change(key, (sheet) => {
		const taken = takeRecord(sheet, record);
		const fields = taken.fields as Fields;
		const pristine = { ...(taken.pristine as Fields) };
		const theirs = { ...sheet.theirs };
		const errors: Record<string, string> = {};
		for (const field of ["brief", "notes"] as const) {
			const now = String(record[field] ?? "");
			if (fields[field] === undefined || now.trim() === String(pristine[field] ?? "").trim()) continue;
			theirs[field] = now;
			errors[field] = field === "brief" ? "The brief changed since you opened this (now shown above). Save again to replace it with yours." : "It wrote new notes since you opened these (shown above). Save again to replace them with yours.";
			pristine[field] = now;
		}
		return { busy: false, record, fields, pristine, theirs, errors, ...focusOn("[aria-invalid='true']") };
	});
}

export function openAgentPage(id: string): void {
	goTo(agentPageHash({ id }));
}

export function openNewAgent(from?: Approval): void {
	goTo(agentPageHash({ from: from?.id }));
}
