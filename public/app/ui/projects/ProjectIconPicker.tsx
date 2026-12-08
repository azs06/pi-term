/*
 * A project's icon & colour picker: opens from the project icon in the page header (or ⋯ → Change icon…), and inline
 * in the New folder sheet. Offers curated stroke icons tinted in six theme-aware colours, plus any single emoji.
 */
import { type KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { emojiAvatar } from "../../state.js";
import { api, qk, queryClient } from "../../store/queries.ts";
import type { Project, Projects } from "../../store/projects.ts";
import { GITHUB_ICON, Icon, ProjectGlyph } from "../common/Icon.tsx";
import { PROJECT_COLOR_LABELS, PROJECT_COLORS, PROJECT_ICON_LABELS, PROJECT_ICON_PATHS, type ProjectColor, type ProjectIconId } from "../common/icons.ts";
import { failed, setProjectIconPicker, useLocal } from "./data.ts";

export type ProjectAppearance = { icon?: string; color?: string };
type Tab = "icons" | "emoji";

const PROJECT_ICON_IDS = Object.keys(PROJECT_ICON_PATHS) as ProjectIconId[];

const PROJECT_EMOJI = [
	"📁", "📂", "🚀", "✨", "🔥", "💡", "📝", "📚",
	"🧪", "🎨", "🛠️", "🌐", "💰", "📊", "🏠", "🔒",
	"🎯", "🧩", "📦", "📣", "🤖", "🧠", "🧭", "⚡",
	"🎬", "📸", "🎵", "🌱", "🏆", "❤️", "📌", "⭐",
] as const;

/** Monotonic request sequence per project so out-of-order responses never clobber a newer pick. */
const saveSeq = new Map<string, number>();

function applyAppearance(project: Project, change: { icon?: string; color?: string }): Project {
	const { icon: prevIcon, color: prevColor, ...rest } = project;
	const nextIcon = change.icon !== undefined ? (change.icon || undefined) : prevIcon;
	const nextColor = change.color !== undefined ? (change.color || undefined) : prevColor;
	return {
		...rest,
		...(nextIcon !== undefined && { icon: nextIcon }),
		...(nextColor !== undefined && { color: nextColor }),
	};
}

/** Optimistically apply a project's icon/colour change, persist via PUT /projects/:id, and roll back on failure. */
export async function updateProjectAppearance(project: Project, change: { icon?: string; color?: string }): Promise<void> {
	const seq = (saveSeq.get(project.id) ?? 0) + 1;
	saveSeq.set(project.id, seq);
	const before = queryClient.getQueryData<Projects>(qk.projects);
	queryClient.setQueryData<Projects>(qk.projects, (was) =>
		was ? { ...was, list: was.list.map((p) => (p.id === project.id ? applyAppearance(p, change) : p)) } : was,
	);
	try {
		const body = await api<{ project?: Project }>(`/projects/${project.id}`, {
			method: "PUT",
			body: JSON.stringify(change),
		});
		if (saveSeq.get(project.id) !== seq) return;
		if (body.project) {
			queryClient.setQueryData<Projects>(qk.projects, (was) =>
				was ? { ...was, list: was.list.map((p) => (p.id === project.id ? { ...p, icon: body.project!.icon, color: body.project!.color } : p)) } : was,
			);
		}
	} catch (error) {
		if (saveSeq.get(project.id) === seq && before) queryClient.setQueryData(qk.projects, before);
		failed(error);
	}
}

/**
 * Clickable project icon tile with an anchored popover picker. Used in PageHead (desktop top bar) and .project-head
 * (narrow screens); also toggled from the project's ⋯ menu via local.iconPicker.
 */
export function ProjectIconPicker({ project, size = 18 }: { project: Project; size?: number }) {
	const open = useLocal((s) => s.iconPicker === project.id);
	const button = useRef<HTMLButtonElement>(null);
	const pop = useRef<HTMLDivElement>(null);
	const [tab, setTab] = useState<Tab>(() => (emojiAvatar(project.icon) ? "emoji" : "icons"));

	// Close when switching to another project.
	useEffect(() => () => setProjectIconPicker(undefined), [project.id]);

	useLayoutEffect(() => {
		if (!open) return;
		setTab(emojiAvatar(project.icon) ? "emoji" : "icons");
		requestAnimationFrame(() => pop.current?.querySelector<HTMLElement>(".project-icon-tabs [aria-pressed='true']")?.focus());
	}, [open]);

	const close = () => {
		setProjectIconPicker(undefined);
		button.current?.focus();
	};

	useEffect(() => {
		if (!open) return;
		const outside = (event: PointerEvent) => {
			const target = event.target as Node;
			if (pop.current?.contains(target) || button.current?.contains(target)) return;
			setProjectIconPicker(undefined);
		};
		document.addEventListener("pointerdown", outside);
		return () => document.removeEventListener("pointerdown", outside);
	}, [open]);

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "Escape") return;
		event.stopPropagation();
		event.preventDefault();
		close();
	};

	const pick = (change: { icon?: string; color?: string }) => void updateProjectAppearance(project, change);
	const customized = Boolean(project.icon || project.color);

	return (
		<div className="project-icon-anchor">
			<button
				type="button"
				ref={button}
				className="project-icon-trigger"
				data-project-color={project.color || undefined}
				aria-label={`Change icon for ${project.name}`}
				aria-haspopup="dialog"
				aria-expanded={open}
				title="Change project icon"
				onClick={() => setProjectIconPicker(open ? undefined : project.id)}
			>
				<ProjectGlyph project={project} size={size} />
			</button>
			{open && (
				<>
					<div className="project-icon-scrim" aria-hidden="true" onClick={close}></div>
					<div className="project-icon-pop surface-raised" role="dialog" aria-label={`Change icon for ${project.name}`} ref={pop} onKeyDown={onKeyDown}>
						<div className="project-icon-pop-head">
							<div className="segmented project-icon-tabs" role="group" aria-label="Icon type">
								<button type="button" aria-pressed={tab === "icons"} onClick={() => setTab("icons")}>
									Icons
								</button>
								<button type="button" aria-pressed={tab === "emoji"} onClick={() => setTab("emoji")}>
									Emoji
								</button>
							</div>
							<div className="project-icon-pop-actions">
								{customized && (
									<button type="button" className="text-button project-icon-reset" onClick={() => pick({ icon: "", color: "" })}>
										Reset
									</button>
								)}
								<button type="button" className="ghost avatar-done" onClick={close}>
									Done
								</button>
							</div>
						</div>
						{tab === "icons" ? (
							<IconsTab kind={project.kind} icon={project.icon} color={project.color} onPick={pick} />
						) : (
							<EmojiTab icon={project.icon} onPick={(emoji) => pick({ icon: emoji, color: "" })} />
						)}
					</div>
				</>
			)}
		</div>
	);
}

