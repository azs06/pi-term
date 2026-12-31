import { type ChangeEvent, type FormEvent, type KeyboardEvent, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { holdsNow, LimitHold } from "./LimitHold.tsx";
import { agentComposerHint, answerPath, MAIN_CONVERSATION, modelLabel, money, pathNote, sizeLabel, tokens } from "../../state.js";
import { composerInput } from "../../lib/focus.ts";
import { MEDIA, useMediaQuery } from "../../lib/media.ts";
import { usePasteFiles } from "../../lib/paste.ts";
import { toast } from "../../lib/toast.ts";
import { app } from "../../store/app.ts";
import { replaceDraft, setDraftText } from "../../store/chat.ts";
import { send } from "../../store/connection.ts";
import { current } from "../../store/conversation.ts";
import { dropOffer, takeOffer } from "../../store/drafts.ts";
import { useApp, useConnected, useConv, useShallow, useShownAgent, useTab } from "../../store/hooks.ts";
import type { Tab } from "../../store/types.ts";
import { Icon } from "../common/Icon.tsx";
import { CLOSE_ICON, DEVICE_ICON, MIC_ICON, PLUS_ICON, QUEUE_ICON, SEND_ICON } from "../common/icons.ts";
import { ProjectFilesInput } from "../projects/ProjectFilesInput.tsx";
import { taskWaitsOnYou } from "../transcript/live.ts";
import { MENU_ID, MentionMenu, rowId, useCandidates } from "./MentionMenu.tsx";
import { useComposerViewport } from "./useComposerViewport.ts";
import { ModelPicker } from "./ModelPicker.tsx";
import { type Candidate, insert, keptMentions, tokenAt } from "./mentions.ts";
import { addButton, addFiles, cancelAdding, clock, composerPlaceholder, hasSomething, MAX_VOICE_MS, pickers, saveVoice, submit, voiceSupported, voiceType, why } from "./compose.ts";
import { useMainName } from "../agents/main.ts";

/**
 * Each part reads only what it draws, so a streamed reply re-renders none of it and a keystroke only the input and
 * the buttons that depend on there being something to send.
 */
export function Composer() {
	const tab = useTab();
	const temporary = useConv((c) => c.focus.kind === "temp");
	const onSubmit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		// Steered only into a run the chat's own snapshot shows: before it, `busy` is the sidebar row's word (chat.ts
		// openChat), and a message sent on that alone would steer a run that may have ended.
		submit(current().busy && app.getState().session.loadedFocus === current().focusId);
	};
	return (
		<form id="composer" className={temporary ? "composer composer-temp" : "composer"} autoComplete="off" hidden={tab !== "agent"} onSubmit={onSubmit}>
			<DraftOffer />
			<Tray />
			<input type="file" id="photos-input" className="attach-input" accept="image/*" multiple hidden ref={pickers.photos} onChange={picked} />
			<input type="file" id="camera-input" className="attach-input" accept="image/*" capture="environment" hidden ref={pickers.camera} onChange={picked} />
			<input type="file" id="files-input" className="attach-input" multiple hidden ref={pickers.files} onChange={picked} />
			<ProjectFilesInput />
			<LimitHold />
			<Hint />
			<label className="visually-hidden" htmlFor="input">Message</label>
			<Input tab={tab} />
			<Actions />
		</form>
	);
}

/** An attach-input's pick: taken, and the input emptied so the same file can be picked again. */
function picked(event: ChangeEvent<HTMLInputElement>): void {
	const input = event.currentTarget;
	const chosen = [...(input.files ?? [])];
	input.value = "";
	void addFiles(chosen);
}

