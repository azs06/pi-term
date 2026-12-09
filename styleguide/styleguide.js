// The styleguide's shell: the nav, the theme and touch switches, and each example's markup shown under it.
// Plain JS, no build: open any page from the repository in a browser.

const PAGES = [
	["index.html", "Overview"],
	["foundations.html", "Foundations"],
	["surfaces.html", "Surfaces"],
	["components.html", "Components"],
	["patterns.html", "Page patterns"],
];
const REPO = "https://github.com/azs06/pi-term/blob/main";
const MORE = [
	["specimen.html", "Token specimen"],
	["mockup.html", "Mockup: Today and chat"],
	// Markdown, which a browser shows raw from file://: read on GitHub.
	[`${REPO}/docs/design-system.md`, "The spec (design-system.md)"],
	[`${REPO}/styleguide/writing.md`, "Writing guide"],
];

const here = location.pathname.split("/").pop() || "index.html";
const nav = document.createElement("nav");
nav.className = "sg-nav surface-nav";
nav.setAttribute("aria-label", "Styleguide");
const link = ([href, label]) => `<a href="${href}"${href === here ? ' aria-current="page"' : ""}>${label}</a>`;
nav.innerHTML = `
	<p class="sg-brand">PiTerm styleguide</p>
	${PAGES.map(link).join("")}
	<span class="overline">More</span>
	${MORE.map(link).join("")}
	<div class="sg-controls">
		<span class="overline">Show</span>
		<label><input type="radio" name="sg-theme" value="system" checked /> System theme</label>
		<label><input type="radio" name="sg-theme" value="light" /> Light</label>
		<label><input type="radio" name="sg-theme" value="dark" /> Dark</label>
		<label><input type="checkbox" id="sg-touch" /> Touch sizes</label>
	</div>`;
const layout = document.querySelector(".sg-layout");
layout?.prepend(nav);

// The theme as the app sets it (store/persist.ts applyTheme): data-theme on the root, none for the system's.
// theme.js has applied the saved one already, in <head>.
const root = document.documentElement;
const saved = localStorage.getItem("sg-theme") ?? "system";
const apply = (theme) => {
	if (theme === "light" || theme === "dark") root.dataset.theme = theme;
	else delete root.dataset.theme;
	localStorage.setItem("sg-theme", theme);
};
apply(saved);
for (const input of nav.querySelectorAll('input[name="sg-theme"]')) {
	input.checked = input.value === saved;
	input.addEventListener("change", () => apply(input.value));
}
// Touch: the values a coarse pointer gets (tokens.css [data-pointer="coarse"]): 44px controls and 16px fields.
const touch = nav.querySelector("#sg-touch");
touch.checked = localStorage.getItem("sg-touch") === "1";
const applyTouch = () => {
	if (touch.checked) root.dataset.pointer = "coarse";
	else delete root.dataset.pointer;
	localStorage.setItem("sg-touch", touch.checked ? "1" : "0");
};
applyTouch();
touch.addEventListener("change", applyTouch);

// Each example's markup, as written, under it.
const indent = (html) => {
	const lines = html.replace(/^\n+|\s+$/g, "").split("\n");
	const pad = Math.min(...lines.filter((l) => l.trim()).map((l) => l.match(/^\t*/)[0].length));
	return lines.map((l) => l.slice(pad)).join("\n");
};
for (const example of document.querySelectorAll(".sg-example")) {
	const stage = example.querySelector(".sg-stage");
	if (!stage || example.dataset.noMarkup !== undefined) continue;
	const details = document.createElement("details");
	const pre = document.createElement("pre");
	pre.textContent = indent(stage.innerHTML);
	details.innerHTML = "<summary>Markup</summary>";
	details.append(pre);
	example.append(details);
}
