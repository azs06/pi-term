import { useLayoutEffect, useRef } from "react";
import { submitToken } from "../../store/connection.ts";
import { useApp } from "../../store/hooks.ts";
import { Dialog } from "../common/Dialog.tsx";

/**
 * #token-dialog: the access token, asked when /whoami refuses this browser (store/connection.ts start sets
 * session.tokenAsk). Working as app.js's so the shell can connect; the settings region owns it from here.
 */
export function TokenDialog() {
	const ask = useApp((s) => s.session.tokenAsk);
	const input = useRef<HTMLInputElement>(null);
	useLayoutEffect(() => {
		if (ask) input.current?.focus();
	}, [ask]);
	return (
		<Dialog id="token-dialog" className="token" open={ask !== undefined}>
			<form
				method="dialog"
				id="token-form"
				onSubmit={(event) => {
					event.preventDefault();
					submitToken(input.current?.value ?? "");
				}}
			>
				<p className="token-title">Connect this browser</p>
				<p>
					Paste the access token from <code>~/.config/pi-term/token</code> on your Mac. It's saved only in this browser.
				</p>
				<label className="visually-hidden" htmlFor="token-input">
					Access token
				</label>
				<input id="token-input" type="password" autoComplete="off" spellCheck={false} required ref={input} />
				<p id="token-error" className="token-error" hidden={!ask?.refused}>
					That token was refused. Check it and try again.
				</p>
				<button type="submit" className="primary">
					Connect
				</button>
			</form>
		</Dialog>
	);
}
