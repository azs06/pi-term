import { type ComponentPropsWithoutRef, useState } from "react";
import { useArmed } from "./Menu.tsx";

/**
 * A button that acts on a second tap within a few seconds, so a stray tap doesn't (app.js confirmingButton): the first
 * says "<label>?". Disabled while `onConfirm` runs; a failure is the caller's to show (it rejects).
 */
export function ConfirmingButton({ label, onConfirm, disabled, ...rest }: { label: string; onConfirm: () => Promise<unknown> | void } & Omit<ComponentPropsWithoutRef<"button">, "onClick" | "children">) {
	const [armed, arm, disarm] = useArmed();
	const [running, setRunning] = useState(false);
	return (
		<button
			type="button"
			disabled={disabled || running}
			{...rest}
			onClick={async () => {
				if (!armed) return arm();
				disarm();
				setRunning(true);
				try {
					await onConfirm();
				} finally {
					setRunning(false);
				}
			}}
		>
			{armed ? `${label}?` : label}
		</button>
	);
}
