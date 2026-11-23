import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { agentPayload, agentFormFields, avatarKind, changedLine, emojiAvatar, mainFormFields, mainPayload } from "../../public/app/state.js";
import { AvatarPicker } from "../../public/app/ui/agents/AvatarPicker.tsx";
import { AVATAR_EMOJI } from "../../public/app/ui/agents/emoji.ts";
import { Avatar } from "../../public/app/ui/common/Icon.tsx";

// The avatar picker (agents/AvatarPicker.tsx): the tile is a button opening Faces | Letter | Emoji.

describe("an emoji avatar", () => {
	it("is exactly one emoji, flags and joined ones included, trimmed; letters, two emoji or text are not", () => {
		expect(emojiAvatar(" 🦊 ")).toBe("🦊");
		expect(emojiAvatar("✏️")).toBe("✏️");
		expect(emojiAvatar("🇧🇩")).toBe("🇧🇩");
		expect(emojiAvatar("👩‍💻")).toBe("👩‍💻");
		for (const no of ["", "R", "AB", "🦊🐱", "a🦊", "1", "♥x"]) expect(emojiAvatar(no)).toBeUndefined();
	});

	it("offers a few dozen, each one emoji the server takes (one emoji or two letters)", () => {
		expect(AVATAR_EMOJI.length).toBe(48);
		expect(new Set(AVATAR_EMOJI).size).toBe(AVATAR_EMOJI.length);
		for (const emoji of AVATAR_EMOJI) expect(emojiAvatar(emoji)).toBe(emoji);
	});
});

describe("the picker", () => {
	it("opens on the kind the tile is made of: its face, its emoji, else its letters", () => {
		expect(avatarKind({ face: "fox", avatar: "🦊" })).toBe("faces");
		expect(avatarKind({ avatar: "🦊" })).toBe("emoji");
		expect(avatarKind({ avatar: "RS" })).toBe("letter");
		expect(avatarKind({})).toBe("letter");
		expect(avatarKind({ face: "dragon" })).toBe("letter");
		const html = renderToStaticMarkup(createElement(AvatarPicker, { tile: { name: "Reader", avatar: "🦊" }, colors: true, open: true, onOpen: () => {}, onPick: () => {} }));
		expect(html).toContain('aria-label="Change Reader&#x27;s face"');
		expect(html).toMatch(/<button type="button" aria-pressed="true">Emoji<\/button>/);
		expect(html).toContain("Or type or paste one");
		// Closed, only the tile's button.
		const closed = renderToStaticMarkup(createElement(AvatarPicker, { tile: { name: "Reader" }, colors: true, open: false, onOpen: () => {}, onPick: () => {} }));
		expect(closed).not.toContain("avatar-pop");
		expect(closed).toContain('aria-expanded="false"');
	});

	it("leaves the Paused and Failed previews out on Main's own page: Main is never paused or scheduled", () => {
		const agent = renderToStaticMarkup(createElement(AvatarPicker, { tile: { name: "Reader", face: "fox" }, colors: true, open: true, onOpen: () => {}, onPick: () => {} }));
		expect(agent).toContain(">Paused<");
		expect(agent).toContain(">Failed<");
		expect(agent).toContain('data-count="5"');
		expect(agent).toContain('data-face="ember"');
		expect(agent).toContain('data-face="kero"');
		expect(agent).toContain('data-face="cub"');
		expect(agent).toContain('data-face="shroom"');
		const main = renderToStaticMarkup(createElement(AvatarPicker, { tile: { name: "Jarvis", face: "fox" }, colors: false, main: true, open: true, onOpen: () => {}, onPick: () => {} }));
		expect(main).not.toContain(">Paused<");
		expect(main).not.toContain(">Failed<");
		expect(main).not.toContain("paused it");
		expect(main).toContain('data-count="3"');
	});

	it("never plays the one-shot failed wince on initial render of an already-failed agent", () => {
		const failed = renderToStaticMarkup(createElement(Avatar, { agent: { name: "Scout", face: "pip" }, expression: "failed" }));
		expect(failed).toContain('data-expression="failed"');
		expect(failed).not.toContain('data-enter="failed"');
	});
});

describe("a pick is a form field", () => {
	it("says Face changed however the tile changed, and sends it", () => {
		const stored = { id: "a1", name: "Reader", avatar: "", color: "", face: "fox", purpose: "p", model: { provider: "a", modelId: "b" }, extensions: ["web"], dailyUsd: 0.5, runsPerDay: 24, brief: "", notes: "" };
		const fields = agentFormFields(stored);
		expect(changedLine({ ...fields, face: "boo" }, fields)).toBe("Face changed");
		expect(changedLine({ ...fields, face: "", avatar: "🦊" }, fields)).toBe("Face changed");
		expect(changedLine({ ...fields, face: "", color: "blue" }, fields)).toBe("Face changed");
		expect(agentPayload({ ...fields, face: "", avatar: "🦊" }).body).toMatchObject({ face: null, avatar: "🦊" });
	});

	it("on Main's page too: its avatar sent through PATCH /main, null for its name's letter", () => {
		const started = mainFormFields({ name: "Jarvis", face: "fox" });
		expect(mainPayload({ ...started, face: "", avatar: "🐙" }, started).body).toEqual({ face: null, avatar: "🐙" });
		const emoji = mainFormFields({ name: "Jarvis", avatar: "🐙" });
		expect(emoji.avatar).toBe("🐙");
		expect(mainPayload({ ...emoji, avatar: "" }, emoji).body).toEqual({ avatar: null });
		expect(mainPayload({ ...emoji, avatar: "ABC" }, emoji).errors.avatar).toBe("One emoji or two letters.");
	});
});
