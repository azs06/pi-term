import type { ComponentPropsWithoutRef, ReactNode, Ref } from "react";
import { avatarText, emojiAvatar } from "../../state.js";
import type { Tile } from "../../store/types.ts";
import type { DotTone } from "./dots.ts";
import { type FaceExpression, type FaceId, faceInner, faceOf } from "./faces.ts";

/** A project that is a folder, wherever a project shows (the sidebar, its page, the @ picker). */
export const FOLDER_ICON = "M3 6a1.5 1.5 0 0 1 1.5-1.5h3.2l1.6 1.8h6.2A1.5 1.5 0 0 1 17 7.8v6.7a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 14.5Z";
/** A repo cloned on a machine, whatever its host: GitHub's book with its bookmark. */
export const REPO_ICON = "M5 3.5h10v13H5A1.5 1.5 0 0 1 3.5 15V5A1.5 1.5 0 0 1 5 3.5ZM3.5 15A1.5 1.5 0 0 1 5 13.5h10M7 3.5v6l1.5-1 1.5 1v-6";
/**
 * A project or repo on GitHub: GitHub's mark (Primer's mark-github octicon). Unlike the others it is a filled shape on
 * a 16 grid, so `Icon` draws it filled, padded to the stroke icons' size.
 */
export const GITHUB_ICON =
	"M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z";

/**
 * The app's one icon shape: a 20×20 stroke path (style.css .icon). `size` sets width and height; none leaves them to
 * the stylesheet (app.js iconSvg). GitHub's mark is the one filled shape (`.icon-filled`), on its own 16 grid padded
 * to sit as large as the stroke icons do.
 */
export function Icon({ path, size, className = "icon" }: { path: string; size?: number; className?: string }) {
	const filled = path === GITHUB_ICON;
	return (
		<svg className={filled ? `${className} icon-filled` : className} viewBox={filled ? "-2.25 -2.25 20.5 20.5" : "0 0 20 20"} width={size} height={size} aria-hidden="true">
			<path d={path} />
		</svg>
	);
}

/** A project's icon by what it is: GitHub's mark for one on GitHub, a folder for files. */
export const projectIcon = (project: { readonly kind?: string; readonly repo?: string }) => (project.kind === "folder" || (project.kind === undefined && !project.repo) ? FOLDER_ICON : GITHUB_ICON);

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

/** A small square button holding one icon, named for screen readers and on hover (app.js memoryIcon). */
export function IconButton({ label, path, className = "", ref, ...rest }: { label: string; path: string; className?: string; ref?: Ref<HTMLButtonElement> } & Omit<ComponentPropsWithoutRef<"button">, "className" | "children">) {
	return (
		<button type="button" className={`memory-icon ${className}`.trim()} title={label} aria-label={label} ref={ref} {...rest}>
			<Icon path={path} size={20} />
		</button>
	);
}

/**
 * An agent's tile: the face it wears (faces.ts), in the expression its state gives it (live.ts faceExpression), else
 * its avatar (or its name's first letter) on its colour (app.js paintAvatar). Decorative either way: its name and its
 * state in words beside the dot say who and how it is, and a face never moves.
 */
/**
 * Whether a tile is a picture (the face it wears, or an emoji on its tile) rather than letters: a picture shows where a
 * face does beyond its own row (a wide screen's chat header, the empty chat, an approval card's header), letters don't.
 */
export function pictureTile(tile: { face?: unknown; avatar?: unknown } | undefined): boolean {
	return faceOf(tile) !== undefined || emojiAvatar(tile?.avatar) !== undefined;
}

export function Avatar({ agent, expression = "ready", className = "agent-avatar", ...rest }: { agent: Tile | undefined; expression?: FaceExpression; className?: string } & Omit<ComponentPropsWithoutRef<"span">, "className" | "children">) {
	const face = faceOf(agent);
	if (face) {
		return (
			<span className={`${className} agent-face`} aria-hidden="true" data-face={face} data-expression={expression} {...rest}>
				<FaceArt face={face} expression={expression} />
			</span>
		);
	}
	return (
		<span className={className} aria-hidden="true" data-color={agent?.color || undefined} data-emoji={emojiAvatar(agent?.avatar) ? "" : undefined} {...rest}>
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
					<svg className="icon" viewBox="0 0 20 20" aria-hidden="true">
						<path d={icon} />
					</svg>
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
