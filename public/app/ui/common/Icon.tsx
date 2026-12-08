import { type ComponentPropsWithoutRef, type CSSProperties, type ReactNode, type Ref, useEffect, useRef, useState } from "react";
import { avatarText, emojiAvatar } from "../../state.js";
import type { Tile } from "../../store/types.ts";
import type { DotTone } from "./dots.ts";
import { type FaceExpression, type FaceId, faceInner, faceOf } from "./faces.ts";
import { FOLDER_ICON, GITHUB_ICON, MORE_ICON, PROJECT_ICON_PATHS, type ProjectIconId, REPO_ICON } from "./icons.ts";

export { FOLDER_ICON, GITHUB_ICON, REPO_ICON };

/**
 * The app's one icon shape: a 20×20 stroke path (style.css .icon). `size` sets `--icon-size` (plus width/height
 * attributes) so explicit sizes aren't clobbered by `.icon`'s 20px default while specific CSS rules can still
 * override dimensions. GitHub's mark is the one filled shape (`.icon-filled`), on its own 16 grid padded to sit as
 * large as the stroke icons do; three-dot menus (`MORE_ICON`) take `.icon-dots` for uniform dot weight.
 */
export function Icon({ path, size, className = "icon" }: { path: string; size?: number; className?: string }) {
	const filled = path === GITHUB_ICON;
	const dots = path === MORE_ICON;
	const small = size !== undefined && size <= 14 && !filled && !dots;
	const cls = [className, filled && "icon-filled", dots && "icon-dots", small && "icon-sm"].filter(Boolean).join(" ");
	const style = size !== undefined ? ({ "--icon-size": `${size}px` } as CSSProperties) : undefined;
	return (
		<svg className={cls} viewBox={filled ? "-2.25 -2.25 20.5 20.5" : "0 0 20 20"} width={size} height={size} style={style} aria-hidden="true">
			<path d={path} />
		</svg>
	);
}

/** A project's default or preset SVG icon path (falls back to folder / GitHub mark when unset or when an emoji is worn). */
export const projectIcon = (project: { readonly kind?: string; readonly repo?: string; readonly icon?: string }): string => {
	if (project.icon && project.icon in PROJECT_ICON_PATHS) return PROJECT_ICON_PATHS[project.icon as ProjectIconId];
	return project.kind === "folder" || (project.kind === undefined && !project.repo) ? FOLDER_ICON : GITHUB_ICON;
};

/**
 * A project's icon: its chosen emoji when set, else its preset line icon (or default folder / GitHub mark), tinted by
 * its chosen colour (`data-project-color`). Used in the sidebar, collapsed rail, project header, chat chip and @ menu.
 */
export function ProjectGlyph({
	project,
	size,
	className = "",
}: {
	project: { readonly kind?: string; readonly repo?: string; readonly icon?: string; readonly color?: string };
	size?: number;
	className?: string;
}) {
	const emoji = emojiAvatar(project.icon);
	const cls = ["project-glyph", emoji && "project-glyph-emoji", className].filter(Boolean).join(" ");
	const style = size !== undefined ? ({ "--icon-size": `${size}px` } as CSSProperties) : undefined;
	if (emoji) {
		return (
			<span className={cls} style={style} aria-hidden="true">
				{emoji}
			</span>
		);
	}
	return (
		<span className={cls} data-project-color={project.color || undefined} style={style} aria-hidden="true">
			<Icon path={projectIcon(project)} size={size} />
		</span>
	);
}

/** How a check, a review or a build stands, as StatusIcon draws it. */
export type CheckTone = "ok" | "fail" | "wait" | "run";

/**
 * A check's, a review's or a build's state as a small coloured mark (style.css .check-icon): a green tick passed, a red
 * cross failed, an amber ring with a dot waits on someone, an amber open ring runs. Always beside its state in words,
 * which say it to a screen reader: hue is never the only sign.
 */
