import { useEffect, useLayoutEffect, useRef } from "react";
import { useStore } from "zustand";
import { useApp } from "../../store/hooks.ts";
import { Avatar } from "../common/Icon.tsx";
import { Dialog } from "../common/Dialog.tsx";
import { AgentFields } from "./AgentFields.tsx";
import { AgentSummary } from "./AgentSummary.tsx";
import { closeSheet, openAgentSheet, refreshBriefShown, sheetStore, startAgentEdit, submitSheet } from "./sheet.ts";

/**
 * #agent-sheet: New agent's form and an agent's settings, one sheet, a modal as Settings is (the whole screen on a
 * phone, a dialog in the middle of a wide one). It opens on ui.agentSheet, which New agent, an agent's menu and Main's
 * proposal card set; closing it clears that.
 */
export function AgentSheet() {
	const target = useApp((s) => s.ui.agentSheet);
	const sheet = useStore(sheetStore, (s) => s.sheet);
	const dialog = useRef<HTMLDialogElement>(null);
	const form = useRef<HTMLFormElement>(null);
	// Each ask opens afresh, even over the sheet already open (a new object each time).
	useEffect(() => {
		if (target) void openAgentSheet(target);
	}, [target]);
	// The sheet back at its top (opened, or turned from the summary to its fields and back).
	useLayoutEffect(() => {
		if (dialog.current) dialog.current.scrollTop = 0;
		if (form.current) form.current.scrollTop = 0;
	}, [sheet?.top]);
	// What the last change asked to focus, once it is drawn (the first field on Edit, a refused one, the notes).
	useLayoutEffect(() => {
		if (sheet?.focus) form.current?.querySelector<HTMLElement>(sheet.focus.selector)?.focus();
	}, [sheet?.focus?.seq]);
	// An open settings sheet reads its agent again when Main has set a new brief.
	const briefAt = useApp((s) => (sheet?.mode === "settings" ? (s.conv.summaries.find((r) => r.agent?.id === sheet.id)?.agent as { briefAt?: number } | undefined)?.briefAt : undefined));
	useEffect(() => refreshBriefShown(), [briefAt, sheet?.record?.briefAt]);

	const settings = sheet?.mode === "settings";
	const summary = settings && !sheet.editing;
	return (
		<Dialog
			ref={dialog}
			id="agent-sheet"
			className="sheet page modal agent-sheet"
			aria-labelledby="agent-sheet-title"
			data-mode={sheet?.mode ?? "new"}
			open={sheet !== undefined}
			onClose={closeSheet}
			closeOnBackdrop
		>
			<header className="panel-head">
				{/* The summary's tile is in the head (its colour and letter, picked in the fields, where the form has its own). */}
				<Avatar
					agent={sheet && settings ? (sheet.record ?? sheet.fields) : undefined}
					id="agent-sheet-avatar"
					hidden={!summary}
					onClick={() => sheet && summary && sheet.record && !sheet.busy && startAgentEdit(sheet.key, true)}
				/>
				<h2 id="agent-sheet-title">{settings ? (sheet.record?.name ?? "Agent") : sheet?.proposal ? "New agent from Main" : "New agent"}</h2>
				{/* The way to the name, the tile and the rest, in reach whatever the summary's length (the summary's Edit is at its end). */}
				<button
					type="button"
					id="agent-sheet-edit"
					className="icon-button"
					aria-label="Edit name, icon and settings"
					title="Edit"
					hidden={!summary}
					disabled={!sheet || sheet.busy || !sheet.record}
					onClick={() => sheet && startAgentEdit(sheet.key)}
				>
					<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M13.5 4l2.5 2.5L7.5 15H5v-2.5Z" /></svg>
				</button>
				<button type="button" id="agent-sheet-close" className="icon-button" aria-label="Close" title="Close" onClick={() => dialog.current?.close()}>
					<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M5 5l10 10M15 5L5 15" /></svg>
				</button>
			</header>
			<form
				id="agent-form"
				className="agent-form modal-body"
				noValidate
				ref={form}
				onSubmit={(event) => {
					event.preventDefault();
					void submitSheet();
				}}
			>
				{sheet && (summary ? <AgentSummary sheet={sheet} /> : <AgentFields sheet={sheet} />)}
			</form>
		</Dialog>
	);
}
