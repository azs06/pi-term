/** Small paper illustrations. The heading beside each graphic supplies its meaning. */
const paper = "var(--color-raised)";
const tint = "var(--color-accent-bg)";
const fold = "var(--color-accent-border-hover)";
const ink = "var(--color-accent)";

const drawings = {
	today: (
		<>
			<g transform="rotate(-7 44 36)">
				<rect x="22" y="15" width="45" height="42" rx="7" fill={tint} />
				<path d="M22 28h45v22q0 7-7 7H29q-7 0-7-7Z" fill={paper} />
				<path d="M33 11v9m23-9v9" strokeWidth="3" />
				<path d="M31 37h3m7 0h3m7 0h3M31 46h3m7 0h3" stroke={fold} strokeWidth="3" />
			</g>
			<circle cx="64" cy="46" r="13" fill={ink} />
			<path d="M64 39v7l5 3" stroke={paper} strokeWidth="2.5" />
		</>
	),
	folder: (
		<>
			<path d="M20 51V23q0-5 5-5h12l6 6h26q5 0 5 5v23q0 4-5 4H25q-5 0-5-5Z" fill={fold} />
			<g transform="rotate(7 51 32)">
				<rect x="33" y="13" width="36" height="35" rx="3" fill={paper} />
				<path d="M40 21h17m-17 5h10" stroke={fold} />
			</g>
			<path d="M20 52l-4-17q-1-4 4-4h20l5 5h28q4 0 3 4l-3 12q-1 5-6 5H26q-5 0-6-5Z" fill={tint} />
			<path d="M29 42h10" strokeWidth="3" />
		</>
	),
	files: (
		<g transform="rotate(8 49 35)">
			<rect x="26" y="16" width="35" height="43" rx="4" fill={fold} transform="rotate(-20 44 38)" />
			<path d="M36 15q0-4 4-4h19l12 12v29q0 4-4 4H40q-4 0-4-4Z" fill={paper} />
			<path d="M59 11v9q0 3 3 3h9Z" fill={tint} />
			<path d="M44 31h18m-18 7h18m-18 7h10" strokeWidth="2.5" stroke={fold} />
		</g>
	),
	memory: (
		<>
			<rect x="23" y="16" width="43" height="37" rx="5" fill={fold} transform="rotate(-14 44 35)" />
			<g transform="rotate(6 52 37)">
				<rect x="30" y="18" width="44" height="39" rx="5" fill={paper} />
				<path d="M59 18v17l4-4 4 4V18Z" fill={ink} />
				<path d="M38 29h13m-13 9h16m-16 7h25" stroke={fold} strokeWidth="2.5" />
			</g>
		</>
	),
	artifacts: (
		<>
			<path d="M20 43l28-15 28 15-28 15Z" fill={fold} />
			<path d="M20 34l28-15 28 15-28 15Z" fill={tint} />
			<path d="M20 25l28-15 28 15-28 15Z" fill={paper} />
			<path d="M39 25l9-5 9 5-9 5Z" fill={ink} />
		</>
	),
	usage: (
		<>
			<path d="M18 55h60" />
			<rect x="24" y="38" width="11" height="17" rx="2" fill={tint} />
			<rect x="42" y="30" width="11" height="25" rx="2" fill={fold} />
			<rect x="60" y="17" width="11" height="38" rx="2" fill={ink} />
			<path d="M22 28l12-10 7 3 12-10" strokeDasharray="3 5" />
		</>
	),
	sessions: (
		<>
			<path d="M23 20h47q6 0 6 6v20q0 6-6 6h-3v9L54 52H35" fill={fold} />
			<path d="M25 12h33q6 0 6 6v20q0 6-6 6H39L26 54V44h-1q-6 0-6-6V18q0-6 6-6Z" fill={paper} />
			<path d="M31 22l7 6-7 6m13 0h9" strokeWidth="3" />
		</>
	),
};

export function EmptyIllustration({ kind }: { kind: keyof typeof drawings }) {
	return (
		<svg className="empty-illustration" viewBox="0 0 96 72" aria-hidden="true" focusable="false" fill="none" stroke={ink} strokeWidth="1.75" strokeLinejoin="round" strokeLinecap="round">
			<ellipse cx="48" cy="62" rx="25" ry="3" stroke="none" fill={ink} opacity=".09" />
			<path d="M10 39h4m-2-2v4m67-24h7m-3.5-3.5v7" stroke={fold} />
			<circle cx="15" cy="25" r="1.5" fill={fold} stroke="none" />
			{drawings[kind]}
		</svg>
	);
}
