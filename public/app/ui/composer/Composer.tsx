import { useTab } from "../../store/hooks.ts";
import { ProjectFilesInput } from "../projects/ProjectFilesInput.tsx";

/**
 * #composer: the context meter, Working, the tray, the file pickers, the hint, the input and its buttons.
 * Stub: the region's static markup from index.html until it is ported. Hidden off the chat.
 */
export function Composer() {
	const tab = useTab();
	return (
		<form id="composer" className="composer" autoComplete="off" hidden={tab !== "agent"}>
			<details id="meter" className="meter" hidden>
				<summary id="meter-summary"></summary>
				<ul id="meter-models"></ul>
			</details>
			<div className="working" id="working" hidden><span className="pulse" aria-hidden="true"></span><span>Working</span></div>
			<div id="tray" className="tray" hidden></div>
			{/* The + menu's pickers: photos, the camera, any file. */}
			<input type="file" id="photos-input" className="attach-input" accept="image/*" multiple hidden />
			<input type="file" id="camera-input" className="attach-input" accept="image/*" capture="environment" hidden />
			<input type="file" id="files-input" className="attach-input" multiple hidden />
			<ProjectFilesInput />
			{/* Dedicated agents: an agent over today's limit or paused runs only when the user sends. */}
			<p id="composer-hint" className="composer-hint" hidden></p>
			<label className="visually-hidden" htmlFor="input">Message</label>
			<textarea id="input" rows={1} placeholder="Message your agent" enterKeyHint="send"></textarea>
			<div className="actions">
				<button type="button" id="add" className="round add" popoverTarget="add-menu" aria-haspopup="menu" aria-controls="add-menu" aria-expanded="false" aria-label="Add" title="Photos, files, a note, compact memory">
					<svg className="icon icon-open" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M10 4.5v11M4.5 10h11" /></svg>
					<svg className="icon icon-close" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M6 6l8 8M14 6l-8 8" /></svg>
				</button>
				<span className="actions-gap"></span>
				<button type="button" id="voice" className="round voice" aria-label="Voice note" title="Record a voice note to workspace/inbox.md" hidden>
					<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M10 3a2.5 2.5 0 0 1 2.5 2.5v4a2.5 2.5 0 0 1-5 0v-4A2.5 2.5 0 0 1 10 3ZM5 9.5a5 5 0 0 0 10 0M10 14.5V17" /></svg><span id="voice-label" className="voice-label"></span>
				</button>
				<button type="button" id="queue" className="round" aria-label="Queue" title="Queue: send after the current task finishes" hidden>
					<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M4 5.5h10M4 10h10M4 14.5h5M14.5 12.5v5M12 15l2.5 2.5L17 15" /></svg>
				</button>
				<button type="button" id="stop" className="round" aria-label="Stop" title="Stop the current task" hidden>
					<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><rect x="6" y="6" width="8" height="8" rx="1.5" fill="currentColor" stroke="none" /></svg>
				</button>
				<button type="submit" id="send" className="round primary" aria-label="Send" title="Send">
					<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M10 16V4.5M5 9l5-5 5 5" /></svg>
				</button>
			</div>
		</form>
	);
}