export function StatusIcon({ tone }: { tone: CheckTone }) {
	return (
		<svg className="check-icon" data-tone={tone} viewBox="0 0 20 20" aria-hidden="true">
			{tone === "ok" || tone === "fail" ? <circle className="check-fill" cx="10" cy="10" r="7" /> : <circle className="check-ring" cx="10" cy="10" r="6.2" />}
			{tone === "ok" && <path className="check-mark" d="M6.8 10.2l2.2 2.2 4.2-4.6" />}
			{tone === "fail" && <path className="check-mark" d="M7.5 7.5l5 5M12.5 7.5l-5 5" />}
			{tone === "wait" && <circle className="check-dot" cx="10" cy="10" r="2.4" />}
		</svg>
	);
}

/**
 * PiTerm's mark: the app icon's tile and π (public/icon.svg), in the page's colours (style.css .brand-mark) rather than
 * the icon's fixed ones. Not its cursor: PiTerm's block cursor belongs to a running shell command and nothing else.
 */
export function BrandMark({ className = "brand-mark" }: { className?: string }) {
	return (
		<svg className={className} viewBox="0 0 512 512" aria-hidden="true">
			<rect className="brand-mark-tile" width="512" height="512" rx="112" />
			<path className="brand-mark-glyph" d="M128 168H384M196 168V318M316 168V298Q316 336 352 336H364" />
		</svg>
	);
}

/**
 * The status dot (style.css .status-dot): amber for your turn, green while an agent works, red for failed, two upright bars
 * for paused, a half-filled ring for stopped. Always drawn beside its state in words, which say it to a screen reader: hue is never the only sign.
 */
export type { DotTone };
export function StatusDot({ tone, className = "status-dot" }: { tone: DotTone; className?: string }) {
	return <span className={className} data-tone={tone} aria-hidden="true"></span>;
}

/** A small square button holding one icon, named for screen readers and on hover. */
export function IconButton({ label, path, size = 20, className = "", ref, ...rest }: { label: string; path: string; size?: number; className?: string; ref?: Ref<HTMLButtonElement> } & Omit<ComponentPropsWithoutRef<"button">, "className" | "children">) {
	return (
		<button type="button" className={`icon-button ${className}`.trim()} title={label} aria-label={label} ref={ref} {...rest}>
			<Icon path={path} size={size} />
		</button>
	);
}

/**
 * An agent's tile: the face it wears (faces.ts), in the expression its state gives it (live.ts faceExpression), else
 * its avatar (or its name's first letter) on its colour (app.js paintAvatar). Decorative either way: its name and its
 * state in words beside the dot say who and how it is. Faces animate subtly with state (style.css) and stay still
 * under prefers-reduced-motion.
 */
/**
 * Whether a tile is a picture (the face it wears, or an emoji on its tile) rather than letters: a picture shows where a
 * face does beyond its own row (a wide screen's chat header, the empty chat, an approval card's header), letters don't.
 */
export function pictureTile(tile: { face?: unknown; avatar?: unknown } | undefined): boolean {
	return faceOf(tile) !== undefined || emojiAvatar(tile?.avatar) !== undefined;
}

/** Deterministic negative animation phase per agent so multiple sidebar faces never blink or pulse in lockstep. */
function facePhase(seed: string): string {
	let hash = 0;
	for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) | 0;
	return `-${(Math.abs(hash) % 19) * 0.25}s`;
}

/** Fallback cleanup for the one-shot failed wince if animationend never fires (e.g., hidden drawer). */
const FAIL_WINCE_MS = 650;

