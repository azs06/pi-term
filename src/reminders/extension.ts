import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { type ChatOf, deliversTo, deliverToOf, mainChatOnly } from "../conversations/deliver.ts";
import { localTime } from "../jobs/schedule.ts";
import { MAX_REMINDER_CHARS, parseLocal, type Reminders } from "./reminders.ts";

/**
 * The agent's side of one-off reminders: set, list, and cancel. Setting one needs no confirmation: it costs nothing.
 * A reminder comes into the chat that set it (the main chat or a thread), and each chat sees and cancels only its own.
 */

const Parameters = Type.Object({
	action: Type.Union([Type.Literal("set"), Type.Literal("list"), Type.Literal("cancel")], { description: "set a reminder, list pending ones, or cancel the one with id" }),
	text: Type.Optional(Type.String({ description: `set: what to remind the user of, written to them, days by date ("Thu 14 Jan"), never today or tomorrow, at most ${MAX_REMINDER_CHARS} characters` })),
	at: Type.Optional(Type.String({ description: 'set: local date and 24-hour time, "YYYY-MM-DD HH:MM"' })),
	in_minutes: Type.Optional(Type.Integer({ minimum: 1, description: "set: in this many minutes from now (instead of at)" })),
	id: Type.Optional(Type.String({ description: "cancel: the reminder's id (from list)" })),
});

function text(value: string, isError = false) {
	return { output: [{ type: "text" as const, text: value }], ...(isError && { isError: true }) };
}

export function remindersExtension(reminders: () => Reminders, timeZone: string, now: () => number = Date.now, chatOf: ChatOf = mainChatOnly) {
	const remind = defineTool({
		name: "remind",
		description: `One-off reminders: at the time, the text appears in this chat and on the user's phone as a notification. No model runs then, so it is free and needs no confirmation; set one whenever the user asks to be reminded of something once. list shows the pending ones: check it before saying you have no record of a date they may have set a reminder for. Times are local (${timeZone}). For anything that needs checking or thinking when it fires, or repeats, use schedule instead.`,
		parameters: Parameters,
		async execute(args, api) {
			const chat = chatOf(api.conversationId);
			if (chat === "temp") return text("Reminders can't be set in a temporary chat: it is deleted when the user leaves it, and the reminder would outlive it. Tell the user to set it from the main chat or a kept chat.", true);
			if (chat === undefined) return text("Reminders are only available in the user's chats.", true);
			const all = reminders();
			const clock = `It is ${localTime(now(), timeZone)} now (${timeZone}).`;
			try {
				if (args.action === "list") {
					const list = all.list().filter((r) => deliversTo(r, api.conversationId));
					return text(`${list.length === 0 ? "No pending reminders." : list.map((r) => all.describe(r)).join("\n")}\n${clock}`);
				}
				if (args.action === "cancel") {
					// Only this chat's: another chat's reminder isn't this one's to cancel, or to know of.
					const mine = args.id !== undefined && all.list().some((r) => r.id === args.id && deliversTo(r, api.conversationId));
					const gone = mine ? all.cancel(args.id as string) : undefined;
					return gone === undefined ? text(`There is no pending reminder ${args.id ?? "(no id given)"}.`, true) : text(`Cancelled ${all.describe(gone)}.`);
				}
				if (args.text === undefined) return text("set needs text", true);
				if ((args.at === undefined) === (args.in_minutes === undefined)) return text("set needs exactly one of at and in_minutes", true);
				const at = args.in_minutes !== undefined ? now() + args.in_minutes * 60_000 : parseLocal(args.at as string, timeZone);
				if (at === undefined) return text(`Can't read "${args.at}" as a time; use "YYYY-MM-DD HH:MM". ${clock}`, true);
				const reminder = await all.add(args.text, at, deliverToOf(api.conversationId));
				const weekday = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long" }).format(reminder.at);
				return text(`Set ${all.describe(reminder)} (${weekday}). ${clock} Tell the user when it will come.`);
			} catch (error) {
				return text(`${error instanceof Error ? error.message : String(error)}. ${clock}`, true);
			}
		},
	});
	return defineExtension({ name: "reminders", tools: [remind] });
}