const Meter = memo(function Meter() {
	const m = useConv((c) => c.meter);
	// Each model by the name the bar's picker gives it ("Claude Haiku 5.5"), its id in the tooltip.
	const choices = useConv((c) => c.choices);
	const named = (id: string) => modelLabel({ choices }, id);
	// Just the context closed; what the chat has cost shows when it opens. Before the first answer there's no context
	// yet, so the cost stands in.
	// Its ring fills up to where the chat is compacted; the main chat's, which never is, to its model's window.
	const capacity = m.compactsAt ?? m.contextWindow;
	const percent = m.context !== undefined && capacity !== undefined && capacity > 0 ? Math.min(100, (100 * m.context) / capacity) : undefined;
	const summary = m.context !== undefined ? `context ${tokens(m.context)}` : `${money(m.total)} this chat`;
	// Open, its list floats over the chat (and the approval cards): a tap anywhere else, or Escape, closes it.
	const ref = useRef<HTMLDetailsElement>(null);
	useEffect(() => {
		const away = (event: PointerEvent) => {
			const el = ref.current;
			if (el?.open && !el.contains(event.target as Node)) el.open = false;
		};
		document.addEventListener("pointerdown", away);
		return () => document.removeEventListener("pointerdown", away);
	}, []);
	const onKeyDown = (event: KeyboardEvent<HTMLDetailsElement>) => {
		if (event.key !== "Escape" || !event.currentTarget.open) return;
		event.preventDefault();
		event.currentTarget.open = false;
		event.currentTarget.querySelector("summary")?.focus();
	};
	return (
		<details id="meter" className="meter" hidden={m.total === 0 && m.context === undefined} ref={ref} onKeyDown={onKeyDown}>
			<summary id="meter-summary" aria-label={summary} title={m.lastModel ? `Last answer by ${named(m.lastModel)}` : ""}>
				{percent !== undefined && (
					<svg className="context-ring" width="14" height="14" viewBox="0 0 16 16" fill="none" strokeWidth="2" aria-hidden="true">
						<circle cx="8" cy="8" r="6" />
						<circle cx="8" cy="8" r="6" pathLength="100" strokeDasharray={`${percent} 100`} />
					</svg>
				)}
				{percent !== undefined && m.context !== undefined ? <span className="context-count">{tokens(m.context)}</span> : summary}
			</summary>
			<ul id="meter-models" className="surface-raised">
				{percent !== undefined && capacity !== undefined && <SpendRow label={m.compactsAt === undefined ? "context window" : "context before it compacts"} amount={`${Math.round(percent)}% of ${tokens(capacity)}`} />}
				<SpendRow label="this chat" amount={money(m.total)} />
				{m.lastCost !== undefined && <SpendRow label="last answer" amount={money(m.lastCost)} />}
				{m.models.map((x) => (
					<li key={x.key}>
						<span title={x.key}>{named(x.key)}</span>
						<span>{`${tokens(x.input)} in · ${tokens(x.output)} out · ${money(x.cost)}`}</span>
					</li>
				))}
				{/* Memory's compactor: it summarizes every message in the background, outside the chat's own model calls. */}
				{m.memory > 0 && <SpendRow label="memory summaries" amount={money(m.memory)} />}
			</ul>
		</details>
	);
});

function SpendRow({ label, amount }: { label: string; amount: string }) {
	return (
		<li>
			<span>{label}</span>
			<span>{amount}</span>
		</li>
	);
}

/**
 * The chip over the input while another device wrote this chat's draft as the user typed here (store/drafts.ts): it
 * names that device and starts that draft's words; a tap puts that draft in place of what is typed, × keeps what is.
 */
export const DraftOffer = memo(function DraftOffer() {
	const offer = useApp((s) => s.composer.offer);
	if (!offer) return null;
	return (
		<div className="draft-offer">
			<button type="button" className="draft-offer-take" title={`Use it in place of what is typed: ${offer.preview}`} onClick={() => takeOffer()}>
				<Icon path={DEVICE_ICON} size={16} />
				<span className="draft-offer-label">{offer.label}</span>
				<span className="draft-offer-preview">{offer.preview}</span>
			</button>
			<button type="button" className="draft-offer-dismiss" aria-label="Keep what is typed" title="Keep what is typed" onClick={() => dropOffer()}>
				<Icon path={CLOSE_ICON} size={14} />
			</button>
		</div>
	);
});

