# Agent mode: design decisions

The record of the agent design rounds held with the user before any implementation. Nothing here is built yet, except the phone and PC failure work in "Done already". Rounds 1 to 4 are decided. The user's rule: a round isn't left until all of its decisions are made.

Each decision is marked with who decided it when that matters:
- **(user)**: the user decided it.
- **(agreed)**: Claude proposed it, and the user accepted it or didn't object when asked.
- **Rejected / dropped**: considered and turned down, kept so it isn't proposed again.

Dates: the ideation was on November 28, 2026 and was put on hold. Round 1 ran November 28–29, round 2 on November 29, round 3 from November 29 to December 6, and round 4 on December 6.

## Goal

- **The goal (user):** a full agent that acts on the user's behalf and that the user can also talk to.
- **First build (user):** "B" first: triage plus assistant. It sees new Teams messages, decides alerts, and acts with its tools.
- **Not yet (user):** talking to the agent ("giving the agent life later"). No dashboard chat, no "From the agent" thread, and no resuming its sessions.
- **The system usually runs while the user is away (user).** When the user is active, they'd normally stop the system: stopping means "I'm taking over".

## Round 1: what the agent is

### Harness and interface

- **Our own small harness interface (user):** start a session, send a message, stream events, cancel, approval requests. The user wants to use several harnesses: Claude Code, Codex, and possibly others.
- **First adapter: the Claude Agent SDK, `@anthropic-ai/claude-agent-sdk` (user).**
- **Later adapters (agreed):**
  - Codex, through `codex app-server` (Codex running as a server, driven over JSON-RPC on stdin/stdout, the way its VS Code extension works).
    - Not through Codex's SDK, which wraps the non-interactive mode and probably can't pause for an approval.
  - An ACP (Agent Client Protocol) adapter as a catch-all for Gemini, opencode and others, accepting its gaps.
- **Why not ACP first:** compared with the Claude Agent SDK, ACP has:
  - no system-prompt field;
  - only an unstable way to choose the model;
  - no upfront tool rules (only per-call permission requests);
  - tools only as a separate MCP server;
  - no standard usage reporting;
  - no way to feed a message into a running turn.
- **Not the OpenAI Agents SDK:** it is an API framework without the Codex harness, so it has no shell and no sandbox.
- **Dependencies (user):** the zero-npm-dependencies rule is dropped for the agent part.
- **On this PC:** neither `claude` nor `codex` is on PATH. `gemini` and `opencode` are installed.
  - **Checked in the spike:** the SDK ships its own Claude Code runtime, and the login is a one-time sign-in into the agent's own folder (see "Spike results").
- **Configuration (agreed):** the agent's model, prompt and allowed tools are config, so a future triage layer is mostly another config entry.
- **MCP compared with a .md file or skills:** MCP was kept because it gives permissions per tool, needs no shell, and works in every harness. With the Agent SDK our tools are in-process functions; there's no separate MCP process.
- **Permission prompts belong to the harness, not to MCP:**
  - Claude Code CLI: `--permission-prompt-tool`
  - Agent SDK: the `canUseTool` callback
  - Codex app-server: approval requests over JSON-RPC

### Runner

- **The runner runs inside the monitor process (agreed).** The user said it might not need its own process, and didn't object to this.
  - The harness is a child process, so a harness crash can't take the monitor down.
  - Teams tools are direct function calls into the monitor, queued between polls, with no HTTP relay.
  - The accepted cost: a runner bug could stall polling. Split it out only if that actually happens.
