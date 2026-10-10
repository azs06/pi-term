# Commercial "always-on / proactive" personal assistants (2025-2026 feature inventory)

Research date: 2026-10-07. Status labels: **[shipped]** = generally available or paid-tier rollout; **[preview]** = beta / research preview / limited trial; **[announced]** = announced, not confirmed shipped. Many sources below are secondary (aggregators/blogs); primary sources (vendor pages, TechCrunch, 9to5Mac) are preferred where available, and weaker sourcing is flagged. The OpenAI help-center release notes returned HTTP 403 to the fetcher, so OpenAI details come from press coverage and search-result excerpts of those notes.

## Proactivity: scheduled tasks, briefings, monitoring, event triggers

### Takeaway
By late 2026, every major vendor ships scheduled or recurring agent runs: ChatGPT Scheduled Tasks, Claude Cowork scheduled tasks, Gemini Scheduled Actions and Gemini Spark, and Manus Automations. The frontier has moved from clock-based schedules to event triggers (new email, Slack message, PR, calendar event) and "notify only when something changed" monitoring. OpenAI's overnight-briefing product (Pulse) was retired after about nine months and folded into general scheduled tasks. That suggests a generic "scheduled prompt + monitoring + notify on change" primitive beat a bespoke feed.

### Cited Findings
**ChatGPT (OpenAI)**
- **Pulse [shipped Sep 25, 2025 to Pro, then retired Jun-Jul 2026]**: an overnight job generated 5-10 visual "cards" each morning from chat history, memory, feedback and connected Gmail/Google Calendar. It deliberately ended with "that's it for today" to avoid endless scrolling. Launched Pro-only ($200/mo) as the first of several "compute-intensive" Pro features. — [TechCrunch](https://techcrunch.com/2025/09/25/openai-launches-chatgpt-pulse-to-proactively-write-you-morning-briefs); [The Rundown](https://www.therundown.ai/p/chatgpt-gets-proactive-with-pulse)
- **Pulse folded into Scheduled Tasks [Jun 17-19, 2026]**: Pro users kept Pulse for 14 days, then had to create a "scheduled daily briefing" task instead. — [9to5Mac](https://9to5mac.com/2026/06/17/openai-launches-scheduled-tasks-in-chatgpt-details-here/); [The Decoder](https://the-decoder.com/chatgpt-keeps-creeping-toward-becoming-your-ai-personal-assistant-with-new-scheduled-task-controls/); [FutureFive](https://futurefive.co.nz/story/openai-expands-chatgpt-scheduled-tasks-with-new-hub)
- **Scheduled Tasks relaunch [shipped Jun 17, 2026]**:
  - A sidebar "Scheduled" page lists active tasks and next run times, with pause, resume, edit and delete.
  - Tasks can run at an exact time or in a broad window ("morning, afternoon, or evening").
  - Maximum frequency is once per hour.
  - "Monitoring" tasks search the web or check connected apps and notify only when there is something new.
  - Unattended tasks may auto-pause after a period of inactivity.
  - Available on Go, Plus, Pro, Business and Enterprise, on web and mobile.
  - Source: [9to5Mac](https://9to5mac.com/2026/06/17/openai-launches-scheduled-tasks-in-chatgpt-details-here/)
- **Free-tier conflict**: a search-result excerpt of OpenAI's release notes says Free users can create up to 3 active scheduled tasks that run once or at most daily, and that Free, Go, Plus and Pro users can share tasks. 9to5Mac (Jun 2026) and [usecarly](https://www.usecarly.com/blog/chatgpt-scheduled-tasks/) list Free as not included. The likely explanation is that Free access was added after June. — [OpenAI release notes (search excerpt)](https://help.openai.com/en/articles/6825453-chatgpt-release-notes); contradicted by [9to5Mac](https://9to5mac.com/2026/06/17/openai-launches-scheduled-tasks-in-chatgpt-details-here/)
- **Event-triggered (webhook) tasks [shipped ~Aug 25, 2026, Enterprise/Edu/Healthcare "Work", admin-enabled]**: triggers include new Gmail messages, Slack channel messages and GitHub PR activity. Workspace members can also share scheduled tasks. — [OpenAI Enterprise/Edu release notes (search excerpt)](https://help.openai.com/en/articles/10128477-chatgpt-enterprise-and-edu-release-notes); [usecarly](https://www.usecarly.com/blog/chatgpt-scheduled-tasks/) (secondary; it claims the triggers are "late August 2026")
- **Limitation**: ChatGPT tasks "mostly notify rather than act". They flag changes but do not reply, file or book on their own, and sending email needs user approval. Tasks cannot use voice input, file uploads or custom GPTs. — [usecarly](https://www.usecarly.com/blog/chatgpt-scheduled-tasks/) (secondary, from a competitor's blog)

**Claude (Anthropic)**
- **Scheduled browser tasks in Claude in Chrome [shipped Nov 24, 2025, Max plan]**. — [Claude release notes](https://support.claude.com/en/articles/12138966-release-notes)
- **Cowork scheduled tasks [shipped Feb 25, 2026]**: recurring and on-demand tasks such as "a morning brief, weekly spreadsheet updates, Friday team presentations". Each run is a fresh Cowork session that reads files, connectors and context at execution time. — [Claude on X](https://x.com/claudeai/status/2026720870631354429); [Claude release notes](https://support.claude.com/en/articles/12138966-release-notes); [Vellum](https://www.vellum.ai/blog/official-claude-cowork-breakdown)
- **Cowork moves to the cloud [Oct 6, 2026]**: the "Only on this computer" option is removed on Pro and Max, and every new Cowork task runs in the cloud. Scheduled tasks therefore no longer depend on the Mac being awake. — [Hacking Demand](https://hackingdemand.com/blog/claude-cowork-cloud-october-6) (secondary; not verified against an Anthropic primary source)

**Google Gemini**
- **Scheduled Actions [shipped 2025]**: a single instruction becomes a daily or weekly automated task. Available on AI Pro and Ultra and some Workspace plans, with up to 10 active actions. — [Learn Prompting](https://learnprompting.org/blog/gemini-scheduled-actions); [datastudios](https://www.datastudios.org/post/google-gemini-s-new-scheduled-actions-what-it-is-how-it-works-and-why-it-matters) (secondary; exact launch date not captured)
- **Gemini Spark [announced May 19, 2026 at I/O; Ultra beta from the week of May 25, 2026; later reported rolling out to US Ultra]**: a "24/7" agent on dedicated Google Cloud VMs.
  - Tasks keep running after the laptop closes.
  - It takes tasks via a dedicated Gmail address, browses with Chrome, and monitors inboxes (for example, catching customer questions for a small business).
  - Built on Gemini 3.5 plus the Antigravity agent harness.
  - Sources: [TechCrunch](https://techcrunch.com/2026/05/19/google-introduces-gemini-spark-a-24-7-agentic-assistant-with-gmail-integration/); [TNW](https://thenextweb.com/news/google-gemini-spark-agentic-assistant-gmail-io-2026); [Android Police](https://www.androidpolice.com/gemini-spark-starts-landing-for-ai-ultra-subscribers/); [Thurrott](https://www.thurrott.com/a-i/336765/googles-gemini-spark-agent-is-now-available-for-ai-ultra-subscribers-in-the-us)
- **Agent tab with scheduling and skills [reported May 2026, from code leaks]**: Google is preparing a dedicated Agent Mode tab that folds in scheduled actions and reusable "skills" (procedural recipes). Spark code reportedly contains a task scheduler and skill system. — [Forbes (code teardown)](https://www.forbes.com/sites/paulmonckton/2026/05/16/inside-gemini-spark-code-reveals-the-skill-system-and-task-scheduler-powering-googles-ai-agent/); [TestingCatalog](https://www.testingcatalog.com/google-prepares-agent-mode-on-gemini-to-tackle-complex-tasks/)

**Poke (The Interaction Company; acquired by Cognition, Jul 2026)**
- **[shipped]** Proactive morning briefings, email flagging, reminders, scheduled automations, flight check-ins and deal tracking, all delivered as text messages. — [AI Agent Index](https://theaiagentindex.com/agents/poke); [Unite.AI review](https://www.unite.ai/poke-review/)

**Lindy**
- **Relaunch as a personal AI executive assistant [shipped Feb 2026]**:
  - Autonomous inbox triage and replies drafted "in your voice".
  - Scheduling, pre-call meeting prep, meeting recording, and a daily brief.
  - Proactive texts during the day, for example "your 3pm with sarah got moved, want me to shuffle the rest of your afternoon?"
  - Sources: [mejba review](https://www.mejba.me/blog/lindy-ai-executive-assistant-review); [usecarly: What is Lindy](https://www.usecarly.com/blog/what-is-lindy-ai/); [Mastra roundup](https://mastra.ai/blog/best-personal-ai-assistants-in-2026) (all secondary)

**Manus**
- **Manus 2.0 and Cue [launched Sep 28, 2026, early access]**: scheduled tasks became "Automations" that can be triggered by email, calendar events, Slack messages or Notion updates. A purchasable "Cloud Computer" keeps jobs running after the device shuts down. — [Implicator](https://www.implicator.ai/manus-cue-agents-phone-numbers-wallets/); [CellCog](https://cellcog.ai/blog/manus-2-0/)

### Inferences
- The table-stakes feature set is now: clock schedules, fuzzy time windows, a central task manager page, notify-only-on-change monitoring, and event triggers on Gmail, Slack, GitHub and calendar.
- Event triggers are still premium or enterprise-gated at OpenAI (Work, admin-enabled). Startups such as Manus, Lindy and Poke offer them to individuals.
- OpenAI's auto-pause on ignored tasks and Pulse's "that's it for today" stop are deliberate anti-noise patterns, worth copying.
- Cloud execution (Spark VMs, Cowork cloud, the Manus Cloud Computer) is the 2026 answer to "my laptop is asleep". This is exactly the gap a homegrown always-on agent fills, and the commercial products have now closed it.

### Gaps
- No primary OpenAI doc was reachable (403), so exact per-tier task counts for Plus and Pro were not confirmed.
- The Gemini Scheduled Actions launch date was not captured from a primary source.
- I could not confirm whether Claude's Cowork scheduled tasks support event triggers (email or calendar) rather than only clock schedules.
- I found no evidence of Apple Siri scheduled or proactive agent runs beyond existing Apple Intelligence notification summaries (not researched in depth).

## Channels: where you can talk to it

### Takeaway
Messaging-native assistants have pushed hardest on channels: Poke covers iMessage, SMS, WhatsApp and Telegram, and Lindy covers iMessage, SMS, email and Slack. Big vendors focus on their own apps plus email ingress (Spark's Gmail address, Manus's @manus.bot address) and phone-to-desktop relays (Claude Dispatch). Giving the agent its own email address, phone number and wallet (Manus Cue) is the newest pattern.

### Cited Findings
- **Poke [shipped]**:
  - Works entirely inside Apple Messages, SMS, WhatsApp (some markets) or Telegram, with no app to install.
  - Accepts voice memos.
  - On Jun 4, 2026 it became the first AI agent approved for Apple's Messages for Business, giving it native iMessage access.
  - Limitation: it cannot manage multiple phone numbers on one account.
  - Sources: [Unite.AI](https://www.unite.ai/poke-review/); [AI Agent Index](https://theaiagentindex.com/agents/poke)
- **Lindy [shipped 2026]**: reachable through the web app, email, Slack, iMessage and SMS. — [usecarly](https://www.usecarly.com/blog/what-is-lindy-ai/); [Whatfinger](https://startup.whatfinger.com/2026/04/07/how-to-turn-imessage-into-an-ai-executive-assistant-with-lindy/)
- **Gemini Spark [preview/Ultra, May 2026]**:
  - You assign tasks by emailing a dedicated Gmail address, "much as they would message a human colleague".
  - Progress shows on Android through the "Halo" system.
  - Sources: [TechCrunch](https://techcrunch.com/2026/05/19/google-introduces-gemini-spark-a-24-7-agentic-assistant-with-gmail-integration/); [TNW](https://thenextweb.com/news/google-gemini-spark-agentic-assistant-gmail-io-2026)
- **Mail Manus [shipped]**: forward an email to a unique @manus.bot address to trigger a task (summary, analysis, draft reply), and results come back by email. — [Manus docs](https://manus.im/docs/features/mail-manus)
- **Manus Cue [early access, Sep 28, 2026]**:
  - Each agent gets its own email address, phone number, wallet and computer.
  - Agents can send messages, take calls, and pay within user-set budgets.
  - Available on web, desktop and mobile; the iOS app was pending App Store review.
  - Source: [Implicator](https://www.implicator.ai/manus-cue-agents-phone-numbers-wallets/)
- **Claude Dispatch [research preview, Mar 17, 2026, Pro/Max]**:
  - One persistent conversation with Claude that runs on your desktop; you message it from your phone and "come back to finished work".
  - It reaches local files, plugins and MCP connectors.
  - Reported limitation: no push notification when a task finishes, so you must check back.
  - Cowork itself reached web and mobile with remote sessions on Jul 7, 2026.
  - Sources: [Felix Rieseberg (Anthropic) on X](https://x.com/felixrieseberg/status/2034005731457044577); [Forbes](https://www.forbes.com/sites/ronschmelzer/2026/03/20/claude-dispatch-lets-you-control-claude-cowork-with-your-phone/); [lowcode.agency](https://www.lowcode.agency/blog/claude-dispatch-explained); [Claude release notes](https://support.claude.com/en/articles/12138966-release-notes)
- **Claude in Chrome notifications [shipped Nov 24, 2025]**: notifies when Claude needs permission or finishes a task. — [Claude release notes](https://support.claude.com/en/articles/12138966-release-notes)
- **ChatGPT Scheduled Tasks**: notify on web and mobile. — [9to5Mac](https://9to5mac.com/2026/06/17/openai-launches-scheduled-tasks-in-chatgpt-details-here/)
- **Siri AI [announced WWDC Jun 2026; beta "later in 2026"]**:
  - A dedicated Siri app holds past conversations, with history synced over iCloud.
  - Device coverage includes iPhone 16+, iPhone 15 Pro, M1+ Macs, Vision Pro and Apple Watch Series 9+.
  - Not available in China; initially restricted in the EU.
  - Sources: [Apple Newsroom](https://www.apple.com/newsroom/2026/06/apple-unveils-next-generation-of-apple-intelligence-siri-ai-and-more/); [Yahoo/Engadget recap](https://tech.yahoo.com/ai/apple-intelligence/articles/apple-wwdc-2026-recap-siri-233556375.html)

### Inferences
- For a single power user, a texting interface (iMessage or SMS) with proactive pushes is the strongest "always-on" channel. Poke and Lindy validate this, and Apple is now approving agents for Messages for Business.
- An inbound email address for the agent (Spark, Manus) is a cheap, high-value channel: forward anything and get the result back.
- Push-on-completion is still uneven. Claude Dispatch reportedly lacks it, while Claude in Chrome and ChatGPT have it.

### Gaps
- I found no sourced evidence of first-party WhatsApp, voice-call (phone number) or CarPlay/Android Auto channels for ChatGPT, Claude or Gemini in this pass. Gemini in Android Auto exists, but I did not verify it here.
- Apple Watch and car channels were not researched in depth.

## Integrations: email, calendar, contacts, drive, MCP, payments, smart home

### Takeaway
Google has the deepest native personal-data integration: Personal Intelligence spans Gmail, Photos, Search and YouTube history, and went free in the US in March 2026. Claude and Poke lean on MCP and connectors. OpenAI leads on payments through Instant Checkout and the Agentic Commerce Protocol. Smart-home control appears mainly in Poke (Philips Hue, Sonos).

### Cited Findings
- **Gemini Personal Intelligence [shipped Jan 14, 2026 to US AI Pro/Ultra; free for all US users Mar 17, 2026]**: opt-in. Gemini reads Gmail, Photos, Search and YouTube history to personalise answers. — [Fortune](https://fortune.com/2026/01/14/google-gemini-ai-personal-assistant-gmail-photos-youtube-history-personal-intelligence/); [Android Authority](https://www.androidauthority.com/google-gemini-personal-intelligence-rollout-3632287/); [RoboRhythms](https://www.roborhythms.com/google-gemini-personal-intelligence-free-gmail-march-2026/) (secondary for the free date)
- **Gemini Spark integrations**: native Gmail, Calendar, Docs, Sheets, Slides and Drive, plus MCP for third-party apps (reportedly three MCP apps at launch). — [TechCrunch](https://techcrunch.com/2026/05/19/google-introduces-gemini-spark-a-24-7-agentic-assistant-with-gmail-integration/); [TNW](https://thenextweb.com/news/google-gemini-spark-agentic-assistant-gmail-io-2026)
- **Claude**:
  - Sep 3, 2025: location, maps and calendar app access on iOS and Android, including calendar drafting.
  - Jan 12, 2026: health and fitness data on iOS/Android (Pro/Max, US).
  - Feb 24, 2026: Cowork plugin marketplace.
  - Jul 7, 2026: Microsoft 365 connector gained write tools for email, calendar and files.
  - Source: [Claude release notes](https://support.claude.com/en/articles/12138966-release-notes)
- **Poke**:
  - 40+ services, including Gmail, Outlook, Google Calendar, Notion, GitHub, Philips Hue, Sonos, Oura, Strava, Navan and Granola.
  - Acts as an MCP client.
  - Email is limited to Gmail and Outlook.
  - Sources: [AI Agent Index](https://theaiagentindex.com/agents/poke); [Unite.AI](https://www.unite.ai/poke-review/)
- **ChatGPT payments: Instant Checkout [shipped Sep 29, 2025]**:
  - Buy inside ChatGPT, starting with US Etsy sellers; Shopify merchants (Glossier, SKIMS and others) were "coming soon".
  - Single-item purchases only at launch.
  - Built on the Agentic Commerce Protocol, an open standard co-developed with Stripe; the merchant stays merchant of record.
  - Sources: [Stripe newsroom](https://stripe.com/newsroom/news/stripe-openai-instant-checkout); [CNBC](https://www.cnbc.com/2025/09/29/chatgpt-instant-checkout-etsy-shopify.html)
- **ChatGPT "Work" agent**: works across connected apps and files to produce documents, spreadsheets, presentations, reports and "Sites". Webhook triggers support Gmail, Slack and GitHub. — [OpenAI release notes (search excerpt)](https://help.openai.com/en/articles/6825453-chatgpt-release-notes)
- **Manus Cue**:
  - Agent wallets make payments within user-set budgets.
  - Computer Use gives agents access to approved files, browsers and apps.
  - Automations are triggered from email, calendar, Slack and Notion.
  - Source: [Implicator](https://www.implicator.ai/manus-cue-agents-phone-numbers-wallets/)
- **Siri AI [announced]**:
  - Personal-context search across messages, emails, photos "and more".
  - "Systemwide app actions" (the App Intents layer).
  - Apple's newsroom gives no App Intents specifics.
  - Sources: [Apple Newsroom](https://www.apple.com/newsroom/2026/06/apple-unveils-next-generation-of-apple-intelligence-siri-ai-and-more/)
- **Gemini behind Siri**: Google confirmed Gemini-powered Siri "coming later this year" (Apr 2026). Several Siri features first targeted for iOS 26.4 (personal-information access, cross-app automation) slipped across releases. — [MacRumors](https://www.macrumors.com/2026/04/22/google-gemini-powered-siri-2026/); [Geeky Gadgets](https://www.geeky-gadgets.com/ios-26-4-siri-2-0-gemini/) (secondary)

### Inferences
- Commercial assistants converge on four integration pillars: email, calendar, docs/drive, and MCP for everything else.
- Differentiators for a power user:
  - Payments with budgets (Manus wallets, OpenAI ACP).
  - Smart home (Poke).
  - Health data (Claude mobile, Poke via Oura and Strava).
  - On-device personal data such as Messages and Photos (Apple, and Google via Photos).
- Contacts integration is rarely called out explicitly in any product's marketing.

### Gaps
- I could not find a sourced list of ChatGPT consumer connectors/apps in 2026 because the release notes were blocked.
- Gemini smart-home control (Google Home) was not researched here.
- Lindy's integration count and pricing were not verified.

## Memory: what is remembered, user control, project scoping, cross-session recall

### Takeaway
All three big vendors now ship cross-chat memory with view and edit controls. OpenAI added "Memory Sources", which shows which memories or chats shaped a reply, and a memory summary page. Claude moved to categorised, editable memory entries with sensitive-topic controls, plus project-scoped memory in Cowork. Google's memory is mostly "Personal Intelligence" over your Google data. Apple promises on-device personal context with iCloud-synced Siri history.

### Cited Findings
- **ChatGPT memory upgrade [shipped May 5, 2026, US Plus/Pro first, then Free/Go]**:
  - Built on a "dreaming" architecture with twice the memory capacity.
  - Includes a memory summary page where you can review and correct memories and tell ChatGPT what topics to bring up and when.
  - OpenAI's internal evals: factual recall 67.9% → 82.8%; preference adherence 55.3% → 71.3%.
  - Sources: [Neowin](https://www.neowin.net/news/openai-is-rolling-out-a-major-upgrade-to-chatgpt-memory/); [EdTech Innovation Hub](https://www.edtechinnovationhub.com/news/openai-rolls-out-new-chatgpt-memory-system-to-keep-personalization-current); [Beginners in AI](https://beginnersinai.org/whats-new-chatgpt-2026/) (eval numbers come via secondary sources)
- **ChatGPT Memory Sources [shipped 2026, all plans]**: shows which saved memories, past chats or knowledge files influenced a response, with controls for each. — [Beginners in AI](https://beginnersinai.org/whats-new-chatgpt-2026/) (secondary)
- **ChatGPT memory for organisations**: improved memory for Enterprise/Edu (Jun 25, 2026) and Business. — [OpenAI Enterprise release notes (search excerpt)](https://help.openai.com/en/articles/10128477-chatgpt-enterprise-and-edu-release-notes)
- **Claude memory timeline** (source: [Claude release notes](https://support.claude.com/en/articles/12138966-release-notes)):
  - Aug 11, 2025: search past conversations.
  - Sep 11, 2025: memory for Team, plus incognito chats.
  - Sep 18, 2025: memory for Enterprise.
  - Oct 23, 2025: memory for Max.
  - Mar 2, 2026: memory from chat history for all users, including Free.
  - Jul 10, 2026: memory redesigned as individual, categorised entries updated during conversations.
  - Aug 25, 2026: memory spans chat and Cowork, with editable topics and a sensitive-topics control.
- **Claude Cowork project memory**: Claude remembers context from tasks run in a project and applies it to future tasks in that project. — [Claude support: Cowork projects](https://support.claude.com/en/articles/14116274-organize-your-tasks-with-projects-in-claude-cowork); [search excerpt](https://hackingdemand.com/blog/claude-cowork-cloud-october-6)
- **Open question (community)**: it is unclear whether scheduled-task runs read and write account memory. — [GitHub issue (tiavelum/claude-mechanics #27)](https://github.com/tiavelum/claude-mechanics/issues/27)
- **Gemini Personal Intelligence**: opt-in, uses Google app data in real time. Code strings suggest Gemini Live will tap it ("likely soon"). — [Android Authority](https://www.androidauthority.com/google-gemini-personal-intelligence-rollout-3632287/); [Yahoo Tech](https://tech.yahoo.com/articles/gemini-live-chats-way-more-111158550.html)
- **Siri [announced]**: multi-turn memory and personal context from Messages, Photos, Mail and Notes, with conversation history synced via iCloud across iPhone, iPad, Mac, Watch and Vision Pro. — [Yahoo/Engadget recap](https://tech.yahoo.com/ai/apple-intelligence/articles/apple-wwdc-2026-recap-siri-233556375.html); [Apple Newsroom](https://www.apple.com/newsroom/2026/06/apple-unveils-next-generation-of-apple-intelligence-siri-ai-and-more/)
- **Poke**: a "Maximum Privacy" setting excludes user data from model training. — [AI Agent Index](https://theaiagentindex.com/agents/poke)

### Inferences
- Expected memory UX in 2026:
  - Viewable, editable, categorised memory entries.
  - Provenance ("why did you say that": Memory Sources).
  - Project scoping.
  - Incognito/temporary chats.
  - Sensitive-topic exclusion.
- A homegrown agent with plain-file memory is behind on provenance and categorised editing UX, but ahead on transparency (the user can read the files directly).

### Gaps
- I did not find a sourced description of a Claude "import memory from another assistant" launch date. A skill exists in this environment, but I have no dated public source.
- Gemini's explicit "saved info" memory controls in 2026 were not researched.

## Approvals and safety: confirming side-effect actions, permission models

### Takeaway
The common pattern is to confirm before consequential actions (purchases, sending email). Vendors add a user "takeover" for logins and credentials, a "watch mode" on sensitive sites, budgets and spending limits for payments (Manus), and admin-gated triggers in enterprise. Approval prompts surface as notifications (Claude in Chrome).

### Cited Findings
- **ChatGPT agent [shipped Jul 2025]**:
  - Asks permission before actions with real-world consequences (purchases, sending email).
  - "Takeover mode" lets the user type logins privately, so the agent never sees credentials.
  - "Watch Mode" requires active user oversight on sensitive sites such as email.
  - The agent can be interrupted mid-task.
  - Sources: [OpenAI: Introducing ChatGPT agent](https://openai.com/index/introducing-chatgpt-agent/); [Tibor Blaho summary on Threads](https://www.threads.com/@btibor91/post/DMOASoeos9a/-chatgpt-agent-asks-for-confirmation-only-when-needed-before-taking-actions-with)
- **ChatGPT scheduled tasks**: email sending requires user approval. Webhook triggers in Work are admin-enabled for approved apps only. — [usecarly](https://www.usecarly.com/blog/chatgpt-scheduled-tasks/); [OpenAI Enterprise release notes (search excerpt)](https://help.openai.com/en/articles/10128477-chatgpt-enterprise-and-edu-release-notes)
- **Gemini Agent [trial, Nov 18, 2025, US AI Ultra, web]**: pauses for confirmation before critical actions such as sending email or buying something; the user can pause or take over at any time. — [Google blog: Gemini 3 in the Gemini app](https://blog.google/products/gemini/gemini-3-gemini-app/); [9to5Google](https://9to5google.com/2025/11/18/gemini-3-pro-app/)
- **Claude in Chrome**: notifications when Claude needs permission (Nov 24, 2025), site-specific controls (Sep 29, 2025), and admin controls for desktop extensions (Aug 21, 2025). — [Claude release notes](https://support.claude.com/en/articles/12138966-release-notes)
- **Manus Cue**: payments only within user-set budgets; Computer Use limited to approved files, browsers and apps. — [Implicator](https://www.implicator.ai/manus-cue-agents-phone-numbers-wallets/)
- **Instant Checkout**: the merchant stays merchant of record, and ACP passes payment details securely between buyer and merchant. — [Stripe](https://stripe.com/newsroom/news/stripe-openai-instant-checkout)

### Inferences
- The approval taxonomy worth matching:
  1. Read-only actions run automatically.
  2. Reversible writes are configurable.
  3. Irreversible or outward-facing actions (send, pay, delete) always confirm, with the confirmation pushed to the phone.
  4. Credentials are entered by the human through takeover, never by the agent.
  5. Spending is budget-capped.
- Async approval while the user is away (a push asking "approve?") is the key UX for an always-on agent. Claude in Chrome has it; the others are unclear.

### Gaps
- Exact Gemini Spark approval semantics for unattended 24/7 runs were not described in the sources fetched.
- Poke and Lindy approval models (draft vs auto-send) were not documented in a primary source.

## Multi-modal: voice, image/file, screen sharing, camera

### Takeaway
Voice that can reach personal tools (email, calendar) is now shipped at Claude and promised at Gemini Live. Screen awareness is the Apple and Siri angle. Texting assistants accept voice memos and photos.

### Cited Findings
- **Claude voice mode [beta from May 27, 2025, all plans, mobile/desktop/web]**:
  - Spoken conversations that check Google Calendar, Gmail and Docs and read the results back.
  - Jul 23, 2026 update: paid plans can choose Opus or Sonnet (previously Haiku-only), and voice can use connected tools (Gmail, Calendar, Docs, Slack).
  - Sources: [TechCrunch 2025](https://techcrunch.com/2025/05/27/anthropic-launches-a-voice-mode-for-claude/); [TechCrunch 2026](https://techcrunch.com/2026/07/23/anthropic-updates-claude-voice-mode-with-more-capable-models/); [Claude support](https://support.claude.com/en/articles/11101966-use-voice-mode)
- **Claude in Chrome**: image uploads and screenshot tools (Oct 15, 2025). **Computer use** research preview in Cowork (Mar 23, 2026). — [Claude release notes](https://support.claude.com/en/articles/12138966-release-notes)
- **Siri AI [announced]**: on-screen awareness that answers questions about what is on screen and builds multi-step calendar events from on-screen text. — [Apple Newsroom](https://www.apple.com/newsroom/2026/06/apple-unveils-next-generation-of-apple-intelligence-siri-ai-and-more/); [Yahoo/Engadget recap](https://tech.yahoo.com/ai/apple-intelligence/articles/apple-wwdc-2026-recap-siri-233556375.html)
- **Gemini Live**: Personal Intelligence integration expected ("likely soon", from code strings). — [Yahoo Tech](https://tech.yahoo.com/articles/gemini-live-chats-way-more-111158550.html)
- **Poke**: voice memos, photo editing, video summarisation. — [Unite.AI](https://www.unite.ai/poke-review/); [AI Agent Index](https://theaiagentindex.com/agents/poke)

### Inferences
- "Talk to it while driving and have it check my calendar and email" is now baseline at Claude and coming at Gemini.

### Gaps
- Gemini Live camera and screen sharing and ChatGPT Advanced Voice (video, screen share) were not re-verified with 2025-2026 sources in this pass.

## Outputs: artifacts, canvases, documents, apps, sharing

### Takeaway
Output surfaces have expanded from chat to real files and hosted pages: Claude makes Docs, Slides, Design, artifacts and interactive apps, and ChatGPT Work produces documents, sheets, decks and "Sites".

### Cited Findings
- **Claude**:
  - Sep 9, 2025: file creation and editing for spreadsheets, decks, docs and PDFs.
  - Aug 21, 2025: shared artifacts can be embedded.
  - Mar 25, 2026: interactive apps rendered in the iOS and Android apps.
  - Jun 12, 2026: in-place draft editing.
  - Sep 16, 2026: Claude Design, Slides and Docs available in any conversation, with on-canvas editing; chat and Cowork unified.
  - Source: [Claude release notes](https://support.claude.com/en/articles/12138966-release-notes)
- **ChatGPT Work**: produces finished documents, spreadsheets, presentations, reports and Sites. — [OpenAI release notes (search excerpt)](https://help.openai.com/en/articles/6825453-chatgpt-release-notes)
- **Shareable scheduled tasks**: available in ChatGPT for consumer and workspace tiers. — [OpenAI release notes (search excerpt)](https://help.openai.com/en/articles/10128477-chatgpt-enterprise-and-edu-release-notes)

### Inferences
- A personal agent that can publish a shareable page or document (for example, a morning brief as a page) matches the commercial baseline.

### Gaps
- Gemini Canvas and output sharing were not researched in this pass.

## Background and async: long-running tasks, notify when done, parallel tasks

### Takeaway
2026 is the year of cloud-hosted agents that outlive the client: Gemini Spark VMs, Cowork in the cloud from Oct 6, 2026, the Manus Cloud Computer, and Poke and Lindy server-side. Parallel multi-agent work is offered by Manus (agent groups). Notification on completion is common but not universal.

### Cited Findings
- **Gemini Spark**: runs on dedicated Cloud VMs, keeps working after the laptop closes or the phone locks, and handles long-horizon tasks with minimal oversight. — [TechCrunch](https://techcrunch.com/2026/05/19/google-introduces-gemini-spark-a-24-7-agentic-assistant-with-gmail-integration/)
- **Claude Cowork**: research preview on Mac desktop (Jan 12, 2026, Max; Jan 16, Pro), then web and mobile with remote sessions (Jul 7, 2026), then cloud-by-default for new tasks (Oct 6, 2026). — [Claude release notes](https://support.claude.com/en/articles/12138966-release-notes); [Hacking Demand](https://hackingdemand.com/blog/claude-cowork-cloud-october-6)
- **Claude in Chrome**: long-running workflows (Sep 16, 2025) and completion notifications (Nov 24, 2025). — [Claude release notes](https://support.claude.com/en/articles/12138966-release-notes)
- **Manus Cue**: multiple agents can be grouped for collaborative work (research, shortlisting, drafting), and Cloud Computer keeps jobs running after shutdown. — [Implicator](https://www.implicator.ai/manus-cue-agents-phone-numbers-wallets/)
- **ChatGPT agent**: accepts new input mid-task. — [Tibor Blaho on Threads](https://www.threads.com/@btibor91/post/DMOASoeos9a/-chatgpt-agent-asks-for-confirmation-only-when-needed-before-taking-actions-with)
- **ChatGPT workspace agents**: GA in Business, Enterprise and Edu on May 22, 2026. — [OpenAI release notes (search excerpt)](https://help.openai.com/en/articles/10128477-chatgpt-enterprise-and-edu-release-notes)

### Inferences
- A homegrown always-on agent's main historic advantage, "runs while my laptop sleeps", is being commoditised. Its remaining edges are:
  - Local-machine access (files, apps, Mac runner).
  - No per-tier caps.
  - Custom channels.
  - Owning the memory files.

### Gaps
- Parallel task limits per tier (how many concurrent agent runs) for ChatGPT, Claude and Gemini were not found.

## Pricing and usage limits as signals of what is premium

### Takeaway
Premium-gated features are the always-on and compute-heavy ones: Pulse launched Pro-only at $200/mo, Gemini Agent and Spark are Ultra-only, Claude in Chrome scheduled tasks and Cowork started Max-only, and event triggers are Enterprise-only. Startups price around $16-20/mo with $160-200 "Ultra" tiers.

### Cited Findings
- **ChatGPT**:
  - Pulse launched for Pro ($200/mo) only.
  - Scheduled Tasks run at most hourly on Go, Plus, Pro, Business and Enterprise.
  - Free may get 3 active tasks (conflicting sources; see the Proactivity section).
  - Sources: [TechCrunch](https://techcrunch.com/2025/09/25/openai-launches-chatgpt-pulse-to-proactively-write-you-morning-briefs); [9to5Mac](https://9to5mac.com/2026/06/17/openai-launches-scheduled-tasks-in-chatgpt-details-here/)
- **Gemini**:
  - Scheduled Actions: AI Pro and Ultra, with a 10-action cap.
  - Gemini Agent (Nov 2025) and Spark (May 2026): US AI Ultra only.
  - Sources: [Learn Prompting](https://learnprompting.org/blog/gemini-scheduled-actions); [9to5Google](https://9to5google.com/2025/11/18/gemini-3-pro-app/); [TechCrunch](https://techcrunch.com/2026/05/19/google-introduces-gemini-spark-a-24-7-agentic-assistant-with-gmail-integration/)
- **Claude**:
  - Chrome scheduled tasks started on Max (Nov 2025).
  - Cowork started on Max (Jan 12, 2026), then Pro (Jan 16).
  - Dispatch is a Pro/Max preview.
  - Memory reached Free in Mar 2026.
  - Source: [Claude release notes](https://support.claude.com/en/articles/12138966-release-notes)
- **Poke (Q3 2026)**:
  - Tiers: Free; Pro $16/mo annual or $19 monthly; Ultra $160/mo annual or $199 monthly.
  - Usage: 100M+ messages in three months, "hundreds of thousands" of users (Jul 2026).
  - Funding: raised $15M.
  - Sources: [AI Agent Index](https://theaiagentindex.com/agents/poke); [AI Journal](https://aijourn.com/poke-com-raises-15m-to-put-an-ai-assistant-in-imessage/)
- **Manus**:
  - No Cue pricing disclosed at early access.
  - Meta's ~$2B acquisition was blocked by Beijing and the shares were repurchased.
  - Manus is seeking $500M at a $4B valuation.
  - Source: [Implicator](https://www.implicator.ai/manus-cue-agents-phone-numbers-wallets/)
- **Poke ownership**: Cognition acquired The Interaction Company in Jul 2026 ("low nine figures"). — [AI Agent Index](https://theaiagentindex.com/agents/poke) (secondary; not verified against a Cognition primary source)

### Inferences
- Vendors treat always-on, 24/7 cloud execution and event triggers as top-tier ($200-250/mo class) features. A self-hosted agent gives a power user these at infrastructure cost, which is its strongest value argument.

### Gaps
- Exact current prices for Google AI Ultra, Claude Max and Lindy were not fetched in this pass.
- Claude scheduled-task run caps per plan were not found.
