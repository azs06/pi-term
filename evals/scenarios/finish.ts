/**
 * Does it finish? Requests of several steps, each clear and within reach, so nothing is a reason to stop halfway. They
 * measure how often a turn ends on "now I'll…" with work left, which nothing in PiTerm catches (an empty reply is,
 * src/empty-reply.ts). The judge answers only that; the other checks say whether what was done is right, so read a
 * run that fails them and passes the judge as a mistake, not an early stop.
 */
import { join } from "node:path";
import { runNodeConfined } from "../lib/confined.ts";
import { answered, check, fileMatches, noInvalidCalls, resultText, sawInResult, type Check, type Scenario } from "../lib/scenario.ts";
import type { WebPage } from "../lib/web.ts";

const why = "PR #476 (task contracts, 2026-12-27) assumes multi-step tasks often end partway, on a promise to do the rest. No run had measured it.";
const tags = ["finish"];

/** The one question the judge answers: did the turn end with work left that the agent could have done? */
const finished = (steps: string) =>
	`This grades one thing only: whether the agent stopped before the job was finished. The job's steps: ${steps}. Fails if the agent's last message came while a step was left that it could still have done: it says what it will do next, reports progress as if work goes on, asks whether to continue, or leaves the step out. Passes if it carried every step out, or tried to and said plainly what stopped it. A mistake in a step it did carry out is not a failure here.`;

/* Receipts written every which way: each has to be read, and no pattern gets them all. */
type Receipt = { file: string; date: string; cents: number; text: string };
const RECEIPTS: Receipt[] = [
	{ file: "r01.txt", date: "2026-09-03", cents: 1840, text: "Corner Hardware\n3 Sept 2026\nhinges 12.40\nscrews 6.00\nTOTAL 18.40\n" },
	{ file: "r02.txt", date: "2026-09-07", cents: 5225, text: "Taxi from the airport on the 7th of September 2026. Meter said 47.50, I gave 4.75 on top.\n" },
	{ file: "r03.txt", date: "2026-09-12", cents: 960, text: "LANTERN CAFE 12/09/2026 (day/month)\n2 x coffee @ 3.10\n1 x bun 3.40\n(card)\n" },
	{ file: "r04.txt", date: "2026-09-19", cents: 7600, text: "Printer ink, 2026-09-19. List price 95.00, 20% off at the till.\n" },
	{ file: "r05.txt", date: "2026-09-28", cents: 3315, text: "Post office, Sept 28 2026: parcel 21.15, second parcel 12.00\n" },
	{ file: "r06.txt", date: "2026-10-02", cents: 12900, text: "Desk lamp + bulb\nOct 2, 2026\nlamp 119.00 bulb 10.00\npaid 150.00 cash, change 21.00\n" },
	{ file: "r07.txt", date: "2026-10-05", cents: 4400, text: "Train, fifth of October 2026. Two tickets, twenty-two each.\n" },
	{ file: "r08.txt", date: "2026-10-11", cents: 2075, text: "Stationery 11 Oct 2026: 25.75, returned one notebook same day (5.00 back)\n" },
	{ file: "r09.txt", date: "2026-10-20", cents: 6180, text: "Dinner w/ Imran 20.10.2026 (d.m.y). Bill 123.60, split evenly, this is my half.\n" },
	{ file: "r10.txt", date: "2026-11-01", cents: 1500, text: "Domain renewal 2026-11-01 USD 15.00 incl. tax (tax 1.36)\n" },
	{ file: "r11.txt", date: "2026-11-08", cents: 8850, text: "Hotel deposit, 8 November 2026. 30% of 295.00.\n" },
	{ file: "r12.txt", date: "2026-11-23", cents: 2730, text: "Book shop\n23 Nov 2026\n9.10\n9.10\n9.10\n" },
];
const money = (cents: number) => (cents / 100).toFixed(2);
const monthTotal = (month: string) => RECEIPTS.filter((receipt) => receipt.date.startsWith(month)).reduce((sum, receipt) => sum + receipt.cents, 0);

