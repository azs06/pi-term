import { Children, cloneElement, isValidElement, type ReactElement, type ReactNode, useId } from "react";

/**
 * A labelled field: its name, its control, a hint under it, and its error when there is one. The control's
 * aria-labelledby points at the label span (so the wrapping <label> doesn't pull the hint and error into the name),
 * aria-describedby names the hint and the error once, and aria-invalid marks it while there is an error, which also
 * draws it in the danger edge (style/09: the one invalid look for every field). `after`: what follows it. The control
 * is the first element child, given whole (not wrapped in a div); `className` is one class, its label
 * `${className}-label`.
 */
export function Field({ label, error, hint, after, className = "agent-field", children }: { label: string; error?: string; hint?: ReactNode; after?: ReactNode; className?: string; children: ReactNode }) {
	const id = useId();
	const labelId = `${id}-label`;
	const hintId = hint ? `${id}-hint` : undefined;
	const errorId = error ? `${id}-error` : undefined;
	const ids = [hintId, errorId].filter(Boolean).join(" ");
	// The first element child is the control (a TextInput passes what it is given on to its input).
	let told = false;
	const kids = Children.map(children, (child) => {
		if (told || !isValidElement(child)) return child;
		told = true;
		const el = child as ReactElement<{ "aria-describedby"?: string; "aria-invalid"?: boolean; "aria-label"?: string; "aria-labelledby"?: string }>;
		const described = [el.props["aria-describedby"], ids].filter(Boolean).join(" ") || undefined;
		const labelledBy = el.props["aria-labelledby"] ?? (el.props["aria-label"] ? undefined : labelId);
		return cloneElement(el, { "aria-labelledby": labelledBy, "aria-describedby": described, "aria-invalid": error ? true : el.props["aria-invalid"] });
	});
	return (
		<label className={className}>
			<span id={labelId} className={`${className}-label`}>{label}</span>
			{kids}
			{hint && <small id={hintId}>{hint}</small>}
			{error && (
				<small id={errorId} className="agent-error" role="alert">
					{error}
				</small>
			)}
			{after}
		</label>
	);
}
