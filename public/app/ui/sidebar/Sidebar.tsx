import { AgentRows, NewAgentButton } from "../agents/AgentRows.tsx";
import { ArtifactsCount } from "../pages/ArtifactsPage.tsx";
import { BackgroundRuns } from "../pages/BackgroundRuns.tsx";
import { ProjectsSection } from "../projects/ProjectsSection.tsx";

/**
 * The backdrop and the sidebar (#sidebar): Agents (Main's row and its threads; the agents' rows are the agents
 * region's), the views, the devices, the background runs (pages), the projects (projects) and Settings.
 * Stub: the region's static markup from index.html until it is ported.
 */
export function Sidebar() {
	return (
		<>
			<div id="sidebar-backdrop" className="sidebar-backdrop"></div>
			<aside id="sidebar" className="sidebar" aria-label="Sidebar">
				<div className="sidebar-head">
					<span className="sidebar-title">PiTerm</span>
					<button type="button" id="sidebar-close" className="icon-button" aria-label="Close menu" title="Close">
						<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M5 5l10 10M15 5L5 15" /></svg>
					</button>
				</div>
				<div className="sidebar-scroll">
					{/*
						Agents (docs/threads.md §17): one row per agent, as a messenger lists conversations. Main is the first, and
						the user's dedicated agents follow it. With Settings → Experimental → Multiple chats per agent on, Main's row opens onto its
						threads (Main.dc.html's option A).
					*/}
					<section id="agents" className="sidebar-section agents" aria-labelledby="agents-toggle">
						<div className="agents-head">
							<button type="button" id="agents-toggle" className="nav-row agents-toggle" aria-expanded="true" aria-controls="agent-list">
								<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M7 9.5a2.75 2.75 0 1 0 0-5.5 2.75 2.75 0 0 0 0 5.5ZM2.5 16c0-2.6 2-4.5 4.5-4.5s4.5 1.9 4.5 4.5M14 10.5a2.25 2.25 0 1 0 0-4.5 2.25 2.25 0 0 0 0 4.5ZM12.6 12.4c.4-.2.9-.3 1.4-.3 2 0 3.5 1.6 3.5 3.9" /></svg><span>Agents</span>
								<svg className="icon agents-chevron" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M6 8l4 4 4-4" /></svg>
							</button>
							{/* Dedicated agents: New agent, a compact + beside the heading (as Slack's "Bots +"). */}
							<NewAgentButton />
						</div>
						<div id="agent-list" className="agent-list">
							<div className="agent-item" data-agent="main">
								{/* The main chat: the one with memory. Its preview is its last message; the dot shows it working. */}
								<button type="button" id="nav-agent" className="agent-row" aria-current="page" title="Main: your agent, with memory across conversations">
									<span className="agent-avatar" aria-hidden="true">M</span>
									<span className="agent-text">
										<span className="agent-line"><span className="agent-name">Main</span><span id="agent-main-time" className="agent-time"></span></span>
										<span className="agent-line"><span id="agent-main-preview" className="agent-preview">Your agent, with memory</span><span id="agent-main-busy" className="agent-busy" title="Working" hidden></span><span id="agent-main-unread" className="agent-unread" hidden></span></span>
									</span>
								</button>
								{/* Experimental: a new thread with Main, on the model in the picker. */}
								<button type="button" id="new-chat" className="icon-button agent-new-thread" aria-label="New chat with Main" title="New chat with Main" hidden>
									<svg className="icon" viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M10 4.5v11M4.5 10h11" /></svg>
								</button>
							</div>
							{/* Experimental: Main's threads, under its row (docs/threads.md §5). */}
							<div id="chats" className="agent-threads" hidden>
								<label className="visually-hidden" htmlFor="chat-search">Search chats</label>
								<input id="chat-search" className="chat-search" type="search" placeholder="Search chats" autoComplete="off" spellCheck={false} />
								<div id="chat-list" className="chat-list"></div>
								<p id="temp-unlisted" className="chat-empty" hidden>The temporary chat isn't listed here.</p>
							</div>
							{/* Dedicated agents: the user's agents, pinned first, then the most recently active. */}
							<AgentRows />
						</div>
					</section>
					<nav className="sidebar-nav" aria-label="Views">
						<button type="button" id="nav-today" className="nav-row">
							<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M4.5 5h11a1 1 0 0 1 1 1v9.5a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1ZM3.5 8.5h13M7 3v3.5M13 3v3.5" /></svg><span>Today</span>
						</button>
						<button type="button" id="nav-files" className="nav-row">
							<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M4 3.5v11h5M4 8h5M10.5 6h5.5v4h-5.5zM10.5 12.5h5.5v4h-5.5z" /></svg><span>Files</span>
						</button>
						<button type="button" id="nav-artifacts" className="nav-row">
							<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M4.5 4.5h4v4h-4zM11.5 4.5h4v4h-4zM4.5 11.5h4v4h-4zM11.5 11.5h4v4h-4z" /></svg><span>Artifacts</span><ArtifactsCount />
						</button>
						<button type="button" id="nav-memory" className="nav-row">
							<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M10 5C10 3.6 8.9 2.8 7.8 3C6.6 3.1 5.8 4 5.8 5C4.4 5.1 3.4 6.3 3.6 7.6C2.7 8.3 2.5 9.8 3.2 10.8C2.6 12 3.1 13.6 4.4 14C4.6 15.5 6 16.6 7.5 16.3C8.4 17.2 10 16.9 10 15.5ZM10 5C10 3.6 11.1 2.8 12.2 3C13.4 3.1 14.2 4 14.2 5C15.6 5.1 16.6 6.3 16.4 7.6C17.3 8.3 17.5 9.8 16.8 10.8C17.4 12 16.9 13.6 15.6 14C15.4 15.5 14 16.6 12.5 16.3C11.6 17.2 10 16.9 10 15.5M5.8 5c0 .9.6 1.6 1.4 1.8M3.6 7.6c.5.5 1.1.8 1.8.8M3.2 10.8c.7.5 1.6.6 2.4.2M4.4 14c.3-.8 1-1.3 1.9-1.4M14.2 5c0 .9-.6 1.6-1.4 1.8M16.4 7.6c-.5.5-1.1.8-1.8.8M16.8 10.8c-.7.5-1.6.6-2.4.2M15.6 14c-.3-.8-1-1.3-1.9-1.4" /></svg><span>Memory</span>
						</button>
						<button type="button" id="nav-usage" className="nav-row">
							<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M4 16V9M8.7 16V4.5M13.3 16v-5M18 16H3" /></svg><span>Usage</span>
						</button>
					</nav>
					<section id="devices" className="sidebar-section devices" aria-label="Devices"></section>
					<BackgroundRuns />
					<ProjectsSection />
				</div>
				<div className="sidebar-foot">
					<button type="button" id="settings-open" className="nav-row">
						<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M4 6h12M4 14h12M7.5 4v4M12.5 12v4" /></svg><span>Settings</span>
					</button>
				</div>
			</aside>
		</>
	);
}
