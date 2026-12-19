import type { ReactNode } from "react";
import { BrandMark } from "./Icon.tsx";

/**
 * PiTerm's one look for a part that couldn't be shown (Guard's fallback, a part whose code didn't load, a chat that
 * didn't load): the brand's mark, what went wrong in a sentence, the error's own words set apart in code type, and the
 * ways out on their own row at the end. `.guard` stays its class, since where it sits styles it (.panels > .guard).
 */
export function ErrorCard({ title, detail, className, children }: { title: ReactNode; detail?: string; className?: string; children?: ReactNode }) {
	return (
		<div className={className ? `guard ${className}` : "guard"} role="alert">
			<BrandMark className="brand-mark guard-mark" />
			<p className="guard-title">{title}</p>
			{detail && <code className="guard-detail">{detail}</code>}
			{children && <div className="guard-actions">{children}</div>}
		</div>
	);
}
