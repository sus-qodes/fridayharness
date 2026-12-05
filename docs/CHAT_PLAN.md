# Friday Chat: the plan

**Status:** planned, nothing built yet. Four questions are still open (section 8).
**Last updated:** 2026-12-05.
**Screen designs:** [Friday Chat — screen designs](https://claude.ai/artifact/Bz8PtiSY4U6gtnAwifWvLH). The file names, answers and times in the screens are made-up examples, not RestroSarthi's real code.

**In one line:** people talk to Claude, Codex and Antigravity inside Friday, in conversations listed per project. Any of the three can pick up a conversation another one started, because Friday keeps the conversation's record itself.

---

## 1. The problem today

- Each question you Ask is a separate job, and its answer lands in "Waiting for you".
- There is no box to reply. "Ask again" only repeats the same question.
- A follow-up question starts from scratch, as if the agent never saw the first one.
- A general question (like "how do I write a good SQL index?") still gets an answer about the project. The cause is the brief every Ask is sent with (`ASK_BRIEF` in `apps/daemon/src/direct-goal.ts`).
- People using Friday never open VS Code, so Friday is the only place they can talk to the agents.

## 2. The idea

- Every question or goal becomes a **conversation**, listed under its project, like chats in a messaging app.
- You see live steps while the agent works ("reading menu.service.ts…") with a timer.
- A reply box lets you pick who answers: Friday picks, Claude, Codex or Antigravity.
- A "Needs you: 2 · Next" button takes you to the next thing waiting for you.
- A conversation starts **read-only**. The agent asks "Go ahead?" before it changes anything.
- Plans, permission requests, checks and Land all show inside the conversation.

## 3. Ground rules

1. Typing in the chat never changes your project by itself.
2. A follow-up goes to the same agent's conversation by default.
3. The chat agent is separate from the agents doing the work, and it only reads.
4. Plans, permission requests and "done" show in the chat with their buttons.
5. General questions get general answers.
6. **Decisions are buttons only.** Typing "yes" never approves anything.

## 4. The big idea: any agent can continue the same chat

- Friday keeps its own record of every conversation:
  - every message and every answer, word for word;
  - which files were opened and which commands were run;
  - which files changed since;
  - a short note from each agent under four headings: **Found / Decided / Still open / Look next**.
- When another agent takes over, it gets that record and reads the files again itself. No file contents are handed over.
- Example: Claude runs out of its limit mid-chat, and Codex picks up the same chat and answers the next question correctly.
- The new agent's memory is nearly the same, not identical. A different model may also disagree with the first one.

## 5. What the test showed

The test ran on a throwaway copy of RestroSarthi, with each agent read-only, on two questions about menu prices and old carts.

- All 9 answers were correct, and none made up code.
- Codex and Antigravity both continued Claude's conversation from a record of about 440 words.
- Cost of a follow-up:
  - Claude and Antigravity are cheaper continuing their own conversation;
  - Codex is cheaper starting fresh from the record.

  So the rule is: continue while the agent's conversation is small, and start fresh from the record once it is big.
- Agents starting fresh checked the code more carefully.
- Codex's notes were vague, so the record carries the full answers, not just the notes.
- Codex kept Friday's tools after continuing.
- **Not tested yet:** a follow-up the next day, and switching back to the first agent.

## 6. What is already decided

- Token counts are not shown to people. They were only for our own check.
- The investor demo: ask Claude, Claude hits its limit, Codex continues the same chat.
- Layout: a **Chat tab** next to Canvas (Canvas | Chat | Settings). The canvas stays as it is. Side by side can come later.
- A goal made on the canvas also gets a conversation, with "Open conversation" and "Show on canvas" links between the two.
- Permission requests show as a Windows notification **and** in the chat.
- "Waiting for you" becomes a short list of links into conversations. The buttons live in one place, so answering anywhere clears it everywhere.

## 7. All 27 points

### A. What a conversation is

1. One chat can hold several goals. *(open question, section 8)*
2. In long chats, a new agent gets the last few messages in full and only the short notes for older ones.
3. Chat answers get their own lane, so a quick question never waits behind a 20-minute task.

### B. Who answers, and switching

4. An agent picker in the reply box.
5. When an agent hits its limit, should Friday ask you or switch by itself? *(open question)*
6. An "Ask Codex too" button, with both answers side by side and each labelled.
7. Switching back: when Claude returns, it must be told what Codex said meanwhile. *(not tested)*

### C. Instant answers from Friday (no AI, no cost)

8. Quick buttons: What's running · What changed today · Did checks pass · What would a change affect. They are buttons because Friday cannot read typed questions without an AI.

### D. From talk to work

9. "Make a plan" uses what was decided in the chat.
10. The agents doing the work get only the short "Decided" lines.
11. A small change after "Go ahead" runs on a copy of the project, then checks, then Land.
12. Read-only must block commands too, not just file edits.

### E. Trust and safety

13. Which companies may see a project's chats. *(open question)*
14. Text quoted in the record is treated as quotes, never as instructions to the next agent.
15. Secrets are removed from the record before it goes to the next agent.

### F. Memory across conversations

16. A "Remember this for the project" button. Nothing is saved without your OK.

### G. Speed and waiting

17. Live steps, so the wait feels alive.
18. A Stop button. Messages you send while it works wait in line and are not lost.
19. Plain status instead of numbers: "Claude: ready", "Codex: back at 3pm".

### H. Things that can break

20. Claude deletes its old conversations after 30 days, so Friday's record is the backup.
21. Conversations must survive a Friday restart or the laptop sleeping.
22. Never continue a Codex conversation that you also have open in the Codex app.
23. File links in answers must open your real project, not the copy the agent worked in.

### I. Later

24. Pasting screenshots. *(open question)*
25. Search across conversations, and copying one out to share.
26. If you open the agent's own app yourself, Friday shows its steps but cannot reply for you.
27. A quick reply from the Notch.

## 8. Four questions still to decide

| # | Question | Suggested answer |
|---|---|---|
| 1 | Several goals in one chat? | Yes, and each goal belongs to exactly one chat |
| 5 | On a limit: ask or switch by itself? | Ask the first time, with an "always do this" box |
| 13 | Which companies may see the chats? | A per-project setting for which agents may take over |
| 24 | Screenshots in or out? | In, since all three agents can read pictures |

In the screen designs these show as dashed **"Not decided yet"** tags, mostly on the Settings screen.

## 9. Build order

1. Friday keeps the conversation record. This comes first because everything else depends on it.
2. Each chat turn runs as a small read-only job.
3. The same agent continues by default and switches on a limit, when it is busy, or when you choose. The new agent gets the answers plus the notes.
4. The Chat screen: the list on the left, the conversation, and the reply box with the agent picker.
5. "Go ahead?", with read-only also blocking commands.
6. Talking to an agent while it is working on a task.
7. Polish.

## 10. Parts that already exist and get reused

- Continuing an agent's own session.
- Sending messages into a running agent.
- Failover, with the "Stopped: … runs on …" line.
- "Done before you".
- Live steps.
- Unread state and the Notch.
- Permission cards.
- Secrets removal.
- Project memory.

## 11. Risks and side findings

- Claude's 30-day deletion, restarts and sleep (points 20 and 21).
- Codex can be driven from two places at once (point 22).
- File links pointing at the copy (point 23).
- Usage is counted twice when a conversation continues. This is put off, because nothing a person sees uses it today.
- Antigravity's `--mode plan` has no effect with the flags Friday passes.
- One PowerShell read command is wrongly marked as "unknown".
- Forgotten items from the deep dive:
  - the Ctrl+/ feedback sheet sends nothing;
  - two code tools were removed from spawned agents without a record;
  - a cache improvement from an older commit was never brought over;
  - the cache goes stale when git has no name and email set;
  - memory recall has no limit.

## 12. The screens

| # | Screen | What it shows |
|---|---|---|
| 1 | [Chat tab](https://claude.ai/artifact/Bz8PtiSY4U6gtnAwifWvLH#artboard-Main) | A conversation, Claude's 4-heading note, live steps, Stop, a queued message, and the agent picker |
| 2 | [New conversation](https://claude.ai/artifact/Bz8PtiSY4U6gtnAwifWvLH#artboard-NewChat) | The instant-answer buttons, with "What changed today" answered |
| 3 | [Talk becomes work](https://claude.ai/artifact/Bz8PtiSY4U6gtnAwifWvLH#artboard-GoAhead) | "I'd change these 2 files. Go ahead?" and a plan card showing the "Decided" lines |
| 4 | [Permission](https://claude.ai/artifact/Bz8PtiSY4U6gtnAwifWvLH#artboard-Permission) | A file request and a command request in the chat, plus the Windows notification |
| 5 | [Limit hit](https://claude.ai/artifact/Bz8PtiSY4U6gtnAwifWvLH#artboard-Handover) | "Continue with Codex", Codex's labelled answer, and Claude coming back |
| 6 | [Second opinion](https://claude.ai/artifact/Bz8PtiSY4U6gtnAwifWvLH#artboard-SecondOpinion) | Two answers side by side |
| 7 | [Done](https://claude.ai/artifact/Bz8PtiSY4U6gtnAwifWvLH#artboard-Done) | Changed files, checks passed, Land, and "Remember for the project" |
| 8 | [Canvas tab](https://claude.ai/artifact/Bz8PtiSY4U6gtnAwifWvLH#artboard-Canvas) | "Open conversation" on goals, and "Waiting for you" as a list of links |
| 9 | [Settings](https://claude.ai/artifact/Bz8PtiSY4U6gtnAwifWvLH#artboard-Settings) | Which agents may take over, plus the open questions |
| 10 | [Later](https://claude.ai/artifact/Bz8PtiSY4U6gtnAwifWvLH#artboard-Later) | Notch quick reply, a pasted screenshot, search, and agents you open yourself |

How to read the screens:
- amber means waiting for you, blue means an agent is working, and green means checks passed;
- every agent answer carries its name, so you always know who wrote it.
