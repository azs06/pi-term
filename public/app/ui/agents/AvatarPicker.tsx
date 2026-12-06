import { type KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AGENT_COLOR_NAMES, AGENT_COLORS, avatarKind, avatarText, emojiAvatar } from "../../state.js";
import { EXPRESSION_WORDS, FACE_EXPRESSIONS, FACE_IDS, FACES, type FaceExpression, type FaceId, faceLabel, faceOf } from "../common/faces.ts";
import { Avatar, FaceArt, Icon, StatusDot } from "../common/Icon.tsx";
import { pausedMeans } from "../common/dots.ts";
import { PENCIL_ICON } from "./agents.ts";
import { AVATAR_EMOJI } from "./emoji.ts";
import { useMainName } from "./main.ts";

/** A tile as a page's fields hold it: its name, letters or emoji, colour, and the face it wears ("" for none). */
export type TileFields = { name: string; avatar?: string; color?: string; face?: string };
/** A change to a tile, from one pick: what it sets (a face; or no face, and letters, an emoji or a colour). */
export type TilePick = { face?: string; avatar?: string; color?: string };
type Kind = "faces" | "letter" | "emoji";

/**
 * The tile beside an agent's (or Main's) name, as a button: it opens the picker, anchored to it (a popover; on a phone
 * a bottom sheet), with three tabs: Faces (the twelve characters and how the one picked looks in each state), Letter
 * (its letters on its colour) and Emoji (a few dozen, or any one typed or pasted). It opens on the kind the tile is
 * made of now. A pick changes the page's fields at once (the Save pill says "Face changed"); the picker stays open to
 * compare, and closes on Done, Escape or a click outside it, the focus back on the tile. `colors`: the letter's colours
 * are offered (an agent's; Main's tile has none). `main`: Main's own (it is never paused and has no scheduled-run failure).
 */
export function AvatarPicker({ tile, colors, main = false, hero = false, error, open, onOpen, onPick }: { tile: TileFields; colors: boolean; main?: boolean; hero?: boolean; error?: string; open: boolean; onOpen: (open: boolean) => void; onPick: (pick: TilePick) => void }) {
	const name = tile.name.trim() || (main ? "Main" : "this agent");
	const button = useRef<HTMLButtonElement>(null);
	const pop = useRef<HTMLDivElement>(null);
	const [kind, setKind] = useState<Kind>(() => avatarKind(tile));
	// Opened: on the kind the tile is made of now, the focus on that tab.
	useLayoutEffect(() => {
		if (!open) return;
		setKind(avatarKind(tile));
		requestAnimationFrame(() => pop.current?.querySelector<HTMLElement>(".avatar-kinds [aria-pressed='true']")?.focus());
	}, [open]);
	const close = () => {
		onOpen(false);
		button.current?.focus();
	};
	// A click outside it (the tile's own button toggles it) closes it; the focus goes back to the tile unless the click
	// put it somewhere (another field).
	useEffect(() => {
		if (!open) return;
		const outside = (event: PointerEvent) => {
			const target = event.target as Node;
			if (pop.current?.contains(target) || button.current?.contains(target)) return;
			onOpen(false);
			setTimeout(() => {
				const at = document.activeElement;
				if (!at || at === document.body || pop.current?.contains(at)) button.current?.focus({ preventScroll: true });
			}, 0);
		};
		document.addEventListener("pointerdown", outside);
		return () => document.removeEventListener("pointerdown", outside);
	}, [open]);
	const keys = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "Escape") return;
		event.stopPropagation();
		event.preventDefault();
		close();
	};
	return (
		<div className="avatar-anchor">
			<button
				type="button"
				ref={button}
				className={hero ? "avatar-button avatar-button-hero" : "avatar-button"}
				aria-label={`Change ${name}'s face`}
				aria-haspopup="dialog"
				aria-expanded={open}
				data-invalid={error ? "" : undefined}
				onClick={() => onOpen(!open)}
			>
				<Avatar agent={tile} className={hero ? "agent-avatar agent-tile agent-tile-hero" : "agent-avatar agent-tile"} />
				{hero && (
					<span className="avatar-edit-badge" aria-hidden="true">
						<Icon path={PENCIL_ICON} size={11} />
					</span>
				)}
			</button>
			{open && (
				<>
					<div className="avatar-scrim" aria-hidden="true" onClick={close}></div>
					<div className="avatar-pop surface-raised" role="dialog" aria-label={`Change ${name}'s face`} ref={pop} onKeyDown={keys}>
						<div className="avatar-pop-head">
							<div className="segmented avatar-kinds" role="group" aria-label="Kind">
								{(
									[
										["faces", "Faces"],
										["letter", "Letter"],
										["emoji", "Emoji"],
									] as const
								).map(([to, label]) => (
									<button key={to} type="button" aria-pressed={kind === to} onClick={() => setKind(to)}>
										{label}
									</button>
								))}
							</div>
							<button type="button" className="ghost avatar-done" onClick={close}>
								Done
							</button>
						</div>
						{kind === "faces" && <FacesTab tile={tile} name={name} main={main} onPick={onPick} />}
						{kind === "letter" && <LetterTab tile={tile} colors={colors} onPick={onPick} />}
						{kind === "emoji" && <EmojiTab tile={tile} onPick={onPick} />}
						{error && (
							<small className="agent-error" role="alert">
								{error}
							</small>
						)}
					</div>
				</>
			)}
		</div>
	);
}

