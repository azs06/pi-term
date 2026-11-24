/* Live tickers pinned under the bar (src/ticker/): a scoreboard card each; the chevron folds one to its headline, × stops it. */
import { useEffect, useState } from "react";
import { EVENTS_SHOWN, pinned, view } from "../../ticker.js";
import { send } from "../../store/connection.ts";
import { useConv } from "../../store/hooks.ts";
import { plainWords } from "../../lib/plain.ts";
import { Icon } from "../common/Icon.tsx";
import { useArmed } from "../common/Menu.tsx";
import { CHEVRON_DOWN, CROSS } from "./text.ts";

/** A card as ticker.js reads it (the server's, src/ticker/): an ended one says when and how. */
type Card = { id: string; updatedAt?: number; ended?: { at: number; reason?: string }; [field: string]: unknown };

/** #tickers: live tickers pinned under the bar on every view. */
export function Tickers() {
	const tickers = useConv((c) => c.tickers) as unknown as Card[];
	const skew = useConv((c) => c.tickerSkew);
	const now = useTickerClock(tickers.length > 0);
	// The server's clock, as this device reads it: the cards' times are the server's.
	const serverNow = now - skew;
	const cards = pinned(tickers, serverNow) as Card[];
	return (
		<section id="tickers" className="tickers" aria-label="Live tickers" hidden={cards.length === 0}>
			{cards.map((card) => (
				<TickerCard key={card.id} card={card} now={serverNow} />
			))}
		</section>
	);
}

/** "updated 12s ago" moves on between updates, and an ended card's time ends its pin: every 5 seconds while there are cards. */
function useTickerClock(running: boolean): number {
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		if (!running) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 5000);
		return () => clearInterval(timer);
	}, [running]);
	return now;
}

function TickerCard({ card, now }: { card: Card; now: number }) {
	const shown = view(card, now);
	// Folded by the user, and listing every event: the card's own, kept while it is pinned.
	const [foldedPicked, setFolded] = useState(false);
	const [every, setEvery] = useState(false);
	const folded = shown.more && foldedPicked;
	// Nothing below the headline any more: unfolded, as a card drawn afresh would be.
	useEffect(() => {
		if (!shown.more) setFolded(false);
	}, [shown.more]);
	const teams = shown.teams.length > 0;
	const foldLabel = folded ? "Show the whole card" : "Fold to one line";
	return (
		<article className={folded ? "ticker ticker-folded" : "ticker"} data-tone={shown.badge.tone}>
			{/* Header: state, title, how fresh, fold, stop. */}
			<div className="ticker-head">
				<span className="ticker-badge">
					{shown.badge.live && <span className="ticker-dot" aria-hidden="true"></span>}
					{shown.badge.text}
				</span>
				<span className="ticker-ago" data-at={String(card.updatedAt ?? "")}>
					{shown.updated}
				</span>
				<button type="button" className="ticker-fold" aria-expanded={!folded} aria-label={foldLabel} title={foldLabel} hidden={!shown.more} onClick={() => setFolded(!folded)}>
					<Icon path={CHEVRON_DOWN} size={18} />
				</button>
				<StopButton card={card} />
			</div>
			<h3 className="ticker-title">{plainWords(shown.title)}</h3>

			{/* The scoreboard: one row per side, else the headline; a folded card keeps only the headline. */}
			<div className="ticker-board" hidden={folded && teams}>
				{teams ? (
					<ul className="ticker-teams">
						{shown.teams.map((team: Team, i: number) => (
							<li key={i} className="ticker-team" data-active={team.active ? "" : undefined} data-winner={team.winner ? "" : undefined}>
								<span className="ticker-who">
									<span className="ticker-name">{team.name}</span>
									{team.detail && <span className="ticker-detail">{team.detail}</span>}
								</span>
								{/* "73/2" is a score, "yet to bat" a sentence: the sentence doesn't get the big numerals. */}
								<span className={/\d/.test(team.score ?? "") ? "ticker-score" : "ticker-score ticker-score-text"}>{team.score ?? "–"}</span>
							</li>
						))}
					</ul>
				) : (
					<p className="ticker-headline">{plainWords(shown.headline)}</p>
				)}
			</div>
			<p className="ticker-summary" hidden={!(folded && teams)}>
				{plainWords(shown.headline)}
			</p>
			<div className="ticker-more" hidden={folded || !shown.more}>
				{shown.lines.length > 0 && (
					<ul className="ticker-lines">
						{shown.lines.map((line: string, i: number) => (
							<li key={i}>{plainWords(line)}</li>
						))}
					</ul>
				)}
				{shown.note && <p className="ticker-note">{plainWords(shown.note)}</p>}
				{shown.events.length > 0 && (
					<div className="ticker-latest">
						<p className="ticker-eyebrow">Latest</p>
						<ol className="ticker-events">
							{shown.events.slice(0, every ? undefined : EVENTS_SHOWN).map((event: TickerEvent, i: number) => (
								<li key={i} className={event.big ? "ticker-big" : undefined}>
									{plainWords(event.text)}
								</li>
							))}
						</ol>
						{shown.events.length > EVENTS_SHOWN && (
							<button type="button" className="ticker-all" aria-expanded={every} onClick={() => setEvery(!every)}>
								{every ? "Show less" : `Show all ${shown.events.length}`}
							</button>
						)}
					</div>
				)}
				{shown.error && <p className="ticker-error">{shown.error}</p>}
			</div>
		</article>
	);
}

type Team = { name: string; detail?: string; score?: string; active?: boolean; winner?: boolean };
type TickerEvent = { text: string; big?: boolean };

/** Stopping a running ticker takes a second tap within a few seconds; an ended card just goes. */
function StopButton({ card }: { card: Card }) {
	const [armed, arm, disarm] = useArmed();
	const [stopping, setStopping] = useState(false);
	// A new update draws the card afresh: its button with it.
	useEffect(() => setStopping(false), [card]);
	const label = card.ended ? "Dismiss" : "Stop this ticker";
	return (
		<button
			type="button"
			className={armed ? "ticker-close ticker-armed" : "ticker-close"}
			aria-label={armed ? "Tap again to stop" : label}
			title={label}
			disabled={stopping}
			onClick={() => {
				if (!card.ended && !armed) return arm();
				disarm();
				setStopping(true);
				send({ type: "ticker_stop", id: card.id, requestId: crypto.randomUUID() });
			}}
		>
			{armed ? "Stop?" : <Icon path={CROSS} size={18} />}
		</button>
	);
}
