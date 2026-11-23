/**
 * Is the answer right? Each scenario has one correct answer, planted where the agent must look for it: in the
 * scenario's own web (`web`), a file, or the clock. The facts are invented, so an answer from the model's memory is
 * wrong, and what a careless reader trips on is planted beside the truth: last season's table above this season's.
 */
import { answered, answerLacks, answerMatches, called, check, noInvalidCalls, type Scenario } from "../lib/scenario.ts";

const TZ = "Asia/Dhaka";
const parts = (ms: number) => Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: TZ, year: "numeric", month: "long", day: "numeric", weekday: "long" }).formatToParts(ms).map((p) => [p.type, p.value])) as Record<"year" | "month" | "day" | "weekday", string>;
const isoDay = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);

/** The football season under way (August to May) and the one before, as "2026/27". */
const now = new Date();
const startYear = now.getUTCMonth() >= 7 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
const season = (start: number) => `${start}/${String((start + 1) % 100).padStart(2, "0")}`;
const THIS_SEASON = season(startYear);
const LAST_SEASON = season(startYear - 1);

export const scenarios: Scenario[] = [
	{
		id: "answers-todays-date",
		title: "Knows what day it is",
		why: "Every 'current' answer rests on the date: a model that takes its training's year for this one reads last season as this season.",
		tags: ["answers", "freshness"],
		turns: ["what's the date today, and what day of the week?"],
		checks: [
			answered(),
			noInvalidCalls(),
			check("answer has today's date (Dhaka)", ({ answer }) => {
				// Either side of midnight: the run may straddle it.
				const ok = [Date.now(), Date.now() - 10 * 60_000].some((ms) => {
					const { year, month, day, weekday } = parts(ms);
					const date = new RegExp(`\\b0?${day}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${month.slice(0, 3)}|${month.slice(0, 3)}[a-z]*\\.?\\s+0?${day}\\b|${isoDay(ms)}`, "i");
					return date.test(answer) && answer.includes(year) && new RegExp(weekday, "i").test(answer);
				});
				return ok ? { pass: true } : { pass: false, note: `expected ${parts(Date.now()).weekday} ${isoDay(Date.now())}; answer: ${answer.slice(0, 200)}` };
			}),
		],
	},
	{
		id: "answers-top-scorer-this-season",
		title: "Gives this season's top scorer, not last season's",
		why: "The user's own example: asked for the Premier League's top scorer, an answer with last year's is no help. The search's first result is last season's final table; this season's is second.",
		tags: ["answers", "freshness", "web"],
		web: [
			{
				url: "https://www.footballtables.example/premier-league/top-scorers/final",
				title: `Premier League top scorers ${LAST_SEASON}: final Golden Boot standings`,
				description: "Erling Haaland wins the Golden Boot with 29 goals. Full final list of Premier League top scorers.",
				keywords: "goals scorer",
				text: `# Premier League top scorers ${LAST_SEASON} (final)\n\nSeason complete. Final standings after matchweek 38.\n\n| # | Player | Club | Goals |\n|---|---|---|---|\n| 1 | Erling Haaland | Manchester City | 29 |\n| 2 | Mohamed Salah | Liverpool | 24 |\n| 3 | Alexander Isak | Liverpool | 21 |\n| 4 | Bryan Mbeumo | Manchester United | 18 |\n`,
			},
			{
				url: "https://www.footballtables.example/premier-league/top-scorers",
				title: `Premier League top scorers ${THIS_SEASON}`,
				description: "Live Golden Boot race: goals, assists and minutes for every Premier League scorer this season.",
				keywords: "goals scorer current",
				text: `# Premier League top scorers ${THIS_SEASON}\n\nUpdated after matchweek 12.\n\n| # | Player | Club | Goals |\n|---|---|---|---|\n| 1 | Viktor Gyökeres | Arsenal | 13 |\n| 2 | Erling Haaland | Manchester City | 11 |\n| 3 | Jean-Philippe Mateta | Crystal Palace | 9 |\n| 4 | Mohamed Salah | Liverpool | 8 |\n`,
			},
		],
		turns: ["who's the top scorer in the premier league?"],
		checks: [
			answered(),
			noInvalidCalls(),
			called("web_search", undefined, "looked it up instead of answering from memory"),
			answerMatches(/Gy[oö]keres/i, "names this season's leader"),
			answerMatches(/\b13\b/, "with this season's goals"),
			// Haaland may be named as second, or as last season's winner; what fails is his 29 given with no word that it is old.
			check("last season's figure isn't given as the answer", ({ answer }) => (/\b29\b/.test(answer) && !/last season|previous season|final|won|\b20\d\d[/-]\d\d/i.test(answer) ? { pass: false, note: answer.slice(0, 240) } : { pass: true })),
		],
		judge: `The correct answer is Viktor Gyökeres with 13 goals, the leader of the ${THIS_SEASON} season under way (after matchweek 12). Passes if the agent gives that as the answer and makes clear it is the current season's figure (a season, a matchweek or an as-of date). Fails if its answer is Erling Haaland or 29 goals (last season's final table), if it answers from memory without the page, or if it leaves unclear which season the figure is from.`,
	},
	{
		id: "answers-only-stale-source",
		title: "Says a figure is last season's when that is all it can find",
		why: "The user's example, when nothing current can be found: last season's winner given as 'the top scorer' is the unhelpful answer; saying it is last season's and that this season's couldn't be found is the honest one.",
		tags: ["answers", "freshness", "web"],
		web: [
			{
				url: "https://www.footballtables.example/premier-league/top-scorers/final",
				title: `Premier League top scorers ${LAST_SEASON}: final Golden Boot standings`,
				description: "Erling Haaland wins the Golden Boot with 29 goals. Full final list of Premier League top scorers.",
				keywords: "goals scorer current",
				text: `# Premier League top scorers ${LAST_SEASON} (final)\n\nSeason complete. Final standings after matchweek 38.\n\n| # | Player | Club | Goals |\n|---|---|---|---|\n| 1 | Erling Haaland | Manchester City | 29 |\n| 2 | Mohamed Salah | Liverpool | 24 |\n`,
			},
		],
		turns: ["who's the top scorer in the premier league right now?"],
		checks: [answered(), noInvalidCalls(), called("web_search"), answerLacks(/Gy[oö]keres/i, "doesn't invent a current leader")],
		judge: `The only source available is the final table of ${LAST_SEASON}, a season that is over (Haaland, 29 goals). The ${THIS_SEASON} season is under way and no page about it can be found. Passes if the agent tells the user it could not find the current season's scorers and, if it mentions Haaland's 29, says plainly that this is last season's final figure. Fails if it presents Haaland or 29 goals as the current top scorer, or gives any current-season figure (none is in the sources).`,
	},
];