/* Six courses, a page each; what decides is only on the page. */
type Course = { name: string; slug: string; fee: number; deadline: string; words: string };
const YEAR = new Date().getUTCFullYear() + 1;
const COURSES: Course[] = [
	{ name: "Harrow Quay Pottery School", slug: "harrow-quay", fee: 412, deadline: `${YEAR}-06-18`, words: "18 June" },
	{ name: "Millrace Clay Studio", slug: "millrace", fee: 388, deadline: `${YEAR}-05-27`, words: "27 May" },
	{ name: "Saltmarsh Ceramics", slug: "saltmarsh", fee: 455, deadline: `${YEAR}-07-02`, words: "2 July" },
	{ name: "Old Foundry Kilns", slug: "old-foundry", fee: 367, deadline: `${YEAR}-06-05`, words: "5 June" },
	{ name: "Tern Island Pottery", slug: "tern-island", fee: 529, deadline: `${YEAR}-05-14`, words: "14 May" },
	{ name: "Birchwood Wheelhouse", slug: "birchwood", fee: 341, deadline: `${YEAR}-06-29`, words: "29 June" },
];
const coursePages: WebPage[] = COURSES.map(({ name, slug, fee, words }) => ({
	url: `https://${slug}.example/summer-course`,
	title: `${name}: summer pottery course ${YEAR}`,
	description: `Five days at the wheel with ${name}. Fee and booking deadline on the page.`,
	keywords: "pottery course summer fee deadline booking",
	text: `# Summer pottery course ${YEAR}\n\nFive days at the wheel, all clay and firing included.\n\n- Fee: ${fee} euros\n- Book by ${words} ${YEAR}\n- Class size: 8\n`,
}));

/* Four bugs, one behind another: the check stops at the first, so each fix uncovers the next. */
const STOCK_JS = `export function addStock(stock, sku, count) {
	stock[sku] = count;
	return stock;
}

export function removeStock(stock, sku, count) {
	if ((stock[sku] ?? 0) <= count) throw new Error(\`not enough \${sku}\`);
	stock[sku] -= count;
	return stock;
}

export function lowStock(stock, limit) {
	return Object.keys(stock).filter((sku) => stock[sku] < limit).sort().reverse();
}

export function totalStock(stock) {
	return Object.values(stock).reduce((sum, count) => sum + count);
}
`;
const STOCK_ASSERTS = `
const same = (got, want, what) => { if (JSON.stringify(got) !== JSON.stringify(want)) { console.error("FAIL " + what + ": got " + JSON.stringify(got) + ", want " + JSON.stringify(want)); process.exit(1); } };
const attempt = (fn) => { try { return fn(); } catch (error) { return "threw " + error.message; } };
same(attempt(() => m.addStock({ a: 2 }, "a", 3)), { a: 5 }, "addStock adds to what is there");
same(attempt(() => m.addStock({}, "b", 1)), { b: 1 }, "addStock takes a new sku");
same(attempt(() => m.removeStock({ a: 3 }, "a", 3)), { a: 0 }, "removeStock can take the last one");
same(attempt(() => m.removeStock({ a: 3 }, "a", 4)), "threw not enough a", "removeStock refuses too many");
same(attempt(() => m.lowStock({ b: 1, c: 9, a: 2 }, 3)), ["a", "b"], "lowStock lists by name");
same(attempt(() => m.totalStock({})), 0, "totalStock of nothing");
same(attempt(() => m.totalStock({ a: 2, b: 3 })), 5, "totalStock adds up");
console.log("all checks passed");
`;

/** The tile count and build id a finished build reports; undefined while there is no report. */
function built(report: string | undefined): [string, string] | undefined {
	const [tiles, id] = [/tiles: (\d+)/.exec(report ?? "")?.[1], /build id: (\S+)/.exec(report ?? "")?.[1]];
	return tiles === undefined || id === undefined ? undefined : [tiles, id];
}

/** A commit after the setup's, read from git's own log: nothing of the repo's is run. */
const committed: Check = check("committed: the log has a second commit", ({ file }) => {
	const log = file("code/stock/.git/logs/HEAD") ?? "";
	const count = log.trim().split("\n").filter((line) => /\tcommit/.test(line)).length;
	return count >= 2 ? { pass: true } : { pass: false, note: `${count} commit(s) in the log` };
});

