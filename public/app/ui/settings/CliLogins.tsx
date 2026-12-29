/* Approving mints nothing here: pt collects its token itself (src/cli-auth.ts), so none reaches this page. */
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useNow } from "../../lib/time.ts";
import { toast } from "../../lib/toast.ts";
import { ago } from "../../state.js";
import { useTab } from "../../store/hooks.ts";
import { api, qk, queryClient } from "../../store/queries.ts";
import { platformLabel } from "../machines/machines.ts";
import { askToConfirm } from "../common/confirm.ts";
import { Dialog } from "../common/Dialog.tsx";
import { Icon } from "../common/Icon.tsx";
import { BACK_ICON, CLOSE_ICON, PLUS_ICON, TERMINAL_ICON } from "../common/icons.ts";
import { PairFacts } from "./PairFacts.tsx";
import { type PairClaim, typedCode } from "./pairing.ts";
import { RowTile } from "./RowTile.tsx";
import { type CliLogin, cliLoginsQuery } from "./types.ts";

/** pt asks after its code every 5 seconds: by then an approved login is on the list. */
const COLLECTED_MS = 6_000;

const refresh = () => Promise.all([qk.cliLogins, qk.devices].map((queryKey) => queryClient.invalidateQueries({ queryKey })));

function loginAbout(login: CliLogin, now: number): string {
	const used = login.online ? "Open" : now - login.lastUsedAt < 60_000 ? "Used just now" : `Used ${ago(login.lastUsedAt, now)}`;
	return ["CLI login", platformLabel(login.os), used].filter(Boolean).join(" · ");
}

export function CliLogins({ open }: { open: boolean }) {
	const { data, error } = useQuery(cliLoginsQuery(open));
	const onSettings = useTab() === "settings";
	const now = useNow();
	const [adding, setAdding] = useState(false);
	const revoke = (login: CliLogin) =>
		askToConfirm({
			title: `Revoke ${login.label}?`,
			body: "pt is signed out there at once.",
			action: "Revoke",
			run: async () => {
				await api(`/cli-logins/${login.tokenId}`, { method: "DELETE", body: "{}" });
				await refresh();
			},
		});
	return (
		<>
			{error && <p className="sheet-note">Couldn't load your CLI logins.</p>}
			<div id="cli-logins" className="settings-card">
				{(data ?? []).map((login) => (
					<div key={login.tokenId} className="setting" data-login={login.tokenId}>
						<RowTile icon={TERMINAL_ICON} online={login.online} />
						<span className="setting-text">
							<span className="device-name">{login.label}</span>
							<small>{loginAbout(login, now)}</small>
						</span>
						<button type="button" className="ghost danger" aria-label={`Revoke ${login.label}`} onClick={() => revoke(login)}>
							Revoke
						</button>
					</div>
				))}
				<button type="button" id="cli-login-add" className="setting setting-link" onClick={() => setAdding(true)}>
					<RowTile icon={PLUS_ICON} add />
					<span className="setting-text">
						<span>Sign in CLI</span>
						<small>Approve the code pt login shows</small>
					</span>
				</button>
			</div>
			<CliLoginSheet open={onSettings && adding} onClose={() => setAdding(false)} />
		</>
	);
}

function CliLoginSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
	const [claim, setClaim] = useState<PairClaim>();
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<string>();
	const codeField = useRef<HTMLInputElement>(null);
	const review = useRef<HTMLFormElement>(null);

	useEffect(() => {
		if (!open) return;
		setClaim(undefined);
		setFailure(undefined);
		if (codeField.current) codeField.current.value = "";
		requestAnimationFrame(() => codeField.current?.focus());
	}, [open]);

	const run = async (work: () => Promise<void>) => {
		setBusy(true);
		setFailure(undefined);
		try {
			await work();
		} catch (failed) {
			setFailure((failed as Error).message);
		} finally {
			setBusy(false);
		}
	};
	const ask = <T,>(action: string, code: string) => api<T>(`/cli-logins/${action}`, { method: "POST", body: JSON.stringify({ code }) });
	const check = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const code = typedCode(codeField.current?.value ?? "");
		if (code === undefined) return setFailure("A code is eight letters and digits, like ABCD-2345.");
		void run(async () => {
			const seen = await ask<PairClaim>("check", code);
			if (seen.approved) throw new Error("This code was approved already.");
			// Shown first: what isn't there yet takes no focus.
			flushSync(() => setClaim(seen));
			// Before its buttons, so that what asks and the warning are read first.
			review.current?.focus();
		});
	};
	const approve = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (!claim) return;
		void run(async () => {
			await ask("approve", claim.code);
			onClose();
			toast("info", "Approved. pt signs in within a few seconds.");
			setTimeout(() => void refresh(), COLLECTED_MS);
		});
	};
	const refuse = () =>
		void run(async () => {
			if (claim) await ask("refuse", claim.code);
			onClose();
			toast("info", "Refused. That code can't sign in now.");
		});
	const back = () => {
		setFailure(undefined);
		flushSync(() => setClaim(undefined));
		codeField.current?.focus();
	};

	const error = (
		<p className="connector-error" role="alert" hidden={failure === undefined}>
			{failure}
		</p>
	);
	return (
		<Dialog open={open} onClose={onClose} closeOnBackdrop id="cli-login" className="sheet modal add-machine" aria-labelledby="cli-login-title">
			<header className="panel-head">
				<button type="button" id="cli-login-back" className="icon-button" aria-label="Back" title="Back" hidden={claim === undefined} onClick={back}>
					<Icon path={BACK_ICON} size={20} />
				</button>
				<h2 id="cli-login-title">{claim ? "Approve this login?" : "Sign in CLI"}</h2>
				<button type="button" id="cli-login-close" className="icon-button" aria-label="Close" title="Close" onClick={onClose}>
					<Icon path={CLOSE_ICON} size={20} />
				</button>
			</header>
			<div className="modal-body">
				<form id="cli-login-code" className="connector-form settings-card" noValidate hidden={claim !== undefined} onSubmit={check} aria-busy={busy}>
					<label>
						Code
						<input ref={codeField} name="code" className="pair-code" placeholder="ABCD-2345" maxLength={32} autoComplete="off" autoCapitalize="characters" spellCheck={false} />
					</label>
					{claim === undefined && error}
					<button type="submit" className="primary" disabled={busy}>
						Next
					</button>
				</form>
				{claim && (
					<form ref={review} id="cli-login-review" tabIndex={-1} aria-labelledby="cli-login-title" aria-describedby="cli-login-facts cli-login-warning" className="connector-form settings-card" noValidate onSubmit={approve} aria-busy={busy}>
						<PairFacts id="cli-login-facts" claim={claim} />
						<p id="cli-login-warning" className="pair-warning">Only approve a code your own terminal is showing now. It will be able to chat and approve requests as you.</p>
						{error}
						<div className="pair-actions">
							<button type="button" className="ghost danger" disabled={busy} onClick={refuse}>
								Not mine
							</button>
							<button type="submit" className="primary" disabled={busy}>
								Approve
							</button>
						</div>
					</form>
				)}
			</div>
		</Dialog>
	);
}
