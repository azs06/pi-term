import { useState } from "react";
import { saveBlob } from "../../lib/save.ts";
import { toast } from "../../lib/toast.ts";
import { authHeaders } from "../../store/queries.ts";
import { DOWNLOAD_ICON } from "../common/icons.ts";
import { RowTile } from "./RowTile.tsx";

/** The name the server gave the file (src/backup/export.ts `backupName`), else one that says what it is. */
export function backupFileName(disposition: string | null): string {
	return /filename="([^"/\\]+)"/.exec(disposition ?? "")?.[1] ?? "piterm-backup.jsonl.gz";
}

/** Fetched by the app (a plain link carries no token before Access), then saved as a file. */
export async function downloadBackup(): Promise<void> {
	const response = await fetch("/backup", { headers: authHeaders() });
	if (!response.ok) throw new Error(`The backup couldn't be made (${response.status}).`);
	saveBlob(await response.blob(), backupFileName(response.headers.get("content-disposition")));
}

export function BackupSection() {
	const [busy, setBusy] = useState(false);
	const download = () => {
		setBusy(true);
		downloadBackup()
			.catch((error: unknown) => toast("error", error instanceof Error ? error.message : "The backup couldn't be made."))
			.finally(() => setBusy(false));
	};
	return (
		<section data-page="general" aria-labelledby="backup-title">
			<h2 id="backup-title" className="settings-head">
				Backup
			</h2>
			<div className="settings-card">
				<div className="setting">
					<RowTile icon={DOWNLOAD_ICON} />
					<span className="setting-text">
						<span>Download backup</span>
						<small>Chats, memory, settings and workspace files. No keys or sign-ins.</small>
					</span>
					<button type="button" id="backup-download" disabled={busy} onClick={download}>
						{busy ? "Preparing…" : "Download"}
					</button>
				</div>
			</div>
		</section>
	);
}
