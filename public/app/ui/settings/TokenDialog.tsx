import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { patch } from "../../store/app.ts";
import { submitToken } from "../../store/connection.ts";
import { useApp } from "../../store/hooks.ts";
import { Dialog } from "../common/Dialog.tsx";

/**
 * #token-dialog: the access token, asked when /whoami refuses this browser (store/connection.ts start sets
 * session.tokenAsk). Escape closes it, as app.js's did; the next refusal asks again (app.js askForToken).
 */
export function TokenDialog() {
	const ask = useApp((s) => s.session.tokenAsk);
	const [announced, setAnnounced] = useState(false);
	const input = useRef<HTMLInputElement>(null);
	const dialog = useRef<HTMLDialogElement>(null);
	useLayoutEffect(() => {
		if (ask) input.current?.focus();
	}, [ask]);
	// Render the refusal text after Dialog's layout effect calls showModal(), so the live region mutates while the
	// dialog is open and screen readers announce it (the focused input's aria-describedby also points at #token-error).
	useEffect(() => {
		setAnnounced(Boolean(ask?.refused));
	}, [ask]);
	const showRefused = Boolean(ask?.refused && announced);
	return (
		<Dialog
			id="token-dialog"
			className="token"
			aria-labelledby="token-title"
			open={ask !== undefined}
			ref={dialog}
			// The close event comes a moment after: a refusal since then has shown it again, and stays asked.
			onClose={() => !dialog.current?.open && patch("session", { tokenAsk: undefined })}
		>
			<form
				method="dialog"
				id="token-form"
				onSubmit={(event) => {
					event.preventDefault();
					submitToken(input.current?.value ?? "");
				}}
			>
				<p id="token-title" className="token-title">
					Connect this browser to PiTerm
				</p>
				<p>
					Paste the access token from <code>~/.config/pi-term/token</code> on your Mac. It's saved only in this browser.
				</p>
				<label className="visually-hidden" htmlFor="token-input">
					Access token
				</label>
				<input id="token-input" type="password" autoComplete="off" spellCheck={false} required ref={input} aria-invalid={ask?.refused ? true : undefined} aria-describedby={ask?.refused ? "token-error" : undefined} />
				{/* Kept mounted; words arrive in an effect after showModal() opens the dialog, so the alert announces. */}
				<p id="token-error" className="token-error" role="alert">
					{showRefused ? "That token was refused. Check it and try again." : null}
				</p>
				<button type="submit" className="primary">
					Connect
				</button>
			</form>
		</Dialog>
	);
}