function prefersReducedMotion(): boolean {
	return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function Avatar({ agent, expression = "ready", className = "agent-avatar", style, onAnimationEnd, ...rest }: { agent: Tile | undefined; expression?: FaceExpression; className?: string } & Omit<ComponentPropsWithoutRef<"span">, "className" | "children">) {
	const face = faceOf(agent);
	const identity = `${agent?.name ?? ""}\0${face ?? ""}`;
	// Gate the one-shot failed wince on a real runtime transition of the *same* agent from an active state into "failed" —
	// never on initial mount, agent switches in a reused header slot, letter→face loading, or reduced motion.
	const prev = useRef<{ identity: string; face: FaceId | undefined; expression: FaceExpression }>({ identity, face, expression });
	const [enteringFailed, setEnteringFailed] = useState(false);
	useEffect(() => {
		const was = prev.current;
		prev.current = { identity, face, expression };
		const sameFacedAgent = face !== undefined && was.face === face && was.identity === identity;
		const justFailed = sameFacedAgent && (was.expression === "working" || was.expression === "turn") && expression === "failed";
		if (justFailed && !prefersReducedMotion()) setEnteringFailed(true);
		else if (expression !== "failed" || !sameFacedAgent) setEnteringFailed(false);
	}, [identity, face, expression]);
	useEffect(() => {
		if (!enteringFailed) return;
		const timer = setTimeout(() => setEnteringFailed(false), FAIL_WINCE_MS);
		return () => clearTimeout(timer);
	}, [enteringFailed]);
	if (face) {
		const phaseStyle = { "--face-phase": facePhase(agent?.name || face), ...style } as CSSProperties;
		return (
			<span
				className={`${className} agent-face`}
				aria-hidden="true"
				data-face={face}
				data-expression={expression}
				data-enter={enteringFailed ? "failed" : undefined}
				style={phaseStyle}
				onAnimationEnd={(event) => {
					if (enteringFailed && event.animationName === "face-fail-wince") setEnteringFailed(false);
					onAnimationEnd?.(event);
				}}
				{...rest}
			>
				<FaceArt face={face} expression={expression} />
			</span>
		);
	}
	return (
		<span className={className} aria-hidden="true" data-color={agent?.color || undefined} data-emoji={emojiAvatar(agent?.avatar) ? "" : undefined} style={style} onAnimationEnd={onAnimationEnd} {...rest}>
			{avatarText(agent)}
		</span>
	);
}

/** A face's drawing alone, for a place that frames it itself (the picker's buttons and preview). */
export function FaceArt({ face, expression = "ready" }: { face: FaceId; expression?: FaceExpression }) {
	// Constant drawings from faces.ts, never text anyone wrote.
	return <svg viewBox="0 0 64 64" focusable="false" aria-hidden="true" dangerouslySetInnerHTML={{ __html: faceInner(face, expression) }} />;
}

/** One sidebar row in the repos' shape: an icon, the name, a rule out to the details at the far edge (app.js sideRow). */
export function SideRow({
	as: Tag = "div",
	icon,
	name,
	details = [],
	className = "",
	children,
	...rest
}: { as?: "div" | "summary" | "button" | "a"; icon?: string; name: string; details?: ([className: string, text: string] | false | undefined)[]; className?: string } & Omit<ComponentPropsWithoutRef<"div">, "className">) {
	return (
		<Tag className={`side-row ${className}`.trim()} {...(rest as object)}>
			{children}
			{icon !== undefined && (
				<span className="git-icon">
					<Icon path={icon} />
				</span>
			)}
			<span className="git-name">{name}</span>
			<span className="git-leader"></span>
			{details.filter((detail): detail is [string, string] => Boolean(detail)).map(([detailClass, text], i) => (
				<span key={i} className={detailClass}>
					{text}
				</span>
			))}
		</Tag>
	);
}

/** A sidebar section's heading, with a count after it (app.js sideHeading), or its add button at the far edge. */
export function SideHeading({ text, count, children }: { text: string; count?: string; children?: ReactNode }) {
	return (
		<h2 className="sidebar-heading">
			{text}
			{count ? <span className="sidebar-count">{count}</span> : null}
			{children}
		</h2>
	);
}
