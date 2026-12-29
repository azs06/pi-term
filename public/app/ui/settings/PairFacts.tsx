import { claimWords, type PairClaim } from "./pairing.ts";

/** What waits behind a code: what it says it is, and where it asked from beside where the user is. */
export function PairFacts({ claim, id }: { claim: PairClaim; id?: string }) {
	const words = claimWords(claim);
	return (
		<dl id={id} className="pair-facts">
			<dt>Code</dt>
			<dd className="pair-code">{claim.code}</dd>
			<dt>It says it is</dt>
			<dd>{words.said}</dd>
			<dt>From</dt>
			<dd>
				{words.from}
				{words.you && <small data-same={words.same ? "" : undefined}>{words.you}</small>}
			</dd>
		</dl>
	);
}
