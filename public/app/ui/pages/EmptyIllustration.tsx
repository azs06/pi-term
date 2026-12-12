/** Small paper illustrations. The heading beside each graphic supplies its meaning. */
const paper = "var(--color-raised)";
const shade = "var(--color-fill-hover)";
const ink = "var(--color-text-muted)";
const rule = "var(--color-border-strong)";
const accent = "color-mix(in srgb, var(--color-accent) 62%, var(--color-text-muted))";

const drawings = {
	today: (
		<>
			<rect x="23" y="16" width="45" height="39" rx="6" fill={shade} />
			<path d="M23 28h45v21q0 6-6 6H29q-6 0-6-6Z" fill={paper} />
			<path d="M34 12v8m23-8v8" strokeWidth="2.5" />
			<path d="M32 37h4m6 0h4m-14 9h4m6 0h4" stroke={rule} />
			<circle cx="64" cy="47" r="12" fill={paper} stroke={accent} />
			<path d="M64 41v6l5 3" stroke={accent} strokeWidth="2.5" />
		</>
	),
	folder: (
		<>
			<path d="M22 51V20q0-5 5-5h13l6 6h23q5 0 5 5v25" fill={shade} />
			<path d="M22 52l-4-18q-1-4 4-4h52q5 0 4 4l-4 18q-1 5-6 5H28q-5 0-6-5Z" fill={paper} />
			<path d="M30 39h12" stroke={accent} strokeWidth="3" />
		</>
	),
	files: (
		<>
			<path d="M29 17h25l13 13v26q0 4-4 4H33q-4 0-4-4Z" fill={paper} />
			<path d="M54 17v10q0 3 3 3h10Z" fill={shade} />
			<path d="M38 31h8" stroke={accent} strokeWidth="2.5" />
			<path d="M38 40h20m-20 8h14" stroke={rule} />
		</>
	),
	memory: (
		<>
			<rect x="24" y="15" width="39" height="36" rx="5" fill={shade} transform="rotate(-9 44 33)" />
			<rect x="30" y="20" width="42" height="37" rx="5" fill={paper} />
			<path d="M56 20v15l4-3 4 3V20Z" fill={accent} stroke={accent} />
			<path d="M39 39h12m-12 8h23" stroke={rule} />
		</>
	),
	artifacts: (
		<>
			<path d="M21 45l27 14 27-14M21 35l27 14 27-14" />
			<path d="M21 25l27-14 27 14-27 14Z" fill={paper} />
			<path d="M40 25l8-4 8 4-8 4Z" fill={accent} stroke={accent} />
		</>
	),
	usage: (
		<>
			<path d="M20 56h56" />
			<rect x="26" y="39" width="10" height="17" rx="2" fill={shade} />
			<rect x="43" y="28" width="10" height="28" rx="2" fill={paper} />
			<rect x="60" y="16" width="10" height="40" rx="2" fill="var(--color-accent-bg)" stroke={accent} />
		</>
	),
	sessions: (
		<>
			<path d="M27 15h42q6 0 6 6v24q0 6-6 6H43L31 60v-9h-4q-6 0-6-6V21q0-6 6-6Z" fill={paper} />
			<path d="M36 27l7 6-7 6m13 0h10" stroke={accent} strokeWidth="3" />
		</>
	),
};

export function EmptyIllustration({ kind }: { kind: keyof typeof drawings }) {
	return (
		<svg className="empty-illustration" viewBox="0 0 96 72" aria-hidden="true" focusable="false" fill="none" stroke={ink} strokeWidth="1.75" strokeLinejoin="round" strokeLinecap="round">
			<ellipse cx="48" cy="63" rx="22" ry="2" stroke="none" fill="var(--color-text)" opacity=".04" />
			{drawings[kind]}
		</svg>
	);
}