/** The twelve characters, the one worn pressed; under them how the one worn looks with what it is doing, on the page's surface. */
function FacesTab({ tile, name, main, onPick }: { tile: TileFields; name: string; main: boolean; onPick: (pick: TilePick) => void }) {
	const face = faceOf(tile);
	const mainName = useMainName();
	const Name = name[0]!.toUpperCase() + name.slice(1);
	// Main is never paused and has no scheduled-run failure: its preview shows Ready, Working and Your turn.
	const shown = FACE_EXPRESSIONS.filter((expression) => !(main && (expression === "asleep" || expression === "failed")));
	return (
		<div className="avatar-tab">
			<p className="face-note">{face ? `${Name} wears ${FACES[face].name} in the sidebar, in its chat and on approval cards.` : `A face for ${name} to wear in the sidebar, in its chat and on approval cards.`}</p>
			<div className="face-picks" role="group" aria-label="Faces">
				{FACE_IDS.map((id) => (
					<button key={id} type="button" className="face-pick" data-face={id} aria-pressed={face === id} aria-label={faceLabel(id)} title={FACES[id].name} onClick={() => onPick({ face: id })}>
						<FaceArt face={id} />
					</button>
				))}
			</div>
			{face && (
				<>
					<div className="face-preview" role="group" aria-label={`How ${FACES[face].name} looks with what ${name} is doing`} data-count={shown.length}>
						{shown.map((expression) => (
							<div key={expression} className="face-state" data-expression={expression}>
								<span className="face-state-art" data-expression={expression}>
									<FaceArt face={face} expression={expression} />
								</span>
								<div className="face-state-copy">
									<span className="face-state-word">
										{expression !== "ready" && <StatusDot tone={EXPRESSION_TONE[expression]} />}
										{EXPRESSION_WORDS[expression].state}
									</span>
									<small>{expression === "asleep" ? pausedMeans(mainName) : EXPRESSION_WORDS[expression].means}</small>
								</div>
							</div>
						))}
					</div>
					<small className="face-quiet">Faces move subtly with state and keep still if your device reduces motion. The dot and its words still say what it is doing.</small>
				</>
			)}
		</div>
	);
}

