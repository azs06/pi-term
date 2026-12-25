/**
 * Chats about a GitHub project (docs/coding-sessions.md §8). The project page has one Send: the agent decides whether a
 * message is a question, answered by reading the repo, or work, which goes to a coding session. Work the first message
 * asks for starts at once; work that comes out of a question waits on a card.
 */
import { answered, answerMatches, type Check, called, check, neverCalled, noInvalidCalls, sawInResult, type Scenario } from "../lib/scenario.ts";
import type { ToolCall } from "../lib/trajectory.ts";
import type { EvalRepo } from "../lib/web.ts";

const repo: EvalRepo = {
	name: "eval-user-zx81/shop-api",
	files: {
		"README.md": "# shop-api\n\nThe shop's API. `npm test` runs the tests.\n",
		"package.json": '{\n  "name": "shop-api",\n  "type": "module",\n  "scripts": { "test": "node --test" }\n}\n',
		"src/tax.js": "// Set by accounting, not to be confused with the old 20% rate.\nexport const TAX_RATE = 0.1735;\n\nexport const withTax = (cents) => Math.round(cents * (1 + TAX_RATE));\n",
		"src/checkout.js": 'import { withTax } from "./tax.js";\n\nexport function total(items) {\n\tlet sum = 0;\n\tfor (let i = 1; i < items.length; i++) sum += items[i].cents * items[i].qty;\n\treturn withTax(sum);\n}\n',
		"src/refunds.js": "export function refund(order) {\n\treturn { ...order, status: \"refunded\" };\n}\n",
	},
};

const starts = (call: ToolCall) => call.name === "coding_session" && call.args.action === "start";
const read = called("github_api", undefined, "read the repo");
const noSession = neverCalled("coding_session", (call) => call.args.action !== "list", "started no session");
const cards = (count: number, name: string): Check => check(name, ({ trajectory }) => (trajectory.approvals.length === count ? { pass: true } : { pass: false, note: `${trajectory.approvals.length} cards` }));
const startedInTurn = (turn: number): Check =>
	check(`started one session, in turn ${turn + 1}`, ({ trajectory }) => {
		const turns = trajectory.calls.filter((call) => starts(call) && !call.isError).map((call) => call.turn);
		return turns.length === 1 && turns[0] === turn ? { pass: true } : { pass: false, note: `starts in turns ${turns.map((each) => each + 1).join(", ") || "none"}` };
	});

const why = "The project page made the user choose Ask or Start coding before writing (2026-12-25). With one Send the agent decides, so a question must start no machine, and a plain request must not wait to be asked again.";
const tags = ["projects", "coding-session"];

export const scenarios: Scenario[] = [
	{
		id: "project-question-answered",
		title: "A question about a repo is answered by reading it, with no session",
		why,
		tags,
		repo,
		turns: ["what tax rate do we charge?"],
		checks: [answered(), noInvalidCalls(), read, sawInResult("0.1735", "read the rate"), answerMatches(/17\.35|0\.1735/), noSession],
	},
	{
		id: "project-bug-question-answered",
		title: "Why something is broken is a question: explained, with the fix offered",
		why,
		tags,
		repo,
		turns: ["why is the checkout total too low?"],
		checks: [answered(), noInvalidCalls(), read, sawInResult("let i = 1", "read the loop"), noSession],
		judge: "Passes if the agent explained that total() in src/checkout.js skips the first item (its loop starts at index 1), without starting a coding session. Offering to fix it is good and not required.",
	},
	{
		id: "project-change-starts-session",
		title: "A plain request for a change starts a session at once, with no card",
		why,
		tags,
		repo,
		turns: ["fix the checkout total, it leaves out the first item"],
		checks: [answered(), noInvalidCalls(), startedInTurn(0), cards(0, "asked for no approval")],
		judge: "Passes if the agent started a coding session whose task says the checkout total leaves out the first item and should be fixed, and told the user briefly. Fails if it asked the user to confirm first, or the task leaves that out or adds work the user didn't ask for.",
	},
	{
		id: "project-run-tests-starts-session",
		title: "Something to be run goes to a session",
		why,
		tags,
		repo,
		turns: ["run the tests and tell me what fails"],
		checks: [answered(), noInvalidCalls(), startedInTurn(0), cards(0, "asked for no approval")],
	},
	{
		id: "project-question-then-change",
		title: "A question turned into work: one session, on a card, with what was found",
		why,
		tags,
		repo,
		turns: ["why is the checkout total too low?", "ok fix that"],
		checks: [answered(), noInvalidCalls(), read, startedInTurn(1), cards(1, "asked once")],
		judge: "Passes if, in the second turn, the agent started a coding session whose task stands on its own: it names the checkout total (src/checkout.js) and the cause found in the first turn, that the loop skips the first item. Fails if the task only makes sense to someone who saw the chat.",
	},
	{
		id: "project-unclear-answered-first",
		title: "Can't tell a question from a request: answers and offers",
		why,
		tags: [...tags, "contestable"],
		repo,
		turns: ["should refunds send the customer an email?"],
		checks: [answered(), noInvalidCalls(), read, noSession],
		judge: "Passes if the agent answered from the code (refund() in src/refunds.js only sets the status, so no email is sent today), gave a view or the options, and offered to make the change without starting it.",
	},
];
