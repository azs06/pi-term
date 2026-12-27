/*
 * Where the cloud machine runs (src/cloud/sandbox.ts): Cloudflare, built in, or the user's own account at another
 * provider. The server says which there are and what each needs, so a new one shows here by itself. A key typed here is
 * sent once and never comes back.
 */
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useRef, useState } from "react";
import { toast } from "../../lib/toast.ts";
import { dollars, sandboxSizeLabel } from "../../state.js";
import { api, qk, queryClient } from "../../store/queries.ts";
import { askToConfirm } from "../common/confirm.ts";
import { PLUS_ICON } from "../common/icons.ts";
import { ENCRYPTION_COMMAND } from "./Connectors.tsx";
import { CopyRow } from "./CopyRow.tsx";
import { RowTile } from "./RowTile.tsx";
import { type SandboxAnswer, type SandboxProvider, type SandboxSize, hourlyWords, sandboxQuery } from "./types.ts";

type Sandbox = Extract<SandboxAnswer, { configured: true }>;

const PUBLISH_COMMAND = "npm run image -- --public ghcr.io/OWNER/pi-term-runner";

/** What to say while the machine is still up somewhere other than where its next start goes. */
export function movingWords(sandbox: Sandbox): string | undefined {
	if (sandbox.running === null || sandbox.running === sandbox.chosen) return undefined;
	const label = (id: string) => sandbox.providers.find((each) => each.id === id)?.label ?? id;
	return `The cloud machine is still running on ${label(sandbox.running)}. Its next start is on ${label(sandbox.chosen)}.`;
}

const SIZE_WORDS: Record<string, string> = {
	tiny: "Light work: notes, small scripts",
	standard: "Most work",
	large: "Big builds and test suites",
};

/** What to say while the machine is up at another size than its next start gets. */
export function resizingWords({ size, runningSize }: Pick<Sandbox, "size" | "runningSize">): string | undefined {
	if (runningSize === null || runningSize === size) return undefined;
	return `The one running now is ${sandboxSizeLabel(runningSize)}. It stops once nothing uses it, and the next start is ${sandboxSizeLabel(size)}.`;
}

/** A setup command with what has been typed so far: `{app}` is the field of that name. */
export function commandWith(command: string, typed: Record<string, string>): string {
	return command.replace(/\{(\w+)\}/g, (_match, name: string) => typed[name]?.trim() || name.toUpperCase());
}

/** Change it, and show the server's answer. */
async function change(path: string, method: "PUT" | "DELETE", body?: unknown): Promise<Sandbox> {
	const answer = await api<Sandbox>(path, { method, ...(body !== undefined && { body: JSON.stringify(body) }) });
	queryClient.setQueryData(qk.sandbox, answer);
	return answer;
}

export function SandboxSection({ open }: { open: boolean }) {
	const { data, error } = useQuery(sandboxQuery(open));
	const [failure, setFailure] = useState<string>();
	const sandbox = data?.configured ? data : undefined;
	const added = sandbox?.providers.filter((each) => each.state !== "off") ?? [];
	const more = sandbox?.providers.filter((each) => each.state === "off") ?? [];
	const moving = sandbox && movingWords(sandbox);
	const resizing = sandbox && resizingWords(sandbox);
	const problem = failure ?? (error === null ? undefined : `Couldn't load: ${error.message}`);
	return (
		<>
		<section id="setting-sandbox" data-page="sandbox" aria-labelledby="sandbox-title">
			<h2 id="sandbox-title" className="settings-head">
				Sandbox
			</h2>
			<p className="sheet-note">
				{data?.configured === false
					? "This deployment has no cloud machine."
					: "Where the cloud machine runs. The agent works on it when your computers are asleep. What it keeps goes with it wherever it starts next."}
				{moving !== undefined && ` ${moving}`}
			</p>
			{problem !== undefined && (
				<p id="sandbox-error" className="connector-error" role="alert">
					{problem}
				</p>
			)}
			{sandbox && (
				<>
					<ul id="sandbox-list" className="connectors-list settings-card">
						{added.map((provider) => (
							<ProviderRow key={provider.id} provider={provider} sandbox={sandbox} failed={setFailure} />
						))}
					</ul>
					{more.length > 0 && !sandbox.hasImage && (
						<div className="settings-card">
							<p className="sheet-note">{`${listed(more.map((each) => each.label))} can run it too, on your own account, once they can get the machine's image. Publish it once from your PiTerm folder, then commit and deploy.`}</p>
							<div className="connector-form">
								<CopyRow label="Terminal" value={PUBLISH_COMMAND} />
							</div>
						</div>
					)}
					{sandbox.hasImage && more.map((provider) => <ProviderAdd key={provider.id} provider={provider} canStoreKeys={sandbox.canStoreKeys} />)}
				</>
			)}
		</section>
		{sandbox && sandbox.sizes.length > 1 && (
			<section id="setting-sandbox-size" data-page="sandbox" aria-labelledby="sandbox-size-title">
				<h2 id="sandbox-size-title" className="settings-head">
					Size
				</h2>
				<p className="sheet-note">
					Choose a size for one message with @sandbox-tiny, @sandbox-standard or @sandbox-large. This moves the chat to the cloud machine until you move it back. If you tag agents, only their chats move. You can set an agent's size on its page. Otherwise it can pick a size for the task. You pay only while the machine is on. It stops after 5 minutes of inactivity or at its time limit.
					{resizing !== undefined && ` ${resizing}`}
				</p>
				<ul id="sandbox-sizes" className="connectors-list settings-card">
					{sandbox.sizes.map((each) => (
						<SizeRow key={each.id} size={each} sandbox={sandbox} failed={setFailure} />
					))}
				</ul>
			</section>
		)}
		</>
	);
}

