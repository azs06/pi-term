/*
 * Quick light/dark toggle in the sidebar footer (and collapsed icon rail), paired with a global ⌘⇧L / Ctrl+Shift+L
 * keyboard shortcut so switching appearance never requires opening Settings.
 */
import { useEffect } from "react";
import { MEDIA, useMediaQuery } from "../../lib/media.ts";
import { useApp } from "../../store/hooks.ts";
import { effectiveTheme, toggleTheme } from "../../store/persist.ts";
import { Icon } from "../common/Icon.tsx";
import { MOON_ICON, SUN_ICON } from "../common/icons.ts";

/** Platform-appropriate theme shortcut hint ("⌘⇧L" on Apple platforms, "Ctrl+Shift+L" on Windows/Linux). */
export function themeShortcutLabel(nav: Pick<Navigator, "platform" | "userAgent"> | null = typeof navigator === "undefined" ? null : navigator): string {
	const hint = `${nav?.platform ?? ""} ${nav?.userAgent ?? ""}`;
	if (/(Mac|iPhone|iPad|iPod)/i.test(hint)) return "⌘⇧L";
	if (/(Win|Linux|Android|CrOS)/i.test(hint)) return "Ctrl+Shift+L";
	return "⌘⇧L";
}

/** True when a keydown event is a non-repeating ⌘⇧L or Ctrl+Shift+L theme toggle shortcut. */
export function isThemeShortcut(
	event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "defaultPrevented" | "isComposing"> & { repeat?: boolean },
): boolean {
	return !event.defaultPrevented && !event.isComposing && !event.repeat && event.metaKey !== event.ctrlKey && !event.altKey && event.shiftKey && event.key.toLowerCase() === "l";
}

/** #theme-toggle: sun/moon button in the sidebar footer plus global ⌘⇧L / Ctrl+Shift+L listener. */
export function ThemeToggle() {
	const theme = useApp((s) => s.prefs.theme);
	const systemDark = useMediaQuery(MEDIA.dark);
	const dark = effectiveTheme(theme, systemDark) === "dark";
	const shortcut = themeShortcutLabel();
	const tip = dark ? "Light mode" : "Dark mode";
	const label = dark ? "Switch to light mode" : "Switch to dark mode";

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (!isThemeShortcut(event)) return;
			event.preventDefault();
			toggleTheme();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, []);

	return (
		<button
			type="button"
			id="theme-toggle"
			className="nav-row sidebar-theme-btn"
			aria-label={`${label} (${shortcut})`}
			aria-keyshortcuts="Meta+Shift+L Control+Shift+L"
			title={`${label} (${shortcut})`}
			data-tip={tip}
			data-tip-sub={shortcut}
			onClick={() => toggleTheme()}
		>
			<Icon path={dark ? SUN_ICON : MOON_ICON} size={20} />
		</button>
	);
}
