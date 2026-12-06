/*
 * The diff view, full screen: the repo's changed files down the left, as in an editor, and the chosen one's diff against
 * HEAD beside them (@pierre/diffs, highlighted by Shiki). On a phone the two take turns, like the Files view. A page in
 * the URL (#diff?repo=…&path=…): its open state is the route's.
 */
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { MEDIA, mediaQuery } from "../../lib/media.ts";
import { authHeaders, qk, queryClient } from "../../store/queries.ts";
import { closePage, replaceUrl, useRoute } from "../../store/route.ts";
import { Dialog } from "../common/Dialog.tsx";
import { Icon } from "../common/Icon.tsx";
import { BACK_ICON, CLOSE_ICON } from "../common/icons.ts";
import { gitQuery } from "../../store/projects.ts";
import { diffHash } from "./parts.tsx";
import { diffNote, drawPatch } from "./patch.ts";
import { ChangedTree } from "./trees.tsx";

type Answer = { diff?: string; cut?: boolean };

/** One file's diff against HEAD (GET /git?repo&path), asked afresh each time it is shown. */
async function fetchDiff(repo: string, path: string): Promise<Answer> {
	const response = await fetch(`/git?${new URLSearchParams({ repo, path })}`, { headers: authHeaders() });
	const result = (await response.json()) as Answer & { error?: string };
	if (!response.ok) throw new Error(result.error ?? String(response.status));
	return result;
}

/** #diff: a changed file's diff. */
export function DiffDialog() {
	const { name, params } = useRoute();
	const repo = params.get("repo") ?? "";
	const path = params.get("path") ?? "";
	const open = name === "diff" && repo !== "" && path !== "";
	/** The repo and file on screen (kept once closed, so the file list doesn't blink as it goes). */
	const shown = useRef<{ repo: string; path: string } | undefined>(undefined);
	if (open) shown.current = { repo, path };
	const [view, setView] = useState<"diff" | "files">("diff");
	const body = useRef<HTMLDivElement>(null);
	const { data: git } = useQuery({ ...gitQuery, enabled: shown.current !== undefined });

	// The chosen file's diff: asked for, then drawn into the body (the renderer's own elements, so not React's).
	useEffect(() => {
		const el = body.current;
		if (!open || !el) return;
		/** Takes the diff on screen down, before the next file's replaces it. */
		let clear = () => {};
		let gone = false;
		const message = (text: string) => {
			clear();
			clear = () => {};
			el.replaceChildren(diffNote(text));
		};
		const renderPatch = async (patch: string) => {
			const before = clear;
			const drawn = await drawPatch(el, patch, mediaQuery(MEDIA.wideDiff).matches, () => gone);
			before();
			clear = drawn;
		};
		setView("diff");
		message("Loading…");
		void (async () => {
			try {
				const result = await queryClient.fetchQuery({ queryKey: qk.gitDiff(repo, path), queryFn: () => fetchDiff(repo, path), staleTime: 0, gcTime: 0 });
				if (gone) return;
				if (!result.diff) return message("No changes against HEAD.");
				await renderPatch(result.diff);
				if (!gone && result.cut) el.append(diffNote("The diff is longer; this is its start."));
			} catch (error) {
				if (!gone) message(`Can't show this diff: ${error instanceof Error ? error.message : String(error)}`);
			}
		})();
		// Another file, or closed: a slow diff doesn't land over what follows.
		return () => {
			gone = true;
			clear();
			el.replaceChildren();
		};
	}, [open, repo, path]);

	const on = shown.current;
	const listed = on ? git?.repos.find((r) => r.path === on.repo) : undefined;
	return (
		<Dialog surface="page" open={open} onClose={() => closePage("diff")} id="diff" className="diff" aria-labelledby="diff-title" data-view={view}>
			<header className="diff-head">
				<button type="button" className="ghost files-back diff-back" onClick={() => setView("files")}>
					<Icon path={BACK_ICON} size={14} />
					Files
				</button>
				<h2 id="diff-title" className="diff-title">
					{on?.path}
				</h2>
				<button type="button" className="icon-button diff-close" aria-label="Close" title="Close" onClick={(event) => event.currentTarget.closest("dialog")?.close()}>
					<Icon path={CLOSE_ICON} size={20} />
				</button>
			</header>
			<div className="diff-panes">
				<nav className="diff-files" aria-label="Changed files">
					<p className="diff-repo" title={on ? (git?.machine ? `${on.repo} on ${git.machine}` : on.repo) : undefined}>
						{on?.repo.split("/").at(-1)}
					</p>
					{/* The changed files down the left; again when the repos are listed afresh (after a reload, they come in later). Made once a diff is first shown. */}
					{on && (
						<ChangedTree
							changes={listed?.changes ?? [{ code: "", path: on.path }]}
							selected={on.path}
							// Another file of the same page, the URL following without a step for Back.
							onPick={(picked) => replaceUrl(diffHash(on.repo, picked))}
						/>
					)}
					<p className="diff-more" hidden={!listed?.more}>
						… more not shown
					</p>
				</nav>
				<div className="diff-body" ref={body}></div>
			</div>
		</Dialog>
	);
}
