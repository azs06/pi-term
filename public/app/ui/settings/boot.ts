/*
 * What Settings does as the page starts, before the first route (main.tsx calls it): back from a connector's or an
 * integration's sign-in, Settings opens on it with what happened. What a sign-in left to say waits here, outside
 * React, until the dialog takes it (SettingsDialog, on opening and as its lists load).
 */
import { goTo, replaceUrl, settingsAt } from "../../store/route.ts";
import type { ConnectorNote, IntegrationNotice } from "./types.ts";

export const handoff: {
	/** What a finished sign-in left to say, shown once the connectors' list has loaded. */
	connectorNotice?: ConnectorNote;
	/** A sign-in's word for its integration's page, taken as Settings opens on it. */
	integrationNotice?: IntegrationNotice;
	/** A failure that names no integration (a sign-in's state expired, an Add on its row), shown over the list once. */
	integrationsListNote?: string;
} = {};

/** Which servers' tool lists are open, kept across refreshes (and opened for a connector back from its sign-in). */
export const connectorsOpen = new Set<string>();
/** Which integrations' tool lists are open, kept across refreshes. */
export const integrationsOpen = new Set<string>();

/** Back from a sign-in: open Settings on the connector, or the integration, with what happened (app.js signInReturn). */
export function signInReturn(): void {
	const params = new URLSearchParams(location.search);
	if (params.has("plugin") || params.has("plugin-error")) {
		const error = params.get("plugin-error");
		const id = params.get("plugin");
		const result = params.get("plugin-result");
		replaceUrl(location.pathname);
		// On the integration's own page, in its words: cancelled and a Client Secret refused each have theirs.
		if (id) {
			handoff.integrationNotice = { plugin: id, kind: result === "cancelled" || result === "invalid-client" ? result : error ? "fault" : "signed-in", text: error ?? "" };
			settingsAt("integration", id);
		} else {
			handoff.integrationsListNote = error ?? undefined;
			settingsAt("connectors");
		}
		goTo("#settings");
		return;
	}
	if (!params.has("connector") && !params.has("connector-error")) return;
	const error = params.get("connector-error");
	const name = params.get("connector");
	replaceUrl(location.pathname);
	if (name) connectorsOpen.add(name);
	handoff.connectorNotice = error ? { text: `${name ? `${name}: ` : ""}${error}` } : { text: `Signed in to ${name}.`, ok: true };
	settingsAt("connectors");
	goTo("#settings");
}
