/*
 * Where Settings is, as its URL says (state.js settingsRoute), for the page and for the bar's title and Back: kept out of
 * SettingsPage, which comes in a chunk of its own, so the bar can name the section before that chunk is in.
 */
import { useQuery } from "@tanstack/react-query";
import { MEDIA, useMediaQuery } from "../../lib/media.ts";
import { useApp } from "../../store/hooks.ts";
import { type SettingsSection, useRoute } from "../../store/route.ts";
import { pluginsQuery } from "./types.ts";

/** Each section's name: after "Settings" in a wider screen's header, the bar's title on a phone. */
export const SECTION_NAMES: Record<SettingsSection, string> = { general: "General", connectors: "Connectors", approvals: "Approvals", token: "Access token", integration: "Connectors" };

/** The section Settings last showed: kept while a page is drawn over it (a diff), which comes back to it on closing. */
let last: { section: SettingsSection; plugin?: string } = { section: "general" };

/** The section the URL names, as Settings shows it: the token is General's on a wider screen (MEDIA.twoPanes). */
export function useSettingsAt(): { section: SettingsSection; plugin?: string } {
	const { chat } = useRoute();
	const twoPanes = useMediaQuery(MEDIA.twoPanes);
	if (chat.kind === "page") return last;
	if (chat.kind !== "settings") return { section: "general" };
	last = chat.section === "token" && twoPanes ? { section: "general" } : { section: chat.section, plugin: chat.plugin };
	return last;
}

/** A built-in connector's name, once GET /plugins has listed it (the same answer Settings draws from). */
export function usePluginLabel(id: string | undefined): string | undefined {
	const ready = useApp((s) => id !== undefined && s.session.connected);
	const { data } = useQuery(pluginsQuery(ready));
	return id === undefined ? undefined : data?.plugins.find((each) => each.id === id)?.label;
}