const Tray = memo(function Tray() {
	const { photos, attachments, pending } = useApp(useShallow((s) => ({ photos: s.composer.draft.photos, attachments: s.composer.draft.attachments, pending: s.composer.draft.busy ?? 0 })));
	// From the draft as it is now: another file may have landed since this rendered.
	const dropFile = (index: number) => replaceDraft({ attachments: app.getState().composer.draft.attachments.filter((_, i) => i !== index) });
	const dropPhoto = (index: number) => replaceDraft({ photos: app.getState().composer.draft.photos.filter((_, i) => i !== index) });
	return (
		<div id="tray" className="tray" hidden={!pending && !photos.length && !attachments.length}>
			{pending > 0 && (
				<figure className="file-chip adding-chip">
					<span role="status">{pending === 1 ? "Adding file…" : `Adding files · ${pending} left`}</span>
					<button type="button" title="Stop adding" aria-label="Stop adding" onClick={() => cancelAdding(app.getState().composer.draft.key)}>
						<Icon path={CLOSE_ICON} size={12} />
					</button>
				</figure>
			)}
			{attachments.map((file, index) => (
				<figure key={`f${file.id}`} className="file-chip">
					<span>{`${file.name} · ${sizeLabel(file.size)}`}</span>
					<button type="button" title="Remove" aria-label={`Remove ${file.name}`} onClick={() => dropFile(index)}>
						<Icon path={CLOSE_ICON} size={12} />
					</button>
				</figure>
			))}
			{photos.map((photo, index) => (
				<figure key={`p${index}`}>
					<img src={photo.url} alt={`Photo ${index + 1}`} />
					<button type="button" title="Remove" aria-label={`Remove photo ${index + 1}`} onClick={() => dropPhoto(index)}>
						<Icon path={CLOSE_ICON} size={12} />
					</button>
				</figure>
			))}
		</div>
	);
});

function usePath(): ReturnType<typeof answerPath> {
	const view = useConv(useShallow((c) => ({ agent: c.agent, choices: c.choices, runners: c.runners, machine: c.machine })));
	return answerPath(view);
}

const Hint = memo(function Hint() {
	const busy = useConv((c) => c.busy);
	const connected = useConnected();
	const path = usePath();
	// An agent's chat: over today's limit or paused, it runs only when the user sends (docs/threads.md §18.3), said above the input.
	const agent = useShownAgent();
	// Held at its spend limit: the strip above says so, with the ways on (LimitHold).
	const agentHint = agent && !busy && !holdsNow(agent.agent as Parameters<typeof holdsNow>[0]) ? agentComposerHint(agent.agent as Parameters<typeof agentComposerHint>[0], agent.title) : "";
	// A broken sign-in on the Mac keeping the chosen model off it, and how to bring it back: the picker's tooltip says
	// it too, but a phone can't hover.
	const hint = [agentHint === `Message ${agent?.title}` ? "" : agentHint, connected ? pathNote(path) : ""].filter(Boolean).join(" ");
	return (
		<p id="composer-hint" className="composer-hint" hidden={!hint}>
			{hint}
		</p>
	);
});

