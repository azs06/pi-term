/* The folders open on a runner, each closable from here; one is opened only on the device (docs/folder-access.md). */
import { useEffect, useState } from "react";
import { toast } from "../../lib/toast.ts";
import { api } from "../../store/queries.ts";
import type { Runner } from "../../store/types.ts";
import { useScopedConfirm } from "../common/confirm.ts";
import { Icon } from "../common/Icon.tsx";
import { CLOSE_ICON } from "../common/icons.ts";
import { closeBlock, folderUse, isWorkspace, type RunnerFolder } from "../machines/folders.ts";

export function RunnerFolders({ runner, name }: { runner: Runner; name: string }) {
	if (!runner.folders?.length) return null;
	return (
		<ul className="runner-folders" aria-label={`Folders open on ${name}`}>
			{runner.folders.map((folder) => (
				<FolderRow key={`${folder.path} ${folder.access}`} runner={runner} name={name} folder={folder} />
			))}
		</ul>
	);
}

function FolderRow({ runner, name, folder }: { runner: Runner; name: string; folder: RunnerFolder }) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const blocked = closeBlock(runner, name, folder);
	const confirm = useScopedConfirm(`${runner.runnerId} ${folder.path} ${blocked ?? ""}`);
	useEffect(() => setError(undefined), [blocked]);

	const close = async () => {
		setBusy(true);
		setError(undefined);
		try {
			const { warnings } = await api<{ warnings?: string[] }>(`/machines/${encodeURIComponent(runner.runnerId)}/folders`, { method: "DELETE", body: JSON.stringify({ path: folder.path }) });
			toast("info", [`Closed ${folder.path}.`, warnings?.[0]].filter(Boolean).join(" "));
		} catch (failed) {
			setError((failed as Error).message);
		} finally {
			setBusy(false);
		}
	};
	const press = () => {
		if (busy) return;
		// A finger has no tooltip: a tap says why at the row.
		if (blocked) return setError(blocked);
		confirm({ title: `Close ${folder.path} to the agent?`, body: `Only pt grant on ${name} opens it again.`, action: "Close folder", run: close });
	};
	return (
		<li className="runner-folder">
			<code className="runner-folder-path">{folder.path}</code>
			<span className="runner-folder-use">{folderUse(folder)}</span>
			{!isWorkspace(folder) && (
				<button type="button" className="icon-button runner-folder-close" aria-label={`Close ${folder.path}`} title={blocked ?? "Close"} aria-disabled={blocked !== undefined || busy || undefined} aria-busy={busy || undefined} onClick={press}>
					<Icon path={CLOSE_ICON} size={14} />
				</button>
			)}
			{error && (
				<small className="folder-error" role="alert">
					{error}
				</small>
			)}
		</li>
	);
}
