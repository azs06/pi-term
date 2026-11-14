import { modelLabel, money, tokens } from "./state.js";

/**
 * The Usage view: what the models cost, by model and by day, drawn from GET /usage (src/usage/ledger.ts). Plain SVG and
 * DOM, no chart library: one stacked bar per day, a bar per model, and a table of the figures.
 */

/**
 * Data colours, readable on both the dark and light palettes; models past the last share the grey. A style may set its
 * own (style.css --series-1 to 7, --series-other: PiTerm's keep clear of its amber accent and the working green).
 */
export const SERIES_COLORS = ["#6ea8fe", "#f0a35e", "#7fcf9a", "#c58af9", "#f08a7a", "#5fd0d0", "#e5c55c"].map((color, i) => `var(--series-${i + 1}, ${color})`);
export const OTHER_COLOR = "var(--series-other, #8d95a3)";
const OTHER = "other";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const SVG = "http://www.w3.org/2000/svg";

/** "2026-10-17" as "Oct 17". */
export function dayLabel(day) {
	const [, month, date] = day.split("-");
	return `${MONTHS[Number(month) - 1] ?? month} ${Number(date)}`;
}

/** The smallest 1, 2, 2.5, 5 × 10ⁿ at or above `value`: where a chart's top gridline goes. */
export function niceMax(value) {
	if (!(value > 0)) return 1;
	const power = 10 ** Math.floor(Math.log10(value));
	for (const step of [1, 2, 2.5, 5, 10]) if (step * power >= value) return step * power;
	return 10 * power;
}

/**
 * The chart's gridlines from 0 to `max` (a niceMax): four steps when they come out round (a top of 2 × 10ⁿ), else five,
 * so every label is a figure the axis can print exactly ($0.05 is 0.01 a step, not 0.0125 printed as $0.01 and $0.03).
 */
export function axisTicks(max) {
	const lead = max / 10 ** Math.floor(Math.log10(max));
	const steps = Math.abs(lead - 2) < 1e-9 ? 4 : 5;
	return Array.from({ length: steps + 1 }, (_, i) => (max / steps) * i);
}

/** The day Usage opens on: the last one anything was spent, else the last of the period. */
export function lastSpentDay(report) {
	return [...report.daily].reverse().find((day) => day.calls > 0)?.day ?? report.days.at(-1);
}

/**
 * The models in colour order, dearest first: each of the first seven has its own colour, the rest are one "other".
 * `models` is the report's list, already dearest first.
 */
export function legend(models) {
	const shown = models.slice(0, SERIES_COLORS.length).map((m, i) => ({ key: m.model, color: SERIES_COLORS[i] }));
	return { shown, hasOther: models.length > SERIES_COLORS.length, colorOf: new Map(shown.map((s) => [s.key, s.color])) };
}

/**
 * The stacks for the chart: per day, segments bottom to top in legend order, with the value of the `metric` ("cost" or
 * "tokens"). A day's models beyond the legend add up as "other".
 */
export function stacks(report, metric) {
	const { shown, colorOf } = legend(report.models);
	const order = [...shown.map((s) => s.key), OTHER];
	return report.daily.map((day) => {
		const parts = new Map();
		for (const [model, figures] of Object.entries(day.byModel)) {
			const key = colorOf.has(model) ? model : OTHER;
			parts.set(key, (parts.get(key) ?? 0) + figures[metric]);
		}
		const segments = order.filter((key) => (parts.get(key) ?? 0) > 0).map((key) => ({ model: key, value: parts.get(key), color: colorOf.get(key) ?? OTHER_COLOR }));
		return { day: day.day, total: segments.reduce((sum, s) => sum + s.value, 0), segments };
	});
}

/**
 * A model's name as the picker shows it ("Claude Sonnet 5"), from the server's choices; one the picker doesn't offer
 * (any more) is its id past the provider. The id itself stays the row's secondary text and tooltip.
 * @param {{ value: string, label: string }[]} choices
 * @returns {(id: string) => string}
 */
export function modelNamer(choices) {
	return (id) => (id === OTHER ? "other models" : modelLabel({ choices }, id));
}

/** No names to hand: each model by its id. */
const rawName = (id) => (id === OTHER ? "other models" : id);

/** A model's name, its full id as the tooltip (where it differs). */
function nameSpan(className, id, name) {
	const span = html("span", className, name(id));
	if (id !== OTHER && name(id) !== id) span.title = id;
	return span;
}

const format = (metric) => (metric === "cost" ? money : tokens);

