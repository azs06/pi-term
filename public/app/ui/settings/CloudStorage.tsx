/* The cloud machine's disk and ~/cloud storage, under Settings → Sandbox. Never wakes a sleeping machine on its own. */
import { useQuery } from "@tanstack/react-query";
import { useState, useSyncExternalStore } from "react";
import { toast } from "../../lib/toast.ts";
import { api, qk, queryClient } from "../../store/queries.ts";
import { askToConfirm } from "../common/confirm.ts";
import { Icon } from "../common/Icon.tsx";
import { FOLDER_ICON, INFO_ICON } from "../common/icons.ts";
import { RowTile } from "./RowTile.tsx";
import { type CloudCleanAnswer, type CloudStorageAnswer, cloudStorageQuery } from "./types.ts";

let cleaningCount = 0;
const cleaningListeners = new Set<() => void>();
const setCleaningDelta = (delta: number) => {
	cleaningCount = Math.max(0, cleaningCount + delta);
	for (const listener of cleaningListeners) listener();
};

/** Whether a storage clean is currently in flight (so overview Refresh stays disabled until it finishes). */
export function useCloudStorageCleaning(): boolean {
	return useSyncExternalStore(
		(listener) => {
			cleaningListeners.add(listener);
			return () => void cleaningListeners.delete(listener);
		},
		() => cleaningCount > 0,
	);
}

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

/** Explicit confirmation + POST /sandbox/storage/wake, shared by the single Wake control in Sandbox overview. */
export function askWakeCloudMachine(onStatus: { start(): void; end(): void; fail(message: string): void }): void {
	askToConfirm({
		title: "Wake the cloud machine?",
		body: "Starts the cloud machine so PiTerm can check and clean its disk. It bills while awake and stops after 5 minutes of inactivity.",
		action: "Wake",
		run: async () => {
			onStatus.start();
			try {
				const next = await api<CloudStorageAnswer>("/sandbox/storage/wake", { method: "POST" });
				queryClient.setQueryData(qk.cloudStorage, next);
				void queryClient.invalidateQueries({ queryKey: qk.sandbox });
				void queryClient.invalidateQueries({ queryKey: qk.cloudUsage });
				toast("success", "Cloud machine is awake.");
			} catch (err) {
				onStatus.fail((err as Error).message);
				void queryClient.invalidateQueries({ queryKey: qk.cloudStorage });
			} finally {
				onStatus.end();
			}
		},
	});
}

const KEPT_WORDS: Record<string, string> = {
	changes: "uncommitted files",
	commits: "unpushed commits",
	stash: "stashed changes",
	submodules: "submodules",
	worktrees: "other worktrees",
	unreadable: "git can't read it",
	undeletable: "couldn't be deleted",
};

export function CloudStorageSection({ open }: { open: boolean }) {
	const { data, error } = useQuery(cloudStorageQuery(open));
	const [busyAction, setBusyAction] = useState<"clean" | "idle" | undefined>();
	const [failure, setFailure] = useState<string>();

	if (data?.configured === false || (data === undefined && !error)) return null;
	const storage = data?.configured ? data : undefined;
	const report = storage?.report ?? null;
	const problem = failure ?? (error === null ? undefined : `Couldn't load: ${(error as Error).message}`);

	const clean = async (scope: "all" | "idle") => {
		setBusyAction(scope === "idle" ? "idle" : "clean");
		setCleaningDelta(1);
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
			setCleaningDelta(-1);
		}
	};

	const askClean = () =>
		askToConfirm({
			title: "Free up space on the cloud machine?",
			body: "Deletes installed packages (in folders with a package.json) and download caches, then saves ~/cloud right away. Also removes finished coding session folders whose work is on GitHub. Keeps your code, git history, chats, and packages without a package.json or tracked by git. Reinstall packages before running a project.",
			action: "Free up space",
			run: () => clean("all"),
		});

	const idle = new Set(storage?.idleSessions);
	const finished = new Map((storage?.finishedSessions ?? []).map((each) => [each.name, each.kept]));
	const label = (name: string) => {
		if (!finished.has(name)) return idle.has(name) ? " · idle" : "";
		const kept = finished.get(name);
		return kept === undefined ? " · finished" : ` · finished, kept: ${KEPT_WORDS[kept] ?? "may have unsaved work"}`;
	};
	const idleBytes = (report?.sessions ?? []).reduce((sum, each) => sum + (idle.has(each.name) ? each.nodeModulesBytes : 0), 0);
	const askCleanIdle = () =>
		askToConfirm({
			title: `Clean up ${idle.size} idle coding session${idle.size === 1 ? "" : "s"}?`,
			body: `Deletes packages installed in coding sessions deleted or unused for two weeks (about ${formatStorageBytes(idleBytes)}), then saves ~/cloud right away. Also removes finished session folders whose work is on GitHub. Keeps your code, download caches, and packages elsewhere.`,
			action: "Clean up",
			run: () => clean("idle"),
		});

	const canClean = Boolean(storage?.awake && !storage.restoring && !storage.restoreIncomplete && !storage.busy && busyAction === undefined);
	const summaryMeta = [
		storage?.lastSave?.size !== undefined ? `Saved copy: ${formatStorageBytes(storage.lastSave.size)} packed` : "",
		storage?.awake ? "Live figures" : report ? `Figures from ${formatStorageDate(report.measuredAt)}` : "",
	]
		.filter(Boolean)
		.join(" · ");

	return (
		<section id="setting-cloud-storage" data-page="sandbox" aria-labelledby="cloud-storage-title">
			<h2 id="cloud-storage-title" className="settings-head">
				Storage
			</h2>
			<p className="sheet-note">
				Files in <code className="sandbox-inline-code">~/cloud</code> persist between starts. Cleanup removes only reinstallable packages, caches, and finished checkouts on GitHub.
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
							{summaryMeta && <small>{summaryMeta}</small>}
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
						</span>
						{storage.awake && (
							<span className="cloud-storage-actions">
								{idle.size > 0 && (
									<button type="button" className="ghost" disabled={!canClean} onClick={askCleanIdle}>
										{busyAction === "idle" ? "Cleaning up…" : "Clean idle sessions"}
									</button>
								)}
								<button type="button" className="ghost" disabled={!canClean} onClick={askClean}>
									{busyAction === "clean" ? "Freeing space…" : "Free up space"}
								</button>
							</span>
						)}
					</div>

					{!storage.awake && (
						<div className="cloud-storage-notice" role="status">
							<Icon path={INFO_ICON} size={16} />
							<span>
								{report
									? "The cloud machine is asleep. Wake it above to refresh live figures or clean up disk space."
									: "The cloud machine is asleep. Wake it above to check disk usage or clean up space."}
							</span>
						</div>
					)}

					{report && (
						<ul id="cloud-storage-breakdown" className="cloud-storage-list">
							<li className="cloud-storage-item">
								<span className="cloud-storage-label">Disk</span>
								<span className="cloud-storage-val">
									{`${formatStorageBytes(report.disk.usedBytes)} of ${formatStorageBytes(report.disk.totalBytes)} used · ${formatStorageBytes(report.disk.freeBytes)} free`}
								</span>
							</li>
							<li className="cloud-storage-item">
								<span className="cloud-storage-label">
									<span>
										<code className="sandbox-mono">~/cloud</code> total
									</span>
								</span>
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
