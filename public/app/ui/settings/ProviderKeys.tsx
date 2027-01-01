import { queryOptions, useQuery } from "@tanstack/react-query";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { toast } from "../../lib/toast.ts";
import { api, qk, queryClient } from "../../store/queries.ts";
import { LOCK_ICON } from "../common/icons.ts";
import { RowTile } from "./RowTile.tsx";

/** GET /provider-keys (src/provider-keys.ts): where each provider's key is set, never the key. */
export type ProviderKey = { id: string; label: string; set: "settings" | "secret" | null; ends?: string; unreadable?: boolean };
/** `pending`: a change the agent hasn't started again over yet (it does once nothing is running). */
export type ProviderKeysAnswer = { providers: ProviderKey[]; canStore: boolean; pending: boolean };

/** How often the keys are asked for again while a change waits. A test shortens it. */
export const keysPoll = { ms: 3_000 };

/** Asked again every few seconds while a change waits, so the page sees it taken up. */
export const providerKeysQuery = (open: boolean) =>
	queryOptions({ queryKey: qk.providerKeys, queryFn: () => api<ProviderKeysAnswer>("/provider-keys"), enabled: open, refetchInterval: (query) => (query.state.data?.pending ? keysPoll.ms : false) });

/** A provider's line under its name. */
export function keyState(provider: ProviderKey): string {
	if (provider.unreadable) return "Can't be read · set it again";
	if (provider.set === "settings") return `Set here · ends in ${provider.ends ?? "…"}`;
	return provider.set === "secret" ? "Set as a Worker secret" : "Not set";
}

/** Model providers' API keys: set one here and its models appear, with no deploy. */
export function ProviderKeysSection({ open }: { open: boolean }) {
	const { data, error } = useQuery(providerKeysQuery(open));
	const [editing, setEditing] = useState<string>();
	const [key, setKey] = useState("");
	const [busy, setBusy] = useState(false);
	const done = async (answer: ProviderKeysAnswer) => {
		// A read still on its way was asked before the change: its answer must not take this one's place.
		await queryClient.cancelQueries({ queryKey: qk.providerKeys });
		queryClient.setQueryData(qk.providerKeys, answer);
		setEditing(undefined);
		setKey("");
	};
	// The agent started again over a change: the lists that depend on the keys are read again.
	const pending = data?.pending === true;
	const waited = useRef(false);
	useEffect(() => {
		if (waited.current && !pending) void queryClient.invalidateQueries({ queryKey: qk.advisorModel });
		waited.current = pending;
	}, [pending]);
	const ask = (request: Promise<ProviderKeysAnswer>) => {
		setBusy(true);
		request
			.then(done)
			.catch((failure: unknown) => toast("error", failure instanceof Error ? failure.message : "Not saved."))
			.finally(() => setBusy(false));
	};
	const save = (event: FormEvent, id: string) => {
		event.preventDefault();
		ask(api<ProviderKeysAnswer>("/provider-keys", { method: "PUT", body: JSON.stringify({ id, key }) }));
	};
	return (
		<section data-page="models" aria-labelledby="provider-keys-title">
			<h2 id="provider-keys-title" className="settings-head">
				API keys
			</h2>
			{error ? <p className="sheet-note">Couldn't load them.</p> : data && !data.canStore ? <p className="sheet-note">Set the CONNECTORS_KEY secret to keep keys here.</p> : pending ? <p className="sheet-note" role="status">Applies when the current work ends.</p> : null}
			<div className="settings-card">
				{data?.providers.map((provider) =>
					editing === provider.id ? (
						<form key={provider.id} className="setting provider-key-form" onSubmit={(event) => save(event, provider.id)}>
							<input type="password" autoComplete="off" spellCheck={false} aria-label={`${provider.label} API key`} placeholder={`${provider.label} API key`} value={key} onChange={(event) => setKey(event.target.value)} autoFocus />
							<button type="submit" className="primary" disabled={busy || key.trim() === ""}>
								Save
							</button>
							<button type="button" disabled={busy} onClick={() => (setEditing(undefined), setKey(""))}>
								Cancel
							</button>
						</form>
					) : (
						<div key={provider.id} className="setting" data-provider={provider.id}>
							<RowTile icon={LOCK_ICON} />
							<span className="setting-text">
								<span>{provider.label}</span>
								<small>{keyState(provider)}</small>
							</span>
							{provider.set === "settings" && (
								<button type="button" className="danger" disabled={busy} onClick={() => ask(api<ProviderKeysAnswer>(`/provider-keys?id=${encodeURIComponent(provider.id)}`, { method: "DELETE" }))}>
									Remove
								</button>
							)}
							<button type="button" disabled={busy || !data.canStore} onClick={() => (setEditing(provider.id), setKey(""))}>
								{provider.set === "settings" ? "Replace" : "Set"}
							</button>
						</div>
					),
				)}
			</div>
		</section>
	);
}
