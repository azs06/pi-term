/*
 * The web app's entry. The order is app.js's at load: this device's prefs and the content handlers (a shared file's
 * link opens the viewer), the pending ends, the drafts and outbox kept on the device, the drafts handed between devices,
 * a sign-in's return (it names #settings), the first route, the connection, then push; React renders into <body>.
 */
import { QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { installContentHandlers } from "./lib/markdown.ts";
import { installEnds } from "./store/chat.ts";
import { installConnection, start } from "./store/connection.ts";
import { installUpdateCheck } from "./lib/version.ts";
import { installPrefs } from "./store/persist.ts";
import { agentsQuery, queryClient } from "./store/queries.ts";
import { applyRoute, installRouter } from "./store/route.ts";
import { installUnread } from "./store/unread.ts";
import { installDrafts } from "./store/drafts.ts";
import { installUnsent } from "./store/unsent.ts";
import { App } from "./ui/App.tsx";
import { Guard } from "./ui/common/Guard.tsx";
import { installNotificationTaps, setupPush } from "./ui/pages/boot.ts";
import { installSharedLinks } from "./ui/projects/viewing.ts";
import { signInReturn } from "./ui/settings/boot.ts";

installPrefs();
installContentHandlers();
installSharedLinks();
installEnds();
// Drafts and unsent messages an earlier page kept: before the first route (which swaps drafts) and the connection
// (which replays the outbox).
installUnsent();
// Each chat's draft handed between the user's devices, as the composer changes (after the drafts kept here are back).
installDrafts();
installConnection();
installUpdateCheck();
// What is unread, and what this page tells the server it showed, kept current from the first frame.
installUnread();
installRouter();
// Before the first route: a sign-in's return names Settings' page (#settings/connectors…), so the first route shows it.
signInReturn();
applyRoute();
void start({ early: true });
setupPush();
installNotificationTaps();
// The agents' records: a new agent's chat is named from them before its row is listed.
void queryClient.prefetchQuery(agentsQuery);

createRoot(document.body).render(
	<QueryClientProvider client={queryClient}>
		{/* The last resort: an error no region's boundary caught (App.tsx) shows a line to reload, not a blank page. */}
		<Guard name="PiTerm" page>
			<App />
		</Guard>
	</QueryClientProvider>,
);