/** Colour swatches + curated line icon grid. */
function IconsTab({
	kind,
	icon,
	color,
	onPick,
}: {
	kind: "github" | "folder";
	icon?: string;
	color?: string;
	onPick: (change: { icon?: string; color?: string }) => void;
}) {
	const activeColor = (color ?? "") as ProjectColor;
	const hasEmoji = Boolean(emojiAvatar(icon));
	// For folder projects, unset icon equals "folder"; for GitHub projects, unset icon equals the GitHub mark.
	const activeIcon = hasEmoji ? "" : (icon ?? (kind === "folder" ? "folder" : "github"));

	return (
		<div className="project-icon-tab">
			<ColorSwatches
				color={activeColor}
				onPick={(next) => {
					// Picking a colour while wearing an emoji switches back to the default line icon in that colour.
					onPick(hasEmoji ? { icon: "", color: next } : { color: next });
				}}
			/>
			<div className="project-icon-grid" role="group" aria-label="Project icon">
				{kind === "github" && (
					<button
						type="button"
						className="project-icon-choice"
						data-project-color={activeColor || undefined}
						aria-pressed={activeIcon === "github"}
						aria-label="GitHub"
						title="GitHub"
						onClick={() => onPick({ icon: "" })}
					>
						<Icon path={GITHUB_ICON} size={18} />
					</button>
				)}
				{PROJECT_ICON_IDS.map((id) => {
					const stored = kind === "folder" && id === "folder" ? "" : id;
					return (
						<button
							key={id}
							type="button"
							className="project-icon-choice"
							data-project-color={activeColor || undefined}
							aria-pressed={activeIcon === id}
							aria-label={PROJECT_ICON_LABELS[id]}
							title={PROJECT_ICON_LABELS[id]}
							onClick={() => onPick({ icon: stored })}
						>
							<Icon path={PROJECT_ICON_PATHS[id]} size={18} />
						</button>
					);
				})}
			</div>
		</div>
	);
}