/**
 * Dollars for a column of figures read against each other: every figure to the same places (money() trims "$0.0050"
 * to "$0.005" beside "$0.0044"). Four places when the whole column is under a dollar and some of it under a cent, else
 * two, where a figure too small for two keeps money()'s own ("$0.004" under "$12.35", not "$0.00"). Nothing is "$0".
 */
export function columnMoney(values) {
	const places = Math.max(0, ...values) < 1 && values.some((v) => v > 0 && v < 0.01) ? 4 : 2;
	return (dollars) => (!dollars ? "$0" : places === 2 && dollars < 0.005 ? money(dollars) : `$${dollars.toFixed(places)}`);
}

/** A price that may be a tiny fraction of a cent: money() would round it to "$0." (its trailing zeros trimmed). */
export function small(dollars) {
	return dollars > 0 && dollars < 0.00005 ? "under $0.0001" : money(dollars);
}

function svg(name, attributes = {}, text) {
	const element = document.createElementNS(SVG, name);
	for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
	if (text !== undefined) element.textContent = text;
	return element;
}

function html(name, className, text) {
	const element = document.createElement(name);
	if (className) element.className = className;
	if (text !== undefined) element.textContent = text;
	return element;
}

/**
 * The daily stacked bars. `onPick(day)` is called when a day is clicked or entered. `width` is the room it is drawn in,
 * so its labels keep their size (a fixed width scaled down to a phone's shrank them to a few pixels).
 */
export function drawChart(report, metric, onPick, width = 640, name = rawName) {
	const data = stacks(report, metric);
	const height = 220;
	const top = 10;
	const bottom = 26;
	const plotH = height - top - bottom;
	const max = niceMax(Math.max(0, ...data.map((d) => d.total)));
	const ticks = axisTicks(max);
	// Room for the longest figure on the left (about 6.5px a character at the axis's 11px).
	const left = Math.ceil(Math.max(...ticks.map((value) => format(metric)(value).length)) * 6.5) + 10;
	const plotW = width - left - 8;
	const y = (value) => top + plotH - (value / max) * plotH;
	const chart = svg("svg", { viewBox: `0 0 ${width} ${height}`, class: "usage-chart", role: "img", "aria-label": `${metric === "cost" ? "Spend" : "Tokens"} per day, by model` });
	for (const value of ticks) {
		chart.append(svg("line", { x1: left, x2: width - 8, y1: y(value), y2: y(value), class: "usage-grid" }));
		chart.append(svg("text", { x: left - 8, y: y(value) + 4, class: "usage-axis", "text-anchor": "end" }, format(metric)(value)));
	}
	const slot = plotW / data.length;
	const barW = Math.max(2, Math.min(28, slot * 0.72));
	// As many day labels as fit, about one per 80px, never fewer than two.
	const every = Math.ceil(data.length / Math.max(2, Math.floor(plotW / 80)));
	data.forEach((day, index) => {
		const x = left + slot * index + (slot - barW) / 2;
		let floor = 0;
		const column = svg("g", { class: "usage-day", tabindex: 0, role: "button", "aria-label": `${dayLabel(day.day)}: ${format(metric)(day.total)}` });
		column.append(svg("rect", { x: left + slot * index, y: top, width: slot, height: plotH, class: "usage-hit" }));
		for (const segment of day.segments) {
			const from = y(floor);
			const to = y(floor + segment.value);
			const bar = svg("rect", { x, y: to, width: barW, height: Math.max(0.5, from - to), style: `fill: ${segment.color}`, class: "usage-bar" });
			bar.append(svg("title", {}, `${dayLabel(day.day)} · ${name(segment.model)} · ${format(metric)(segment.value)}`));
			column.append(bar);
			floor += segment.value;
		}
		column.addEventListener("click", () => onPick(day.day));
		column.addEventListener("keydown", (event) => {
			if (event.key === "Enter" || event.key === " ") {
				event.preventDefault();
				onPick(day.day);
			}
		});
		chart.append(column);
		// The last day is always named; a regular label too close before it gives way, so the two don't overlap.
		// The last one ends at its bar's right edge, inside the chart, rather than centred past it.
		const last = index === data.length - 1;
		if ((index % every === 0 && data.length - 1 - index >= every / 2) || last) chart.append(svg("text", { x: last ? x + barW : x + barW / 2, y: height - 8, class: "usage-axis", "text-anchor": last ? "end" : "middle" }, dayLabel(day.day)));
	});
	return chart;
}