/** Its letters (none typed: its name's first) on its colour: the swatches, each showing the letters in its colours. */
function LetterTab({ tile, colors, onPick }: { tile: TileFields; colors: boolean; onPick: (pick: TilePick) => void }) {
	// An emoji isn't letters: the field starts empty, the tile showing its name's letter until something is typed.
	const typed = emojiAvatar(tile.avatar) ? "" : (tile.avatar ?? "");
	const letters = { name: tile.name, avatar: typed };
	const color = tile.color ?? "";
	const known = AGENT_COLORS.includes(color);
	// Any pick here makes the tile its letters: the face comes off, an emoji goes.
	const pick = (patch: TilePick) => onPick({ face: "", avatar: typed, ...patch });
	return (
		<div className="avatar-tab">
			{colors && (
				<div className="agent-swatches" role="radiogroup" aria-label="Colour">
					{AGENT_COLORS.map((each, index) => (
						<button
							key={each || "plain"}
							type="button"
							className="agent-avatar agent-swatch"
							role="radio"
							aria-checked={!tile.face && color === each}
							aria-label={AGENT_COLOR_NAMES[each as keyof typeof AGENT_COLOR_NAMES]}
							tabIndex={color === each || (!known && index === 0) ? 0 : -1}
							data-color={each || undefined}
							onClick={() => pick({ color: each })}
							onKeyDown={(event) => {
								const step = ({ ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 } as Record<string, number>)[event.key];
								const to = step ? (index + step + AGENT_COLORS.length) % AGENT_COLORS.length : event.key === "Home" ? 0 : event.key === "End" ? AGENT_COLORS.length - 1 : undefined;
								if (to === undefined) return;
								event.preventDefault();
								pick({ color: AGENT_COLORS[to] });
								(event.currentTarget.parentElement?.children[to] as HTMLElement | undefined)?.focus();
							}}
						>
							{avatarText(letters)}
						</button>
					))}
				</div>
			)}
			<label className="agent-field">
				<span className="agent-field-label">Letters</span>
				<input type="text" className="avatar-letters" maxLength={2} value={typed} placeholder={avatarText({ name: tile.name })} autoComplete="off" onChange={(event) => pick({ avatar: event.target.value })} />
				<small>One or two. Left empty, it is {avatarText({ name: tile.name })}, its name's first letter.</small>
			</label>
		</div>
	);
}

/** A few dozen emoji, the one worn pressed, and a field for any other one (exactly one emoji: state.js emojiAvatar). */
function EmojiTab({ tile, onPick }: { tile: TileFields; onPick: (pick: TilePick) => void }) {
	const worn = tile.face ? undefined : emojiAvatar(tile.avatar);
	const [typed, setTyped] = useState(worn && !AVATAR_EMOJI.includes(worn) ? worn : "");
	const [wrong, setWrong] = useState(false);
	return (
		<div className="avatar-tab">
			<div className="avatar-emoji" role="group" aria-label="Emoji">
				{AVATAR_EMOJI.map((emoji) => (
					<button key={emoji} type="button" className="avatar-emoji-pick" aria-pressed={worn === emoji} aria-label={emoji} onClick={() => onPick({ face: "", avatar: emoji })}>
						{emoji}
					</button>
				))}
			</div>
			<label className="agent-field">
				<span className="agent-field-label">Or type or paste one</span>
				<input
					type="text"
					className="avatar-emoji-input"
					value={typed}
					maxLength={16}
					autoComplete="off"
					aria-invalid={wrong ? "true" : undefined}
					onChange={(event) => {
						const value = event.target.value;
						setTyped(value);
						const emoji = emojiAvatar(value);
						setWrong(value.trim() !== "" && emoji === undefined);
						if (emoji) onPick({ face: "", avatar: emoji });
					}}
				/>
				{wrong ? (
					<small className="agent-error" role="alert">
						One emoji, nothing else.
					</small>
				) : (
					<small>Any one emoji, from your keyboard's emoji picker.</small>
				)}
			</label>
		</div>
	);
}

/** The dot beside each expression's word in the preview, as the sidebar puts it beside that state. */
const EXPRESSION_TONE: Record<Exclude<FaceExpression, "ready">, "working" | "turn" | "failed" | "idle"> = { working: "working", turn: "turn", failed: "failed", asleep: "idle" };

export type { FaceId };
