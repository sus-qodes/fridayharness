# Friday wording guide and term list

Approved 9 December 2026. This guide sets how every button, label and message in Friday is written. Its purpose is that Friday reads like an established developer tool: the terms people already know from GitHub, VS Code and the Claude, Codex and Cursor apps, in short, neutral sentences.

Every screen follows this guide, and new text is checked against it.

## 1. Principles

1. **Use the standard term.** If GitHub, VS Code or the major agent apps already have a word for it, use that word. Do not invent a friendlier one. Developers read "Merge" faster than "Land the goal".
2. **One name per thing.** A thing has the same name on every screen, in every message and in Settings.
3. **Say what happens.** A button names the action it performs. A message says what happened, why, and what to do next.
4. **Short.** Buttons: one to three words. Titles: up to six words. Messages: one or two sentences.
5. **Details on request.** IDs, branch names, folder paths, token counts and raw commands appear only under "Details" or in a tooltip.
6. **Calm and neutral.** No exclamation marks, no blame, no jokes in errors, no drama words ("fatal", "illegal", "abort").

## 2. Style rules

| Topic | Rule | Example |
|---|---|---|
| Capital letters | Sentence case everywhere. Only the first word and proper names are capitalised. Never type a label in capitals. | "Merge into main", not "Merge Into Main" or "LAND IT" |
| Language | American English, as in VS Code, GitHub and Slack. | "Canceled", "color" |
| Buttons | Verb first, then the object. No full stop. | "Run checks", "View changes", "Allow once" |
| Dialog buttons | Repeat the verb from the title. Never "Yes", "No" or "OK". | Title "Merge into main?" with "Merge" and "Cancel" |
| Ellipsis (…) | Only for progress, or on a button that opens a dialog asking for more. | "Merging…", "Rename…" |
| Who speaks | The app is "Friday", never "I". The user is "you". Agents are named: "Claude Code", "Codex". | "Friday couldn't start Codex." |
| Contractions | Use them. They read naturally and are standard in Microsoft and Google style. | "Couldn't", "isn't", "you're" |
| Numbers and units | Digits, with a unit. | "3 files", "2 min", "$0.03" |
| Time | Relative when recent, a clock time when older. | "Just now", "5 min ago", "Today, 2:24 PM" |
| Counts | Singular and plural are both written correctly. | "1 file changed", "2 files changed" |
| Names of things on screen | Written exactly as the button or page shows them. | Go to Settings > Checks |
| Code | Commands, file names and branch names in monospace. | `npm test`, `README.md` |

## 3. Message patterns

**Error.** What failed, why, and one way forward.

> Couldn't merge into main. `README.md` has uncommitted changes in your project folder.
> **[View file]** **[Try again]**

**Confirmation.** The title is the question. The body is one sentence on the effect. The buttons repeat the verb.

> **Merge into main?**
> 1 commit, 1 file changed. Nothing is pushed.
> **[Merge]** **[Cancel]**

**Approval.** Who wants to do what, the exact command, and three choices.

> **Claude Code wants to run a command**
> `npm install zod`
> **[Allow once]** **[Allow for this task]** **[Deny]**

**Result.** State first, then the evidence, then the next action.

> **Done.** All checks passed · 1 file changed
> **[View changes]** **[Merge]**

**Empty screen.** One line on what belongs here, and one action.

> No chats yet. Ask a question or describe a change to get started.

**Status change.** One sentence, with names.

> Claude Code reached its usage limit. Codex is continuing this task.

## 4. Status words

One set for tasks, used on every screen.