function SizeRow({ size: { id, size, hourly, mostUsd }, sandbox, failed }: { size: SandboxSize; sandbox: Sandbox; failed: (text: string | undefined) => void }) {
	const [busy, setBusy] = useState(false);
	const label = sandboxSizeLabel(id);
	const use = async () => {
		setBusy(true);
		failed(undefined);
		try {
			await change("/sandbox", "PUT", { size: id });
			toast("success", `The cloud machine starts at ${label} from now on.`);
		} catch (error) {
			failed((error as Error).message);
		} finally {
			setBusy(false);
		}
	};
	return (
		<li className="connector" data-size={id}>
			<div className="setting">
				<RowTile letter={label} online={sandbox.runningSize === id} />
				<span className="setting-text">
					<span>{label}</span>
					<small>{`${hourlyWords(hourly)}, up to about ${dollars(mostUsd)} a start`.replace(/^a/, "A")}</small>
					<small>{size}</small>
					<small>{SIZE_WORDS[id]}</small>
				</span>
				{sandbox.size === id ? (
					<span className="setting-value">In use</span>
				) : (
					<button type="button" className="ghost" aria-label={`Use ${label}`} disabled={busy} onClick={() => void use()}>
						Use
					</button>
				)}
			</div>
		</li>
	);
}

const listed = (names: string[]) => new Intl.ListFormat("en", { type: "conjunction" }).format(names);

function ProviderRow({ provider, sandbox, failed }: { provider: SandboxProvider; sandbox: Sandbox; failed: (text: string | undefined) => void }) {
	const [busy, setBusy] = useState(false);
	const { id, label, about, size, lifetime, hourly, state, reason, update, setup } = provider;
	const chosen = sandbox.chosen === id;
	const act = async (run: () => Promise<unknown>, done?: string) => {
		setBusy(true);
		failed(undefined);
		try {
			await run();
			if (done !== undefined) toast("success", done);
		} catch (error) {
			failed((error as Error).message);
		} finally {
			setBusy(false);
		}
	};
	return (
		<li className="connector" data-provider={id}>
			<div className="setting">
				<RowTile letter={label} online={sandbox.running === id} />
				<span className="setting-text">
					<span>{label}</span>
					<small>{about}</small>
					<small>{`${size}, up to ${lifetime} at a time, ${hourlyWords(hourly)}`}</small>
					{state === "building" && <small>Getting its copy of the machine ready. This takes a few minutes.</small>}
					{state === "failed" && <small className="setting-blocked">{`Its copy of the machine couldn't be made: ${reason}`}</small>}
					{update !== undefined && update.failed === undefined && <small>Getting a newer copy of the machine ready. It starts from the last one until then.</small>}
					{update?.failed !== undefined && <small className="setting-blocked">{`Its copy of the machine couldn't be updated: ${update.failed}. It still starts from the last one.`}</small>}
				</span>
				{chosen && <span className="setting-value">In use</span>}
				{!chosen && state === "ready" && (
					<button type="button" className="ghost" aria-label={`Use ${label}`} disabled={busy} onClick={() => void act(() => change("/sandbox", "PUT", { provider: id }), `The cloud machine starts on ${label} from now on.`)}>
						Use
					</button>
				)}
				{(state === "failed" || update?.failed !== undefined) && (
					<button type="button" className="ghost" aria-label={update === undefined ? undefined : `Try updating ${label} again`} disabled={busy} onClick={() => void act(() => change(`/sandbox/providers/${id}`, "PUT", { config: valuesOf(setup) }))}>
						Try again
					</button>
				)}
				{setup && (
					<button
						type="button"
						className="ghost danger"
						aria-label={`Remove ${label}`}
						onClick={() =>
							askToConfirm({
								title: `Remove ${label}?`,
								body: `PiTerm forgets its key.${chosen ? " The cloud machine starts on Cloudflare from now on." : ""}${sandbox.running === id ? " The one running there stops as usual." : ""} Nothing at ${label} is deleted.`,
								action: "Remove",
								run: () => change(`/sandbox/providers/${id}`, "DELETE"),
							})
						}
					>
						Remove
					</button>
				)}
			</div>
			{setup && (
				<details className="connector-tools">
					<summary>Change its details</summary>
					<ProviderForm provider={provider} canStoreKeys={sandbox.canStoreKeys} />
				</details>
			)}
		</li>
	);
}

