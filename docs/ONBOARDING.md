# Friday onboarding

**Final implementation specification for `antigravity-build`.** The first launch prepares the user's PC. Opening a folder prepares that project. Starting a task prepares the worker and its workspace. Each screen reports what Friday has observed and gives the user a way to act when work is blocked.

## First launch on a PC

| Screen | User experience |
| --- | --- |
| Find your tools | Automatically discover supported IDEs, harnesses, configured API connections and local model servers. Show tools as results arrive. Check the Friday installation, compatible Node runtime, Git, usable local storage and free space. For a missing dependency, explain which operation needs it and offer a fix and retry. The desktop shell can explain a missing Node runtime before the daemon starts. |
| Enable connections | Enable every ready connection by default. Group multiple ways to use a tool under its name. Show capabilities such as planning, starting a managed worker, or connecting an open editor. Distinguish ready, sign-in unverified, needs setup, needs a project, and detected only. Users can disable a connection or continue with zero. |
| Choose Friday's brain | Show the registry model picker and the compatible connections described below. Offer the recommended choice in one click. Allow setup to continue when no model is runnable. |
| Review worker routing | Show recommendations for backend and general implementation, frontend, debugging and testing, architecture and research, build and tooling, and review. Each row shows model, connection, effort and the reason for the recommendation. Offer **Use recommended setup**, with overrides available in each row. |
| Home | Show **Open Folder** and **Recent Projects**. An ordinary launch returns here. An explicit project shortcut opens its named folder. Remember setup progress across restarts and expose rescan and connection settings from Home. |

Discovery reuses existing sign-ins and reports the evidence available. Enabling a connection makes it available for later work. Ask before editing an editor's settings, storing new credentials or sending a paid test request. Show project-specific hooks, permissions and trust after the user opens a folder. Project permissions and provider spending consent still apply to every use. Keep credentials and personal settings on the user's PC.

## Friday's brain and worker models

**Friday's brain is the selected model.** It writes and revises plans, drafts project intent on request, and handles role classification when a model is needed. The harness, API key or local server is how Friday reaches that model.

1. List every supported model in Friday's registry, across model families. Put ready choices first. Keep unavailable models visible and explain what would make them usable.
2. After a model is selected, show only connections that can invoke that exact model for brain work. Preselect the sole ready option. If several qualify, let the user accept the recommendation or choose another. If none qualify, offer connection setup or another available model.
3. Save the model and connection together as **one brain choice**. Use the same choice in onboarding, Settings and actual brain calls. Show whether the effective choice is personal, inherited from the project, or recommended by the registry. A choice before opening a folder is the user's PC preference. Recheck it against project policy and explain any blocker when the folder opens.
4. If the selected brain becomes unavailable, show the reason and offer **Connect**, **Choose another model**, and, for planning, **Write the plan myself**. Preserve the goal or draft through setup and restart. Intent can also be written manually.

Worker routing has its own screen. The brain model can also do worker tasks through a connection with the required execution capabilities. For each worker task, apply project permissions and capability requirements, then resolve an explicit task choice, a personal override, a project default and the registry recommendation in that order. Let users override model and effort independently. Show **Set in editor** where the host controls a value. Preserve a user's explicit pin and surface any incompatibility for them to resolve.

Use one model catalog and compatibility resolver for previews and execution. Share the cache for the four public benchmark feeds across projects on the PC. Refresh each feed when its daily interval is due and retain its last usable evidence on failure. Apply updated rankings to future unpinned work. Record the selected model, connection, effort and reason for each task, distinguishing host-controlled values from confirmed ones. Allow additional worker instances and harness-managed subagents within the approved task scope, connection limits and project policy.

## Opening a project

Preview the Friday files a new project needs. Open an existing project's configuration and local state directly. Once the state is usable, open Studio and keep **Preparing project** accessible while background work continues. Report progress using real events and counts. Show an actionable error and preserve completed stages if a step fails.

