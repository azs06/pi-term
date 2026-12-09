/*
 * A <dialog> shown with showModal while `open` (React's own `open` prop would show it non-modal). Closing it any way
 * (Escape, a form's method="dialog" button, close()) calls `onClose` with its returnValue; the owner then sets `open`
 * false, or, for a page in the URL, calls route.ts closePage, which moves the URL and so `open`. It floats, so it is
 * .surface-raised (tokens.css) unless it says `surface="page"`: a viewer that is a page of its own (a file, a diff, the
 * changes), drawn on the page's roles.
 */
import { type ComponentPropsWithoutRef, type MouseEvent, useEffect, useLayoutEffect, useRef } from "react";
import { focusGivenBack } from "../../store/route.ts";

type DialogProps = Omit<ComponentPropsWithoutRef<"dialog">, "open" | "onClose"> & {
	open: boolean;
	onClose?: (returnValue: string) => void;
	/** A tap on the dimmed backdrop closes it; one on its own blank space doesn't (app.js closeOnBackdrop). */
	closeOnBackdrop?: boolean;
	ref?: React.Ref<HTMLDialogElement>;
	/** What it is drawn on: raised (it floats), or the page (a whole-screen viewer). */
	surface?: "raised" | "page";
};

export function Dialog({ open, onClose, closeOnBackdrop = false, onClick, ref, children, surface = "raised", className, ...rest }: DialogProps) {
	const own = useRef<HTMLDialogElement>(null);
	const closed = useRef(onClose);
	closed.current = onClose;
	useLayoutEffect(() => {
		const el = own.current;
		if (!el) return;
		if (open && !el.open) {
			el.returnValue = "";
			el.showModal();
			// The token is asked over everything: a page shown after it (a diff at load, its chunk come in) goes under
			// it, not over it. Shown again, it is the top modal; its close event finds it open, so it stays asked.
			const token = document.getElementById("token-dialog");
			if (token instanceof HTMLDialogElement && token !== el && token.open) {
				token.close();
				token.showModal();
			}
		} else if (!open && el.open) {
			el.close();
			focusGivenBack(document.activeElement);
		}
	}, [open]);
	useEffect(() => {
		const el = own.current;
		const close = () => closed.current?.(el?.returnValue ?? "");
		el?.addEventListener("close", close);
		return () => el?.removeEventListener("close", close);
	}, []);
	const click = (event: MouseEvent<HTMLDialogElement>) => {
		onClick?.(event);
		// On a phone a modal is the whole screen, with no backdrop to tap. A tap on the backdrop is a click on the dialog,
		// outside its box.
		const el = event.currentTarget;
		if (!closeOnBackdrop || event.target !== el) return;
		const box = el.getBoundingClientRect();
		if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) el.close();
	};
	return (
		<dialog
			ref={(el) => {
				own.current = el;
				if (typeof ref === "function") ref(el);
				else if (ref) ref.current = el;
			}}
			onClick={click}
			className={surface === "raised" ? [className, "surface-raised"].filter(Boolean).join(" ") : className}
			{...rest}
		>
			{children}
		</dialog>
	);
}
