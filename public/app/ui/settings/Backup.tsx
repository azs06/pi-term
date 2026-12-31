import { useState } from "react";
import { backupEnd } from "../../../../src/backup/end.ts";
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
/** Resolves to how many workspace files couldn't be read and are not in it. */
export async function downloadBackup(): Promise<number> {
	const response = await fetch("/backup", { headers: authHeaders() });
	if (!response.ok) throw new Error(`The backup couldn't be made (${response.status}).`);
	const bytes = await response.arrayBuffer();
	// The connection ends the same way for a backup that failed part way: only its last line says it is whole.
	const end = await backupEnd(new Response(bytes).body!);
	saveBlob(new Blob([bytes], { type: "application/gzip" }), backupFileName(response.headers.get("content-disposition")));
	return end.skipped;
}

export function BackupSection() {
	const [busy, setBusy] = useState(false);
	const download = () => {
		setBusy(true);
		downloadBackup()
			.then((skipped) => skipped > 0 && toast("info", `${skipped} file${skipped === 1 ? "" : "s"} couldn't be read and ${skipped === 1 ? "is" : "are"} not in the backup.`))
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
						<small>Chats, memory, settings and workspace files. No stored keys or sign-ins.</small>
					</span>
					<button type="button" id="backup-download" disabled={busy} onClick={download}>
						{busy ? "Preparing…" : "Download"}
					</button>
				</div>
			</div>
		</section>
	);
}
