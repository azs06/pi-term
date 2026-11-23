import { defineExtension, section } from "@earendil-works/pi-durable";
import { localDate } from "./jobs/schedule.ts";

/**
 * Today's date, in every chat's prompt (Main, threads, temporary chats, coding sessions, agents, helpers, jobs): a
 * model's own sense of "now" is when its training ended, and without the date it gave last season's figures as this
 * season's. The day only, no clock, so the text changes once a day, and last of the sections. In a thread's or an
 * agent's chat on a model that takes system messages mid-chat (Claude Sonnet and Opus), the new day is an update
 * appended to the chat; Main's request folds its prompt into one message, and other models get it folded too, so there
 * a cache still warm at the zone's midnight misses from this section on (on Claude the whole prompt, one block).
 */
export function todayText(at: number, timeZone: string): string {
	return `Today is ${localDate(at, timeZone)} (${timeZone}). Your own sense of the date comes from when your training ended, so "now", "latest", "current" and "this year" mean as of today: check a source's date against today before calling what it says current, and if nothing newer can be found, say what period your answer is from and that nothing newer was found. Do date and time-zone arithmetic with a tool, not in your head.`;
}

export const TODAY_EXTENSION = "today";

/** `timeZone`: the deployment's (TIMEZONE). */
export function todayExtension(timeZone: string, now: () => number = Date.now) {
	return defineExtension({ name: TODAY_EXTENSION, sections: [section("today", () => todayText(now(), timeZone))] });
}
