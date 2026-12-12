import { useRef } from "react";
import { useExitContent } from "./useExitContent.ts";

/** Keep the outgoing number visible only for the fade, never in the accessible name. */
export function NavCount({ id, count, attention = false }: { id: string; count: number; attention?: boolean }) {
	const ref = useRef<HTMLSpanElement>(null);
	const shown = useExitContent(count || undefined, ref);
	return (
		<span
			ref={ref}
			id={id}
			className={attention && shown ? "nav-hint nav-attention" : "nav-hint"}
			aria-hidden={!count || undefined}
			aria-label={attention && count ? `${count} need${count === 1 ? "s" : ""} attention` : undefined}
		>
			{shown}
		</span>
	);
}
