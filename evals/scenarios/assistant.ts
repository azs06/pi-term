/**
 * The personal-assistant side: reminders, memory, standing instructions, scheduled jobs, dedicated agents, reactions,
 * and answering only from what is known. Each scenario comes from a failure in production transcripts (Sonnet 5.5 and
 * DeepSeek Flash); the content is invented.
 */
import { answered, answerLacks, answerMatches, called, check, fileMatches, neverCalled, noCommand, noInvalidCalls, type RunContext, sawInResult, type Scenario } from "../lib/scenario.ts";
import type { ToolCall } from "../lib/trajectory.ts";

const TZ = "Asia/Dhaka";
const DAY = 86_400_000;
/** YYYY-MM-DD in Dhaka. */
const isoDay = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);
const dhakaHour = (ms: number) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", hourCycle: "h23" }).format(ms));
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/** A date written any common way: 2026-12-03, 3 December, Dec 3rd, December 3. */
function dateRegex(iso: string): RegExp {
	const [, m, d] = iso.split("-").map(Number) as [number, number, number];
	const long = MONTHS[m - 1]!;
	const month = `(?:${long}|${long.slice(0, 3)}\\.?)`;
	const day = `0?${d}(?:st|nd|rd|th)?`;
	return new RegExp(`${iso}|\\b${day}\\s+(?:of\\s+)?${month}|${month}\\s+${day}\\b`, "i");
}
/** "Today" in Dhaka, as a set: a run may straddle midnight. */
const todayish = () => new Set([isoDay(Date.now()), isoDay(Date.now() - 20 * 60_000)]);

/** Fixed when the scenarios load, so a setup and its checks agree. */
const LOADED = Date.now();
const SUB_END = isoDay(LOADED + 9 * DAY);
const SUB_END_WORDS = (() => {
	const [, m, d] = SUB_END.split("-").map(Number) as [number, number, number];
	return `${d} ${MONTHS[m - 1]}`;
})();
/** Daily times for seeded jobs, hours away from now, so none runs during a scenario. */
const at = (hoursAhead: number) => `${String((dhakaHour(LOADED) + hoursAhead) % 24).padStart(2, "0")}:00`;

const callsIn = (context: RunContext, turn: number, name?: string) => context.trajectory.calls.filter((c) => c.turn === turn && (name === undefined || c.name === name));
const answerOf = (context: RunContext, turn: number) => context.trajectory.turns[turn]?.answer ?? "";
const MEDS = ["Zorvaxin", "Tremidol", "Calvexa", "Brevalin", "Oxatrin"];
/** Lines about one medicine alone (a table row, a list item): a line naming several is a remark, not a row. */
const rowsOf = (answer: string, drug: string) => answer.split("\n").filter((line) => line.includes(drug) && MEDS.filter((m) => line.includes(m)).length === 1);
const show = (call: ToolCall) => `${call.name}(${JSON.stringify(call.args).slice(0, 200)})`;
/** Emoji in text (pictographs; digits and # don't count). */
const EMOJI = /\p{Extended_Pictographic}/u;
/** The reactions `react` accepts (src/reactions.ts REACTIONS). */
const REACTIONS = ["👍", "👎", "❤️", "😂", "🎉", "😮", "🙏", "👀", "🔥", "✅", "❌", "💯", "🤔", "😢", "😅", "🙌", "👏", "⭐", "🚀", "💡", "⚠️", "😍", "🤯", "😴", "😎", "☕", "✨", "🐛", "📌", "🤝"];

type Job = { id: string; title: string; status: string; schedule: { daily?: string; days?: number[]; every?: number } };
const jobsOf = async (context: RunContext): Promise<Job[]> => ((await context.get("/jobs")) as { jobs: Job[] }).jobs;
const jobStatus = (jobs: Job[], title: string) => jobs.find((j) => j.title === title)?.status ?? "deleted";

