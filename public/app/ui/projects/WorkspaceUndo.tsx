import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { toast } from "../../lib/toast.ts";
import { ago, sizeLabel } from "../../state.js";
import { type AgentRecord, agentsQuery } from "../../store/queries.ts";
import { Dialog } from "../common/Dialog.tsx";
import { Icon } from "../common/Icon.tsx";
import { CLOSE_ICON } from "../common/icons.ts";
import { FileText } from "./FileText.tsx";
import { restoreCloudBatch, restoreCloudVersion } from "./folders.ts";
import {
	CLOUD_ROOT,
	type WorkspaceDeletedBatch,
	type WorkspaceVersion,
	workspaceDeleted,
	workspaceReadVersion,
	workspaceVersions,
} from "./workspaceApi.ts";

function shortPath(path: string, base: string): string {
	const prefix = base.endsWith("/") ? base : `${base}/`;
	return path.startsWith(prefix) ? path.slice(prefix.length) : path.startsWith(`${CLOUD_ROOT}/`) ? path.slice(CLOUD_ROOT.length + 1) : path;
}

export function writerLabel(by: string, agents: readonly Pick<AgentRecord, "id" | "name">[]): string | undefined {
	if (by === "user") return "You";
	const name = agents.find((agent) => agent.id === by)?.name?.trim();
	return name || undefined;
}

export function HistoryDialog({ path, open, onClose }: { path: string; open: boolean; onClose: () => void }) {
	const { data: agentsData } = useQuery(agentsQuery);
	const agents = agentsData?.agents ?? [];
	const [versions, setVersions] = useState<readonly WorkspaceVersion[] | undefined>();
	const [error, setError] = useState<string | undefined>();
	const [preview, setPreview] = useState<{ id: number; text?: string; error?: string; loading?: boolean } | undefined>();
	const [restoring, setRestoring] = useState<number | undefined>();

	useEffect(() => {
		if (!open) return;
		let gone = false;
		setVersions(undefined);
		setError(undefined);
		setPreview(undefined);
		workspaceVersions(path).then(
			(list) => !gone && setVersions(list),
			(err: unknown) => !gone && setError(err instanceof Error ? err.message : String(err)),
		);
		return () => {
			gone = true;
		};
	}, [open, path]);

	const openPreview = async (id: number) => {
		if (preview?.id === id && !preview.loading) {
			setPreview(undefined);
			return;
		}
		setPreview({ id, loading: true });
		try {
			const res = await workspaceReadVersion(id);
			setPreview({ id, text: res.text });
		} catch (err) {
			setPreview({ id, error: err instanceof Error ? err.message : String(err) });
		}
	};

	const restore = async (id: number) => {
		setRestoring(id);
		try {
			await restoreCloudVersion(id);
			toast("success", "Restored");
			onClose();
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setRestoring(undefined);
		}
	};

	return (
		<Dialog open={open} onClose={onClose} closeOnBackdrop className="sheet page modal workspace-undo-dialog" aria-labelledby="ws-history-title">
			<header className="panel-head">
				<h2 id="ws-history-title">History</h2>
				<button type="button" className="icon-button" aria-label="Close" onClick={onClose}>
					<Icon path={CLOSE_ICON} size={20} />
				</button>
			</header>
			<div className="modal-body">
				{error && (
					<p className="workspace-undo-error" role="alert">
						{error}
					</p>
				)}
				{versions === undefined && !error ? (
					<p className="sheet-note">Loading…</p>
				) : versions && versions.length === 0 ? (
					<p className="sheet-note">No earlier versions</p>
				) : (
					<ul className="workspace-undo-list">
						{versions?.map((v) => {
							const active = preview?.id === v.id;
							const author = writerLabel(v.by, agents);
							const meta = [sizeLabel(v.size), author].filter(Boolean).join(" · ");
							return (
								<li key={v.id} className="workspace-undo-item">
									<div className="workspace-undo-row">
										<button type="button" className="workspace-undo-pick" aria-expanded={active} onClick={() => void openPreview(v.id)}>
											<span className="workspace-undo-primary">{ago(v.at)}</span>
											<small className="workspace-undo-meta">{meta}</small>
										</button>
										<button type="button" className="action-pill" disabled={restoring !== undefined} onClick={() => void restore(v.id)}>
											{restoring === v.id ? "…" : "Restore"}
										</button>
									</div>
									{active && (
										<div className="workspace-undo-preview">
											{preview.loading ? (
												<p className="sheet-note">Loading…</p>
											) : preview.error ? (
												<p className="sheet-note">{preview.error}</p>
											) : preview.text !== undefined ? (
												<FileText name={path} text={preview.text} source hideBar wrap />
											) : null}
										</div>
									)}
								</li>
							);
						})}
					</ul>
				)}
			</div>
		</Dialog>
	);
}

