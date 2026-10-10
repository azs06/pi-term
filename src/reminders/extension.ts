import { defineExtension, defineTool, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { localTime } from "../jobs/schedule.ts";
import { MAX_REMINDER_CHARS, parseLocal, type Reminders } from "./reminders.ts";

/** The agent's side of one-off reminders: set, list, and cancel. Setting one needs no confirmation: it costs nothing. */

const Parameters = Type.Object({
	action: Type.Union([Type.Literal("set"), Type.Literal("list"), Type.Literal("cancel")], { description: "set a reminder, list pending ones, or cancel the one with id" }),
	text: Type.Optional(Type.String({ description: "set: what to remind the user of, written to them", maxLength: MAX_REMINDER_CHARS })),
	at: Type.Optional(Type.String({ description: 'set: local date and 24-hour time, "YYYY-MM-DD HH:MM"' })),
	in_minutes: Type.Optional(Type.Integer({ minimum: 1, description: "set: in this many minutes from now (instead of at)" })),
	id: Type.Optional(Type.String({ description: "cancel: the reminder's id (from list)" })),
});

function text(value: string, isError = false) {
	return { content: [{ type: "text" as const, text: value }], ...(isError && { isError: true }) };
}

export function remindersExtension(reminders: () => Reminders, timeZone: string, now: () => number = Date.now) {
	const remind = defineTool({
		name: "remind",
		description: `One-off reminders: at the time, the text appears in the user's chat and on their phone as a notification. No model runs then, so it is free and needs no confirmation; set one whenever the user asks to be reminded of something once. Times are local (${timeZone}). For anything that needs checking or thinking when it fires, or repeats, use schedule instead.`,
		parameters: Parameters,
		async execute(args, api) {
			if (api.conversationId !== ROOT_CONVERSATION_ID) return text("Reminders are only available in the main chat.", true);
			const all = reminders();
			const clock = `It is ${localTime(now(), timeZone)} now (${timeZone}).`;
			try {
				if (args.action === "list") {
					const list = all.list();
					return text(`${list.length === 0 ? "No pending reminders." : list.map((r) => all.describe(r)).join("\n")}\n${clock}`);
				}
				if (args.action === "cancel") {
					const gone = args.id === undefined ? undefined : all.cancel(args.id);
					return gone === undefined ? text(`There is no pending reminder ${args.id ?? "(no id given)"}.`, true) : text(`Cancelled ${all.describe(gone)}.`);
				}
				if (args.text === undefined) return text("set needs text", true);
				if ((args.at === undefined) === (args.in_minutes === undefined)) return text("set needs exactly one of at and in_minutes", true);
				const at = args.in_minutes !== undefined ? now() + args.in_minutes * 60_000 : parseLocal(args.at as string, timeZone);
				if (at === undefined) return text(`Can't read "${args.at}" as a time; use "YYYY-MM-DD HH:MM". ${clock}`, true);
				const reminder = await all.add(args.text, at);
				const weekday = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long" }).format(reminder.at);
				return text(`Set ${all.describe(reminder)} (${weekday}). ${clock} Tell the user when it will come.`);
			} catch (error) {
				return text(`${error instanceof Error ? error.message : String(error)}. ${clock}`, true);
			}
		},
	});
	return defineExtension({ name: "reminders", tools: [remind] });
}