- **The harness process is alive only during a work session (user's question, confirmed).** It starts when there's work and exits when the agent is done with nothing queued.

### Context per turn

- **Every turn gets (user):**
  - the user's **instructions**: text the user writes and edits, like `CLAUDE.md`/`AGENTS.md` (called the "profile" until round 3, when the user let Claude pick the clearer name);
  - **`MEMORY.md`**;
  - the **new messages**;
  - the **N earlier messages of each chat**, marked as already seen. N is a Setup-tab setting, default 10.
- **More history** comes from the reading tools (round 2).
- **The runner puts the instructions and memory into each turn itself**, rather than relying on each harness's own memory loading, so it works the same for every harness.

### Memory

- **One file, `MEMORY.md`, holds the memories themselves; it's not an index (user).**
- **The agent edits it freely** with its own file tools, with no approval (user).
- **The agent home folder is a local git repository (user).** Every change to memory or the instructions becomes a commit.
  - Commit once per work session (round 2): its response to a batch, plus the messages that arrived before its final response.
- **The instructions are read-only for the agent (user, round 2).**
- **Split `MEMORY.md`** into an index plus topic files, as Claude Code does, only if it gets unwieldy.
- **Rejected:**
  - an injection cap, a maximum amount of memory text per prompt (user);
  - any consolidation or tidying mechanism (user: "overengineered");
  - `remember`/`forget` tools instead of file edits (user: "the agent would just edit as it pleases");
  - per-chat continuation (`keep_context`). Memory replaces it, because context spans chats (user).

### Sessions and batching

- **One agent (user).**
- **One prompt per batch:** everything a poll picks up goes into one prompt (user).
- **Messages that arrive mid-session** are fed into the running session through the SDK's streaming input, the way a user can message Claude while it works (user).
  - **Checked in the spike:** they land between tool calls, right after the running tool's result.
- **A work session lasts while there is work.** The next batch after it ends starts a fresh session from the instructions, memory and history (agreed).
- **Subagents** are the harness's own choice; we build nothing for them (agreed).
- **No parallel turns:** the user's model is one agent juggling several things, like a person.

### Modes and fallback

- **Policy mode and agent mode (user).**
- **Fallback is per message (user):** when the agent crashes, can't be reached, errors or times out, the policies handle that message.
- **No global switch (user):** every new message tries the agent again.
  - The user's words: keep trying for future messages "insofar as errors aren't costing my usage limits". Retries for any one message are bounded ("up to a point"); the exact number isn't decided.
- **Work done past a limit is thrown out, and the fallback policies handle the message (user).**
  - Caveat noted at the time: an action already taken, such as a sent message or a command that ran, can't be undone.
- **Dry run (user):** as decided in round 1, the agent's write calls needed the user's approval. **Round 3 redefined it:** dry run never writes, and approval became the separate Ask permission. See "Dry run" under round 3. These round 1 points still hold:
  - Alerts to the phone and memory edits go through.
  - A failure in dry run is only logged.
  - No policy shadow run alongside it: the user tests this in real time.
- **Agent failures are logged on the PC like other events (user).** No dashboard banner, and nothing sent to the phone while the policies still deliver.

### Time limits: stuck detection, not response limits

- **No response time limit (user).**
- **Stuck detection uses the SDK's event stream and hooks,** not "no event for N seconds" (user asked for it to be less heuristic). The states:

| State | Nudge (queued message the agent reads when it can) | Steer (interrupt plus message) | Stop and fall back |
|---|---|---|---|
| Model generating (tokens flowing) | — | — | never |
| Tool running (hooks give start and end) | 5 min | 10 min | 15 min |
| Waiting for the API (including startup) | — | — | 15 min |
| Nothing happening (process alive, no state) | — | — | 15 min |

- **All of these are Setup-tab settings (user).**
- **Generating never times out:** tokens flowing means it's working, and each step is bounded by the model's maximum output length.
- Nudge and steer only exist while a tool runs; in the other states nothing reads messages.
- The defaults were first proposed as 3 min (API) and 1 min (nothing). The user set both to 15.

### Two-layer triage and worker

- **Not now (user).** Nothing to decide yet. The user's long-term picture: a model that triages and guards against prompt injection, passing real work to a second model. The user left open whether that's a subagent inside one harness or separate agents in our architecture.
- **Claude's recommendation (not decided):** architectural separation. A cheap triage agent whose only tools are `notify`, `read` and `escalate(task)`. The runner starts a worker only on `escalate`, handing it the triage agent's task text rather than the raw message, so our code enforces the boundary, not a prompt.

### Data and risk

- **Work data (user):** "everything is allowed and within limits". No chats are excluded.
- **Prompt injection (user):** the risk is accepted for now. Approvals are the barrier.

### Done already (built from round 1, MVP only)

The phone's failure alarms and Events screen, and the PC's `monitor_down` event, are built and described in AGENTS.md (Android app section). They are not repeated here.

## Round 2: capabilities

### General

- **Every ability is a tool** our runner defines. Its code runs in the monitor process, and anything touching Teams is queued between polls.
- **Tools take chats, people and messages by ID (agreed).** `lookup` is the only way to turn names into IDs, so ambiguous names are handled in one place.
- **Plain text only (user).** No markdown.
- **Microsoft Graph is out (user):** "it won't work with this Microsoft account".
  - Microsoft's Teams MCP server (Work IQ / Agent 365, a preview needing tenant setup and probably Copilot licensing) and the community `floriscornel/teams-mcp` (Graph with admin consent) were looked at only as interface models.
  - The user's verdict: if ours is sufficient, that's fine.
  - Ours covers their tools, and adds the chat-management ones Microsoft's server has.
- **Our own message format, not Graph's (agreed).** Graph's is wordy and we'd have to convert to it anyway:

```
{ id, chat, time, from: {id, name}, text, replyTo?, mentions?, reactions: [{emoji, by}], attachments: [{id, name}], edited?, deleted? }
```

  `text` is plain text, converted from Teams' HTML when read.

- **Readable by default (user, December 8, 2026).** After the first live run, the user found the JSON hard to read and full of IDs. New messages, timer prompts, `read_chat` and `search_messages` now give one message per line, `[Tue, Dec 8, 1:38 PM · #1796755138320] Emma Ozer: text`:
  - later lines of the text are indented;
  - `(edited)` or `(reply to #id)` follows the name;
  - files and reactions go on indented lines below;
  - the user is "You", and mentions read as `@Name`;
  - the chat's ID appears once, in its header line.
  - People's IDs are left out. `lookup` finds them, and so does the new `get_message(chat, message)`, which returns one message in the JSON form above. `read_chat` and `search_messages` return JSON with `details: true`.
  - Message IDs stay because the tools need them. A tool also accepts an ID written with its `#`.
  - Measured on the first live prompt (Emma's chat, 11 messages): 1,806 characters instead of 3,559. The saving is small next to the ~22k tokens of Claude Code's prompt and tools that every session reads from the cache. Readability was the reason for the change.
- **Pictures (user, December 8, 2026).** Pictures pasted into a message are numbered in its text: `[image 1]`, or `[image 2: alt text]` when the alt text says more than "image".
  - **In the prompt:** the pictures of new messages, and of the user's messages that get new reactions, go into the prompt itself as image blocks after the text, each with a label such as `Picture 1 of 2 in message #… (Emma Ozer, chat "…")`. There is no limit on how many (user). A picture that can't be loaded gets a label saying why.
  - **Everywhere else:** `view_image(chat, message, image)` returns the picture.
  - **Fetching:** Teams stores pasted pictures in its media service (`https://<region>-api.asm.skype.com/v1/objects/<id>/views/imgo`). The chat service's token fetches them (verified December 8, 2026; the mt token gets 401). `teams-api` sends the token only to that host, never to an address taken from a message.
  - **Limits:** Claude takes JPEG, PNG, GIF and WebP up to 5 MB base64-encoded. The `imgo` view is a JPEG: 16 KB and 33 KB for the first live run's two screenshots.
  - **Verified live:** a real session (`claude-haiku-5-5`) named the colours of a test picture in its prompt and of one returned by `view_image`.
  - **Not covered:** picture files sent as attachments, which `read_attachment` saves to the home folder (the agent's Read tool can open them), and pictures inside cards.

### Reading

- **Source (user):** Teams' local IndexedDB cache wherever it has the data. Teams' own web API, called from inside the Teams page, only for history older than the cache.
- **Ruled out:** opening the chat and scrolling, which means clicks in the user's Teams window and gets in the way of the poll.
- **Measured on November 28–29, 2026** (counts and timestamps only, no message text):
  - **Fresh:** all 34 chats active in the last 30 days had cached messages, and in every one the newest cached message equals the chat's last-message time.
  - **Depth:** busy chats go back about 220 days (hundreds of messages each), probably since this Teams install began caching. Some chats show only a few days, which could be a short chat or only part of the history.
  - **Searchable:** messages carry `content` and Teams' own search keys.
  - **Unverified:** whether Teams writes a new message to the cache before the chat is opened. The monitor opens every unread chat, so the snapshot can't tell. Check it during implementation by reading the cache before the monitor opens a chat. New messages reach the agent from the poll, not the cache, so this only matters for history reads during a session.
- **Chats only (user).** Meeting chats are chats.
  - **Channels: later (user).** The cache has 18 channels, of which only 3 have posts; the newest was 3.5 days old. Reading and posting would be easy. Detecting new posts is the real work, because the monitor doesn't watch channels. (December 7, 2026: the monitor watches channels now and hands their posts to the agent; the tools still refuse channel IDs.)
  - **Calendar:** not in scope.
- **Search (user):** search everything we have "in a robust way, probably as robust as our Teams search is good":
  - the cache, using Teams' search keys;
  - the PC logs;
  - Teams' server-side search through the web API, for anything older.
- **Agent logs follow the PC log retention (user):** 30 days. No separate permanent decision store.

### Writing to Teams

- **Through Teams' web API from inside the page (user).** These are the same HTTP calls Teams makes, with its sign-in. There's no keyboard input, and the user's window isn't touched.
  - This changes AGENTS.md's "the MVP never sends messages" for agent mode. "Never type into Teams or send keyboard input" still holds.
  - After a send, the agent can confirm it by reading the cache back.
- **In this build, full featured (user):**
  - new one-on-one and group chats (with a topic);
  - replies and quoting a message;
  - @mentions;
  - editing and deleting;
  - reactions;
  - marking read or unread;
  - file attachments, both sending and reading;
  - chat management: adding and removing members, renaming chats.
- **Attachments (user):** in this build. The user thinks they shouldn't be hard. Sending is three steps:
  1. Upload to the user's OneDrive folder for Teams chat files.
  2. Share it with the chat's members.
  3. Send the message with the file attached.
  
  We'd learn the exact calls from Teams' own requests. The plan is to test by sending one file to the self-chat.
- **Not included:** deleting or leaving whole chats. Claude left them out; the user didn't ask for them.
- **Rejected:** putting text into the compose box (it switches the user's window and breaks easily), and "never send".

### Mentions

- **Reading (user, "the Slack way"):** a mention appears inline in `text` as `<@userId|Display Name>`. Since December 8, 2026 that is only the detailed form (`get_message`, `details: true`). The readable form shows `@Name`.
- **Sending:** the agent writes `<@userId>` inline. Teams fills in the person's Teams name.
  - **The agent can't change the shown name (user).**
  - The reading form `<@userId|Name>` is accepted only when Name is exactly that person's Teams name, so mentions copied from a read still work. Any other label is refused.
- **Rejected:**
  - A separate `mentions: [{text, userId}]` list. It's ambiguous when a name appears twice in a message.
  - The same list keyed by character index, or matched by order, discussed in a message the user then rewrote. Models count characters unreliably.
- **Strict checks before every send or edit (agreed).** The send is refused, with the reason, on:
  - a malformed code, such as `<@` with no `>`;
  - an unknown user ID;
  - a label other than the person's exact Teams name;
  - a plain "@Name" matching someone in the chat or a recipient, unless `plainAt: true` is passed (it probably means a forgotten mention).
- **`preview_message` (user):** runs the same checks without sending. It returns the errors, or the message exactly as Teams would show it, with the mentions spelled out.
  - With `message`, it previews an edit.
  - It needs only the cache: no Teams calls, no clicks.
- **`send_message` and `edit_message` run the checks again,** so skipping the preview is still safe.
- **After sending,** the result shows the rendered message and its mentions, so a wrong-person mention can be fixed with `edit_message`.
- **Round 3:** an approval for a send shows the rendered version, not the raw codes.

### Alerts and the agent's own log

- **`notify(title, summary, alarm, messages?)`:**
  - **The agent chooses alarm or notification only (user).** `alarm` is a boolean; it replaces the earlier `level`.
  - The agent writes its own summary line.
  - `messages` lists the messages the alert is about. The phone shows them under the summary (author, chat, start of the text), and the PC log records them.
  - The MVP alert wire format gains the agent's fields (summary, alarm choice); the details are for round 4.
- **`log(text, messages?)` (user):** the agent's own entries in the PC event log, readable on the dashboard and searchable later. It is the agent's journal, not an accounting tool.
- **`search_log(text?, since?, kind?)`:** searches the agent's past alerts, log entries, timers and sends, within the 30-day retention. It replaces the earlier `recent_decisions` and `search_decisions`.
- **No coverage rule (user): we trust the agent.**
  - The agent isn't required to `notify` or `log` every message.
  - The runner never points out messages the agent didn't act on.
  - Rejected: the "every message must be covered" rule, and the runner's end-of-session nudge.

### Timers

- **Our own, not the harness's (agreed).** Claude Code's cron tools live only in memory, are gone when the process exits, and fire only while it's idle. Our harness exits between sessions, and Codex has nothing comparable.
- **Tools:**
  - **`schedule(at | in, note, chat?, onFailure?)`** returns an ID. `at` is a clock time and `in` is a duration; the agent gives one or the other (user preferred this to a merged `when`). The runner tells the agent the exact time it set.
  - **`cancel_timer(id)`** and **`list_timers()`**.
- **Firing:** when a timer is due, the runner starts a session with the note and the chat's current state, so the agent can see whether the user read or replied. In agent mode this replaces delayed alerts: "check again in 10 min", and decide then.
- **Persistence and stopping (user liked the described behavior):**
  - Timers are kept in a file and checked by the runner.
  - **A deliberate stop cancels them,** logged as `timer_cancelled`. Stopping means the user has taken over.
  - **A crash or automatic restart keeps them.** The heartbeat tells a deliberate stop from a crash. Timers due while it was down fire on start, marked as late.
- **What the user sees:**
  - The future dashboard Agent tab lists active timers: when it fires, the note, the chat, and a Cancel button.
  - Scheduled, fired and cancelled timers go into the run's event log.
  - **A handover list:** the timers cancelled at the last stop, shown as "cancelled when you stopped". They are the agent's unfinished to-dos the user has taken over.
  - The phone's Events list does not show timers.
- **Failure when a timer fires (user):** treated like any agent failure and logged on the PC. The timer also carries its own fallback, set by the agent when it schedules it. The user's words: on failure, "whether to alert, notify, and/or execute the fallback policies on a given message":
  - **`onFailure: { alert: "alarm" | "notify" | "none", policies: [messageIds] }`**
  - `alert` sends the timer's note to the phone.
  - `policies` runs the listed messages through the fallback policies. Each message's policy delay counts from when it arrived, so an overdue one alerts at once.
  - **Default when left out (user):** `alert: "notify"`, no policies.

### What wakes the agent

- **New messages from the poll, and the agent's own timers (user).**
- **Reactions other people add to the user's messages (user, December 8, 2026).** The agent gets who reacted with what and the message as it is now; removals aren't reported. See AGENTS.md for how the monitor finds them.
- **Not the user's own activity (user),** such as reading or replying. The system usually runs while the user is away.
- **No scheduled digest for now.**

### Tools outside Teams

- **The SDK's Read, Write and Edit,** limited to the agent home folder. They're needed for `MEMORY.md`.
- **Bash, WebSearch and WebFetch are off, or gated somehow, for now (user).** The user wants to give the agent more abilities later.
  - Reason given: WebFetch could carry data out past the approvals (a crafted message gets the agent to fetch a URL containing data).
  - Round 3: they're exposed but set to Deny in every starter permission set.

### The tool list (user: "lgtm")

**Reading:** the cache first, then Teams' web API for older messages.

| Tool | What it does |
|---|---|
| `lookup(query)` | People and chats by name. Returns their IDs, your one-on-one chat with each person, and the group chats you share. Replaces the earlier `who` and `list_chats`. |
| `read_chat(chat, before?, after?, limit?, details?)` | Messages from one chat, readable (JSON with `details`). |
| `get_message(chat, message)` | One message with all its IDs (added December 8, 2026). |
| `view_image(chat, message, image?)` | A picture in a message (added December 8, 2026). |
| `search_messages(text, chat?, from?, since?, until?, details?)` | Searches every chat: the cache, then Teams' server search. |
| `read_attachment(message, file)` | Gets an attached file's contents. |

**Phone and PC log**

| Tool | What it does |
|---|---|
| `notify(title, summary, alarm, messages?)` | Sends an alert to the phone. |
| `log(text, messages?)` | Adds the agent's own entry to the PC event log. |
| `search_log(text?, since?, kind?)` | Searches its past alerts, log entries, timers and sends (30 days). |

**Teams writes:** Teams' web API from inside the page; approvals are round 3.

| Tool | What it does |
|---|---|
| `preview_message(to, text, replyTo?, attachments?, message?)` | Runs the checks and shows the rendered result; sends nothing. |
| `send_message(to, text, replyTo?, attachments?, plainAt?)` | `to` is a chat or a list of people. With people, it reuses an existing chat with exactly those people, or starts a new one (optionally with a topic). |
| `edit_message(message, text, plainAt?)` | Edits a message, with the same checks. |
| `delete_message(message)` | Deletes a message. |
| `react(message, emoji)` | Adds a reaction; an empty `emoji` removes it. |
| `mark_read(chat, read)` | Marks a chat read or unread. |
| `add_chat_member(chat, person)` | Adds a member. |
| `remove_chat_member(chat, person)` | Removes a member. |
| `rename_chat(chat, topic)` | Renames a chat. |

**Timers**

| Tool | What it does |
|---|---|
| `schedule(at \| in, note, chat?, onFailure?)` | Sets a timer and returns its ID. |
| `cancel_timer(id)` | Cancels a timer. |
| `list_timers()` | Lists open timers. |

**Memory:** the SDK's Read, Write and Edit, limited to the agent home folder.

## Fallback details (settled November 29, 2026, after round 2)

These came up while writing this doc and were settled before round 3:

1. **When a session fails, every message in it goes to the policies (user).** That includes messages the agent already referenced in a `notify` or `log`.
   - Alerts already sent can't be taken back, so a policy alert may repeat one the agent sent. The phone's dedupe is by `alertId`, so it doesn't catch this.
2. **Retries (user: "choose something reasonable"; Claude chose):**
   - A session that errors is retried up to **2 times, 1 minute apart**.
   - **Errors that a retry can't fix don't retry:** a hit usage limit, or an expired or missing login. They fall back at once.
   - Retries never delay a policy alert past its due time (point 3).
   - After the retries, the messages go to the policies. The next new message tries the agent again as usual.
3. **Policy delays are kept (user):** a message that falls back alerts when its policy delay is up, counted from when the message was sent. One already overdue alerts at once. The same applies to `onFailure.policies` on timers.
   - **How this doc reads the trust decision:** a message the agent handled in a session that succeeded never gets a policy alert later, even if the agent goes down afterwards.

## Round 3: permissions (decided November 29 to December 6, 2026)

### Permission values and sets

- **Three values, with Claude Code's names (agreed):** **Allow**, **Ask** and **Deny**. The user asked for conventional names instead of Claude's first "free / ask / off".
- **Permission sets (user):** named sets the user creates and edits, each giving one of the values to every individual tool.
  - Agent mode runs with one set chosen. How the user picks it belongs to round 4's mode switch.
  - **A tool a set doesn't list is denied (user).**
  - **No "always allow" button on an approval (agreed).** Standing permissions change only in the sets.
- **Starter sets (user):** each one contains the one before it.
  1. **Read only:** every write is denied; the agent reads freely.
  2. **Confirm with user:** every write asks.
  3. **Allow all:** every write is allowed.
  
  In all three (agreed): `notify` is allowed, and Bash, PowerShell, WebFetch and WebSearch are denied.
- **Always allowed, outside the sets (user):** tools with no effect outside the system:
  - memory edits, and the file tools inside the agent home folder;
  - timers: `schedule`, `cancel_timer`, `list_timers`;
  - `log`, `search_log`, `preview_message`;
  - TodoWrite;
  - `ask_user` (agreed);
  - the Teams reads: `lookup`, `read_chat`, `search_messages`, `read_attachment` (user: "allow").
- **Everything else follows the chosen set, including `notify` (user).**
- **Rejected:**
  - Claude's first split, which hardcoded the defaults per tool for a normal mode and a dry-run mode.
  - Making everything, memory and timers included, follow the sets. The user's rule: what has no effect outside the system is always allowed.

### Dry run

- **Dry run never writes (user).** It's **a switch that works with any set,** not a set or a per-tool value (user: they want dry run to combine with Ask).
  - **The switch sits next to the choice of set** in the mode switch (see round 4).
  - With it on, a call to a Teams write or an extra tool (Bash, web):

| The tool's value | Dry run off | Dry run on |
|---|---|---|
| Allow | Runs | Doesn't run; logged as "would have run"; the agent is told it succeeded |
| Ask | Waits for the user, then runs or is denied | Waits for the user. Approve: doesn't run, and the agent is told it succeeded. Deny: the agent is told the user denied it |
| Deny | Refused | Refused |

- **The agent isn't told it's in dry run (user).** A simulated call returns the same result a real one would, as far as possible.
  - **No made-up IDs (user):** the agent would likely notice within a few calls anyway.
  - **Fields that only exist after a real action are left out.** Claude's rule: only a few results create anything.
    - `send_message` normally returns the new message's ID, its time and the rendered message. In dry run it returns the rendered message and the chat; the time is the moment of the call; the message ID is left out.
    - A send that would start a new chat also leaves out the new chat's ID.
    - Sending an attachment leaves out the uploaded file's ID.
    - Edits, deletes, reactions, mark read, members and rename return what they normally do, which is no new ID.
  - **The lie isn't kept up everywhere (user: "that's ok").** If the agent reads the chat back, its message won't be there. Editing or reacting to it fails as it would for any message that doesn't exist.
- **Alerts to the phone still go out in dry run (user).**
  - The user first questioned this, since they'd test live and wouldn't rely on the system for urgent messages.
  - Claude's rationale: round 1's dry run let alerts through, and alerts reach only the user.
  - The user then chose to allow them.
  - Rejected: logging alerts only, with or without the policies running alongside.
- **Memory and timers stay real in dry run (agreed),** since they're always allowed.
  - So after a dry run, memory may record actions that never happened.
  - The home folder's git history can undo that. Whether the dashboard gets a button for it is a round 4 question.
- **Rejected:**
  - "Simulate" as a fourth per-tool value, and a fourth "Dry run" starter set.
  - Telling the agent "Dry run: not actually sent, carry on as if it had been" (user: lie about the action instead).
  - Dry run meaning "every write needs approval". That's now the Confirm with user set.

### Approvals

- **On the dashboard only, for now (user).** Not on the phone.
- **What an approval shows (user):** the tool and the parameters it was called with. A send also shows the rendered message (round 2).
- **No reason from the agent (user):** the user saw no need for one. The round 4 transcript shows the agent's reasoning anyway.
- **Approvals go into the event log in the first version (user).**
- **The agent waits for the answer (user: simpler at first, may ask for the background version later).**
  - Researched December 6, 2026 (Claude Code docs, Codex app-server README):
    - The Agent SDK's `canUseTool` pauses the turn until it answers, with no timeout.
    - The SDK also offers a `defer` decision in a `PreToolUse` hook: the process exits and the session resumes later, but the agent still does nothing meanwhile.
    - In Claude Code, only background subagents keep working around a pending prompt. The subagent that asked pauses; the main conversation carries on.
    - The Codex app-server sends approvals as JSON-RPC requests to the client. Its README doesn't say whether the turn continues meanwhile.
  - **The wait doesn't count toward stuck detection.** The approval callback is our own code, so the runner knows when it's waiting.
  - **The cost, accepted:** while an approval waits, new messages from other chats queue behind it.
  - **The background version, for later:** the call returns "waiting, request R1" at once; the runner carries out the approved action itself; the outcome wakes the agent like a timer does; `withdraw_request`.
- **Timeout (user):**
  - **The agent sets each request's timeout** with an optional `approvalTimeout` on our Teams tools.
  - **Otherwise a Setup-tab default of 15 minutes.** That includes Claude's built-in tools, which can't take an extra parameter.
  - **An expired request counts as denied (agreed).**
- **A deliberate stop cancels a pending approval (agreed),** logged.
- **Rejected for now:** phone notifications with Approve and Deny buttons, and a typed note with a denial.

### `ask_user`

- **Included (user):** `ask_user(question, options?, messages?)`.
  - It appears on the dashboard like an approval.
  - The agent waits for the answer, with the same timeout rules.
  - It's always allowed.
- **Possible implementation:** in the SDK, Claude's built-in AskUserQuestion also arrives through `canUseTool`, so it could appear the same way.
- **The limit:** one question and one answer, not a conversation. Talking to the agent is still for later.

### Claude's built-in tools

- **Claude Code has about 40 built-in tools.** The user would like the defaults eventually, configurable. **The first version is restricted (user: "yes"):**
  - **Exposed:**
    - Read, Write, Edit, Glob and Grep, limited to the agent home folder, with writes to the instructions refused;
    - Agent (subagents);
    - TodoWrite;
    - Bash, PowerShell, WebFetch and WebSearch, which follow the sets (Deny in every starter set).
  - **Hidden from the agent:**
    - Claude's own cron and wakeup tools, which are session-only and duplicate our timers;
    - AskUserQuestion (`ask_user` replaces it);
    - plan mode and worktrees;
    - desktop-app tools such as PushNotification, SendUserFile and Artifact.
- **Widening it later is a config change:** the tool gets a value in the sets.

### Sandbox and isolation

- **No OS sandbox (user).** The Claude Code docs say commands run unsandboxed on native Windows; only macOS, Linux and WSL2 have one. The harness runs as the user, and our tool rules are the only barrier.
- **Separate from the user's own Claude setup (agreed):**
  - `settingSources: []`, so none of the user's Claude settings, CLAUDE.md, plugins or MCP servers load.
  - **Its own config folder (`CLAUDE_CONFIG_DIR`)** for its settings, session history and login, kept out of the user's `~/.claude`.
- **Login (user: "whatever's most seamless"):**
  - The user wanted to use their normal login. But checked December 6, 2026: `~/.claude` holds no login file, because the desktop app keeps its own sign-in. So one sign-in is unavoidable.
  - **Claude's choice:** sign in once into the agent's config folder, so the login renews itself like a normal CLI login. If that doesn't work in the spike, fall back to `claude setup-token` (a one-year token from the subscription, kept in `.env`).
  - Same account either way, so usage limits are shared with the user's own Claude use.

## Round 4: UX (decided December 6, 2026)

The user accepted Claude's proposals except where marked, without reading every detail: they'll form a real opinion once they see the thing built. Treat this round as a starting point to adjust after trying it, not a fixed spec.

### Layout

- **Main tab:** the Monitor panel gains the mode switch: Policies or Agent, the permission set, and Dry run (agreed).
- **A new Agent tab, between Main and Setup (agreed):**
  - pending approvals and `ask_user` questions at the top;
  - the transcript;
  - timers and the handover list;
  - the instructions and memory editor;
  - the permission sets editor.
- **Setup tab:** the agent's number settings (earlier messages per chat, stuck detection times, approval timeout) and the model (agreed).
- **The Main event list** also shows the agent's alerts, log entries and "would have run" calls, marked as the agent's. The full detail is in the transcript (agreed).
- **Not signed in (agreed):** the mode switch shows "Agent: not signed in" with the one-time command to run in a terminal. Messages fall back to the policies until then.

### Changing the mode while it runs (agreed)

- **Permission set or Dry run:** takes effect at the next tool call; the runner checks the set on every call.
- **Agent to Policies:** ends the running session. Messages it hadn't finished go to the policies, as on a failure. Its timers are cancelled and go on the handover list, as on a stop.
- **Policies to Agent:** messages already waiting on a policy delay keep their alert. The agent starts with the next new message.

### Approvals and questions

- **Dashboard only (user).** Nothing goes to the phone, not even a plain "waiting for approval" notification (rejected for now). A request you don't see expires after its timeout and counts as denied.
- **A pending request shows as a banner on every dashboard tab (agreed).**
- **An approval shows (agreed):**
  - the tool;
  - its parameters as a readable list, not raw JSON;
  - for a send or edit, the rendered message;
  - for a reply, the message it replies to;
  - time left before it expires.
  
  The buttons are Approve and Deny. Editing the parameters before approving is not in the first version.
- **`ask_user` (agreed):** the question, its options as buttons, and a text box for any other answer.

### Transcript

- **One entry per work session (agreed),** chosen with a picker like the run picker. The live session follows itself. Kept 30 days, like the logs.
- **Each entry shows (agreed):**
  - what the runner sent: the new messages in full, with the instructions and memory collapsed;
  - the agent's text;
  - **its thinking, collapsed (user: "yea");**
  - each tool call with its parameters and result, one line until opened;
  - approvals and their answers;
  - "would have run" calls in dry run.
- **Live streaming (user),** if it isn't too complicated; otherwise polling with an interval set in the Setup tab.
  - **Claude's assessment: it isn't complicated.** The runner (in the monitor process) appends events to the session's transcript file. The GUI process watches the file and streams new lines to the dashboard over a `fetch` response read as a stream; `EventSource` is out because it can't send the token header.

### Timers and the handover list (agreed)

- Timers are listed with a Cancel button (round 2). You can't add or edit timers yourself in the first version.
- The handover list stays until you dismiss it or the next stop replaces it.

### Instructions and memory editor

- **Plain text boxes with Save,** like the policy editor (agreed).
- **Saving overwrites, even if the agent changed memory since you opened it (user).** It's a deliberate risk for now; the user wants conflict handling in a later version.
  - Rejected for now: refusing the save with "changed by the agent, reload".
- **Your edits apply from the agent's next turn (agreed).**
- **Each save is a git commit marked "edited by you" (agreed).**
- **History (agreed):** a list of versions, each with its diff and a Restore button.
- **Undoing a dry run's memory changes (agreed):** no separate button. Commits made during a dry run are marked "dry run" in the history, so undoing one is a Restore to the version before it.

### Agent alerts on the phone

- **Content (agreed):**
  - the title is the agent's title, and the body its summary;
  - the listed messages (author, chat, start of the text) show in the expanded notification and in Events.
- **`alarm: true`** works as alerts do today: a silent notification, and the app plays the alarm per the app's alarm settings.
- **`alarm: false` (user):** a notification that follows the phone's own notification settings, not app-specific ones. So a new notification channel with the system default notification sound: silent mode, Do Not Disturb and per-channel settings in Android's settings all apply as for any other app. Channels are immutable, so this is a new channel ID, not a change to `alerts2`.
- **Tags (agreed):** alerts sent in dry run are tagged "dry run"; policy alerts sent because the agent failed are tagged "agent failed".
- **The main screen shows the PC's mode, read only (agreed),** for example "Agent · Confirm with user · dry run".

### Permission sets editor (agreed)

- A grid: tools as rows, grouped (Teams writes, phone, extra tools); one column per set; each cell is Allow, Ask or Deny.
- The always-allowed tools are listed below it, greyed out.
- Sets can be added, renamed, duplicated and deleted. The starter sets are editable like any other. The set in use can't be deleted.
- A tool added later shows as Deny in every set until changed.

### Usage (agreed)

- **On the Agent tab:** tokens per session and per day, and, if the SDK reports it, how much of the 5-hour and weekly limits is used.
- **A hit limit** falls back to the policies (round 1).
- **An optional cap,** off by default: "stop using the agent once the 5-hour window is X% used", leaving the rest for the user's own Claude use. Agent mode falls back to the policies until the window resets. Built only if the SDK reports usage.

## Next

The design rounds are done, and so is the spike (below), apart from the points under "Still to verify".

## Spike results (December 6, 2026)

Run with `@anthropic-ai/claude-agent-sdk` 0.3.337 from a throwaway scratch folder; nothing was added to the repository.

### Agent SDK

- **Runtime:** the SDK ships Claude Code itself (2.1.337) as `claude.exe` in the `@anthropic-ai/claude-agent-sdk-win32-x64` package and finds it on its own. Nothing needs to be on PATH. Runs under Bun.
- **Login:** `claude.exe auth login` with `CLAUDE_CONFIG_DIR=data/agent/claude-config` signed in to the user's claude.ai account (Pro plan) in that folder only (`.credentials.json`, git-ignored under `data/`). The user's `~/.claude` wasn't touched.
  - **The login ends after about 30 days:** `auth status` gives `loginExpiresAt` 2027-01-05. Per the SDK's types, renewing the access token doesn't move that date.
  - **Decided (user: no monthly sign-in): the one-year token from `claude setup-token`,** kept in `.env` as `CLAUDE_CODE_OAUTH_TOKEN` and passed to the harness through its environment. Tested in an empty config folder: it works with no stored login (`authMethod: oauth_token`). No expiry date is reported for it, so the dashboard can't warn ahead; it can be revoked at claude.ai's Claude Code settings. The earlier stored login in `data/agent/claude-config` is unused while the token is set.
- **Isolation needs more than `settingSources: []`.** On the first run the agent got the account's claude.ai connectors (Claude Docs, Google Sheets), five builtin plugins and the bundled skills. What removed them:
  - `strictMcpConfig: true` and `settings: { disableClaudeAiConnectors: true }`: only our own MCP server remains;
  - `settings.enabledPlugins` set to `false` for each `cc-plugin-*@builtin`: no plugins;
  - the bundled skills stay listed (`skills: []` doesn't remove them), but with no Skill tool the agent can't use them, and `getContextUsage` shows they take no context.
  - `CLAUDE_CONFIG_DIR` is what keeps the user's own settings, memory and sessions out: "user" settings then mean the agent's folder.
- **Tools:** `tools: [...]` limits the built-in tools to the list. In this build Agent is named `Task`; TodoWrite and WebFetch don't exist under those names (left out of the list without complaint). Our tools are an in-process MCP server (`createSdkMcpServer`), named `mcp__teams__<tool>`.
- **Permissions must be enforced in a `PreToolUse` hook, not only in `canUseTool`.** Claude Code skips `canUseTool` for calls it allows on its own: Bash `echo hi` ran without asking. The hook runs for every call:
  - hook `deny` → refused, and the agent sees the reason;
  - hook `ask` → `canUseTool` is called, even for Read, which is otherwise allowed silently (this is where the dashboard approval waits);
  - hook `allow` → runs without `canUseTool`.
  
  So the runner's permission set lives in the hook, and `canUseTool` only does approvals. AskUserQuestion wasn't tested: it's hidden, and `ask_user` is our own tool.
- **Messages sent mid-session** (streaming input) land between tool calls: one pushed while a 15-second tool ran was seen right after that tool's result, in the same turn.
- **`interrupt()`** stops at once. The agent is told the call was interrupted, and a message sent afterwards continues the same session, so steer works. **Our own tool kept running to its end** after the interrupt: tools must watch for cancellation themselves, and a Teams write already under way may still complete.
- **Stuck-detection signals exist:** `PreToolUse`/`PostToolUse` hooks for tool start and end, `thinking_tokens` and assistant messages while generating, and API retry messages.
- **Thinking:** `thinking: { type: "adaptive", display: "summarized" }` returns a readable thinking summary in the assistant messages. The default model was `claude-opus-5-5`.
- **Usage against the plan limits is reported** two ways:
  - a `rate_limit_event` in the stream, with the 5-hour and 7-day windows (`utilization` as a fraction, reset times);
  - `usage_EXPERIMENTAL…()` on the query, with the same windows in percent. Marked experimental and liable to change.
  
  So the usage display and the optional cap in round 4 can be built. **With the `setup-token` login only the stream event works:** the usage call reports the plan limits as unavailable. The runner keeps the latest event's figures.
- **Cost of a session:** a tiny test session cost about $0.23 in API terms (about 25k tokens of system prompt and tools written to cache), and three short test sessions moved the 5-hour window by about 2 points on the Pro plan. A custom `systemPrompt` instead of Claude Code's would cut the fixed part. Worth watching, since the limits are shared.

### Teams write calls (recorded December 6, 2026)

The user did each action once in the self-chat (`48:notes`) while a passive recorder listened to Teams' network requests over the debug port. It recorded methods, URLs and bodies, with no headers and no clicks. All chat calls go to `https://teams.microsoft.com/api/chatsvc/amer/v1/users/ME/conversations/<chat id>/…`; `amer` is the user's region.

| Action | Call |
|---|---|
| Send | `POST …/messages` with JSON: `content` as HTML (`<p>…</p>`), `messagetype: "RichText/Html"`, `contenttype: "Text"`, a random numeric `clientmessageid`, `imdisplayname`, and `properties` holding `mentions`, `files`, `cards` and `links` as JSON strings. The response is `{"OriginalArrivalTime": <ms>}`, which is the new message's ID. |
| Edit | `PUT …/messages/<id>` with the whole message again, the new `content`, and `properties.edittime`. |
| React / remove | `PUT …/messages/<id>/properties?name=emotions` with `{"emotions":{"key":"surprised","value":<ms>}}`; removing is `DELETE` on the same URL with `{"emotions":{"key":"surprised"}}`. |
| Reply with quote | A normal send whose `content` starts with `<blockquote itemtype="http://schema.skype.com/Reply" itemid="<id>">` (author's `mri`, the time, a text preview), plus `properties.qtdMsgs` listing the quoted message. |
| Delete | `DELETE …/messages/<id>?behavior=softDelete` |
| Attachment | 1. `PUT https://<tenant>-my.sharepoint.com/personal/<user>/_api/v2.0/drive/root:/Microsoft Teams Chat Files/<name>:/content?@name.conflictBehavior=rename` with the raw bytes. 2. A normal send with the file in `properties.files` (item ID, name, type, URLs, `@type: "http://schema.skype.com/File"`). In the self-chat no sharing call was needed. With other people (recorded in the test tenant), Teams on the web calls `POST …/driveItem/invite` between the two with the members' email addresses and `roles: ["write"]`, which makes the organization's default link ("Anyone with the link can edit" there). |
| Mark unread | `PUT …/properties?name=consumptionHorizonBookmark` with `"<message id>;<now>;<client id>"`. |
| Mark read | The same with `"0;<now>;0"`. Opening a chat also sets `…/properties?name=consumptionhorizon` to `"<last message id>;<now>;<client id>"`. |
| Server search | `POST https://substrate.office.com/searchservice/api/v2/query`, with an `EntityRequests` entry of `entityType: "Message"`, `contentSources: ["Teams"]` and the query string. The same call also searches files and events. |

- **Not recorded:**
  - **@mentions:** you can't mention anyone in the self-chat. The read side is known: `properties.mentions` and the mention spans in the HTML.
  - **Loading older history:** no request showed up.
  - **Group-chat actions** (new chat, members, rename): skipped, since they'd be visible to other people.
- **How Teams' calls authenticate** (checked the same day, with header names and token claims only, never values):
  - The chat calls come from one of Teams' web workers (`precompiled-web-worker`), not the page.
  - **The chat service takes `Authorization: Bearer <JWT>`** with audience `https://ic3.teams.office.com`, scope `Teams.AccessAsUser.All`. **No cookies.** The token lasts about 24 hours (1,445 minutes).
  - Teams' middle tier (`/api/mt/…`, used for people lookups) takes a token for `https://api.spaces.skype.com`, also about 23 hours. SharePoint (uploads) and Substrate (search) requests come from the page, each with a token for its own service. (Teams on the web: see Attachments below.)
  - The other headers are `behavioroverride`, `clientinfo` and a few `x-ms-…` ones, nothing secret.
- **Teams keeps its tokens encrypted** in the page's `localStorage` (`tmp.auth.v1.<user>.Token.<service>`, holding `encryptedToken` and `iv`).
- **Dead ends:**
  - wrapping `fetch` in the worker: Teams keeps its own reference from startup, so the hook sees nothing;
  - Teams' webpack module cache: not exposed in this build, and loading modules by hand risks side effects;
  - decrypting the stored tokens: reverse-engineering Teams' encryption, which is fragile and amounts to extracting credentials. Rejected.
- **Proposed approach (Claude's; for implementation):** the monitor already holds a debug-port connection to Teams. It watches Teams' own requests at the network level (`Network.requestWillBeSent`) and keeps the latest bearer token per service, **in memory only**: never written to disk or logs. Our calls reuse it, with the same headers Teams sends.
  - With a 24-hour lifetime and Teams calling the chat service whenever a chat is opened (which the monitor does), a fresh token should normally be on hand.
  - If the token has expired, the call fails as an agent failure. A way to make Teams refresh while idle is still to find.
  - **Not yet tested:** an actual call of ours with such a token. It's the first thing to check when the write tools are built, with a read-only call.
- **A test tenant, later (user: worth testing more thoroughly with one, but not now):** a Microsoft 365 trial organization with test users. It would cover the group-chat actions, and a test user could send real messages, mentions included, to exercise the whole pipeline (if the user's company allows chat with other organizations). The user does the sign-up and card details. Personal Teams (`teams.live.com`) runs on a separate consumer service and probably isn't a faithful stand-in.

### Later: a custom system prompt

The user would like the system prompt customizable eventually (not now). Claude Code's own prompt and tools cost about 25k tokens per session.

### Later: one session per chat (idea, December 8, 2026; not to be built yet)

The user's idea: give each chat its own long-lived session, resumed when that chat gets new messages, to make more use of cache reads. Claude's notes:
- **Today's sessions already share most of the cache.** Claude Code's prompt and tools (~22k tokens) are the same in every session, so they are cache reads. In the first live run, a session read about 40k tokens from the cache and wrote 3.8k. The per-chat part (instructions, memory, earlier messages) is about 1–4k tokens.
- **What it would buy:** continuity. The agent would see its own earlier reasoning about that chat, such as "already alerted about this", instead of finding it through memory and `search_log`.
- **What it would cost:**
  - Claude's prompt cache lasts an hour (the agent's sessions use the 1-hour cache), so a chat quiet for longer pays to write its whole grown conversation again. That write costs more than reading a short fresh prompt.
  - Sessions grow and need compacting.
  - Several sessions can run at once, which brings parallel usage and conflicting edits to `MEMORY.md` and its git commits.
  - Context across chats is lost, such as the same issue raised in a DM and a group chat.
- **A cheaper way to get the continuity:** put the agent's own recent alerts and log entries about a chat into its block of the prompt.
- **Before deciding:** compare cache reads and writes in `data/agent/usage.json` over a few days of real use.

## Implementation status (December 6, 2026)

Built and tested on `mvp` (commits cf81e8b, 103c491): the runner, harness adapter, tools, Teams access (cache reads; writes, history, search and files through Teams' own services with its tokens; a Teams reload refreshes them), the dashboard (mode switch, Agent tab, Setup settings) and tests (`smoke-agent-*`). Every Teams write was checked live in the self-chat. Differences from the rounds, by necessity:
- TodoWrite and WebFetch don't exist in this Claude Code build; Agent is `Task` and always allowed (subagents' calls follow the same rules).
- In dry run, Bash/PowerShell are swapped for a no-op; WebSearch is refused.
- Instructions and memory open each work session; later batches in the same session carry only the new messages.
- Claude Code's own auto-memory is off.

The phone app shows the agent's alerts (commit 23c5f8b): "Agent: <title>", the summary and listed messages, tags in the title, `alarm: false` on a new "Agent notifications" channel with the phone's default sound, and the PC's mode on the main screen. AGENTS.md and the README describe agent mode.

Left: a first live run in agent mode on the user's PC (quit prod's tray, start TM — MVP, switch Mode to Agent with Dry run on, write the instructions on the Agent tab), and installing the new TM MVP app.

## Test tenant (December 6, 2026)

The user set up a Microsoft 365 Business Basic trial, `gmmstest2.onmicrosoft.com` (ends January 5, 2027, renewal cancelled; security defaults off at the user's request). userb is the monitored user and admin; Alice Cohen and "Snow, Bob R (QA)" are test users (Bob's name copies the "Last, First (Dept)" names in the user's work tenant). Since aad14ff the monitor uses its own Teams window (Teams on the web in Chrome, `data/teams-browser`) instead of the desktop app, so `scripts/test-tenant-run.ps1` runs the dashboard and monitor exactly as an install does, with the gitignored `test-home/` as their home (dashboard 8092, userb's window on port 9230, no tunnel, no phone). Alice and Bob have their own Chrome profiles (`scripts/test-tenant-browser.ps1`, ports 9231–9232). `scripts/test-tenant-as.mjs` acts as any test user through their browser. Accounts are in `test-home/accounts.txt`.

Checked live there:
- A DM, a plain group message, a mention of me and mentions of others, typed through Teams' own compose box and sent through its services: each gives the expected policies, and `mentions("Snow, Bob R (QA)")` matches by user ID, a label of just "Bob" included.
- Group chats through Teams' services: creating one, history paging (`backwardLink`), rename, removing and adding a member. Each change shows in the chat as a `ThreadActivity` message.
- Teams caches a new message before its chat is opened (within 10 s, another chat open).
- Teams' own client sends one mention span per person with the full name; the per-word form also occurs, and both are read.

What it found (fixed in cf090b3 and 1462f34): Teams on the web calls its services from workers reachable only by auto-attaching through the page; it shows authors and times outside the message element; a row's hover toolbar has a hidden focus helper that the chat opener clicked; a failed read after opening a chat lost its messages (now retried); split mentions read as separate people's words; and my user ID wasn't known before I had sent anything.

### Attachments (December 6, 2026)

Teams on the web never calls Microsoft Graph, so the agent's files no longer use it. They go through OneDrive's own API (`https://<org>-my.sharepoint.com/_api/v2.0/…`) with the SharePoint token Teams uses there. Teams calls OneDrive on every page load, so a reload (the usual token refresh) supplies the token. The token also works on the organization's other SharePoint sites.

- **Sending:** upload to `me/drive/root:/Microsoft Teams Chat Files/<name>:/content` (renamed on a clash, as Teams does), then `me/drive/items/<id>/invite` for the chat's other members by user ID, with `roles: ["write"]`, `requireSignIn: true` and `sendInvitation: false`.
  - This gives just those people edit access and makes no link. Teams' own share makes the organization's default link instead, which in the test tenant is anyone with the link.
  - Without the two flags the call is refused.
- **Reading:** `GET <the file's site>/_api/v2.0/drives/<drive>/items/<item>/content`, only for a `*.sharepoint.com` site.

Checked live: as the monitored user, the agent's code read a file Alice had sent through Teams. It sent a file to the group chat and to the self-chat. Bob downloaded the group chat's file, and Alice's Teams showed it like a file she had sent herself, with its preview.

### A full agent session (December 6, 2026)

Agent mode ran in the test tenant with "Allow all", not dry run. Test instructions said to send the status report file on request, alarm the phone for anything urgent, and only log everything else.

1. **First session.** Bob asked for the report by DM, and Alice posted an urgent outage message in the group. The agent sent the alarm, which failed only because the test setup has no phone. It tried to send the file, but the running monitor still had the code from before the attachment change loaded. It didn't reply without the file; it logged the failure, and its summary said so.
2. **Second session, after a monitor restart.** Bob asked again. The agent replied in the DM with a short note and the file attached, and Bob downloaded it.

It also showed that the policies' chat reader glued a file card's name onto the message text. Files are now listed on their own lines (`Attachment: <name>`).

### The monitor reads through the chat service (December 7, 2026)

On the work account the monitor's window was minimized, and the click-based reader failed every poll: a minimized Chrome window doesn't render, so opening a chat did nothing. The user asked for the reading to go through Teams' internals instead, keeping the rule that a message read before the poll doesn't alert.

The monitor now uses the agent's sign-in and web API for its own reads (`src/monitor.mjs`, `src/teams-messages.mjs`), so it starts `teams-auth` in policies mode too. Agent mode reuses that sign-in and API. Each poll lists the chats updated since the last poll and reads the messages past both my read state and the monitor's per-chat cursor. Nothing is marked read any more, so the agent's "marked unread" hand-off (`skipUnread`) was removed: the cursor already keeps a chat from being read twice. AGENTS.md (MVP state, Reading) has the details.

Checked live in the test tenant with the monitored user's window minimized: a DM from Alice matched "Direct messages"; a message the monitored user read before the poll didn't alert; a group message mentioning Bob and the user matched three policies; the chats stayed unread; a sign-in refresh (page reload) worked minimized in about 3 seconds. On the work account the monitor ran minimized with 0.13-second polls and no errors.

## Still to verify

- Agent mode on the user's work account: a first live run with Dry run on, and the phone's alerts.