| Status | Meaning | Replaces today |
|---|---|---|
| Planned | In a plan that isn't approved yet | Not started |
| Queued | Approved and waiting for an agent | Not started |
| Starting | An agent is being started | Starting |
| Running | An agent is working | Working |
| Needs input | Waiting for you: an approval or a question | Needs you, Waiting |
| Waiting | Waiting for another task to finish | Waiting |
| Blocked | The agent hit an error and can't continue | "the agent is stuck" |
| Checking | Checks are running | Checking |
| Ready for review | Finished and waiting for you to look | Done, to be checked · Waiting to be checked |
| Checks failed | One or more checks failed | Checks failed |
| Retrying | A new attempt is fixing the failure | Being redone, Rework |
| Interrupted | The agent's session ended midway | Agent stopped |
| Done | Finished and checks passed | Done |
| Merged | In your project's branch | Landed |
| Failed | Stopped after the allowed attempts | Given up |
| Canceled | Stopped by you | Cancelled |

For a chat, the Notch and the "Needs input" list, these roll up to four words: **Running**, **Needs input**, **Ready**, **Blocked**. When several apply, the most urgent is shown, in the order Needs input, Blocked, Ready, Running.

Check results: **Queued**, **Running**, **Passed**, **Failed**, **Skipped**, **Canceled**, **Error** (the check couldn't run).

## 5. Term list

### Things

| Use | Meaning | Don't use |
|---|---|---|
| Project | The folder Friday is opened on | repository clone, workspace |
| Chat | One conversation with Friday and its agents | conversation, thread |
| Goal | A larger piece of work that is planned first | objective, request |
| Plan | The list of tasks proposed for a goal | proposal, revision |
| Task | One unit of work given to one agent | work, job, item |
| Attempt | One run of a task by an agent. Shown as "Attempt 2". | try |
| Agent | Claude Code, Codex or Antigravity doing work | worker, host, harness, tool, `claude-1` |
| Model | The AI model an agent uses | brain (for the planner's model) |
| Planning model | The model that writes plans | Friday's brain, the planner |
| Fallback model | The model used when the first one reaches its usage limit | fallback on quota |
| Usage limit | The limit of your Claude, ChatGPT or Google plan | quota, limit (alone) |
| Spending limit | The most Friday may spend on paid API calls | budget, what it may spend |
| Checks | Tests, lint and build that Friday runs on finished work | verification, Friday's checks |
| Built-in checks | Friday's own checks: only allowed files changed, no secrets added | Friday's checks |
| Project checks | The project's own tests, lint and build | your project's tests |
| Changes | What an agent changed, shown as a diff | the work, what changed |
| Diff | The line-by-line view of changes | — |
| Branch, commit, merge | As in Git | version, land, put into my project |
| Worktree | The isolated copy of the project a task runs in. Shown only under Details and in Settings. | task folder, its own copy, agent's copy |
| Approval | A request to allow a risky action | human decision, permission request |
| Permissions | The settings for what agents may do without asking | policy, trust list |
| Question | Something an agent asks you | escalation |
| Needs input | The list of everything waiting for you | Waiting for you |
| Memory | What Friday keeps about the project between tasks | project memory |
| Code graph | Friday's map of the code. Progress is "Indexing…". | — |
| Notch, Canvas | Feature names, kept | Studio (say "Friday") |

Agents are shown by product name: "Claude Code", and "Claude Code 2" when two run at once.

### Actions

| Use | Replaces today |
|---|---|
| Merge · Merge into main | Land… · Land into main · Land the goal |
| Auto-merge | Put finished work into my project |
| Review changes · View changes · View diff | Check the work… · Open the diff |
| Run checks | Run Friday's checks |
| Run checks automatically | Check the work automatically |
| Details… (on a result card) | Review changes… · Merge… as the only button |
| Add as a project check | Add (in Settings only) |
| Don’t show again | — |
| Mark as passed · Mark as failed | Mark passed · Mark failed |
| Request changes | Send it back to the agent · Rework the task |
| Retry | Try again · Try it |
| Refresh | Check again |
| Allow once · Allow for this task · Deny | Once · For this try · For this task · Hold to allow once |
| Ask every time · Always allow | Ask me · Allow |
| Approve plan · Reject plan · Edit plan | Reject the plan · Propose the revision |
| Assign · Reassign · Unassign | Give the task to an agent · Release the task |
| Cancel task · Cancel goal | Cancel the task |
| Pause · Resume | Pause Friday · Resume Friday |
| Stop all agents | Halt · Halt Friday |
| Stop | Stop the agent |
| Remove agent | Forget the agent |
| New chat | New conversation |
| Auto (in the agent picker) | Friday picks · Let Friday pick |
| Turn on planning | allow planning to spend on this computer; allow it for this project |
| Initialize Git repository | Save a first Git version · Save a first version |
| Install Git | Get Git |
| Delete merged worktrees | Clean up finished task folders |
| Open in VS Code | Open the folder in VS Code |
| Sign in · Sign out | Log out · Try the sign-in again |
| Restart Friday | Restart Friday (kept) |

### Labels and messages

| Use | Replaces today |
|---|---|
| Needs input | Waiting for you |
| You're all caught up. | Nothing waits for you. |
| Claude Code finished. Review the changes. | Claude Code handed in the work. Check it below. |
| Ready to merge | The work is ready to land |
| Merged into main. Not pushed yet. | The goal's work is on main. Nothing is pushed: push it when you are ready. |
| Not pushed yet. 2 commits to push. **[Push to origin]** | (new, 2026-12-10) |
| Push main to origin? **[Push]** **[Cancel]** | (new, 2026-12-10) |
| Pushed main to origin/main. | (new, 2026-12-10) |
| Up to date with origin/main. | (new, 2026-12-10) |
| Planning is off. | Friday cannot write plans yet |
| Planning… | Friday is planning |
| This command isn't on the allowed list. | Bash: unknown commands need a human decision. |
| Reason (from the agent) | The agent's reason |
| Command | Exactly this |
| Idle | Free: it starts a task by itself |
| Monitoring only | Friday watches only |
| Implementation, Research, Review, Docs | impl, research, review, docs |
| Files it can change | Writes · Files it may change |
| Usage limit reached. Resets at 3:00 PM. | Limit reached |
| Friday isn't running. | Friday is not reachable |
| This folder isn't a Git repository. | This folder has no Git repository yet |
| Changes requested | Sent back to the agent · Sent back for rework |
| Attempt 2 of 3 | Try 2 |
| Models and agents | Worker routing |
| Planning | Planner (page name) |

## 6. Words to avoid

| Avoid | Why |
|---|---|
| land, landing | Not a term outside a few teams. Say merge. |
| brain | Informal. Say planning model. |
| worker, host, harness | Internal. Say agent. |
| try (as a noun) | Say attempt. |
| hand in, handed in | Informal. Say finished. |
| the person, a human | Say you. |
| waits for, awaits | Say needs or waiting for. |
| rework, redo, given up | Say request changes, retrying, failed. |
| trust (as a verb for a setting) | Say allow, or "Use project settings from this folder". |
| "Friday cannot … yet:" followed by a list | Say the state, then give one button. |
| Sentences joined with colons and semicolons | One idea per sentence. |
| IDs such as `goal_0m0szmkr…`, `task_2jeg7t…`, `claude-1` | Show the title or the product name. |

## 7. Where the terms come from

- **GitHub:** merge, branch, commit, diff, review changes, approve, request changes, checks, "All checks have passed".
- **VS Code:** Open Folder, Initialize Repository, Open in VS Code, sign in, sentence-case commands.
- **Claude, Codex and Cursor apps:** New chat, Allow once, Deny, usage limit, worktree, Auto, Ask and Plan modes.
- **Status words:** Running, Needs input, Ready and Blocked follow the Codex app's status set as reported in the 9 December research. I have not checked that page myself.
- **Style rules:** the Microsoft and Google developer style guides (sentence case, verb-first buttons, contractions, American spelling).

## 8. Decisions

| Question | Decision |
|---|---|
| Spelling | American ("Canceled") |
| "Chat" or "Conversation" | Chat |
| "Worktree" | Shown by name, only under Details and in Settings |
| Mode names | Ask, Do and Plan |
| Feature names | Notch, Canvas and Code graph |
| The list of what waits for the person | Needs input |

## 9. Exact words in the code

The central tables are in `apps/ui/src/model/status.ts`. Text elsewhere uses the same words.

| Table | Values |
|---|---|
| Task status | Planned, Queued, Starting, Running, Waiting, Ready for review, Checking, Done, Checks failed, Retrying, Interrupted, Canceled, Failed. A task that waits for the person reads "Needs input"; one whose agent hit an error reads "Blocked". |
| Goal status | Not started, In progress, Done, Canceled |
| Check | Not run, Queued, Running, Passed, Failed, Error, Canceled, Skipped |
| Merge of a task into its goal | Merged into goal branch, Merge conflict, Merge failed, Nothing to merge |
| Task type | Implementation, Verification, Review, Research, Docs, Chore |
| Enforcement | Permissions enforced, Monitoring only, Enforcement not confirmed |
| Chat state | Needs input, Running, Blocked, Queued, Failed |

Names of places:

| Place | Name |
|---|---|
| Views | Chat, Canvas, Settings |
| Settings pages | Appearance, Notifications, Sound, Planning, Models, Checks, Permissions, System, Desktop app, About |
| Panels | Agents, Needs input, Messages, Memory, Code graph, Project setup, Review changes, Merge |
| Agents | Claude Code, Codex, Antigravity (never `claude-1`, "worker", "host" or "tool") |

Rules for the code:

- Only text a person reads changes: labels, titles, tooltips, placeholders, `aria-label`, toasts, dialogs, messages. Identifiers, CSS classes, `data-` attributes, storage keys, command ids, event names and protocol values stay as they are.
- A sentence is not built by joining fragments with ":" or ";". Each message is whole.
- A reference to a place uses its name from the table above ("Settings > Checks").
- A value the tables don't know is shown in sentence case with spaces, never with underscores.
- The first line of an error toast says what failed, as "Couldn’t <do the thing>" ("Couldn’t restart Friday"). The reason follows on the second line, and Friday's code for it comes last in brackets.
- Text on screen uses the typographic apostrophe (’), also in messages that come from Friday's service and the desktop shell.
- An instruction says "Select Retry", not "Click" or "Press". Keys are pressed ("Press Enter").
- An agent is shown by its product name ("Claude Code", and "Claude Code 2" for a second one), from `apps/ui/src/model/agent-names.ts`. Its key (`claude-1`) appears only in a tooltip and where the person types it.
- An agent whose session has ended is still named by its product, from the key Friday gave it (`claude-1` is "Claude Code", `codex-2` is "Codex 2"). A key a person typed is shown as written once the board no longer knows its session.
- A sentence Friday's service wrote names an agent by its key, because the command line reads the same sentence. The screen shows it with the agents named (`withAgentNames`), never inside a path or a file name.
- A confirmation window names a goal or a task by its own text ("Goal: Add discount codes"). Friday's id for it is shown only when it has no text.
- The style sheet does not put status words in capitals: a badge, a task's status and the Notch's status read "Medium risk", "Canceled", "One task". Small group headings above a list or a form may be set in capitals.
- "Planning provider" is the way Friday reaches a model for planning (Claude Code, Codex, Antigravity, an API key, a local model). "Planning model" is the model itself.
- `friday doctor` is "Diagnostics" on screen ("Run diagnostics"). "Checks" always means the checks of finished work.
- A result card in Chat carries its steps as buttons: "Run checks" and "View changes" on "Ready for review", "Merge into main" and "View changes" on "Ready to merge". "Details…" opens the Review changes or Merge dialog. The merge button reads "Merge…" when it opens the dialog instead of merging (something is in the way).
- Some sentences of the service are recognized by their words elsewhere (the "waits:" and "quota:" prefixes, the option "Choose another worker", "worked in is gone", "is not in the code graph", the planning model's own errors). They keep their wording, or change together with the code that reads them.
