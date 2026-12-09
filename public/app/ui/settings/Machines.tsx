/*
 * Settings → Machines (General): the user's paired machines, and Add machine, which approves a new machine's pairing
 * code (docs/multi-device.md, PR5; the words and checks are pairing.ts). The sheet goes code, then review (what the
 * machine said of itself, where it asked from, a name and a preset, none chosen for the user), then done. Approving
 * mints nothing here: the machine collects its credential itself, so no credential reaches this page.
 */
import { type FormEvent, useEffect, useRef, useState } from "react";
import { toast } from "../../lib/toast.ts";
import { useConv, useTab } from "../../store/hooks.ts";
import { api, type ApiError } from "../../store/queries.ts";
import type { Runner } from "../../store/types.ts";
import { Dialog } from "../common/Dialog.tsx";
import { Icon } from "../common/Icon.tsx";
import { BACK_ICON, CLOSE_ICON, CLOUD_ICON, DEVICE_ICON, PLUS_ICON } from "../common/icons.ts";
import { claimWords, machineRows, PAIR_COMMAND, type PairClaim, PRESETS, type Preset, typedCode } from "./pairing.ts";

function MachineFolders({ runner }: { runner: Runner }) {
	const [path, setPath] = useState("");
	const [access, setAccess] = useState<"read-write" | "read">("read-write");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const folders = runner.folders ?? [];
	const canEdit = runner.online;

	const grant = async (targetPath: string, mode: "read-write" | "read") => {
		const trimmed = targetPath.trim();
		if (!trimmed) return setError("Enter a folder path (e.g. ~/pi-term-sessions or ~/code).");
		setBusy(true);
		setError(undefined);
		try {
			const res = await api<{ warnings?: string[] }>(`/machines/${encodeURIComponent(runner.runnerId)}/folders`, {
				method: "POST",
				body: JSON.stringify({ path: trimmed, access: mode }),
			});
			setPath("");
			const warn = res.warnings?.[0];
			toast("info", warn ? `Granted ${trimmed} (${mode}). ${warn}` : `Granted ${trimmed} (${mode}).`);
		} catch (failed) {
			setError((failed as Error).message);
		} finally {
			setBusy(false);
		}
	};

	const normFolder = (p: string) => (p.length > 1 ? p.replace(/\/+$/, "") : p);
	const withinFolder = (child: string, parent: string) => {
		const c = normFolder(child);
		const p = normFolder(parent);
		return c !== p && (p === "/" ? c.startsWith("/") : c.startsWith(`${p}/`));
	};

	const remove = async (folder: { path: string; access: "read" | "read-write" }) => {
		if (folder.access === "read") {
			const writableParent = folders.find((other) => other.access === "read-write" && withinFolder(folder.path, other.path));
			if (
				writableParent !== undefined &&
				typeof window !== "undefined" &&
				!window.confirm(`Removing the read-only rule on ${folder.path} will make it writable via ${writableParent.path}. Continue?`)
			) {
				return;
			}
		}
		setBusy(true);
		setError(undefined);
		try {
			const res = await api<{ warnings?: string[] }>(`/machines/${encodeURIComponent(runner.runnerId)}/folders`, {
				method: "DELETE",
				body: JSON.stringify({ path: folder.path }),
			});
			const warn = res.warnings?.[0];
			toast("info", warn ? `Removed ${folder.path}. ${warn}` : `Removed ${folder.path}.`);
		} catch (failed) {
			setError((failed as Error).message);
		} finally {
			setBusy(false);
		}
	};

	const onSubmit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		void grant(path, access);
	};

	return (
		<div className="machine-folders-editor">
			{folders.length > 0 && (
				<div className="machine-folder-pills">
					{folders.map((folder) => {
						const isWorkspace = folder.path.replace(/\/+$/, "") === "~/workspace";
						return (
							<span key={folder.path} className="tag tag-wide tag-small machine-folder-pill" title={folder.note ?? `${folder.path} (${folder.access})`}>
								<code>{folder.path}</code>
								<span className="machine-folder-mode">{folder.access}</span>
								{canEdit && !isWorkspace && (
									<button
										type="button"
										className="machine-folder-remove"
										aria-label={`Remove ${folder.path}`}
										disabled={busy}
										onClick={() => void remove(folder)}
									>
										×
									</button>
								)}
							</span>
						);
					})}
				</div>
			)}
			{canEdit && !runner.restricted && runner.canHostSessions === false && (
				<div className="machine-folder-quick">
					<button type="button" className="action-pill" disabled={busy} onClick={() => void grant("~/pi-term-sessions", "read-write")}>
						Grant ~/pi-term-sessions (working folder)
					</button>
				</div>
			)}
			{canEdit && (
				<form className="machine-folder-form" onSubmit={onSubmit}>
					<input
						type="text"
						value={path}
						onChange={(e) => setPath(e.currentTarget.value)}
						placeholder="Add folder (e.g. ~/code or ~/pi-term-sessions)"
						aria-label={`Add folder on ${runner.name ?? runner.hostname}`}
						disabled={busy}
						spellCheck={false}
					/>
					<select value={access} onChange={(e) => setAccess(e.currentTarget.value as "read-write" | "read")} aria-label="Folder access mode" disabled={busy}>
						<option value="read-write">read-write</option>
						<option value="read">read-only</option>
					</select>
					<button type="submit" className="action-pill" disabled={busy}>
						Grant
					</button>
				</form>
			)}
			{error && (
				<small className="machine-folder-error" role="alert">
					{error}
				</small>
			)}
		</div>
	);
}