const Input = memo(function Input({ tab }: { tab: Tab }) {
	const text = useApp((s) => s.composer.draft.text);
	const phone = useMediaQuery(MEDIA.phone);
	const { busy, temporary, main } = useConv(useShallow((c) => ({ busy: c.busy, temporary: c.focus.kind === "temp", main: c.focusId === MAIN_CONVERSATION })));
	const agent = useShownAgent();
	const ref = useRef<HTMLTextAreaElement>(null);
	// The "@" picker: open while a token is typed at the caret with the input focused, until Escape closes that token.
	const [caret, setCaret] = useState<number | null>(null);
	const [focused, setFocused] = useState(false);
	const [closedAt, setClosedAt] = useState<number | null>(null);
	const [active, setActive] = useState(0);
	const typing = caret === null ? undefined : tokenAt(text, caret);
	const token = focused ? typing : undefined;
	const open = token !== undefined && token.start !== closedAt;
	// Escape closes the token it was pressed on, not every "@" typed there later: once that token is gone (sent,
	// deleted, another chat's draft), the next one opens.
	useEffect(() => {
		if (closedAt !== null && typing?.start !== closedAt) setClosedAt(null);
	}, [closedAt, typing?.start]);
	const mentions = useApp((s) => s.composer.draft.mentions);
	const taggedAgents = useMemo(() => keptMentions(text, mentions).flatMap((m) => (m.kind === "agent" ? [m.id] : [])), [text, mentions]);
	const candidates = useCandidates(open ? token : undefined, taggedAgents);
	useEffect(() => setActive(0), [token?.query, token?.start]);
	useComposerViewport(ref, tab, text);
	usePasteFiles(ref, (files) => void addFiles(files));
	// Where the caret goes after a pick, set as the picked text is committed (a controlled value puts it at the end).
	const placeCaret = useRef<number | null>(null);
	useLayoutEffect(() => {
		const at = placeCaret.current;
		if (at === null) return;
		placeCaret.current = null;
		ref.current?.focus();
		ref.current?.setSelectionRange(at, at);
	}, [text]);
	// The task waiting on an approval card for this chat (live.ts taskWaitsOnYou: not a proposed schedule's).
	const waiting = useConv((c) => taskWaitsOnYou(c.approvals, c.focusId, c.focus.agentId));
	// Main's name, as the placeholder says it ("Message Main"), drawn again when it is renamed.
	useMainName();
	const placeholder = composerPlaceholder({ busy, waiting, temporary, agentTitle: agent?.title, main });
	const track = (el: HTMLTextAreaElement) => setCaret(el.selectionStart === el.selectionEnd ? el.selectionStart : null);
	const pick = (candidate: Candidate) => {
		if (token === undefined || caret === null) return;
		// A folder types its path ("@notes/") and the picker lists what is in it; anything else is tagged.
		const next = insert(text, token, caret, candidate.label, candidate.folder);
		const draft = app.getState().composer.draft;
		replaceDraft({ text: next.text, ...(candidate.mention && { mentions: [...(draft.mentions ?? []), candidate.mention] }) });
		setCaret(next.caret);
		// Put back once the new text is in the input (below), before the next key: typing on keeps its order.
		placeCaret.current = next.caret;
	};
	// Enter sends, Shift+Enter breaks the line. A phone's keyboard has no Shift+Enter, so there Enter breaks the line and
	// the button sends; a tablet counts as touch even with a keyboard attached, so it sends like a computer. With the
	// picker open, the arrows move in it, Enter and Tab pick, and Escape closes it.
	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (open && candidates.length > 0 && !event.nativeEvent.isComposing) {
			const move = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
			if (move !== 0) {
				event.preventDefault();
				return setActive((active + move + candidates.length) % candidates.length);
			}
			if ((event.key === "Enter" && !event.shiftKey) || event.key === "Tab") {
				event.preventDefault();
				const chosen = candidates[active];
				return chosen && pick(chosen);
			}
			if (event.key === "Escape") {
				event.preventDefault();
				return setClosedAt(token.start);
			}
		}
		if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && !phone) {
			event.preventDefault();
			event.currentTarget.form?.requestSubmit();
		}
	};
	const shown = open && candidates.length > 0;
	return (
		<>
			<MentionMenu candidates={shown ? candidates : []} active={active} onPick={pick} onHover={setActive} />
			<textarea
				id="input"
				rows={1}
				placeholder={placeholder}
				enterKeyHint={phone ? "enter" : "send"}
				value={text}
				role="combobox"
				aria-autocomplete="list"
				aria-expanded={shown}
				aria-controls={shown ? MENU_ID : undefined}
				aria-activedescendant={shown ? rowId(active) : undefined}
				onChange={(event) => {
					setDraftText(event.target.value);
					track(event.target);
				}}
				onSelect={(event) => track(event.currentTarget)}
				onFocus={(event) => {
					setFocused(true);
					track(event.currentTarget);
				}}
				onBlur={() => setFocused(false)}
				onKeyDown={onKeyDown}
				ref={(el) => {
					ref.current = el;
					composerInput.current = el;
				}}
			/>
		</>
	);
});

