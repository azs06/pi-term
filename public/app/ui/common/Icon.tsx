import { type ComponentPropsWithoutRef, type CSSProperties, type ReactNode, type Ref, useEffect, useRef, useState } from "react";
import { avatarText, emojiAvatar } from "../../state.js";
import type { Tile } from "../../store/types.ts";
import type { DotTone } from "./dots.ts";
import { type FaceExpression, type FaceId, faceInner, faceOf } from "./faces.ts";
import { FOLDER_ICON, GITHUB_ICON, MORE_ICON, PROJECT_ICON_PATHS, type ProjectIconId, REPO_ICON } from "./icons.ts";

export { FOLDER_ICON, GITHUB_ICON, REPO_ICON };

/**
 * `size` sets `--icon-size` (plus width/height attributes) so explicit sizes aren't clobbered by `.icon`'s 20px default
 * while specific CSS rules can still override dimensions. GitHub's mark is the one filled shape, on its own 16 grid
 * padded to sit as large as the stroke icons do.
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

export const projectIcon = (project: { readonly kind?: string; readonly repo?: string; readonly icon?: string }): string => {
	if (project.icon && project.icon in PROJECT_ICON_PATHS) return PROJECT_ICON_PATHS[project.icon as ProjectIconId];
	return project.kind === "folder" || (project.kind === undefined && !project.repo) ? FOLDER_ICON : GITHUB_ICON;
};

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

export type CheckTone = "ok" | "fail" | "wait" | "run";

/** Always beside its state in words, which say it to a screen reader: hue is never the only sign */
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

/** The app icon's tile and π (scripts/icons/icon.svg), in the page's colours rather than the icon's fixed ones */
export function BrandMark({ className = "brand-mark" }: { className?: string }) {
	return (
		<svg className={className} viewBox="0 0 512 512" aria-hidden="true">
			<rect className="brand-mark-tile" width="512" height="512" rx="112" />
			<path className="brand-mark-glyph" d="M110.3 157.4L114.6 137.5L175.5 109.9L456.7 109.9L446.6 157.4L376.3 157.4L354.1 261.9C350.3 279.9 357 288.5 375.1 288.5L399.8 288.5L400 332.2L350.6 332.2C308.8 332.2 289.5 311.3 297.3 274.2L322.2 157.4L246.2 157.4L214.7 305.6C201.4 368.3 159.1 401.6 98.3 401.6C82.2 401.6 68.3 399.6 56 394.9L56.4 348.3C68.7 353.1 81.6 355 94.9 355C132 355 153.9 336.9 161.5 300.9L192 157.4Z" />
		</svg>
	);
}

/** Always drawn beside its state in words, which say it to a screen reader: hue is never the only sign */
export type { DotTone };
export function StatusDot({ tone, className = "status-dot" }: { tone: DotTone; className?: string }) {
	return <span className={className} data-tone={tone} aria-hidden="true"></span>;
}

export function IconButton({ label, path, size = 20, className = "", ref, ...rest }: { label: string; path: string; size?: number; className?: string; ref?: Ref<HTMLButtonElement> } & Omit<ComponentPropsWithoutRef<"button">, "className" | "children">) {
	return (
		<button type="button" className={`icon-button ${className}`.trim()} title={label} aria-label={label} ref={ref} {...rest}>
			<Icon path={path} size={size} />
		</button>
	);
}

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

// Share one observer across active sidebar faces. Scrolling and the phone drawer can both
// move them off screen. No scroll handler or React update is needed to pause the SVG loops.
let visibleFaces: IntersectionObserver | undefined;
function observeFace(el: HTMLSpanElement | null) {
	if (!el || typeof IntersectionObserver === "undefined" || prefersReducedMotion()) return;
	visibleFaces ??= new IntersectionObserver((entries) => {
		for (const { target, isIntersecting } of entries) {
			if (target.isConnected && target.matches(".agent-avatar:is([data-expression=working], [data-expression=turn])")) {
				target.toggleAttribute("data-offscreen", !isIntersecting);
			}
		}
	});
	visibleFaces.observe(el);
	return () => {
		visibleFaces?.unobserve(el);
		el.removeAttribute("data-offscreen");
	};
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
				ref={className === "agent-avatar" && (expression === "working" || expression === "turn") ? observeFace : undefined}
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

export function FaceArt({ face, expression = "ready" }: { face: FaceId; expression?: FaceExpression }) {
	// Constant drawings from faces.ts, never text anyone wrote.
	return <svg viewBox="0 0 64 64" focusable="false" aria-hidden="true" dangerouslySetInnerHTML={{ __html: faceInner(face, expression) }} />;
}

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

export function SideHeading({ text, count, children }: { text: string; count?: string; children?: ReactNode }) {
	return (
		<h2 className="sidebar-heading">
			{text}
			{count ? <span className="sidebar-count">{count}</span> : null}
			{children}
		</h2>
	);
}