export function DeletedDialog({ path, open, onClose }: { path: string; open: boolean; onClose: () => void }) {
	const { data: agentsData } = useQuery(agentsQuery);
	const agents = agentsData?.agents ?? [];
	const [batches, setBatches] = useState<readonly WorkspaceDeletedBatch[] | undefined>();
	const [error, setError] = useState<string | undefined>();
	const [restoring, setRestoring] = useState<string | undefined>();

	useEffect(() => {
		if (!open) return;
		let gone = false;
		setBatches(undefined);
		setError(undefined);
		workspaceDeleted(path).then(
			(list) => !gone && setBatches(list),
			(err: unknown) => !gone && setError(err instanceof Error ? err.message : String(err)),
		);
		return () => {
			gone = true;
		};
	}, [open, path]);

	const restore = async (batch: string) => {
		setRestoring(batch);
		try {
			await restoreCloudBatch(batch);
			setBatches((prev) => prev?.filter((b) => b.batch !== batch));
			toast("success", "Restored");
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setRestoring(undefined);
		}
	};

	return (
		<Dialog open={open} onClose={onClose} closeOnBackdrop className="sheet page modal workspace-undo-dialog" aria-labelledby="ws-deleted-title">
			<header className="panel-head">
				<h2 id="ws-deleted-title">Deleted</h2>
				<button type="button" className="icon-button" aria-label="Close" onClick={onClose}>
					<Icon path={CLOSE_ICON} size={20} />
				</button>
			</header>
			<div className="modal-body">
				{error && (
					<p className="workspace-undo-error" role="alert">
						{error}
					</p>
				)}
				{batches === undefined && !error ? (
					<p className="sheet-note">Loading…</p>
				) : batches && batches.length === 0 ? (
					<p className="sheet-note">Nothing deleted</p>
				) : (
					<ul className="workspace-undo-list">
						{batches?.map((item) => {
							const names = item.sample.map((p) => shortPath(p, path)).join(", ");
							const label = item.count > item.sample.length ? `${names}, +${item.count - item.sample.length}` : names;
							const author = writerLabel(item.by, agents);
							const meta = [item.size !== undefined ? sizeLabel(item.size) : `${item.count} files`, ago(item.at), author].filter(Boolean).join(" · ");
							return (
								<li key={item.batch} className="workspace-undo-item">
									<div className="workspace-undo-row">
										<div className="workspace-undo-info">
											<span className="workspace-undo-primary">{label}</span>
											<small className="workspace-undo-meta">{meta}</small>
										</div>
										<button type="button" className="action-pill" disabled={restoring !== undefined} onClick={() => void restore(item.batch)}>
											{restoring === item.batch ? "…" : "Restore"}
										</button>
									</div>
								</li>
							);
						})}
					</ul>
				)}
			</div>
		</Dialog>
	);
}

export function NamePromptDialog({
	open,
	title,
	initial,
	action,
	onSubmit,
	onClose,
}: {
	open: boolean;
	title: string;
	initial: string;
	action: string;
	onSubmit: (value: string) => Promise<void>;
	onClose: () => void;
}) {
	const [value, setValue] = useState(initial);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | undefined>();
	const inputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		if (!open) return;
		setValue(initial);
		setBusy(false);
		setError(undefined);
		requestAnimationFrame(() => {
			inputRef.current?.focus();
			inputRef.current?.select();
		});
	}, [open, initial]);

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		if (busy || !value.trim()) return;
		setBusy(true);
		setError(undefined);
		try {
			await onSubmit(value.trim());
			onClose();
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
			setBusy(false);
		}
	};

	return (
		<Dialog open={open} onClose={onClose} closeOnBackdrop className="sheet modal workspace-name-dialog" aria-labelledby="ws-name-title">
			<header className="panel-head">
				<h2 id="ws-name-title">{title}</h2>
				<button type="button" className="icon-button" aria-label="Close" onClick={onClose}>
					<Icon path={CLOSE_ICON} size={20} />
				</button>
			</header>
			<form className="modal-body workspace-name-form" onSubmit={(e) => void submit(e)}>
				<input ref={inputRef} type="text" value={value} onChange={(e) => setValue(e.target.value)} disabled={busy} aria-label={title} />
				{error && (
					<p className="workspace-undo-error" role="alert">
						{error}
					</p>
				)}
				<div className="workspace-name-actions">
					<button type="button" className="ghost" disabled={busy} onClick={onClose}>
						Cancel
					</button>
					<button type="submit" className="primary" disabled={busy || !value.trim()}>
						{busy ? "…" : action}
					</button>
				</div>
			</form>
		</Dialog>
	);
}