const Actions = memo(function Actions() {
	const busy = useConv((c) => c.busy);
	const something = useApp((s) => hasSomething(s.composer.draft));
	const attaching = useApp((s) => !!s.composer.draft.busy);
	// Idle, the filled button at the end sends; with nothing to send the microphone takes its place (or, without one, Send
	// shows it has nothing to send). While busy, Stop is the filled button in Send's place, as ChatGPT's and Claude's are;
	// once something is typed, Queue and Send (which steers) come in beside it. Neither does anything with an empty draft.
	return (
		<div className="actions">
			{/* Its disabled state is set by what uses it (attaching, a note, compacting), and its expanded state by the menu. */}
			<button type="button" id="add" disabled={attaching} className="round add" popoverTarget="add-menu" aria-haspopup="menu" aria-controls="add-menu" aria-expanded="false" aria-label="Add" title="Photos, files, a note, compact memory" ref={addButton}>
				<Icon path={PLUS_ICON} size={20} />
			</button>
			<Meter />
			<ModelPicker />
			<div className="send-actions">
				<Voice hidden={busy || !voiceSupported} primary={!something} />
				<button type="button" id="queue" className="round" aria-label="Queue" title="Queue: send after the current task finishes" disabled={attaching} hidden={!busy || !something} onClick={() => submit(false)}>
					<Icon path={QUEUE_ICON} size={20} />
				</button>
				<button
					type="submit"
					id="send"
					className={busy ? "round" : "round primary"}
					aria-label={busy ? "Steer" : "Send"}
					title={busy ? "Steer: add this to the current task after its next step" : "Send"}
					hidden={!something && (busy || voiceSupported)}
					disabled={attaching || (!busy && !something)}
				>
					<Icon path={SEND_ICON} size={20} />
				</button>
				<button type="button" id="stop" className="round primary" aria-label="Stop" title="Stop the current task" hidden={!busy} onClick={() => send({ type: "abort" })}>
					<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><rect x="5.5" y="5.5" width="9" height="9" rx="2" fill="currentColor" stroke="none" /></svg>
				</button>
			</div>
		</div>
	);
});

type Recording = { recorder: MediaRecorder; timer: ReturnType<typeof setInterval> };

function Voice({ hidden, primary }: { hidden: boolean; primary: boolean }) {
	const recording = useRef<Recording | undefined>(undefined);
	const [label, setLabel] = useState({ text: "", name: "Voice note" });
	const [live, setLive] = useState(false);
	const [saving, setSaving] = useState(false);
	const voiceState = (text: string, name = "Voice note") => setLabel({ text, name });
	// A recording still going when the composer goes (it never does today) stops its timer.
	useEffect(() => () => clearInterval(recording.current?.timer), []);

	const startVoice = async () => {
		const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
		const type = voiceType();
		const recorder = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
		const chunks: Blob[] = [];
		const startedAt = Date.now();
		recorder.addEventListener("dataavailable", (event) => void (event.data.size && chunks.push(event.data)));
		recorder.addEventListener("stop", () => {
			stream.getTracks().forEach((track) => track.stop());
			clearInterval(recording.current?.timer);
			recording.current = undefined;
			setLive(false);
			setSaving(true);
			voiceState("Saving…");
			void saveVoice(new Blob(chunks, { type: recorder.mimeType || "audio/webm" })).finally(() => {
				setSaving(false);
				voiceState("");
			});
		});
		recorder.start();
		const timer = setInterval(() => {
			const elapsed = Date.now() - startedAt;
			voiceState(clock(elapsed), "Stop recording");
			if (elapsed >= MAX_VOICE_MS) recorder.stop();
		}, 250);
		recording.current = { recorder, timer };
		setLive(true);
		voiceState("0:00", "Stop recording");
	};

	const onClick = async () => {
		if (recording.current) return recording.current.recorder.stop();
		try {
			await startVoice();
		} catch (error) {
			toast("error", `Microphone unavailable: ${why(error)}`);
		}
	};

	const className = ["round", "voice", primary && "primary", live && "recording"].filter(Boolean).join(" ");
	return (
		<button
			type="button"
			id="voice"
			className={className}
			aria-label={label.text && label.name === "Voice note" ? `Voice note: ${label.text}` : label.name}
			title="Record a voice note to workspace/inbox.md"
			hidden={hidden}
			disabled={saving}
			onClick={() => void onClick()}
		>
			<Icon path={MIC_ICON} size={20} />
			<span id="voice-label" className="voice-label">{label.text}</span>
		</button>
	);
}