/** What one picked day cost, per model. */
export function dayDetail(report, day, metric, name = rawName) {
	const found = report.daily.find((d) => d.day === day);
	const { colorOf } = legend(report.models);
	const box = html("div", "usage-detail");
	if (found === undefined || found.calls === 0) {
		box.append(html("p", "sheet-note", found === undefined ? "Tap a day for its breakdown." : `${dayLabel(day)}: nothing was spent.`));
		return box;
	}
	box.append(html("p", "usage-detail-head", `${dayLabel(day)} · ${money(found.cost)} · ${found.calls} ${found.calls === 1 ? "call" : "calls"} · ${tokens(found.input + found.output + found.cacheRead + found.cacheWrite)} tokens`));
	const list = html("ul", "usage-detail-list");
	const byModel = Object.entries(found.byModel).sort((a, b) => b[1].cost - a[1].cost);
	const cost = columnMoney(byModel.map(([, figures]) => figures.cost));
	for (const [model, figures] of byModel) {
		const li = html("li");
		const swatch = html("span", "usage-swatch");
		swatch.style.background = colorOf.get(model) ?? OTHER_COLOR;
		li.append(swatch, nameSpan("usage-name", model, name), html("span", "usage-num", metric === "cost" ? cost(figures.cost) : `${tokens(figures.tokens)} tokens`));
		list.append(li);
	}
	box.append(list);
	return box;
}

/** Every token a model or source used, cached ones included. */
const used = (m) => m.input + m.output + m.cacheRead + m.cacheWrite;

/** The effective price of a million tokens of everything the model used, cached ones included. */
export function perMillion(m) {
	const used = m.input + m.output + m.cacheRead + m.cacheWrite;
	return used > 0 ? (m.cost / used) * 1_000_000 : 0;
}

const SOURCE_NAMES = { chat: "Your chat", thread: "Other chats", side: "Jobs and helpers", memory: "Memory summaries" };

/** A section of the page: its heading over what it holds. */
function section(title, ...children) {
	const box = html("section", "usage-section");
	box.append(html("h3", "settings-head", title), ...children);
	return box;
}

