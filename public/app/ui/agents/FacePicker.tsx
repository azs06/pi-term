import { type ComponentPropsWithoutRef, useRef } from "react";
import { EXPRESSION_WORDS, FACE_EXPRESSIONS, FACE_IDS, FACES, type FaceExpression, type FaceId, faceLabel } from "../common/faces.ts";
import { FaceArt, StatusDot } from "../common/Icon.tsx";
import { pausedMeans } from "../common/dots.ts";
import { useMainName } from "./main.ts";

/**
 * Face (Agent.dc.html): the eight characters as buttons, the one worn pressed (an ink ring), "Use the letter instead",
 * and how the face picked changes with what the agent is doing, on graphite as the sidebar shows it. Only what it is
 * shown: where a pick goes is its place's (an agent's sheet keeps it with the rest of its fields, Settings saves Main's
 * at once). `name` says whose face it is in its words, `letter` is the tile it falls back to, `headingId` names its
 * heading (unique on the page) and `headingClassName` styles it as its place's headings are.
 */
export function FacePicker({
	face,
	name,
	letter,
	error,
	busy = false,
	heading = "Face",
	headingId,
	headingClassName,
	onPick,
	className = "",
	...rest
}: {
	face: FaceId | undefined;
	name: string;
	letter: string;
	error?: string;
	/** A pick is being saved: said to assistive tech; the buttons stay focusable (the place ignores picks meanwhile). */
	busy?: boolean;
	heading?: string;
	headingId: string;
	headingClassName: string;
	/** A face picked, or "" for the letter. */
	onPick: (face: FaceId | "") => void;
} & Omit<ComponentPropsWithoutRef<"section">, "children" | "aria-labelledby">) {
	const Name = name[0]!.toUpperCase() + name.slice(1);
	const picks = useRef<HTMLDivElement>(null);
	const main = useMainName();
	return (
		<section className={`face-section ${className}`.trim()} aria-labelledby={headingId} {...rest}>
			<h2 id={headingId} className={headingClassName}>
				{heading}
			</h2>
			<p className="face-note">
				{face ? `${Name} wears ${FACES[face].name} in the sidebar, in its chat and on approval cards.` : `Pick a face for ${name} to wear in the sidebar, in its chat and on approval cards. Without one, it keeps its letter.`}
			</p>
			<div className="face-picks" role="group" aria-label="Choose a face" aria-busy={busy || undefined} ref={picks}>
				{FACE_IDS.map((id) => (
					<button key={id} type="button" className="face-pick" data-face={id} aria-pressed={face === id} aria-label={faceLabel(id)} title={FACES[id].name} onClick={() => onPick(id)}>
						<FaceArt face={id} />
					</button>
				))}
			</div>
			{error && (
				<small className="agent-error" role="alert">
					{error}
				</small>
			)}
			{face && (
				<>
					{/* It goes once the letter is back: the focus moves to the faces, not off the page. */}
					<button
						type="button"
						className="link-button face-letter"
						onClick={() => {
							onPick("");
							picks.current?.querySelector<HTMLButtonElement>(".face-pick")?.focus();
						}}
					>
						Use the letter {letter} instead
					</button>
					<div className="face-preview" role="group" aria-label={`How ${FACES[face].name} looks with what ${name} is doing`}>
						{FACE_EXPRESSIONS.map((expression) => (
							<div key={expression} className="face-state" data-expression={expression}>
								<span className="face-state-art">
									<FaceArt face={face} expression={expression} />
								</span>
								<span className="face-state-word">
									{expression !== "ready" && <StatusDot tone={EXPRESSION_TONE[expression]} />}
									{EXPRESSION_WORDS[expression].state}
								</span>
								<small>{expression === "asleep" ? pausedMeans(main) : EXPRESSION_WORDS[expression].means}</small>
							</div>
						))}
					</div>
					<small className="face-quiet">Faces never move on their own. The dot and its words still say what it is doing.</small>
				</>
			)}
		</section>
	);
}

/** The dot beside each expression's word in the preview, as the sidebar puts it beside that state. */
const EXPRESSION_TONE: Record<Exclude<FaceExpression, "ready">, "working" | "turn" | "idle"> = { working: "working", turn: "turn", asleep: "idle" };