| Stage | Behavior |
| --- | --- |
| Workspace | Show the branch, first commit, worktree eligibility, configured or suggested project checks and any permissions awaiting trust. Offer to save a first version when needed. A teammate opening a clone inherits project defaults and establishes their own local trust and connections. |
| Code graph | List files, report files read or reused, resolve imports and symbols, then show coverage and skipped files. Reuse cached facts when reopening. The current symbol graph covers JavaScript and TypeScript. Other stacks retain file and document context. Offer retry after failure and reconsider a skipped build when Git becomes available. |
| Memory | Restore this project's scoped memories, decisions, lessons and review items. Show **No saved memory yet** on a fresh project. Keep provenance available for inspection. Loading memory is local. |
| Project intent | Show approved intent or a pending proposal. Otherwise offer **Draft from project docs**, **Write it myself**, and **Do this later**. Draft only on the user's click, including when a project was opened through the CLI. Show the brain connection and the bounded sources used. A human approves a version before it guides workers. |
| Connections | Complete folder-specific setup and verify what each connection can do in this checkout. Show separate readiness for Ask, Do and Plan. A managed worker, an attached editor and a detected-only tool may have different available actions. Preserve the Antigravity IDE `/friday` flow and its 60-second fallback. Keep the opt-in ACP pilot within its existing task restrictions. |

## First useful result

- **Ask** offers a read-only request such as “Where do the tests live, and how do I run them?” Save the question if a worker is unavailable and show how to connect one. Reflect the actual state as the task waits, runs or returns an answer.
- **Do** sends a small task to one eligible worker. The first write-capable task in a project checkout requires a confirmed Git worktree belonging to that task. Show its branch and execution folder. An attached editor qualifies if it is open in that worktree. Keep the request pending and explain the fix if isolation is unavailable.
- **Plan** uses the selected brain or the manual plan editor. Show tasks, dependencies, scope, proposed workers and effort, and verification criteria. Approval immediately releases eligible tasks. Each revised plan requires fresh human approval. Write-capable tasks released by a plan follow the same first-write rule as Do.

Enforce the first-write rule at dispatch and claim for managed and attached sessions, including Studio and CLI entry points. Preserve it across concurrent requests, retries, skipped onboarding and restarts. On a running task, show applicable stages such as worktree preparation, dependency setup, context preparation, execution and verification. Finish the guided first edit at the diff with the checks that actually ran and an explicit choice to land it. Keep the board tour available from Help.

## Implementation order and acceptance

The following are delivery gates for implementation. The baseline reviewed was `96fc2fe`.

| Milestone | Required work and acceptance test |
| --- | --- |
| 1. Desktop setup and Home | Move machine discovery ahead of project selection. Reuse the host detectors and desktop recent-project support. With zero agents, a fresh Windows user can reach Home and open a folder. A missing runtime has a recovery action. Resuming an interrupted setup and launching a project shortcut both work. |
| 2. Brain choice and worker routing | Replace the fixed Claude picker and reconcile provider-specific choices with the registry. Preserve existing planner preferences and worker pins during migration. On a PC with no Claude connection, choose a supported non-Claude registry model, save its compatible connection, restart, draft a plan and verify the actual model and connection used. Exercise personal versus project defaults, independent effort overrides, an unavailable pin, host-controlled settings and an offline benchmark refresh. |
| 3. Project preparation | Separate fast initialization from background indexing while retaining the project's graph setting. Expose setup and intent operations through the desktop bridge. Test new and existing repositories, a non-Git folder later initialized with Git, a non-JavaScript project and an interrupted index. Opening a project through either desktop or CLI makes zero automatic intent-drafting calls. An approved intent and existing memory survive reopening. |
| 4. First task and approval | Test Ask with a waiting worker, Do from an attached editor in the project folder and in the correct worktree, and an approved plan with concurrent write-capable tasks. Repeat after a restart. Show the real execution root and verification results. A revised plan waits for approval even when legacy auto-approval is configured. Verify the IDE fallback still fires at 60 seconds. |

Implementation references in this branch include the [desktop startup](../apps/ui/src/desktop/boot.ts), [machine host discovery](../apps/cli/src/hosts.ts), [existing planner picker](../apps/ui/src/panels/planner-model.ts), [brain provider selection](../apps/daemon/src/brain.ts), [worker routing](../packages/routing/src/decide.ts), [project setup status](../apps/daemon/src/setup.ts), [CLI startup](../apps/cli/src/start.ts), and [task assignment and claims](../packages/state/src/service.ts).