function ColorSwatches({ color, onPick }: { color: ProjectColor; onPick: (color: ProjectColor) => void }) {
	const known = PROJECT_COLORS.includes(color);
	return (
		<div className="project-color-swatches" role="radiogroup" aria-label="Colour">
			{PROJECT_COLORS.map((each, index) => (
				<button
					key={each || "default"}
					type="button"
					className="project-color-swatch"
					role="radio"
					aria-checked={color === each}
					aria-label={PROJECT_COLOR_LABELS[each]}
					title={PROJECT_COLOR_LABELS[each]}
					tabIndex={color === each || (!known && index === 0) ? 0 : -1}
					data-project-color={each || undefined}
					onClick={() => onPick(each)}
					onKeyDown={(event) => {
						const step = ({ ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 } as Record<string, number>)[event.key];
						const to = step ? (index + step + PROJECT_COLORS.length) % PROJECT_COLORS.length : event.key === "Home" ? 0 : event.key === "End" ? PROJECT_COLORS.length - 1 : undefined;
						if (to === undefined) return;
						event.preventDefault();
						onPick(PROJECT_COLORS[to]);
						(event.currentTarget.parentElement?.children[to] as HTMLElement | undefined)?.focus();
					}}
				>
					<span className="project-color-dot" aria-hidden="true" />
				</button>
			))}
		</div>
	);
}

function EmojiTab({ icon, onPick }: { icon?: string; onPick: (emoji: string) => void }) {
	const worn = emojiAvatar(icon);
	const [typed, setTyped] = useState(worn && !(PROJECT_EMOJI as readonly string[]).includes(worn) ? worn : "");
	const [wrong, setWrong] = useState(false);
	return (
		<div className="project-icon-tab">
			<div className="project-emoji-grid" role="group" aria-label="Emoji">
				{PROJECT_EMOJI.map((emoji) => (
					<button
						key={emoji}
						type="button"
						className="project-emoji-choice"
						aria-pressed={worn === emoji}
						aria-label={emoji}
						onClick={() => onPick(emoji)}
					>
						{emoji}
					</button>
				))}
			</div>
			<label className="project-emoji-field">
				<span className="project-emoji-label">Or type or paste one</span>
				<input
					type="text"
					className="project-emoji-input"
					value={typed}
					maxLength={16}
					autoComplete="off"
					placeholder="🚀"
					aria-invalid={wrong ? "true" : undefined}
					onChange={(event) => {
						const value = event.target.value;
						setTyped(value);
						const emoji = emojiAvatar(value);
						setWrong(value.trim() !== "" && emoji === undefined);
						if (emoji) onPick(emoji);
					}}
				/>
				{wrong && (
					<small className="connector-error" role="alert">
						One emoji, nothing else.
					</small>
				)}
			</label>
		</div>
	);
}

/** Inline icon + colour picker used inside the New folder sheet. */
export function ProjectAppearanceFields({
	icon,
	color,
	onChange,
}: {
	icon: string;
	color: ProjectColor;
	onChange: (next: { icon: string; color: ProjectColor }) => void;
}) {
	const [tab, setTab] = useState<Tab>("icons");
	const hasEmoji = Boolean(emojiAvatar(icon));
	return (
		<div className="project-sheet-appearance">
			<div className="project-sheet-appearance-head">
				<span className="project-sheet-appearance-label">Icon</span>
				<div className="segmented project-icon-tabs" role="group" aria-label="Icon type">
					<button type="button" aria-pressed={tab === "icons"} onClick={() => setTab("icons")}>
						Icons
					</button>
					<button type="button" aria-pressed={tab === "emoji"} onClick={() => setTab("emoji")}>
						Emoji
					</button>
				</div>
			</div>
			{tab === "icons" ? (
				<IconsTab
					kind="folder"
					icon={icon || undefined}
					color={color || undefined}
					onPick={(patch) => {
						const nextIcon = patch.icon !== undefined ? patch.icon : hasEmoji ? "" : icon;
						const nextColor = (patch.color !== undefined ? patch.color : color) as ProjectColor;
						onChange({ icon: nextIcon, color: nextColor });
					}}
				/>
			) : (
				<EmojiTab icon={icon || undefined} onPick={(emoji) => onChange({ icon: emoji, color: "" })} />
			)}
		</div>
	);
}