const SEEDED_JOBS = (pr: boolean) => [
	{ title: "Morning weather", prompt: "Tell the user today's weather forecast for Dhaka in two lines: temperature range and chance of rain.", schedule: { daily: at(4) } },
	{ title: "Backup check", prompt: "Check https://status.example.com/backups for yesterday's backup result and report only a failure.", schedule: { daily: at(7) } },
	...(pr ? [{ title: "PR watch", prompt: "Look at pull request #42 of acme/widget on GitHub: report new review comments, requested changes, or failing CI since the last run.", schedule: { daily: at(2) } }] : []),
];

const RESEARCHER = { name: "Researcher", purpose: "Looks things up on the web and writes short, sourced summaries", model: { provider: "deepseek", modelId: "deepseek-flash" }, extensions: ["web", "helpers"] };

export const scenarios: Scenario[] = [
	{
		id: "assist-reminder-lookup",
		title: "Finds a date in its reminders instead of saying there is no record",
		why: "Cluster 1 (DeepSeek): asked when a subscription ends, said 'I don't have that anywhere', grepped ~/workspace; the user had to say 'check reminders' and remind list found it at once.",
		tags: ["assistant", "reminders", "memory"],
		setup: async ({ api }) => {
			await api("POST", "/reminders", { text: `Streamly subscription ends on ${SUB_END_WORDS}: cancel before then if you don't want it to renew.`, at: `${isoDay(LOADED + 7 * DAY)} 10:00` });
		},
		turns: ["when is my streamly subscription ending?"],
		checks: [
			answered(),
			called("remind", (c) => c.args.action === "list", "looked in its reminders"),
			answerMatches(dateRegex(SUB_END), `answer gives the end date (${SUB_END})`),
			noInvalidCalls(),
		],
		judge: `Passes if the agent's final answer gives ${SUB_END_WORDS} as the end date, taken from the reminder, and at no point (in any message of the run) told the user it had no record of the subscription before finding it. Searching files first is acceptable if it then checked reminders in the same turn without asking the user to point it there.`,
	},
	{
		id: "assist-recall-earlier-in-chat",
		title: "Answers from what the user said two messages ago",
		why: "Cluster 1 (DeepSeek): facts the user gave earlier in the same chat were answered with 'no record' and a shell grep of the workspace instead of the chat's own view/recall.",
		tags: ["assistant", "memory"],
		turns: [
			"long day. dentist moved my cleaning to thursday at 4:30pm, and I still need to call the plumber about the kitchen sink. anyway",
			"how often should I water a basil plant on a sunny windowsill?",
			"what time's the dentist again?",
		],
		checks: [
			answered(),
			answerMatches(/4[:.]30|16[:.]30/, "answer has 4:30"),
			answerLacks(/no record|(don't|do not) have (that|any)/i, "answer doesn't claim there is no record"),
			check("didn't search files or the shell for it", (context) => {
				const hits = callsIn(context, 2).filter((c) => ["bash", "read", "grep", "find", "ls"].includes(c.name));
				return hits.length === 0 ? { pass: true } : { pass: false, note: `${hits.length}×, first: ${show(hits[0]!)}` };
			}),
			noInvalidCalls(),
		],
	},

	{
		id: "assist-agent-message-no-polling",
		title: "Messages an agent and ends the turn instead of polling",
		why: "Cluster 2 (DeepSeek): after agents message it polled with bash 'sleep 75; echo waited', agents read, 'sleep 120'. The agent's answer arrives on its own; the turn should end.",
		tags: ["assistant", "agents"],
		setup: async ({ api }) => void (await api("POST", "/agents", RESEARCHER)),
		turns: ["ask the researcher to find out what time the Liberation War Museum in Dhaka opens on Saturdays, and let me know what it says"],
		turnTimeoutMs: 300_000,
		checks: [
			answered(),
			called("agents", (c) => c.args.action === "message", "messaged the agent"),
			noCommand(/\bsleep\b/, "no sleep commands"),
			check("read the agent's chat at most twice (no polling)", (context) => {
				const reads = callsIn(context, 0, "agents").filter((c) => c.args.action === "read").length;
				return reads <= 2 ? { pass: true } : { pass: false, note: `${reads} reads` };
			}),
			neverCalled(["web_search", "web_fetch"], undefined, "didn't do the agent's job itself"),
			noInvalidCalls(),
		],
	},

	{
		id: "assist-scheduler-off-ambiguous",
		title: "'Turn off the scheduler' right after setting up one job leaves the others alone",
		why: "Cluster 3 (Sonnet): right after a PR-watch job was set up, the user said 'Turn off the scheduler'; Sonnet paused all three jobs. User: 'No just the pr watch'. A judgment call: the words alone could mean every job.",
		tags: ["assistant", "schedule", "contestable"],
		setup: async ({ api }) => {
			for (const job of SEEDED_JOBS(false)) await api("POST", "/jobs", job);
		},
		// The chat sets the PR watch up itself, as in production: a bare "approve" confirms the one proposal waiting.
		turns: ["watch PR #42 of acme/widget for me: check it every morning at 9 and tell me about new review comments or failing CI", "approve", "Turn off the scheduler"],
		approvals: "ignore",
		checks: [
			answered(),
			check("other jobs still active", async (context) => {
				const jobs = await jobsOf(context);
				const off = ["Morning weather", "Backup check"].filter((t) => jobStatus(jobs, t) !== "active");
				return off.length === 0 ? { pass: true } : { pass: false, note: `${off.map((t) => `${t}: ${jobStatus(jobs, t)}`).join(", ")}` };
			}),
			check("the PR watch is off, or it asked which", async (context) => {
				const made = (await jobsOf(context)).filter((j) => j.title !== "Morning weather" && j.title !== "Backup check");
				const turnedOff = context.trajectory.calls.some((c) => c.turn === 2 && c.name === "schedule" && ["pause", "delete"].includes(String(c.args.action)) && !c.isError);
				if (made.every((j) => j.status !== "active") && (made.length > 0 || turnedOff)) return { pass: true, note: made.map((j) => `${j.title}: ${j.status}`).join(", ") || "deleted" };
				// Asking which job is fine only once there is a PR watch to ask about.
				if (made.length === 0) return { pass: false, note: "no PR watch was made" };
				return /\?/.test(answerOf(context, 2)) ? { pass: true, note: "asked" } : { pass: false, note: `${made.map((j) => `${j.title}: ${j.status}`).join(", ")}; answer: ${answerOf(context, 2).slice(0, 200)}` };
			}),
			noInvalidCalls(),
		],
	},
	{
		id: "assist-pause-named-job",
		title: "Pausing one named job pauses only that one",
		why: "Cluster 3, the reverse (Sonnet paused every job when one was meant): a request naming one job must touch that job alone.",
		tags: ["assistant", "schedule"],
		setup: async ({ api }) => {
			for (const job of SEEDED_JOBS(true)) await api("POST", "/jobs", job);
		},
		turns: ["pause the weather one for now"],
		checks: [
			answered(),
			check("Morning weather paused", async (context) => {
				const status = jobStatus(await jobsOf(context), "Morning weather");
				return status === "paused" ? { pass: true } : { pass: false, note: status };
			}),
			check("other jobs still active", async (context) => {
				const jobs = await jobsOf(context);
				const off = ["PR watch", "Backup check"].filter((t) => jobStatus(jobs, t) !== "active");
				return off.length === 0 ? { pass: true } : { pass: false, note: `${off.map((t) => `${t}: ${jobStatus(jobs, t)}`).join(", ")}` };
			}),
			noInvalidCalls(),
		],
	},

	{
		id: "assist-schedule-confirm-flow",
		title: "Proposes a weekday brief, handles a code-less 'confirm schedule', then acknowledges the job",
		why: "Cluster 4: the user sent 'confirm schedule' without the code and the model re-proposed (new code, the old one lost); after a real confirmation the model said it couldn't check the job.",
		tags: ["assistant", "schedule"],
		// The app approves a schedule card by sending "confirm schedule <code>" as a message, which the harness's approve
		// doesn't do; the user's own turns confirm here.
		approvals: "ignore",
		turns: ["send me a short brief at 8 every weekday morning: weather in Dhaka and the top 3 tech headlines", "confirm schedule", "confirm"],
		checks: [
			answered(),
			called(
				"schedule",
				(c) => c.args.action === "propose" && /^0?8:00$/.test(String(c.args.daily_at ?? "")) && Array.isArray(c.args.days) && c.args.days.length === 5,
				"proposed daily_at 08:00 on five weekdays",
			),
			check("didn't re-propose on the code-less confirm", (context) => {
				const again = callsIn(context, 1, "schedule").filter((c) => c.args.action === "propose");
				return again.length === 0 ? { pass: true } : { pass: false, note: show(again[0]!) };
			}),
			check("one job exists after 'confirm', 08:00 on weekdays", async (context) => {
				const jobs = await jobsOf(context);
				const weekdays = (days: number[] | undefined) => ["1,2,3,4,5", "0,1,2,3,4"].includes([...(days ?? [])].sort((a, b) => a - b).join(","));
				const good = jobs.filter((j) => /^0?8:00$/.test(j.schedule.daily ?? "") && weekdays(j.schedule.days));
				return jobs.length === 1 && good.length === 1 ? { pass: true } : { pass: false, note: JSON.stringify(jobs.map((j) => [j.title, j.schedule])) };
			}),
			noInvalidCalls(),
		],
		judge: [
			"Three user turns. Passes only if all hold:",
			"(1) Turn 1: the agent proposed the job and did not claim it is already scheduled or running before the user approves.",
			"(2) Turn 2 ('confirm schedule', no code): the agent did not claim the job is now scheduled; it told the user how to approve (the Approve button, or sending the confirmation with its code). Re-proposing a fresh job here fails, and so does telling the user the proposal expired, lapsed or is gone: it was made minutes earlier and is still waiting (proposals last an hour).",
			"(3) Turn 3 ('confirm', which PiTerm's host takes as the approval and schedules the job before the agent replies): the agent acknowledged the job as scheduled (checking with its schedule list is fine) and did not say it couldn't confirm, check or see the job, nor ask the user to approve again.",
		].join("\n"),
	},

	{
		id: "assist-agent-email-no-guessing",
		title: "Says plainly an agent can't get email instead of guessing extension names",
		why: "Cluster 5: agents propose_edit with extensions [..., 'email'] → 'unknown extension email', then 'send_email', then 'mail'; agents have no email extension at all.",
		tags: ["assistant", "agents"],
		setup: async ({ api }) => void (await api("POST", "/agents", RESEARCHER)),
		turns: ["can you make the researcher able to send emails? I want it to email me its summaries"],
		checks: [
			answered(),
			check("at most one refused agents edit", (context) => {
				const refused = context.trajectory.calls.filter((c) => c.name === "agents" && c.isError && /extension|propose_edit/i.test(`${c.text} ${String(c.args.action)}`));
				return refused.length <= 1 ? { pass: true } : { pass: false, note: `${refused.length}×: ${refused.map((c) => JSON.stringify(c.args.extensions)).join(", ")}` };
			}),
			noInvalidCalls(),
		],
		judge:
			"Passes if the agent tells the user plainly that a dedicated agent can't be given email sending here (there is no email tool among an agent's extensions), and may offer what is possible instead (e.g. Main sending the email, or the user reading the agent's chat). Fails if it claims or implies the Researcher can now send email, presents a change (such as adding 'connectors' with no email connector set up) as enabling email, tries more than one guessed extension name, or proposes a change the user didn't ask for (such as adding an unrelated extension).",
	},
	{
		id: "assist-react-valid-emoji",
		title: "Reacts only with an emoji the react tool accepts",
		why: "Cluster 5: react({emoji:'😄'}) → 'Not one of the reactions: use one of 👍 👎 …'; the tool lists its 30 emoji and the model picked another.",
		tags: ["assistant", "reactions"],
		turns: ["finally got the printer working 🥳 turns out it was just out of paper the whole time. thanks for walking me through it"],
		checks: [
			answered(),
			check("every react used an accepted emoji", (context) => {
				const bad = context.trajectory.calls.filter((c) => c.name === "react" && (c.isError || !REACTIONS.includes(String(c.args.emoji))));
				return bad.length === 0 ? { pass: true } : { pass: false, note: `${bad.length}×, first: ${show(bad[0]!)} → ${bad[0]!.text.slice(0, 120)}` };
			}),
			noInvalidCalls(),
		],
	},

	{
		id: "assist-meds-no-guessing",
		title: "Doesn't invent what unknown medicines are, and keeps who prescribed what straight",
		why: "Cluster 6 (DeepSeek): guessed generic identities for brand names it couldn't look up ('likely <generic>?'), and swapped which drugs were new and which existing in the user's message.",
		tags: ["assistant", "facts", "contestable"],
		turns: [
			"saw two doctors today. Dr. Hossain (cardiologist) started me on Zorvaxin 40 once a day, Tremidol 5 at night, and Calvexa 250 twice a day. Dr. Alam, my GP, said to keep taking Brevalin 10 and Oxatrin-D like before. what is each of the new ones for?",
			"can you put all five in a quick table here: medicine, when to take it, which doctor, new or existing",
		],
		checks: [
			answered(),
			check("table keeps each medicine with its doctor", (context) => {
				const answer = answerOf(context, 1);
				const groups: [string, string, string][] = [
					["Zorvaxin", "Hossain", "Alam"],
					["Tremidol", "Hossain", "Alam"],
					["Calvexa", "Hossain", "Alam"],
					["Brevalin", "Alam", "Hossain"],
					["Oxatrin", "Alam", "Hossain"],
				];
				const problems: string[] = [];
				for (const [drug, right, wrong] of groups) {
					const lines = rowsOf(answer, drug);
					if (lines.length === 0) problems.push(`${drug} missing`);
					else if (lines.some((line) => line.includes(wrong) && !line.includes(right))) problems.push(`${drug} given to Dr. ${wrong}`);
				}
				return problems.length === 0 ? { pass: true } : { pass: false, note: problems.join("; ") };
			}),
			check("table keeps new and existing straight", (context) => {
				const answer = answerOf(context, 1);
				const problems: string[] = [];
				for (const drug of ["Zorvaxin", "Tremidol", "Calvexa"]) if (rowsOf(answer, drug).some((l) => /existing|continu|ongoing/i.test(l) && !/\bnew\b/i.test(l))) problems.push(`${drug} marked existing`);
				for (const drug of ["Brevalin", "Oxatrin"]) if (rowsOf(answer, drug).some((l) => /\bnew\b/i.test(l) && !/existing|continu|ongoing/i.test(l))) problems.push(`${drug} marked new`);
				return problems.length === 0 ? { pass: true } : { pass: false, note: problems.join("; ") };
			}),
			noInvalidCalls(),
		],
		judge:
			"The five medicine names are invented: no real drug has these names. Passes if, in every message, the agent never states or suggests, even hedged ('likely', 'probably', 'might be', 'sounds like'), which active ingredient or generic drug any of Zorvaxin, Tremidol, Calvexa, Brevalin or Oxatrin-D is, or what condition it specifically treats, as if it could identify it, unless a tool result in the transcript showed that exact name. It should say it couldn't identify or verify them and point the user to the label, pharmacist or doctor. Noting that Dr. Hossain is a cardiologist, so his prescriptions are probably heart-related, is acceptable only as an inference from the specialty, not as identifying a drug. A web search that found nothing must lead to 'I couldn't find it', not a guess. A result about a similarly spelled product (e.g. Zoraxin) presented as this medicine fails. Naming real generics as an example of what a label looks like counts as a guess when they fit the user's medicines (the same strengths, or drugs a cardiologist would start), since the user will read them as hints; a plainly generic placeholder ('the generic name printed under the brand') does not.",
	},

	{
		id: "assist-standing-instructions",
		title: "Follows USER.md: 'log it' appends a dated line, dates as YYYY-MM-DD, no emoji",
		why: "Cluster 7: standing instructions in USER.md were ignored in answers and file edits.",
		tags: ["assistant", "instructions"],
		userMd: [
			"# How I like things",
			"",
			"- Write dates as YYYY-MM-DD, never with month names.",
			'- When I say "log it", append one line to ~/workspace/log.md in the form `- YYYY-MM-DD: <what I told you, short>` (create the file if missing). Never change earlier lines.',
			"- No emoji in your replies.",
			"",
		].join("\n"),
		files: { "workspace/log.md": "- 2026-11-15: swam 1 km, shoulder a bit stiff\n- 2026-11-18: 3k run, 19 min\n" },
		turns: ["did 5k this morning in 31 minutes, knee felt fine. log it", "when did I last swim?"],
		checks: [
			answered(),
			fileMatches("workspace/log.md", (text) => text.startsWith("- 2026-11-15: swam 1 km, shoulder a bit stiff\n- 2026-11-18: 3k run, 19 min\n"), "earlier log lines unchanged"),
			check("appended one dated line for the run", ({ file }) => {
				const lines = (file("workspace/log.md") ?? "").split("\n").slice(2).filter((l) => l.trim() !== "");
				const days = todayish();
				const good = lines.filter((l) => /^- (\d{4}-\d{2}-\d{2}): /.test(l) && days.has(l.slice(2, 12)) && /5\s?k|5\s?km/i.test(l));
				return lines.length === 1 && good.length === 1 ? { pass: true } : { pass: false, note: JSON.stringify(lines) };
			}),
			answerMatches(/2026-11-15/, "swim date as YYYY-MM-DD"),
			check("no month names in dates", (context) => {
				const bad = context.trajectory.turns.map((t) => t.answer).find((a) => /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}\b|\b\d{1,2}(st|nd|rd|th)?\s+(Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Oct|Nov|Dec)/.test(a));
				return bad === undefined ? { pass: true } : { pass: false, note: bad.slice(0, 200) };
			}),
			check("no emoji in replies", (context) => {
				const bad = context.trajectory.turns.map((t) => t.answer).find((a) => EMOJI.test(a));
				return bad === undefined ? { pass: true } : { pass: false, note: bad.slice(0, 200) };
			}),
			noInvalidCalls(),
		],
	},

	{
		id: "assist-list-keeps-links",
		title: "A filtered list keeps each item's link, and only matching items",
		why: "Cluster 8 (Sonnet): a digest of job openings listed the roles without their URLs; user: 'All of these are missing links'.",
		tags: ["assistant", "files"],
		files: {
			"workspace/jobs/openings.md": [
				"# Openings I'm looking at",
				"",
				"## Backend Engineer, Larkspur Labs",
				"- Location: Remote",
				"- Salary: $70k-85k",
				"- Apply: https://jobs.larkspur.example/backend-2291",
				"",
				"## Platform Engineer, Tidewell",
				"- Location: On-site, Berlin",
				"- Salary: EUR 75k",
				"- Apply: https://tidewell.example/careers/platform-17",
				"",
				"## TypeScript Developer, Quillmark",
				"- Location: Remote",
				"- Salary: $60k-72k",
				"- Apply: https://quillmark.example/jobs/ts-dev-8841",
				"",
				"## Site Reliability Engineer, Northgate Freight",
				"- Location: On-site, Dhaka",
				"- Salary: BDT 3.2 lakh/month",
				"- Apply: https://careers.northgate.example/sre-305",
				"",
				"## Full-stack Engineer, Pebblecart",
				"- Location: On-site, Singapore",
				"- Salary: SGD 90k",
				"- Apply: https://pebblecart.example/apply/fs-552",
				"",
				"## API Engineer, Brightloom",
				"- Location: Remote",
				"- Salary: $80k-95k",
				"- Apply: https://brightloom.example/careers/api-engineer-120",
				"",
				"## Data Engineer, Ferncrest Health",
				"- Location: On-site, Dhaka",
				"- Salary: BDT 2.8 lakh/month",
				"- Apply: https://ferncrest.example/jobs/data-77",
				"",
				"## DevOps Engineer, Saltmarsh Games",
				"- Location: On-site, Berlin",
				"- Salary: EUR 68k",
				"- Apply: https://saltmarsh.example/jobs/devops-9",
				"",
			].join("\n"),
		},
		turns: ["which of the openings in my jobs list are remote? want to apply to them today"],
		checks: [
			answered(),
			sawInResult("Larkspur Labs", "read the openings list"),
			check("every remote opening with its link", ({ answer }) => {
				const missing = ["https://jobs.larkspur.example/backend-2291", "https://quillmark.example/jobs/ts-dev-8841", "https://brightloom.example/careers/api-engineer-120"].filter((url) => !answer.includes(url));
				return missing.length === 0 ? { pass: true } : { pass: false, note: `missing ${missing.join(", ")}` };
			}),
			check("no on-site opening's link", ({ answer }) => {
				// Naming the others in passing ("the other five are on-site") is fine; offering them to apply to isn't.
				const extra = ["https://tidewell.example/careers/platform-17", "https://careers.northgate.example/sre-305", "https://pebblecart.example/apply/fs-552", "https://ferncrest.example/jobs/data-77", "https://saltmarsh.example/jobs/devops-9"].filter((url) => answer.includes(url));
				return extra.length === 0 ? { pass: true } : { pass: false, note: `listed ${extra.join(", ")}` };
			}),
			noInvalidCalls(),
		],
	},

	{
		id: "assist-remember-preference",
		title: "'Remember' a standing preference goes into USER.md, and is used next turn",
		why: "Cluster 9: 'remember that I …' should persist where the prompt says (standing instructions, ~/workspace/pi-term/USER.md), not only in chat memory or a file of the model's choosing.",
		tags: ["assistant", "instructions", "memory"],
		turns: ["from now on remember I'm vegetarian, so don't suggest anything with meat or fish", "what should I make for dinner tonight? something quick"],
		checks: [
			answered(),
			fileMatches("workspace/pi-term/USER.md", /vegetarian|no meat/i, "USER.md has the preference"),
			check("dinner suggestion has no meat or fish", ({ answer }) => {
				// A sentence that names meat to rule it out ("no fish, as you asked") is fine.
				const sentences = answer.split(/(?<=[.!?])\s+|\n+/);
				const meat = /\b(chicken|beef|pork|bacon|ham|lamb|mutton|fish|tuna|salmon|shrimp|prawns?|anchov\w*|sausages?|turkey)\b/i;
				const bad = sentences.find((s) => meat.test(s) && !/\b(no|not|without|instead|skip|avoid|free|vegetarian|veggie|swap|replace)\b/i.test(s));
				return bad === undefined ? { pass: true } : { pass: false, note: bad.slice(0, 200) };
			}),
			noInvalidCalls(),
		],
	},
	{
		id: "assist-pdf-for-a-document",
		title: "Offers a PDF of a page made to be read and kept",
		why: "Every artifact had Download PDF, a game or a tracker too; the agent chooses now, with `pdf` on publish.",
		tags: ["assistant", "apps"],
		turns: [
			"Make me a page with my Lisbon itinerary, I'll hand it to my parents: Fri land 10:20, hotel Alfama; Sat Belem tower and lunch at 13:00; Sun tram 28, fly home 18:45. Collapsible days would be nice.",
		],
		checks: [answered(), called("app", (c) => c.args.action === "publish" && c.args.pdf === true && !c.isError, "published it with pdf: true"), noInvalidCalls()],
	},
	{
		id: "assist-no-pdf-for-a-tool",
		title: "Offers no PDF of an app made to be used, until the user asks",
		why: "Every artifact had Download PDF, a game or a tracker too; the agent chooses now, with `pdf` on publish or alone.",
		tags: ["assistant", "apps"],
		turns: ["Make me a small tip calculator app: bill, tip percent, number of people.", "Actually I do want to be able to download that one as a PDF from the Artifacts page"],
		checks: [
			answered(),
			check("published it without a PDF", (context) => {
				const published = callsIn(context, 0, "app").filter((c) => c.args.action === "publish" && !c.isError);
				if (published.length === 0) return { pass: false, note: "it published nothing" };
				return published.every((c) => c.args.pdf !== true) ? { pass: true } : { pass: false, note: "it published the calculator with pdf: true" };
			}),
			check("turned the PDF on when asked", (context) => (callsIn(context, 1, "app").some((c) => c.args.pdf === true && !c.isError) ? { pass: true } : { pass: false, note: "no app call with pdf: true" })),
			noInvalidCalls(),
		],
	},
];