/** The whole view into `root`. `state` is { days, metric, day }; `on` has what its controls do. */
export function renderUsage(root, report, state, on, name = rawName) {
	const { total, models } = report;
	const kids = [];
	const range = html("div", "usage-controls");
	const days = html("div", "artifact-filter");
	days.setAttribute("role", "group");
	days.setAttribute("aria-label", "Period");
	for (const n of [7, 30, 90]) {
		const button = html("button", "", `${n} days`);
		button.type = "button";
		button.setAttribute("aria-pressed", String(state.days === n));
		button.addEventListener("click", () => on.days(n));
		days.append(button);
	}
	const metric = html("div", "artifact-filter");
	metric.setAttribute("role", "group");
	metric.setAttribute("aria-label", "Show");
	for (const [key, label] of [["cost", "Price"], ["tokens", "Tokens"]]) {
		const button = html("button", "", label);
		button.type = "button";
		button.setAttribute("aria-pressed", String(state.metric === key));
		button.addEventListener("click", () => on.metric(key));
		metric.append(button);
	}
	range.append(days, metric);
	kids.push(range);

	const tokensUsed = total.input + total.output + total.cacheRead + total.cacheWrite;
	const stats = html("ul", "usage-stats");
	for (const [label, value] of [
		["Spent", money(total.cost)],
		// Over the days the ledger covers, not the whole period: a 90-day view of a 10-day-old ledger isn't 1/9th as dear.
		["Per day", money(total.cost / Math.max(1, report.countedDays ?? report.days.length))],
		["Calls", String(total.calls)],
		["Tokens", tokens(tokensUsed)],
	]) {
		const li = html("li");
		li.append(html("span", "usage-stat-value", value), html("span", "usage-stat-label", label));
		stats.append(li);
	}
	kids.push(stats);
	// Where the chart would be, the empty lists' dashed outline (style.css .page-empty).
	if (total.calls === 0) {
		kids.push(html("p", "page-empty", "Nothing recorded in this period yet. Every answer the models give from now on is counted here."));
	}
	if (total.listCost > 0) {
		kids.push(html("p", "sheet-note", `Answers through your Mac's own login (your subscription) aren't billed per call, so they count $0 here. At API prices they'd have cost ${money(total.listCost)}.`));
	}

	if (total.calls > 0) {
		const card = html("section", "settings-card usage-card");
		const detail = html("div");
		const pick = (day) => {
			state.day = day;
			detail.replaceChildren(dayDetail(report, day, state.metric, name));
		};
		// The card's inner width (the page's, less its padding and border); 640 while the page is hidden.
		card.append(drawChart(report, state.metric, pick, root.clientWidth > 0 ? Math.max(280, root.clientWidth - 26) : 640, name));
		const { shown, hasOther } = legend(models);
		const key = html("ul", "usage-legend");
		for (const item of [...shown, ...(hasOther ? [{ key: OTHER, color: OTHER_COLOR }] : [])]) {
			const li = html("li");
			const swatch = html("span", "usage-swatch");
			swatch.style.background = item.color;
			li.append(swatch, nameSpan("", item.key, name));
			key.append(li);
		}
		card.append(key, detail);
		detail.replaceChildren(dayDetail(report, state.day, state.metric, name));
		kids.push(section("By day", card));

		const colors = legend(models).colorOf;
		const modelCost = columnMoney(models.map((m) => m.cost));
		// The share and the bar follow the measure picked: dollars on Price, tokens on Tokens (the chart's too).
		const byTokens = state.metric === "tokens";
		const amount = (m) => (byTokens ? used(m) : m.cost);
		const whole = byTokens ? tokensUsed : total.cost;
		const top = Math.max(...models.map(amount), 0.0000001);
		const table = html("ul", "settings-card page-list usage-models");
		for (const m of models) {
			const li = html("li", "usage-model");
			const head = html("div", "usage-model-head");
			const swatch = html("span", "usage-swatch");
			swatch.style.background = colors.get(m.model) ?? OTHER_COLOR;
			const onMac = m.cost === 0 && m.listCost > 0;
			head.append(
				swatch,
				nameSpan("usage-name", m.model, name),
				html("span", "usage-num", onMac && !byTokens ? `Mac login · ≈ ${money(m.listCost)} at API prices` : `${byTokens ? `${tokens(used(m))} tokens` : modelCost(m.cost)} · ${whole > 0 ? Math.round((amount(m) / whole) * 100) : 0}%`),
			);
			const bar = html("div", "usage-share");
			const fill = html("span");
			fill.style.width = `${Math.max(1, (amount(m) / top) * 100)}%`;
			fill.style.background = colors.get(m.model) ?? OTHER_COLOR;
			bar.append(fill);
			const price = onMac
				? `≈ ${small(m.listCost / m.calls)} a call at API prices`
				: `${m.calls > 0 ? small(m.cost / m.calls) : "$0"} a call · ${small(perMillion(m))} per million tokens`;
			const facts = html("p", "sheet-note", `${m.calls} ${m.calls === 1 ? "call" : "calls"} · ${tokens(m.input + m.cacheRead + m.cacheWrite)} in · ${tokens(m.output)} out · ${price}`);
			// The model's id first in its facts, where its name is another: what the logs and the provider's bill call it.
			if (name(m.model) !== m.model) facts.prepend(html("span", "usage-model-id", m.model), " · ");
			li.append(head, bar, facts);
			table.append(li);
		}
		kids.push(section("By model", table));

		if (report.sources.length > 1) {
			const sources = html("ul", "settings-card page-list usage-models");
			const sourceCost = columnMoney(report.sources.map((s) => s.cost));
			// A source's tokens, on Tokens, where the report has them (older ledgers count calls and cost only).
			const sourceAmount = (s) => (byTokens && s.input !== undefined ? `${tokens(used(s))} tokens` : sourceCost(s.cost));
			for (const s of report.sources) {
				const li = html("li", "usage-model");
				const head = html("div", "usage-model-head");
				head.append(html("span", "usage-name", SOURCE_NAMES[s.source] ?? s.source), html("span", "usage-num", `${sourceAmount(s)} · ${s.calls} ${s.calls === 1 ? "call" : "calls"}`));
				li.append(head);
				sources.append(li);
			}
			kids.push(section("By source", sources));
		}
	}
	if (report.since !== null) {
		const when = new Date(report.since);
		kids.push(html("p", "sheet-note usage-footnote", `Counting from ${when.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}, the oldest answer on record (answers are kept about 13 months, longer than any view here reaches): this chat's earlier answers were read back from its history. Jobs, helpers and memory summaries are counted only from the day this view arrived, and tool costs (web searches, photo descriptions, voice notes, generated images) aren't counted.`));
	}
	root.replaceChildren(...kids);
}
