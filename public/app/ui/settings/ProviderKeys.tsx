import { queryOptions, useQuery } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { toast } from "../../lib/toast.ts";
import { api, qk, queryClient } from "../../store/queries.ts";
import { LOCK_ICON } from "../common/icons.ts";
import { RowTile } from "./RowTile.tsx";

/** A connector's credential, of the same list, says what it is listed under; a model provider's key has no group. */
export type GroupedKey = ProviderKey & { group?: string };

/** GET /provider-keys (src/provider-keys.ts): where each provider's key is set, never the key. */
export type ProviderKey = { id: string; label: string; set: "settings" | "secret" | null; ends?: string; unreadable?: boolean };
export type ProviderKeysAnswer = { providers: ProviderKey[]; canStore: boolean; restarting: boolean };

export const providerKeysQuery = (open: boolean) => queryOptions({ queryKey: qk.providerKeys, queryFn: () => api<ProviderKeysAnswer>("/provider-keys"), enabled: open });

/** A provider's line under its name. */
export function keyState(provider: ProviderKey): string {
	if (provider.unreadable) return "Can't be read · set it again";
	if (provider.set === "settings") return provider.ends ? `Set here · ends in ${provider.ends}` : "Set here";
	return provider.set === "secret" ? "Set as a Worker secret" : "Not set";
}

/**
 * Model providers' API keys: set one here and its models appear, with no deploy. On the Connectors page
 * (`page="connectors"`), the connectors' credentials of the same store instead.
 */
export function ProviderKeysSection({ open, page = "models" }: { open: boolean; page?: "models" | "connectors" }) {
	const { data, error } = useQuery(providerKeysQuery(open));
	const [editing, setEditing] = useState<string>();
	const [key, setKey] = useState("");
	const [busy, setBusy] = useState(false);
	const done = (answer: ProviderKeysAnswer) => {
		queryClient.setQueryData(qk.providerKeys, answer);
		setEditing(undefined);
		setKey("");
		// The agent starts again to use it; the lists that depend on it are read again once it has.
		if (answer.restarting) setTimeout(() => void queryClient.invalidateQueries({ queryKey: qk.advisorModel }), 3_000);
	};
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
	const keys: GroupedKey[] | undefined = data?.providers;
	return (
		<section data-page={page} aria-labelledby={page === "models" ? "provider-keys-title" : "connector-keys-title"}>
			<h2 id={page === "models" ? "provider-keys-title" : "connector-keys-title"} className="settings-head">
				{page === "models" ? "API keys" : "Keys"}
			</h2>
			{error ? <p className="sheet-note">Couldn't load them.</p> : data && !data.canStore ? <p className="sheet-note">Set the CONNECTORS_KEY secret to keep keys here.</p> : null}
			<div className="settings-card">
				{keys
					?.filter((each) => (each.group === undefined) === (page === "models"))
					.map((provider) =>
					editing === provider.id ? (
						<form key={provider.id} className="setting provider-key-form" onSubmit={(event) => save(event, provider.id)}>
							<input type="password" autoComplete="off" spellCheck={false} aria-label={provider.group === undefined ? `${provider.label} API key` : provider.label} placeholder={provider.group === undefined ? `${provider.label} API key` : provider.label} value={key} onChange={(event) => setKey(event.target.value)} autoFocus />
							<button type="submit" className="primary" disabled={busy || key.trim() === ""}>
								Save
							</button>
							<button type="button" disabled={busy} onClick={() => (setEditing(undefined), setKey(""))}>
								Cancel
							</button>
						</form>
					) : (
						<div key={provider.id} className="setting" data-provider={provider.id} data-group={provider.group}>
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
							<button type="button" disabled={busy || data?.canStore !== true} onClick={() => (setEditing(provider.id), setKey(""))}>
								{provider.set === "settings" ? "Replace" : "Set"}
							</button>
						</div>
					),
				)}
			</div>
		</section>
	);
}
