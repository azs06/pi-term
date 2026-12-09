// Loaded in <head>, before the page draws: the saved theme and touch sizes, so a saved dark theme doesn't flash light.
// styleguide.js keeps them in sync with its switches.
try {
	const root = document.documentElement;
	const theme = localStorage.getItem("sg-theme");
	if (theme === "light" || theme === "dark") root.dataset.theme = theme;
	if (localStorage.getItem("sg-touch") === "1") root.dataset.pointer = "coarse";
} catch {}