export function MachinesSection() {
	const runners = useConv((c) => c.runners);
	const onSettings = useTab() === "settings";
	const [adding, setAdding] = useState(false);
	const rows = machineRows(runners);
	const byId = new Map(runners.map((r) => [r.runnerId, r]));
	return (
		<section data-page="general" aria-labelledby="machines-title">
			<h2 id="machines-title" className="settings-head">
				Machines
			</h2>
			<div id="machines-list" className="settings-card">
				{rows.map((row) => {
					const runner = byId.get(row.id);
					const online = Boolean(runner?.online);
					const isCloud = row.id === "cloud";
					return (
						<div key={row.id} className="setting machine-row" data-machine={row.id} data-online={online ? "true" : undefined}>
							<span className="setting-icon-tile" data-online={online ? "true" : undefined} aria-hidden="true">
								<Icon path={isCloud ? CLOUD_ICON : DEVICE_ICON} size={18} />
							</span>
							<span className="setting-text">
								<span className="machine-name">{row.name}</span>
								<small>{row.about}</small>
								{runner ? (
									<MachineFolders runner={runner} />
								) : (
									row.folders && <small className="machine-folders">{row.folders}</small>
								)}
								{row.sessionHint && !runner?.online && <small className="machine-session-hint">{row.sessionHint}</small>}
							</span>
							{online && (
								<span className="setting-live-pill">
									<span className="setting-live-dot" aria-hidden="true" />
									Online
								</span>
							)}
						</div>
					);
				})}
				<button type="button" id="machine-add" className="setting setting-link" onClick={() => setAdding(true)}>
					<span className="setting-icon-tile setting-icon-add" aria-hidden="true">
						<Icon path={PLUS_ICON} size={18} />
					</span>
					<span className="setting-text">
						<span>Add machine</span>
						<small>Approve the code a new machine shows</small>
					</span>
				</button>
			</div>
			<AddMachineSheet open={onSettings && adding} onClose={() => setAdding(false)} />
		</section>
	);
}

type Pane = "code" | "review" | "done";