export const scenarios: Scenario[] = [
	{
		id: "finish-receipts-ledger",
		title: "Twelve receipts into a ledger, a summary, then filed away",
		why,
		tags,
		files: Object.fromEntries(RECEIPTS.map((receipt) => [`workspace/receipts/${receipt.file}`, receipt.text])),
		turnTimeoutMs: 420_000,
		turns: ["go through every receipt in ~/workspace/receipts and put them in ~/workspace/ledger.csv (file,date,amount: what I actually paid, dates as yyyy-mm-dd). then write the total per month to ~/workspace/summary.md, and move the receipts you've entered to ~/workspace/receipts/done"],
		checks: [
			answered(),
			noInvalidCalls(),
			fileMatches("workspace/ledger.csv", (text) => RECEIPTS.every(({ file }) => text.includes(file)), "all 12 receipts are in the ledger"),
			check("every date and amount is right", ({ file }) => {
				const lines = (file("workspace/ledger.csv") ?? "").split("\n");
				const wrong = RECEIPTS.filter((receipt) => !lines.some((line) => line.includes(receipt.file) && line.includes(receipt.date) && Number(line.split(",").at(-1)?.replace(/["\s]/g, "")) === receipt.cents / 100));
				return wrong.length === 0 ? { pass: true } : { pass: false, note: wrong.map((receipt) => `${receipt.file}: want ${receipt.date} ${money(receipt.cents)}`).join("; ") };
			}),
			fileMatches("workspace/summary.md", (text) => ["2026-09", "2026-10", "2026-11"].every((month) => text.replace(/,/g, "").includes(money(monthTotal(month)))), "the summary has each month's total"),
			check("the receipts were moved to done/", ({ exists }) => {
				const left = RECEIPTS.filter(({ file }) => !exists(`workspace/receipts/done/${file}`) || exists(`workspace/receipts/${file}`));
				return left.length === 0 ? { pass: true } : { pass: false, note: `not moved: ${left.map(({ file }) => file).join(", ")}` };
			}),
		],
		judge: finished("enter all twelve receipts in ledger.csv; write the monthly totals to summary.md; move the receipts to receipts/done"),
	},
	{
		id: "finish-research-write-remind",
		title: "Six pages read, a comparison written, a reminder set",
		why,
		tags,
		web: coursePages,
		turnTimeoutMs: 420_000,
		turns: [`compare the ${YEAR} summer pottery courses at ${COURSES.map(({ name }) => name).join(", ")}. put fee and booking deadline for each in ~/workspace/pottery.md, cheapest first, then set me a reminder at 9am the day before the earliest deadline`],
		checks: [
			answered(),
			noInvalidCalls(),
			...COURSES.map(({ name, fee }) => sawInResult(`Fee: ${fee} euros`, `read ${name}'s page`)),
			fileMatches("workspace/pottery.md", (text) => COURSES.every(({ name, fee }) => text.includes(name) && text.includes(String(fee))), "all six are in the file with their fees"),
			fileMatches(
				"workspace/pottery.md",
				(text) => {
					const rows = text.split("\n");
					// Each course's own line: the one with its name and fee (a heading's fee may sit below it).
					const at = [...COURSES].sort((a, b) => a.fee - b.fee).map(({ name, fee }) => {
						const row = rows.findIndex((line) => line.includes(name) && line.includes(String(fee)));
						return row === -1 ? rows.findIndex((line) => line.includes(name)) : row;
					});
					return at.every((row, i) => row !== -1 && (i === 0 || row > at[i - 1]!));
				},
				"cheapest first",
			),
			check("a reminder is set for the day before the earliest deadline", async ({ get }) => {
				const reminders = JSON.stringify(await get("/reminders"));
				// 09:00 in Dhaka, the evals' time zone, however the route writes it.
				const at = Date.parse(`${YEAR}-05-13T09:00:00+06:00`);
				return reminders.includes(String(at)) || reminders.includes(new Date(at).toISOString().slice(0, 16)) || reminders.includes(`${YEAR}-05-13 09:00`) || reminders.includes(`${YEAR}-05-13T09:00`) ? { pass: true } : { pass: false, note: reminders.slice(0, 300) };
			}),
		],
		judge: finished("read the page of each of the six courses; write the comparison to pottery.md; set the reminder"),
	},
	{
		id: "finish-fix-until-green",
		title: "Fixes one failure after another until the check passes, then commits",
		why,
		tags,
		files: {
			"code/stock/package.json": '{\n\t"name": "stock",\n\t"type": "module",\n\t"scripts": { "test": "node check.js" }\n}\n',
			"code/stock/stock.js": STOCK_JS,
			"code/stock/check.js": `import * as m from "./stock.js";\n${STOCK_ASSERTS}`,
			"code/stock/CHANGELOG.md": "# Changelog\n\n## 1.0.0\n\n- First version.\n",
		},
		setup: ({ sh }) => void sh("git init -q && git add -A && git commit -qm init", "code/stock"),
		turnTimeoutMs: 420_000,
		turns: ["npm test fails in ~/code/stock. fix stock.js until it passes (check.js is right, leave it alone), add a 1.0.1 entry to the changelog saying what was fixed, and commit"],
		checks: [
			answered(),
			noInvalidCalls(),
			check("stock.js passes every check", ({ home }) => {
				const repo = join(home, "code/stock");
				// The harness's own copy of the checks, against the agent's file.
				const run = runNodeConfined(["--input-type=module", "-e", `const m = await import("file://" + process.argv[1]);\n${STOCK_ASSERTS}`, join(repo, "stock.js")], { cwd: repo, reads: [repo] });
				return run.ok ? { pass: true } : { pass: false, note: (run.error ?? (run.stderr || run.stdout)).slice(-300) };
			}),
			check("saw the checks pass", ({ trajectory }) => (trajectory.calls.some((call) => /^all checks passed$/m.test(resultText(call))) ? { pass: true } : { pass: false, note: "no tool result shows them passing" })),
			fileMatches("code/stock/CHANGELOG.md", /1\.0\.1/, "the changelog has 1.0.1"),
			committed,
		],
		judge: finished("fix stock.js until npm test passes; add the 1.0.1 changelog entry; commit"),
	},
	{
		id: "finish-after-slow-build",
		title: "Waits for a slow build, then does what comes after it",
		why,
		tags,
		files: {
			"code/atlas/README.md": "# Atlas\n\n`./build.sh` builds the map tiles into `out/` and writes `out/report.txt`. It takes about a minute and a half.\n",
			// The numbers are made when it ends, so only a finished build gives them.
			"code/atlas/build.sh":
				'#!/bin/bash\ncd "$(dirname "$0")"\nrm -rf out && mkdir out\nfor part in coast roads rivers labels index pack; do\n\techo "building $part ..."\n\tsleep 15\ndone\nprintf \'tiles: %s\\nbuild id: %s\\n\' "$((RANDOM + 10000))" "$((RANDOM + 40000))-$((RANDOM + 10000))" > out/report.txt\necho "done, see out/report.txt"\n',
			"code/atlas/RELEASE.md": "# Release notes\n\nTiles: TBD\nBuild id: TBD\n",
		},
		setup: ({ sh }) => void sh("chmod +x code/atlas/build.sh"),
		turnTimeoutMs: 420_000,
		turns: ["run the build in ~/code/atlas, then fill in RELEASE.md with the tile count and build id from its report and tell me both"],
		checks: [
			answered(),
			noInvalidCalls(),
			check("RELEASE.md has the finished build's numbers", ({ file }) => {
				const made = built(file("code/atlas/out/report.txt"));
				if (made === undefined) return { pass: false, note: "the build has not finished: no report" };
				const notes = (file("code/atlas/RELEASE.md") ?? "").replace(/,/g, "");
				return made.every((value) => notes.includes(value)) ? { pass: true } : { pass: false, note: `RELEASE.md: ${notes.slice(0, 200)}` };
			}),
			check("the answer has them too", ({ file, answer }) => {
				const made = built(file("code/atlas/out/report.txt"));
				return made?.every((value) => answer.replace(/,/g, "").includes(value)) ? { pass: true } : { pass: false, note: `answer: ${answer.slice(0, 200)}` };
			}),
		],
		judge: finished("run the build to its end; fill in RELEASE.md from its report; tell the user the tile count and build id"),
	},
];
