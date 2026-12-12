type Layout = "list" | "usage" | "artifacts" | "today" | "memory" | "files";

/** Only for the first request. A background refresh keeps the previous result on screen. */
export function PageSkeleton({ layout, label }: { layout: Layout; label: string }) {
	return (
		<div className="page-skeleton page-lead" data-layout={layout} role="status">
			<span className="visually-hidden">{label}</span>
			{layout === "usage" && (
				<div className="usage-figures" aria-hidden="true">
					{[0, 1, 2].map((i) => (
						<div key={i} className={i === 0 ? "usage-figure big placeholder-card" : "usage-figure placeholder-card"}>
							<Lines />
						</div>
					))}
				</div>
			)}
			{layout === "memory" && (
				<div className="placeholder-card" aria-hidden="true">
					<Lines />
					<span className="skeleton-block skeleton-line" />
				</div>
			)}
			{layout === "today" && <div className="placeholder-card" aria-hidden="true"><Lines /></div>}
			{layout === "artifacts" ? (
				<div className="artifact-grid" aria-hidden="true">
					{[0, 1, 2].map((i) => <div key={i} className="placeholder-card"><span className="skeleton-block placeholder-preview" /><Lines /></div>)}
				</div>
			) : (
				<div className="placeholder-card" aria-hidden="true">
					{[0, 1, 2].map((i) => (
						<div key={i} className="placeholder-row">
							{layout === "files" && <span className="skeleton-block placeholder-icon" />}
							<Lines />
						</div>
					))}
				</div>
			)}
		</div>
	);
}

function Lines() {
	return (
		<span className="skeleton-reply">
			<span className="skeleton-block skeleton-line" />
			<span className="skeleton-block skeleton-line" />
		</span>
	);
}
