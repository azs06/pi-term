import { modelLabel, money, tokens } from "./state.js";

/**
 * The Usage view: what the models cost, drawn from GET /usage (src/usage/ledger.ts). Plain SVG and DOM, no chart
 * library: the figures, one bar per day in ink (the day picked in full ink, ringed), then a table per model and per
 * source. The page's palette only: no series colours; what each model spent is in its table.
 */

const OTHER = "other";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const SVG = "http://www.w3.org/2000/svg";

/** "2026-10-17" as "Oct 17". */
export function dayLabel(day) {
	const [, month, date] = day.split("-");
	return `${MONTHS[Number(month) - 1] ?? month} ${Number(date)}`;
}

/** "2026-11-12" as "Thursday, Nov 12": the weekday of the calendar date itself, whatever the zone. */
export function longDay(day) {
	const [year, month, date] = day.split("-").map(Number);
	return `${WEEKDAYS[new Date(Date.UTC(year, month - 1, date)).getUTCDay()]}, ${dayLabel(day)}`;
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

/**
 * A dollar gridline's label, with as many places as the step between gridlines needs, so no two lines read the same
 * ($0.002, $0.004 … under a top of $0.01, where usd() would print three of them as "$0.01"). Never fewer than cents.
 */
export function axisUsd(value, step) {
	if (!value) return "$0";
	const places = Math.max(2, Math.min(6, Math.ceil(-Math.log10(step) - 1e-9)));
	return `$${value.toFixed(places)}`;
}

/** Each day's total of the `metric` ("cost" or "tokens"), every model's together, in the report's order. */
export function dayTotals(report, metric) {
	return report.daily.map((day) => ({ day: day.day, total: Object.values(day.byModel).reduce((sum, figures) => sum + figures[metric], 0) }));
}

/** The day the `metric` was highest, with its total; none when nothing was spent (ties go to the earlier day). */
export function busiestDay(report, metric) {
	let best;
	for (const day of dayTotals(report, metric)) if (day.total > 0 && (!best || day.total > best.total)) best = day;
	return best;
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

const rawName = (id) => (id === OTHER ? "other models" : id);

const format = (metric) => (metric === "cost" ? usd : tokens);

/**
 * Dollars on the Usage page, one rule for every figure on it: to the cent ("$4.35", "$0.14", "$0.01"), with more places
 * only where the cents would say "$0.00" ("$0.004", small()'s "under $0.0001"). Nothing spent is "$0".
 */
export function usd(dollars) {
	if (!dollars) return "$0";
	return dollars < 0.005 ? small(dollars) : `$${dollars.toFixed(2)}`;
}

/** A price that may be a tiny fraction of a cent: money() would round it to "$0." (its trailing zeros trimmed). */
export function small(dollars) {
	return dollars > 0 && dollars < 0.00005 ? "under $0.0001" : money(dollars);
}

/** Every token a model or source used, cached ones included. */
const used = (m) => m.input + m.output + m.cacheRead + m.cacheWrite;

/** The effective price of a million tokens of everything the model used, cached ones included. */
export function perMillion(m) {
	return used(m) > 0 ? (m.cost / used(m)) * 1_000_000 : 0;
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

/** A figure inside a sentence: the sentence's own face with even-width digits, in the text's ink (a line made only of
    figures is the mono, mono() above). */
const figureInWords = (text) => html("span", "usage-value", text);

/**
 * The bars, a day each, in ink; the day picked in full ink, ringed. `onPick(day)` is called when a day is clicked or
 * entered. `width` is the room it is drawn in, so its labels keep their size.
 */
export function drawChart(report, metric, picked, onPick, width = 640) {
	const data = dayTotals(report, metric);
	const height = 228;
	const top = 12;
	const bottom = 26;
	const plotH = height - top - bottom;
	const max = niceMax(Math.max(0, ...data.map((d) => d.total)));
	const ticks = axisTicks(max);
	const label = metric === "cost" ? (value) => axisUsd(value, ticks[1]) : format(metric);
	// Room for the longest figure on the left (about 7px a character in the axis's mono).
	const left = Math.ceil(Math.max(...ticks.map((value) => label(value).length)) * 7) + 12;
	const plotW = width - left - 8;
	const y = (value) => top + plotH - (value / max) * plotH;
	const chart = svg("svg", { viewBox: `0 0 ${width} ${height}`, class: "usage-chart", role: "img", "aria-label": `${metric === "cost" ? "Spend" : "Tokens"} per day` });
	for (const value of ticks) {
		chart.append(svg("line", { x1: left, x2: width - 8, y1: y(value), y2: y(value), class: value === 0 ? "usage-base" : "usage-grid" }));
		chart.append(svg("text", { x: left - 8, y: y(value) + 4, class: "usage-axis", "text-anchor": "end" }, label(value)));
	}
	const slot = plotW / data.length;
	const barW = Math.max(3, Math.min(32, slot * 0.68));
	// As many day labels as fit, about one per 80px, never fewer than two.
	const every = Math.ceil(data.length / Math.max(2, Math.floor(plotW / 80)));
	data.forEach((day, index) => {
		const x = left + slot * index + (slot - barW) / 2;
		const on = day.day === picked;
		const column = svg("g", { class: on ? "usage-day picked" : "usage-day", tabindex: 0, role: "button", "aria-pressed": String(on), "aria-label": `${dayLabel(day.day)}: ${format(metric)(day.total)}` });
		column.append(svg("rect", { x: left + slot * index, y: top, width: slot, height: plotH, class: "usage-hit" }));
		if (day.total > 0) {
			const bar = svg("rect", { x, y: y(day.total), width: barW, height: Math.max(2, y(0) - y(day.total)), rx: Math.min(4, barW / 3), class: "usage-bar" });
			bar.append(svg("title", {}, `${dayLabel(day.day)} · ${format(metric)(day.total)}`));
			column.append(bar);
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
		if ((index % every === 0 && data.length - 1 - index >= every / 2) || last || on) {
			const label = svg("text", { x: last ? x + barW : x + barW / 2, y: height - 8, class: on ? "usage-axis picked" : "usage-axis", "text-anchor": last ? "end" : "middle" }, dayLabel(day.day));
			chart.append(label);
		}
	});
	return chart;
}

export function dayDetail(report, day, metric, name = rawName) {
	const found = report.daily.find((d) => d.day === day);
	const box = html("figcaption", "usage-detail");
	if (found === undefined || found.calls === 0) {
		box.append(html("p", "usage-detail-head", found === undefined ? "Pick a day for its breakdown." : `${longDay(day)}: nothing was spent.`));
		return box;
	}
	const head = html("p", "usage-detail-head");
	head.append(`${longDay(day)}: `, figureInWords(usd(found.cost)), " across ", figureInWords(String(found.calls)), ` ${found.calls === 1 ? "call" : "calls"}, `, figureInWords(tokens(used(found))), " tokens.");
	box.append(head);
	const byModel = Object.entries(found.byModel).sort((a, b) => b[1].cost - a[1].cost);
	if (byModel.length > 1 || metric === "tokens") {
		const list = html("ul", "usage-detail-list");
				for (const [model, figures] of byModel) {
			const li = html("li");
			li.append(nameSpan("usage-name", model, name), html("span", "usage-num mono", metric === "cost" ? usd(figures.cost) : `${tokens(figures.tokens)} tokens`));
			list.append(li);
		}
		box.append(list);
	}
	return box;
}

function nameSpan(className, id, name) {
	const span = html("span", className, name(id));
	if (id !== OTHER && name(id) !== id) span.title = id;
	return span;
}

const SOURCE_NAMES = { chat: "Your chat", thread: "Other chats", side: "Jobs and helpers", memory: "Memory summaries" };

function section(title, ...children) {
	const box = html("section", "usage-section");
	box.append(html("h2", "page-sec-head", title), ...children);
	return box;
}

/**
 * A table: its heads (`n` for a figure's column, right-aligned; `aside` for one worked out from the others, which a
 * phone leaves out so the table fits its width), then rows of cells (a string, or a node).
 */
function table(label, heads, rows) {
	const wrap = html("div", "usage-table");
	wrap.setAttribute("role", "region");
	wrap.setAttribute("aria-label", label);
	wrap.tabIndex = 0;
	const t = html("table", "page-table");
	const head = html("tr");
	for (const [text, figure, aside] of heads) {
		const th = html("th", [figure && "n", aside && "aside"].filter(Boolean).join(" "), text);
		th.scope = "col";
		head.append(th);
	}
	const thead = html("thead");
	thead.append(head);
	const tbody = html("tbody");
	for (const row of rows) {
		const tr = html("tr");
		row.forEach((cell, i) => {
			const td = html("td", [heads[i][1] && "n mono", heads[i][2] && "aside"].filter(Boolean).join(" "));
			td.append(cell);
			tr.append(td);
		});
		tbody.append(tr);
	}
	t.append(thead, tbody);
	wrap.append(t);
	return wrap;
}

function figure(label, value, big = false) {
	const box = html("div", big ? "usage-figure big" : "usage-figure");
	box.append(html("span", "usage-figure-label", label));
	const shown = html("span", "usage-figure-value");
	shown.append(value);
	box.append(shown);
	return box;
}

function emptyCard(days, illustration) {
	const box = html("div", "empty-panel");
	if (illustration) box.append(illustration);
	box.append(
		html("h2", "empty-panel-title", `No usage in the last ${days} days`),
		html("p", "empty-panel-copy", "Spend, token counts, and daily model activity will appear here once you start chatting."),
	);
	return box;
}

/** A share as a percentage: whole, but to one place under 10%, where a point is a big difference. */
const percent = (part, whole) => `${((part / whole) * 100).toFixed(part / whole < 0.1 ? 1 : 0)}%`;

/** The agent's tool calls and how the failed ones failed most (src/usage/tools.ts): what to fix, not what was said. */
function toolSection(tools) {
	const line = html("p", "usage-detail-head");
	line.append(figureInWords(tools.calls.toLocaleString("en-US")), ` ${tools.calls === 1 ? "call" : "calls"}, `);
	if (tools.failed === 0) line.append("none failed.");
	else line.append(figureInWords(tools.failed.toLocaleString("en-US")), " failed (", figureInWords(percent(tools.failed, tools.calls)), ").");
	if (tools.kinds.length === 0) return section("Tool calls", line);
	const rows = tools.kinds.map((k) => [k.label, html("span", "mono", k.tool), String(k.count), new Date(k.lastAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })]);
	return section("Tool calls", line, table("Commonest tool failures", [["Failure"], ["Tool"], ["Times", true], ["Last", true, true]], rows));
}

/**
 * The whole view: the KPI stat cards, chart and models in `lead`; By source / By machine breakdowns in `rail` (only
 * when present so single-source and empty views span full width). `state` is { days, metric, day }.
 * @param {(runnerId: string) => string} [machineName]
 * @param {HTMLElement} [illustration]
 */
export function renderUsage(lead, rail, report, state, name = rawName, machineName, illustration) {
	const { total, models } = report;
	const kids = [];
	const byTokens = state.metric === "tokens";
	const tokensUsed = used(total);
	const per = format(state.metric);
	const amount = (m) => (byTokens ? used(m) : m.cost);

	const figures = html("div", "usage-figures");
	figures.append(figure(byTokens ? `Tokens (${state.days}d)` : `Spend (${state.days}d)`, byTokens ? tokens(tokensUsed) : usd(total.cost), true));
	// Over the days the ledger covers, not the whole period: a 90-day view of a 10-day-old ledger isn't 1/9th as dear.
	const counted = Math.max(1, report.countedDays ?? report.days.length);
	figures.append(figure("Daily average", byTokens ? tokens(Math.round(tokensUsed / counted)) : usd(total.cost / counted)));
	const busiest = busiestDay(report, state.metric);
	if (busiest) {
		// A day and an amount, both values: one face for the whole line, the mono, as the other figures.
		const box = figure("Busiest day", `${dayLabel(busiest.day)}, ${per(busiest.total)}`);
		box.title = longDay(busiest.day);
		figures.append(box);
	}
	figures.append(figure("Calls", String(total.calls)));
	kids.push(figures);

	if (total.calls === 0) {
		kids.push(emptyCard(state.days, illustration));
	}
	if (total.listCost > 0) {
		const note = html("p", "usage-note");
		const logins = machineName ? "your machines' own logins" : "your Mac's own login";
		note.append(`Answers via ${logins} aren't billed per call (`, figureInWords("$0"), " here · ≈ ", figureInWords(usd(total.listCost)), " at API rates).");
		kids.push(note);
	}

	// The rail first: on a wide page it takes its column beside the lead (style.css) only when there are breakdowns to
	// show, so the lead's width (which the chart is drawn at) is already settled.
	const side = [];
	if (total.calls > 0 && report.sources.length > 1) {
		// Tokens only where every source has them (older ledgers count calls and cost only): one column, one measure.
		const sourceTokens = byTokens && report.sources.every((s) => s.input !== undefined);
		const rows = report.sources.map((s) => [SOURCE_NAMES[s.source] ?? s.source, String(s.calls), sourceTokens ? tokens(used(s)) : "", "", sourceTokens ? "" : usd(s.cost), ""]);
		side.push(section("By source", table("By source", [["Source"], ["Calls", true], [sourceTokens ? "Tokens" : "", true], ["", true, true], [sourceTokens ? "" : "Spent", true], ["", true, true]], rows)));
	}
	// Which of the user's machines relayed the subscription models' answers: billed nothing, so their value at API prices.
	const machines = report.machines ?? [];
	if (machineName && total.calls > 0 && machines.length > 0) {
		const rows = machines.map((m) => [machineName(m.machine), String(m.calls), tokens(used(m)), "", m.listCost > 0 ? `≈ ${usd(m.listCost)}` : usd(m.cost), ""]);
		side.push(section("By machine", table("By machine", [["Machine"], ["Calls", true], ["Tokens", true], ["", true, true], ["≈ At API prices", true], ["", true, true]], rows)));
	}
	rail.replaceChildren(...side);
	rail.hidden = side.length === 0;

	if (total.calls > 0) {
		const chart = html("figure", "usage-figure-chart");
		const range = report.days.length > 1 ? `${dayLabel(report.days[0])} – ${dayLabel(report.days[report.days.length - 1])}` : report.days.length === 1 ? dayLabel(report.days[0]) : "";
		// The lead's width (640 while the page is hidden), so the axis keeps its size.
		const width = lead.clientWidth > 0 ? Math.max(280, lead.clientWidth) : 640;
		const draw = () => {
			const header = html("div", "usage-chart-head");
			header.append(html("h2", "page-sec-head", byTokens ? "Daily tokens" : "Daily spend"));
			if (range) header.append(html("span", "usage-chart-range", range));
			chart.replaceChildren(header, drawChart(report, state.metric, state.day, pick, width), dayDetail(report, state.day, state.metric, name));
		};
		// A day picked is drawn again in place; a day picked from the keyboard keeps the focus.
		const pick = (day) => {
			const held = chart.contains(document.activeElement);
			state.day = day;
			draw();
			if (held) chart.querySelector(".usage-day.picked")?.focus();
		};
		draw();
		kids.push(chart);

		const perCall = (m) => (m.calls > 0 ? m.cost / m.calls : 0);
		const rows = models.map((m) => {
			const who = html("span", "usage-model");
			who.append(nameSpan("usage-name", m.model, name));
			// The model's id under its name, where its name is another: what the logs and the provider's bill call it.
			if (name(m.model) !== m.model) who.append(html("span", "usage-model-id mono", m.model));
			const onMac = m.cost === 0 && m.listCost > 0;
			const spent = onMac ? `≈ ${usd(m.listCost)}` : usd(m.cost);
			const call = onMac ? `≈ ${usd(m.listCost / m.calls)}` : usd(perCall(m));
			const share = (byTokens ? tokensUsed : total.cost) > 0 ? `${Math.round((amount(m) / (byTokens ? tokensUsed : total.cost)) * 100)}%` : "0%";
			return [who, String(m.calls), tokens(used(m)), call, spent, share];
		});
		// What a call costs and each model's share are worked out from the other columns: a phone leaves them out.
		const heads = [["Model"], ["Calls", true], ["Tokens", true], ["A call", true, true], [models.some((m) => m.cost === 0 && m.listCost > 0) ? "Spent (≈ at API prices)" : "Spent", true], [byTokens ? "Of tokens" : "Of spend", true, true]];
		kids.push(section("Models", table("Models", heads, rows)));
	}
	if (report.tools?.calls > 0) kids.push(toolSection(report.tools));
	if (report.since !== null) {
		const when = new Date(report.since);
		const sinceLabel = when.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
		kids.push(html("p", "usage-footnote", `Tracking since ${sinceLabel} · Excludes external tool fees`));
	}
	lead.replaceChildren(...kids);
}