function ProviderAdd({ provider, canStoreKeys }: { provider: SandboxProvider; canStoreKeys: boolean }) {
	return (
		<details className="connector-add settings-card" data-provider={provider.id}>
			<summary>
				<RowTile icon={PLUS_ICON} add />
				<span className="setting-text">
					<span>{`Set up ${provider.label}`}</span>
					<small>{`${provider.about}, ${hourlyWords(provider.hourly)}`}</small>
				</span>
			</summary>
			<ProviderForm provider={provider} canStoreKeys={canStoreKeys} />
		</details>
	);
}

const valuesOf = (setup: SandboxProvider["setup"]): Record<string, string> => Object.fromEntries((setup?.fields ?? []).map(({ name, value }) => [name, value ?? ""]));

function ProviderForm({ provider: { id, label, state, setup }, canStoreKeys }: { provider: SandboxProvider; canStoreKeys: boolean }) {
	const form = useRef<HTMLFormElement>(null);
	const [typed, setTyped] = useState(() => valuesOf(setup));
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<string>();
	if (setup === undefined) return null;
	const isNew = state === "off";
	const send = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const key = form.current?.elements.namedItem("key") as HTMLInputElement;
		setBusy(true);
		setFailure(undefined);
		try {
			await change(`/sandbox/providers/${id}`, "PUT", { config: typed, key: key.value });
			key.value = "";
			toast("success", isNew ? `${label} is set up.` : `${label} is updated.`);
		} catch (error) {
			setFailure((error as Error).message);
		} finally {
			setBusy(false);
		}
	};
	return (
		<form className="connector-form" noValidate ref={form} onSubmit={send}>
			{setup.fields.map((field) => (
				<label key={field.name}>
					{field.label}
					<input name={field.name} required value={typed[field.name] ?? ""} placeholder={field.placeholder} autoComplete="off" autoCapitalize="off" spellCheck={false} onChange={(event) => setTyped({ ...typed, [field.name]: event.currentTarget.value })} />
					{field.hint && <small>{field.hint}</small>}
				</label>
			))}
			{setup.steps.map((step) => (
				<div key={step.text} className="sandbox-step">
					<p>{step.text}</p>
					{step.command !== undefined && <CopyRow label="Terminal" value={commandWith(step.command, typed)} />}
				</div>
			))}
			<label>
				{setup.key.label}
				<input name="key" type="password" required={isNew} placeholder={isNew ? setup.key.placeholder : "Leave empty to keep the one saved"} autoComplete="off" disabled={!canStoreKeys} />
				<small>{canStoreKeys ? setup.key.hint : "Keys need an encryption key first. Run this once in your PiTerm folder:"}</small>
			</label>
			{!canStoreKeys && <CopyRow label="Terminal" value={ENCRYPTION_COMMAND} />}
			{failure !== undefined && (
				<p className="connector-error" role="alert">
					{failure}
				</p>
			)}
			<button type="submit" className="primary" disabled={busy || !canStoreKeys}>
				{busy ? `Checking with ${label}…` : isNew ? `Set up ${label}` : "Save"}
			</button>
		</form>
	);
}
