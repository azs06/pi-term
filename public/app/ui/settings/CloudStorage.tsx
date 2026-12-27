/* The cloud machine's disk and ~/cloud storage, under Settings → Sandbox. Never wakes a sleeping machine on its own. */
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "../../lib/toast.ts";
import { api, qk, queryClient } from "../../store/queries.ts";
import { askToConfirm } from "../common/confirm.ts";
import { FOLDER_ICON } from "../common/icons.ts";
import { RowTile } from "./RowTile.tsx";
import { type CloudCleanAnswer, type CloudStorageAnswer, cloudStorageQuery } from "./types.ts";

export function formatStorageBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
	if (bytes < 1024) return `${Math.round(bytes)} B`;
	if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`;
	if (bytes < 1024 ** 3) return `${Math.round(bytes / 1024 ** 2)} MB`;
	return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

export function formatStorageDate(ms: number): string {
	return new Date(ms).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

const KEPT_WORDS: Record<string, string> = {
	changes: "it has files not committed",
	commits: "it has commits not pushed",
	stash: "it has stashed changes",
	submodules: "it has submodules",
	worktrees: "it has other worktrees",
	unreadable: "git can't read it",
	undeletable: "it couldn't be deleted",
};

export function CloudStorageSection({ open }: { open: boolean }) {
	const { data, error, isFetching } = useQuery(cloudStorageQuery(open));
	const [busyAction, setBusyAction] = useState<"wake" | "clean" | "idle" | undefined>();
	const [failure, setFailure] = useState<string>();

	if (data?.configured === false || (data === undefined && !error)) return null;
	const storage = data?.configured ? data : undefined;
	const report = storage?.report ?? null;
	const problem = failure ?? (error === null ? undefined : `Couldn't load: ${(error as Error).message}`);

	const wake = async () => {
		setBusyAction("wake");
		setFailure(undefined);
		try {
			const next = await api<CloudStorageAnswer>("/sandbox/storage/wake", { method: "POST" });
			queryClient.setQueryData(qk.cloudStorage, next);
			void queryClient.invalidateQueries({ queryKey: qk.sandbox });
			void queryClient.invalidateQueries({ queryKey: qk.cloudUsage });
			toast("success", "Cloud machine is awake.");
		} catch (err) {
			setFailure((err as Error).message);
			void queryClient.invalidateQueries({ queryKey: qk.cloudStorage });
		} finally {
			setBusyAction(undefined);
		}
	};

	const clean = async (scope: "all" | "idle") => {
		setBusyAction(scope === "idle" ? "idle" : "clean");
		setFailure(undefined);
		try {
			const answer = await api<CloudCleanAnswer>("/sandbox/storage/clean", { method: "POST", body: JSON.stringify({ scope }) });
			queryClient.setQueryData(qk.cloudStorage, answer.storage);
			if (answer.cleaned.saved) {
				const savedWord = answer.cleaned.saveSize !== undefined ? ` Saved copy is now ${formatStorageBytes(answer.cleaned.saveSize)}.` : "";
				toast("success", `Freed ${formatStorageBytes(answer.cleaned.freedBytes)}.${savedWord}`);
			} else if (storage?.keepsWorkspace === false) {
				toast("success", `Freed ${formatStorageBytes(answer.cleaned.freedBytes)} on the machine (workspace saving is off).`);
			} else {
				setFailure(
					`Freed ${formatStorageBytes(answer.cleaned.freedBytes)} on disk, but saving ~/cloud failed: ${answer.cleaned.saveError ?? "unknown error"}. The previous saved copy is still in place.`,
				);
			}
		} catch (err) {
			setFailure((err as Error).message);
			void queryClient.invalidateQueries({ queryKey: qk.cloudStorage });
		} finally {
			setBusyAction(undefined);
		}
	};

	const askWake = () =>
		askToConfirm({
			title: "Wake the cloud machine?",
			body: "Starts the cloud machine so PiTerm can check and clean its disk. It bills while awake and stops after 5 minutes of inactivity.",
			action: "Wake",
			run: wake,
		});

	const askClean = () =>
		askToConfirm({
			title: "Free up space on the cloud machine?",
			body: "Deletes installed packages (in folders with a package.json) and download caches, which can be downloaded again, then saves your cloud workspace right away. Also deletes the folders of finished coding sessions whose work is all on GitHub. Keeps your other code, git history, every session's chat, and any packages without a package.json or tracked by git. You'll need to reinstall packages before running a project.",
			action: "Free up space",
			run: () => clean("all"),
		});

	const idle = new Set(storage?.idleSessions);
	const finished = new Map((storage?.finishedSessions ?? []).map((each) => [each.name, each.kept]));
	const label = (name: string) => {
		if (!finished.has(name)) return idle.has(name) ? " · idle" : "";
		const kept = finished.get(name);
		return kept === undefined ? " · finished" : ` · finished, kept: ${KEPT_WORDS[kept] ?? "it may have unsaved work"}`;
	};
	const idleBytes = (report?.sessions ?? []).reduce((sum, each) => sum + (idle.has(each.name) ? each.nodeModulesBytes : 0), 0);
	const askCleanIdle = () =>
		askToConfirm({
			title: `Clean up ${idle.size} idle coding session${idle.size === 1 ? "" : "s"}?`,
			body: `Deletes the packages installed in coding sessions you deleted or haven't used for two weeks (about ${formatStorageBytes(idleBytes)}), then saves your cloud workspace right away. Also deletes the folders of finished sessions whose work is all on GitHub. Keeps your other code, the download caches, and packages everywhere else. You'll need to reinstall packages if you go back to one of these sessions.`,
			action: "Clean up",
			run: () => clean("idle"),
		});

	const canClean = Boolean(storage?.awake && !storage.restoring && !storage.restoreIncomplete && !storage.busy && busyAction === undefined);

	return (
		<section id="setting-cloud-storage" data-page="sandbox" aria-labelledby="cloud-storage-title">
			<h2 id="cloud-storage-title" className="settings-head">
				Storage
			</h2>
			<p className="sheet-note">
				What ~/cloud keeps between starts. Freeing space removes only re-downloadable packages and caches, then saves ~/cloud again. A coding session's folder is deleted once it is finished (its pull request merged or closed, or the session deleted) and everything in it is on GitHub: when the machine next stops, or when you free space. Its chat stays.
			</p>
			{problem !== undefined && (
				<p id="cloud-storage-error" className="connector-error" role="alert">
					{problem}
				</p>
			)}
			{storage && (
				<div className="settings-card">
					<div className="setting cloud-storage-row">
						<RowTile icon={FOLDER_ICON} online={storage.awake} />
						<span className="setting-text">
							<span>
								{storage.lastSave
									? `Last saved ${formatStorageDate(storage.lastSave.savedAt)}`
									: storage.keepsWorkspace
										? "Not saved yet"
										: "Workspace saving is off"}
							</span>
							{storage.lastSave?.size !== undefined && <small>{`Saved copy: ${formatStorageBytes(storage.lastSave.size)} packed`}</small>}
							{storage.snapshot && <small>{`Disk snapshot: ${formatStorageDate(storage.snapshot.at)}, ${formatStorageBytes(storage.snapshot.size)}`}</small>}
							{storage.lastFailure && (
								<small className="setting-blocked">{`Last save failed ${formatStorageDate(storage.lastFailure.at)}: ${storage.lastFailure.error}`}</small>
							)}
							{storage.restoreIncomplete && (
								<small className="setting-blocked">The saved ~/cloud did not finish restoring on this machine, so cleaning and saving are paused until a clean restore succeeds.</small>
							)}
							{storage.restoring && <small>Restoring ~/cloud…</small>}
							{storage.awake && storage.busy && <small>Another chat or coding session is using the cloud machine, so cleaning is unavailable right now.</small>}
							{storage.measureError && <small className="setting-blocked">{`Couldn't measure live disk usage: ${storage.measureError}`}</small>}
							{!storage.awake && (
								<small>
									{report
										? `The cloud machine is asleep. Showing last known figures from ${formatStorageDate(report.measuredAt)}. Waking it bills while it runs.`
										: "The cloud machine is asleep. Wake it to see what is using disk space (waking bills while it runs)."}
								</small>
							)}
						</span>
						<span className="cloud-storage-actions">
							{storage.awake ? (
								<>
									<button
										type="button"
										className="ghost"
										disabled={busyAction !== undefined || isFetching}
										onClick={() => void queryClient.invalidateQueries({ queryKey: qk.cloudStorage })}
									>
										Refresh
									</button>
									{idle.size > 0 && (
										<button type="button" className="ghost" disabled={!canClean} onClick={askCleanIdle}>
											{busyAction === "idle" ? "Cleaning up…" : "Clean idle sessions"}
										</button>
									)}
									<button type="button" className="ghost" disabled={!canClean} onClick={askClean}>
										{busyAction === "clean" ? "Freeing space…" : "Free up space"}
									</button>
								</>
							) : (
								<button type="button" className="ghost" disabled={busyAction !== undefined} onClick={askWake}>
									{busyAction === "wake" ? "Waking…" : "Wake machine"}
								</button>
							)}
						</span>
					</div>

					{report && (
						<ul id="cloud-storage-breakdown" className="cloud-storage-list">
							<li className="cloud-storage-item">
								<span className="cloud-storage-label">Disk</span>
								<span className="cloud-storage-val">
									{`${formatStorageBytes(report.disk.usedBytes)} of ${formatStorageBytes(report.disk.totalBytes)} used · ${formatStorageBytes(report.disk.freeBytes)} free`}
								</span>
							</li>
							<li className="cloud-storage-item">
								<span className="cloud-storage-label">~/cloud total</span>
								<span className="cloud-storage-val">{formatStorageBytes(report.cloudBytes)}</span>
							</li>
							<li className="cloud-storage-item">
								<span className="cloud-storage-label">
									node_modules
									<small className="cloud-storage-sub">
										{[
											`${report.nodeModulesCount} folder${report.nodeModulesCount === 1 ? "" : "s"}`,
											report.skippedTrackedNodeModules > 0 ? `${report.skippedTrackedNodeModules} git-tracked kept` : "",
											(report.skippedNoPackageJson ?? 0) > 0 ? `${report.skippedNoPackageJson} without package.json kept` : "",
										]
											.filter(Boolean)
											.join(" · ")}
									</small>
								</span>
								<span className="cloud-storage-val">{formatStorageBytes(report.nodeModulesBytes)}</span>
							</li>
							<li className="cloud-storage-item">
								<span className="cloud-storage-label">
									Package caches
									<small className="cloud-storage-sub">
										{`npm ${formatStorageBytes(report.caches.npmBytes)} · uv ${formatStorageBytes(report.caches.uvBytes)} · Go ${formatStorageBytes(report.caches.goBytes)}`}
									</small>
								</span>
								<span className="cloud-storage-val">{formatStorageBytes(report.cachesBytes)}</span>
							</li>
							{report.sessions.length > 0 && (
								<li className="cloud-storage-sessions">
									<span className="cloud-storage-label">Coding sessions</span>
									<ul className="cloud-storage-session-list">
										{report.sessions.map((session) => (
											<li key={session.name} className="cloud-storage-session">
												<span className="cloud-storage-session-name">
													{session.name}
													{label(session.name)}
												</span>
												<span className="cloud-storage-val">
													{`${formatStorageBytes(session.bytes)}${session.nodeModulesBytes > 0 ? ` (${formatStorageBytes(session.nodeModulesBytes)} node_modules)` : ""}`}
												</span>
											</li>
										))}
									</ul>
								</li>
							)}
						</ul>
					)}
				</div>
			)}
		</section>
	);
}