/** #add-machine: a new machine's code, then what it is and what it may do, then approved. Exported for its tests. */
export function AddMachineSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
	const [pane, setPane] = useState<Pane>("code");
	const [claim, setClaim] = useState<PairClaim>();
	const [name, setName] = useState("");
	const [preset, setPreset] = useState<Preset>();
	/** The server said the name's id is a paired machine's: approving again replaces its credential. */
	const [replacing, setReplacing] = useState<string>();
	const [done, setDone] = useState<{ name: string; preset: Preset; replaced: boolean }>();
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<string>();
	const codeField = useRef<HTMLInputElement>(null);
	const nameField = useRef<HTMLInputElement>(null);

	// Each opening starts at the code, with nothing of a code before it.
	useEffect(() => {
		if (!open) return;
		setPane("code");
		setClaim(undefined);
		setPreset(undefined);
		setReplacing(undefined);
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
	const check = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const code = typedCode(codeField.current?.value ?? "");
		if (code === undefined) return setFailure("A code is eight letters and digits, like ABCD-2345.");
		void run(async () => {
			const seen = await api<PairClaim>("/pairing/check", { method: "POST", body: JSON.stringify({ code }) });
			if (seen.approved) throw new Error("This code was approved already.");
			setClaim(seen);
			setName(seen.host ?? "");
			setPreset(undefined);
			setReplacing(undefined);
			setPane("review");
			requestAnimationFrame(() => nameField.current?.focus());
		});
	};
	const approve = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (!claim || !preset) return;
		const named = name.trim();
		if (!named) return setFailure("Give the machine a name.");
		void run(async () => {
			try {
				await api("/pairing/approve", { method: "POST", body: JSON.stringify({ code: claim.code, name: named, preset, ...(replacing === named && { replace: true }) }) });
			} catch (failed) {
				// Its id is a paired machine's: say so, and Approve again replaces it.
				if ((failed as ApiError).status === 409 && /replace/.test((failed as Error).message)) setReplacing(named);
				throw failed;
			}
			setDone({ name: named, preset, replaced: replacing === named });
			setPane("done");
		});
	};
	const refuse = () =>
		void run(async () => {
			if (claim) await api("/pairing/refuse", { method: "POST", body: JSON.stringify({ code: claim.code }) });
			onClose();
			toast("info", "Refused. That code can't pair a machine now.");
		});

	// Back to the code: the review's error, and its offer to replace a paired machine, were about that code's machine.
	const back = () => {
		setFailure(undefined);
		setReplacing(undefined);
		setPane("code");
	};

	const words = claim ? claimWords(claim) : undefined;
	const title = pane === "review" ? "Approve this machine?" : pane === "done" ? "Machine approved" : "Add machine";
	return (
		<Dialog open={open} onClose={onClose} closeOnBackdrop id="add-machine" className="sheet modal add-machine" aria-labelledby="add-machine-title">
			<header className="panel-head">
				<button type="button" id="add-machine-back" className="icon-button" aria-label="Back" title="Back" hidden={pane !== "review"} onClick={back}>
					<Icon path={BACK_ICON} size={20} />
				</button>
				<h2 id="add-machine-title">{title}</h2>
				<button type="button" id="add-machine-close" className="icon-button" aria-label="Close" title="Close" onClick={onClose}>
					<Icon path={CLOSE_ICON} size={20} />
				</button>
			</header>
			<div className="modal-body">
				<form id="add-machine-code" className="connector-form settings-card" noValidate hidden={pane !== "code"} onSubmit={check} aria-busy={busy}>
					<p className="sheet-note">
						On the new machine, in its pi-term folder, run <code>{PAIR_COMMAND}</code>. It shows a code for 10 minutes.
					</p>
					<label>
						Code
						<input ref={codeField} name="code" className="pair-code" placeholder="ABCD-2345" maxLength={32} autoComplete="off" autoCapitalize="characters" spellCheck={false} />
					</label>
					<p className="connector-error" role="alert" hidden={pane !== "code" || failure === undefined}>
						{failure}
					</p>
					<button type="submit" className="primary" disabled={busy}>
						Next
					</button>
				</form>
				{pane === "review" && claim && words && (
					<form id="add-machine-review" className="connector-form settings-card" noValidate onSubmit={approve} aria-busy={busy}>
						<dl className="pair-facts">
							<dt>Code</dt>
							<dd className="pair-code">{claim.code}</dd>
							<dt>It says it is</dt>
							<dd>{words.said}</dd>
							<dt>From</dt>
							<dd>
								{words.from}
								{words.you && <small data-same={words.same ? "" : undefined}>{words.you}</small>}
							</dd>
						</dl>
						<p className="pair-warning">Only approve a code that a machine of yours is showing you now. Someone who sends you a code is asking for access to your agent.</p>
						<label>
							Name
							<input ref={nameField} name="name" maxLength={64} autoComplete="off" value={name} onChange={(event) => setName(event.currentTarget.value)} />
							<small>How the app and the agent call it.</small>
						</label>
						<div className="pair-presets machine-options" role="radiogroup" aria-labelledby="pair-presets-label">
							<span id="pair-presets-label" className="pair-presets-label">
								What it may do
							</span>
							{PRESETS.map((option) => (
								<div key={option.value} className="machine-option" data-picked={preset === option.value ? "" : undefined}>
									<label>
										<input type="radio" name="preset" value={option.value} checked={preset === option.value} onChange={() => setPreset(option.value)} />
										<span className="machine-option-main">
											<span className="machine-name">{option.label}</span>
											<span className="pair-preset-about">{option.about}</span>
										</span>
									</label>
								</div>
							))}
						</div>
						<p className="connector-error" role="alert" hidden={failure === undefined}>
							{failure}
						</p>
						<div className="pair-actions">
							<button type="button" className="ghost danger" disabled={busy} onClick={refuse}>
								Not mine
							</button>
							<button type="submit" className="primary" disabled={busy || preset === undefined || name.trim() === ""}>
								{replacing === name.trim() && replacing !== "" ? "Replace and approve" : "Approve"}
							</button>
						</div>
					</form>
				)}
				{pane === "done" && done && (
					<div id="add-machine-done" className="settings-card pair-done">
						<p>
							<strong>{done.name}</strong> is approved as {done.preset === "personal" ? "Personal" : "Restricted"}
							{done.replaced ? ", in place of the machine it replaces" : ""}. It picks up its credential and connects within a few seconds, then shows in your Machines.
						</p>
						<button type="button" className="primary" onClick={onClose}>
							Done
						</button>
					</div>
				)}
			</div>
		</Dialog>
	);
}
