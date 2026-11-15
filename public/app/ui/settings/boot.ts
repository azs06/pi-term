/*
 * What Settings does as the page starts, before the first route (main.tsx calls it): back from a connector's or an
 * integration's sign-in, Settings opens on Connectors or on the integration's page (its URL, in the returned one's place),
 * with what happened. What a sign-in left to say waits here, outside React, until the page takes it (SettingsPage on
 * arriving at the integration's page, Connectors and Integrations as their lists load).
 */
import { settingsHash } from "../../state.js";
import { replaceUrl } from "../../store/route.ts";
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
		// On the integration's own page, in its words: cancelled and a Client Secret refused each have theirs.
		if (id) handoff.integrationNotice = { plugin: id, kind: result === "cancelled" || result === "invalid-client" ? result : error ? "fault" : "signed-in", text: error ?? "" };
		else handoff.integrationsListNote = error ?? undefined;
		// In the returned address's place (a push while the page loads is a replace anyway): the page's Back goes to
		// Connectors, the browser's to where the sign-in was.
		replaceUrl(location.pathname + (id ? settingsHash("integration", id) : settingsHash("connectors")));
		return;
	}
	if (!params.has("connector") && !params.has("connector-error")) return;
	const error = params.get("connector-error");
	const name = params.get("connector");
	if (name) connectorsOpen.add(name);
	handoff.connectorNotice = error ? { text: `${name ? `${name}: ` : ""}${error}` } : { text: `Signed in to ${name}.`, ok: true };
	replaceUrl(location.pathname + settingsHash("connectors"));
}
