/*
 * The diff view, full screen: the repo's changed files down the left, as in an editor, and the chosen one's diff against
 * HEAD beside them (@pierre/diffs, highlighted by Shiki). On a phone the two take turns, like the Files view. A page in
 * the URL (#diff?repo=…&path=…): its open state is the route's.
 */
import type { FileDiff } from "@pierre/diffs";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { MEDIA, mediaQuery } from "../../lib/media.ts";
import { authHeaders, qk, queryClient } from "../../store/queries.ts";
import { closePage, replaceUrl, useRoute } from "../../store/route.ts";
import { Dialog } from "../common/Dialog.tsx";
import { gitQuery } from "../../store/projects.ts";
import { diffHash } from "./parts.tsx";
import { ChangedTree } from "./trees.tsx";

type Diffs = typeof import("@pierre/diffs");
/** Loaded on first use (a chunk of its own in the build): most visits never open a diff. */
let diffLib: Promise<Diffs> | undefined;
/** The diff view's colors, type and corners, inside its shadow root; the page's variables reach in. */
const DIFF_CSS = `:host { --diffs-dark-bg: var(--bg); --diffs-light-bg: var(--bg); --diffs-font-family: var(--mono); --diffs-font-size: 12px; }
[data-separator-content], [data-diff-span] { border-radius: var(--radius); }`;

type Answer = { diff?: string; cut?: boolean };

/** One file's diff against HEAD (GET /git?repo&path), asked afresh each time it is shown. */
async function fetchDiff(repo: string, path: string): Promise<Answer> {
	const response = await fetch(`/git?${new URLSearchParams({ repo, path })}`, { headers: authHeaders() });
	const result = (await response.json()) as Answer & { error?: string };
	if (!response.ok) throw new Error(result.error ?? String(response.status));
	return result;
}

const note = (text: string) => Object.assign(document.createElement("p"), { className: "diff-note", textContent: text });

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
		/** The diffs on screen, cleaned up before the next file's replace them. */
		let diffs: FileDiff[] = [];
		let gone = false;
		const clear = () => {
			for (const diff of diffs) diff.cleanUp();
			diffs = [];
		};
		const message = (text: string) => {
			clear();
			el.replaceChildren(note(text));
		};
		const renderPatch = async (patch: string) => {
			try {
				const { FileDiff, parsePatchFiles } = await (diffLib ??= import("@pierre/diffs"));
				const files = parsePatchFiles(patch).flatMap((parsed) => parsed.files);
				if (gone) return;
				clear();
				el.replaceChildren();
				// The page's theme, which Settings may set apart from the system's.
				const themeType = (document.documentElement.dataset.theme ?? "system") as "light" | "dark" | "system";
				for (const fileDiff of files) {
					const diff = new FileDiff({ theme: { dark: "pierre-dark", light: "pierre-light" }, themeType, diffStyle: mediaQuery(MEDIA.wideDiff).matches ? "split" : "unified", overflow: "wrap", disableFileHeader: true, unsafeCSS: DIFF_CSS });
					diff.render({ fileDiff, containerWrapper: el });
					diffs.push(diff);
				}
				if (files.length) return;
			} catch (error) {
				console.warn("diff view:", error);
			}
			if (gone) return;
			// The renderer didn't load, or couldn't read the patch (a cut one can end mid-hunk): the patch as text, colored.
			const pre = document.createElement("pre");
			pre.className = "diff-text";
			pre.append(
				...patch.split("\n").map((line) => {
					const kind = /^(\+\+\+|---|diff |index )/.test(line) ? "meta" : line.startsWith("@@") ? "hunk" : line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "ctx";
					return Object.assign(document.createElement("span"), { className: `diff-${kind}`, textContent: `${line}\n` });
				}),
			);
			clear();
			el.replaceChildren(pre);
		};
		setView("diff");
		message("Loading…");
		void (async () => {
			try {
				const result = await queryClient.fetchQuery({ queryKey: qk.gitDiff(repo, path), queryFn: () => fetchDiff(repo, path), staleTime: 0, gcTime: 0 });
				if (gone) return;
				if (!result.diff) return message("No changes against HEAD.");
				await renderPatch(result.diff);
				if (!gone && result.cut) el.append(note("The diff is longer; this is its start."));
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
		<Dialog open={open} onClose={() => closePage("diff")} id="diff" className="diff" aria-labelledby="diff-title" data-view={view}>
			<header className="diff-head">
				<button type="button" className="ghost files-back diff-back" onClick={() => setView("files")}>
					Files
				</button>
				<h2 id="diff-title" className="diff-title">
					{on?.path}
				</h2>
				<button type="button" className="icon-button diff-close" aria-label="Close" title="Close" onClick={(event) => event.currentTarget.closest("dialog")?.close()}>
					<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M5 5l10 10M15 5L5 15" /></svg>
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
