import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { findCredentials } from '@friday/events';
import {
  agentIdentity,
  type ContentTree,
  changedBetween,
  commitMessage,
  commitSubject,
  commitTree,
  diffTrees,
  GitRoot,
  moveRef,
  sameRepository,
  treeOf,
  verifiedRef,
} from '@friday/git';
import { aboveCeiling, matchesAny, patternsOverlap, sensitiveClassOf } from '@friday/policy';
import { type Actor, FridayError, isFridayError, type RunView, type VerificationFinding } from '@friday/protocol';
import {
  analyzeDiff,
  checkReservations,
  checksForChange,
  checksVersion,
  documentsOnly,
  type Finding,
  type FittedChecks,
  isBuildArtifact,
  ownChanges,
  relatedTests,
  scanCredentials,
  selectChecks,
} from '@friday/verification';
import { runCheckWithSecondTry, timedSummary } from './check-time.js';
import {
  CLEAN_INSTALL_ARGS,
  CLEAN_INSTALL_COMMAND,
  CLEAN_INSTALL_TIMEOUT_MS,
  judgeCleanInstall,
  lockRoots,
} from './clean-install.js';
import { leftMarked, stillMarked } from './collisions.js';
import type { DaemonContext } from './daemon.js';
import { runCheckInProfile } from './execution.js';

/** Changed files read for the credential scan: at most this many, each at most this large. */
const SCAN_MAX_FILES = 500;
const SCAN_MAX_BYTES = 1024 * 1024;

const WINDOWS = process.platform === 'win32';
const samePath = (a: string, b: string) =>
  WINDOWS ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);

/**
 * Verifies a READY_FOR_VERIFICATION task at a recorded revision of the checkout it worked in
 * (ADR-0024). Friday's own checks come first and run no project code: the diff against the task's
 * scope and claim, and the credential scan. The configured checks for the task's kind follow, a
 * targeted form first where one is configured. If the code changed while the checks ran, the
 * result is discarded and the task waits to be verified again. Check output is stored as a
 * redacted artifact; events carry a one-line summary and the artifact reference.
 */
export async function runVerification(ctx: DaemonContext, taskId: string, actor: Actor) {
  const { state, project, logger } = ctx;
  const pid = project.project_id;
  const configured = project.config.verification.checks;
  // A question a person asked changes nothing and its check runs none of the project's code (only
  // that nothing was changed, and no credential was added), so Friday checks it by itself in every
  // project. Read before the rule below (2026-12-10): in a project without project checks that
  // rule refused the automatic check of an answer, which then waited for the person like a change.
  const asked = state.q.findTask(pid, taskId);
  const question = Boolean(asked?.goal_id && state.q.findGoal(pid, asked.goal_id)?.mode === 'ask');
  // Without project checks Friday's own checks judge the claim (diff, evidence, credentials): for
  // a human's request always, for the automatic actor once this clone trusts automatic
  // verification; otherwise the task waits for a human.
  if (configured.length === 0 && actor.kind !== 'human' && !question && !ctx.policy().auto_verification) {
    throw new FridayError(
      'verification_unavailable',
      "no project checks are configured and automatic verification is not trusted here, so the task waits for a human to verify it (Friday's scope, evidence and credential checks run then), or to record a result with --result passed|failed",
    );
  }
  const task = state.q.task(pid, taskId);
  if (task.status !== 'READY_FOR_VERIFICATION') {
    throw new FridayError(
      'invalid_state_transition',
      `${taskId} is ${task.status}; only a task READY_FOR_VERIFICATION can be verified`,
    );
  }
  // The claim ended the attempt; a gateway operation it started is stopped, confirmed, before the
  // checkout is read (review F07).
  await ctx.quiesce(taskId, 'its task is being verified');
  const run = task.current_run_id ? state.q.findRun(task.current_run_id) : undefined;
  const root = run?.execution_root ?? project.root;
  if (!existsSync(root)) {
    throw new FridayError(
      'verification_unavailable',
      `the checkout ${taskId} worked in is gone (${root}); restore it from its branch with "friday task worktree ${taskId}", or record a result with --result passed|failed`,
    );
  }
  const base = run?.base_commit ?? null;
  const shared = samePath(root, project.root);
  const checks = selectChecks(configured, task.kind);
  let fitted: FittedChecks<(typeof checks)[number]> = { run: checks, skipped: [], why: null };
  // What is verified must be read from git: every task worktree, and the main checkout of a project
  // kept in git. A checkout git cannot read is not verified at all (review F05); only a project
  // outside git is judged without a diff.
  const gitRequired = !shared || existsSync(path.join(project.root, '.git'));
  let git: GitRoot | null = null;
  let since: Awaited<ReturnType<GitRoot['changesSince']>> | null = null;
  let content: ContentTree | null = null;
  let unreadable: string | null = null;
  if (gitRequired) {
    try {
      git = await GitRoot.open(root);
      if (!samePath(git.root, realpathSync(root))) throw new Error(`git sees ${git.root} as the checkout, not ${root}`);
      // A checkout of another clone (a restored database) is that clone's to judge (review F08).
      if (!shared && !(await sameRepository(root, project.root))) {
        throw new Error(
          `it belongs to another clone of the project, not to ${project.root}; bring its work into this clone with "friday recover ${taskId} --action rebind"`,
        );
      }
      since = await git.changesSince(base);
      if (!since.base_found) {
        throw new Error(
          `the task's base commit ${base} is not in this repository, so its committed changes cannot be judged`,
        );
      }
      content = await git.contentTree();
    } catch (e) {
      unreadable = (e as Error).message;
    }
  }
  const before = since?.identity ?? null;
  // The effective policy the work is judged by (review F03): the one the hooks apply, at this version.
  const policy = ctx.policy();
  // The authority the verdict rests on: that policy, and the exact-path approvals for this attempt
  // (review F03). It must still hold when the verdict is recorded (review M7.1 R03).
  const writeGrants = (version: string) =>
    run
      ? state.q.usableGrants(pid, {
          capability: 'file.write',
          task_id: taskId,
          run_id: run.run_id,
          agent_id: run.agent_id,
          policy_version: version,
          now: state.clock.now(),
          spent: true,
        })
      : [];
  const authority = () => {
    const version = ctx.policy().version;
    return `${version}|${writeGrants(version)
      .map((g) => g.approval_id)
      .sort()
      .join(',')}`;
  };
  const judgedBy = authority();

  const { verification_id } = state.startVerification(pid, actor, taskId, {
    execution_root: root,
    commit_sha: content?.head ?? before?.head ?? null,
    source_version: before?.version ?? null,
    base_commit: base,
    task_kind: task.kind,
    tree: content?.tree ?? null,
    policy_version: policy.version,
  });
  if (unreadable !== null) {
    const reason = `the checkout ${root} could not be verified here: ${unreadable}; nothing was verified (verify again once it can be, or record a result with --result passed|failed)`;
    logger.warn('verification interrupted', { task_id: taskId, reason });
    const interrupted = state.interruptVerification(pid, actor, verification_id, reason);
    return { task: interrupted, verification: state.q.verification(verification_id) };
  }
  ctx.verifying.add(verification_id);
  let requiredFailed = 0;
  let requiredRan = 0;
  let advisoryFailed = 0;
  let warnings = 0;
  const record = (check: Parameters<typeof state.recordVerificationCheck>[3], required: boolean) => {
    state.recordVerificationCheck(pid, actor, verification_id, { ...check, required });
    const failed = check.status !== 'PASSED';
    if (required) {
      requiredRan += 1;
      if (failed) requiredFailed += 1;
    } else if (failed) advisoryFailed += 1;
    warnings += (check.details?.findings ?? []).filter((f) => f.severity === 'warn').length;
  };

  try {
    // 1. The diff against scope, protected files and the claim; and the tests related to it. In the
    // shared main checkout, managed runs compare against the content baseline captured before the
    // model acted (falling back to observed/claimed when an older run has no baseline, or failing
    // with actionable findings when a baseline could not be captured or diffed).
    const claimed = claimedPaths(run, root);
    const observed = run?.observed_paths ?? [];
    const firstAccepted = firstAttemptAt(state.q.runs(taskId));
    const harness = run ? state.q.findHarness(run.harness_id) : undefined;
    const managedShared = Boolean(shared && run && harness?.attach_mode === 'spawn');
    const baseline = run ? state.q.runBaseline(run.run_id) : null;
    const pathCtx = { projectRoot: root, mainRoot: project.root, stateDir: path.dirname(path.dirname(ctx.privateDir)) };
    const fold = (p: string) => (WINDOWS ? p.toLowerCase() : p);

    let baselineError: string | null = baseline?.status === 'unavailable' ? baseline.reason : null;
    let baselineChanges:
      | { path: string; change: 'added' | 'modified' | 'deleted' | 'renamed'; committed: boolean; origPath?: string }[]
      | null = null;
    let artifacts: string[] = [];
    if (managedShared && baseline?.status === 'ready' && git && content) {
      try {
        const treeChanges = await diffTrees(git.root, baseline.tree, content.tree);
        artifacts = treeChanges.filter((c) => isBuildArtifact(c.path)).map((c) => c.path);
        const sinceByPath = new Map((since?.changes ?? []).map((c) => [fold(c.path), c]));
        baselineChanges = treeChanges
          .filter((c) => !isBuildArtifact(c.path))
          .map((c) => {
            const match = sinceByPath.get(fold(c.path));
            return {
              path: c.path,
              change: c.change,
              committed: match?.committed ?? false,
            };
          });
        // Protected or sensitive files written while ignored by git (e.g. .env in .gitignore) still count
        // when observed on the attempt.
        for (const p of observed) {
          if (isBuildArtifact(p)) continue;
          if (baselineChanges.some((c) => fold(c.path) === fold(p))) continue;
          if (sensitiveClassOf(p, pathCtx, 'write') !== null) {
            baselineChanges.push({
              path: p,
              change: existsSync(path.join(root, p)) ? 'modified' : 'deleted',
              committed: false,
            });
          }
        }
      } catch (e) {
        baselineError = (e as Error).message || 'the pre-run baseline snapshot could not be compared';
      }
    }

    const usedBaseline = baselineChanges !== null && baselineError === null;
    if (!usedBaseline) {
      artifacts = since ? since.changes.filter((c) => isBuildArtifact(c.path)).map((c) => c.path) : [];
    }
    const sinceChanges = usedBaseline
      ? (baselineChanges ?? [])
      : since
        ? since.changes.filter(
            (c) => !isBuildArtifact(c.path) && !preexisting(c, root, firstAccepted, observed, claimed),
          )
        : [];
    const ownership = since
      ? ownChanges({
          changed: sinceChanges,
          shared: usedBaseline ? false : shared,
          observed,
          claimed,
          caseInsensitive: WINDOWS,
        })
      : { own: [], others: [] };
    const changes = ownership.own;
    const write = task.scope?.write ?? null;
    // The project's deny rules and the team scopes of the agent's role, as the hooks apply them; a
    // human's approval of an exact path for this attempt lets that write stand (review F03).
    const role = run ? (state.q.findAgent(run.agent_id)?.role ?? null) : null;
    const teams = (role && policy.teams[role]) || [];
    // The ceiling of the task (plan M12.2): the team scope of the task's own role, as the hooks
    // judge it; a change beyond it fails whatever a human approved.
    const ceiling = (task.role && policy.teams[task.role]) || [];
    const grants = new Map(writeGrants(policy.version).map((g) => [fold(g.target), g.approval_id]));
    const findings: Finding[] = since
      ? analyzeDiff({
          changed: sinceChanges,
          write,
          claimed,
          observed,
          shared: usedBaseline ? false : shared,
          inScope: (p) => matchesAny(p, write ?? []),
          protectedClass: (p) => sensitiveClassOf(p, pathCtx, 'write')?.class ?? null,
          expectsChanges: task.kind === 'implementation',
          caseInsensitive: WINDOWS,
          policyRule: (p) => {
            if (policy.deny.write.length && matchesAny(p, policy.deny.write)) {
              return {
                rule: 'diff.denied_by_policy',
                message: 'changed what the project’s permissions keep agents from changing',
              };
            }
            const team = teams.find((t) => t.write.length > 0 && !matchesAny(p, t.write));
            return team
              ? {
                  rule: 'diff.outside_team_scope',
                  message: `changed outside the team scope of the ${role} role (${team.write.join(', ')}, from ${team.source})`,
                }
              : null;
          },
          approved: (p) => grants.get(fold(p)) ?? null,
          aboveCeiling: (p) => aboveCeiling(p, { scope: task.scope, ceiling }, WINDOWS),
        })
      : [
          {
            rule: 'diff.unavailable',
            severity: 'warn',
            message: 'the checkout is not a git repository, so its changes could not be analyzed',
            paths: [],
          },
        ];
    if (managedShared && !usedBaseline && since) {
      if (baselineError !== null) {
        const listed = ownership.others.slice(0, 20);
        findings.push({
          rule: 'diff.baseline_unavailable',
          severity: 'fail',
          message: `could not compare against a pre-run baseline in the shared checkout (${baselineError})${listed.length ? `; ${ownership.others.length} unattributed file(s): ${listed.slice(0, 10).join(', ')}` : ''}. Review git status, retry the task, or decide with "friday verify ${taskId} --result passed|failed".`,
          paths: listed,
        });
      } else if (baseline === null && ownership.others.length > 0) {
        const listed = ownership.others.slice(0, 20);
        findings.push({
          rule: 'diff.baseline_missing',
          severity: 'warn',
          message: `no pre-run baseline was recorded for this run in the shared checkout, so Friday cannot verify whether ${ownership.others.length} unattributed file(s) changed during this attempt (${listed.slice(0, 10).join(', ')}). Review git status, retry the task, or confirm with "friday verify ${taskId} --result passed|failed".`,
          paths: listed,
        });
      }
    }
    // A task that only reads (a question, a review without files of its own) changed something.
    if ((task.kind === 'research' || task.kind === 'review') && (task.scope?.write ?? []).length === 0 && since) {
      const touched = changes.map((c) => c.path);
      if (touched.length) {
        findings.push({
          rule: 'diff.read_only_task',
          severity: 'fail',
          message: `this task only reads, and it changed ${touched.length} file(s): ${touched.slice(0, 10).join(', ')}${touched.length > 10 ? ` (and ${touched.length - 10} more)` : ''}`,
          paths: touched.slice(0, 20),
        });
      }
    }
    if (artifacts.length) {
      findings.push({
        rule: 'diff.artifacts',
        severity: 'info',
        message: `${artifacts.length} build or cache file(s) left by running the code were set aside: ${artifacts.slice(0, 20).join(', ')}${artifacts.length > 20 ? ` (and ${artifacts.length - 20} more)` : ''}`,
        paths: artifacts.slice(0, 20),
      });
    }
    if (before?.dirty && (!shared || changes.length > 0)) {
      findings.push({
        rule: 'diff.uncommitted',
        severity: 'info',
        // In the project folder Friday keeps this task's own files for the goal and leaves the
        // folder as it is; in a task worktree it commits the verified work itself.
        message:
          shared && task.goal_id
            ? `the project folder has ${before.files} uncommitted change(s). Friday keeps this task’s own files for the goal and leaves the rest as it is`
            : `the checked code includes ${before.files} uncommitted change(s), and merging needs them committed`,
        paths: before.paths.slice(0, 20),
      });
    }
    // A file Friday left with two versions marked, when it merged the goal's other work into this
    // folder, is not finished while the marks are in it (2026-11-18): the claim is refused with
    // their names, whatever the checks say (a document passes every check with marks in it).
    if (!shared) {
      const unfinished = stillMarked(root, leftMarked(state, pid, taskId));
      if (unfinished.length) {
        findings.push({
          rule: 'diff.unfinished_merge',
          severity: 'fail',
          message: `${unfinished.length} file(s) still hold two versions from the merge with the goal’s other changes: ${unfinished.slice(0, 20).join(', ')}. In each, keep what both meant and remove the lines that start with "<<<<<<<", "=======" and ">>>>>>>"`,
          paths: unfinished.slice(0, 20),
        });
      }
    }
    // Conflict-prone files (ADR-0025): a change to what another task holds fails; free ones are taken.
    if (since && ctx.policy().reservations_mode !== 'off') {
      const active = state.q.fileReservations(pid, ['active']);
      const res = checkReservations({
        changed: [...new Set(changes.flatMap((c) => (c.origPath ? [c.path, c.origPath] : [c.path])))],
        required: project.config.reservations.required,
        held: active.filter((r) => r.task_id !== taskId),
        mine: active.filter((r) => r.task_id === taskId).map((r) => r.pattern),
        matches: (p, pattern) => matchesAny(p, [pattern]),
      });
      findings.push(...res.findings);
      if (!res.findings.length && res.acquire.length) {
        try {
          state.reserveFiles(pid, actor, taskId, res.acquire, 'verification', patternsOverlap);
        } catch (e) {
          if (!isFridayError(e, 'reservation_conflict')) throw e;
          findings.push({ rule: 'diff.reserved', severity: 'fail', message: e.message, paths: [] });
        }
      }
    }
    let related: string[] = [];
    const graph = since ? await ctx.graph.graph(root).catch(() => null) : null;
    if (graph) {
      const rel = relatedTests(
        changes.filter((c) => c.change !== 'deleted').map((c) => c.path),
        {
          testsOf: (f) => graph.testsOf(f),
          testsReaching: (f) => graph.testsReaching(f),
          isSource: (f) => graph.nodes.has(f),
          isTest: (f) => graph.nodes.get(f)?.test === true,
        },
      );
      related = rel.tests;
      if (rel.untested.length) {
        findings.push({
          rule: 'tests.none_related',
          severity: 'warn',
          message: `no test uses these changed files, directly or through another file: ${rel.untested.slice(0, 20).join(', ')}${rel.untested.length > 20 ? ` (and ${rel.untested.length - 20} more)` : ''}. Worth a look, not a failure`,
          paths: rel.untested.slice(0, 20),
        });
      }
    }
    const diffFailed = findings.some((f) => f.severity === 'fail');
    record(
      {
        name: 'friday.diff',
        kind: 'diff',
        origin: 'friday',
        status: diffFailed ? 'FAILED' : 'PASSED',
        exit_code: null,
        artifact_ref: null,
        summary: diffSummary(changes.length, findings),
        details: { findings: findings as VerificationFinding[], files: related },
      },
      true,
    );

    // 2. Credentials written into changed files. What could not be read is said, not presented as
    // scanned (review F05).
    const { scanned, skipped } = readChangedText(root, changes);
    const secrets: Finding[] = scanCredentials(scanned, findCredentials);
    const total = scanned.length + skipped.length;
    if (skipped.length) {
      secrets.push({
        rule: 'secrets.not_scanned',
        severity: 'warn',
        message: `${skipped.length} of ${total} changed file(s) were not scanned: ${skipped
          .slice(0, 10)
          .map((s) => `${s.path} (${s.why})`)
          .join(', ')}${skipped.length > 10 ? `, and ${skipped.length - 10} more` : ''}`,
        paths: skipped.slice(0, 20).map((s) => s.path),
      });
    }
    const leaked = secrets.filter((f) => f.severity === 'fail');
    record(
      {
        name: 'friday.secrets',
        kind: 'security',
        origin: 'friday',
        status: leaked.length ? 'FAILED' : 'PASSED',
        exit_code: null,
        artifact_ref: null,
        summary: leaked.length
          ? `credentials in ${leaked[0]?.paths.length ?? 0} of ${scanned.length} scanned file(s)`
          : `no credentials in ${scanned.length} of ${total} changed file(s)${skipped.length ? `; ${skipped.length} not scanned` : ''}`,
        details: { findings: secrets as VerificationFinding[] },
      },
      true,
    );

    // The checks this change calls for (2026-11-18): none when nothing changed, the lint checks
    // alone for a change to documents only.
    const changedPaths = changes.flatMap((c) =>
      c.origPath && c.origPath !== c.path ? [c.path, c.origPath] : [c.path],
    );
    fitted = checksForChange(checks, since ? changedPaths : null, task.kind);
    // A question is checked for one thing, that nothing changed: none of the project's checks is
    // its judge, and none runs for it, so it needs no trust to be checked by itself.
    if (question) fitted = { run: [], skipped: [], why: null };

    // 3. Evidence that the work was run, when no configured check judges it (a configured check is
    // that evidence, run by Friday itself). A claim made after a minute with an untested edit is
    // the common way an implementation task is lost: the claim names the checks the session ran
    // (with their outcome), or the attempt ran a test, build or lint command the hooks saw.
    // A change to nothing, or to documents only, has nothing that could have been run.
    if (
      task.kind === 'implementation' &&
      checks.length === 0 &&
      changedPaths.length > 0 &&
      !documentsOnly(changedPaths)
    ) {
      const ev = evidenceOfRunning({
        claimed: claimChecks(run),
        executed: run ? executedCommands(state, pid, taskId, run) : [],
      });
      record(
        {
          name: 'friday.evidence',
          kind: 'evidence',
          origin: 'friday',
          status: ev.ok ? 'PASSED' : 'FAILED',
          exit_code: null,
          artifact_ref: null,
          summary: ev.summary,
          details: { findings: ev.findings as VerificationFinding[] },
        },
        true,
      );
    }

    // 3a. The files that list the project's packages changed: a clean install must still work
    // (2026-11-18, `clean-install.ts`). The checks below run where the packages are already
    // installed, so a lockfile `npm ci` refuses passed every one of them and landed.
    const listed = changes.filter((c) => c.change !== 'deleted').map((c) => c.path);
    for (const at of lockRoots(root, listed)) {
      const cwd = at.dir ? path.resolve(root, at.dir) : root;
      const outcome = await runCheckInProfile(
        ctx.profile(),
        {
          name: 'friday.clean_install',
          command: CLEAN_INSTALL_COMMAND,
          args: CLEAN_INSTALL_ARGS,
          root,
          cwd,
          env: { CI: 'true' },
          timeoutMs: CLEAN_INSTALL_TIMEOUT_MS,
        },
        ctx.groups,
      );
      const judged = judgeCleanInstall(outcome, at);
      const artifact =
        judged.verdict === 'ok'
          ? null
          : state.artifacts?.storeText(
              pid,
              'verification',
              `$ ${CLEAN_INSTALL_COMMAND} ${CLEAN_INSTALL_ARGS.join(' ')}\n(in ${cwd})\n${outcome.output}`,
            );
      const where = at.dir ? `${at.dir}/${at.lockfile}` : at.lockfile;
      record(
        {
          name: 'friday.clean_install',
          kind: 'install',
          origin: 'friday',
          // What npm could not judge is a warning on a passed check: the work is not failed for it.
          status: judged.verdict === 'out_of_step' ? 'FAILED' : 'PASSED',
          exit_code: outcome.exit_code,
          artifact_ref: artifact ? `artifact:${artifact.artifact_id}` : null,
          summary: judged.summary,
          duration_ms: outcome.duration_ms,
          details:
            judged.verdict === 'ok'
              ? null
              : {
                  findings: [
                    {
                      rule: judged.verdict === 'out_of_step' ? 'install.lockfile_out_of_step' : 'install.not_checked',
                      severity: judged.verdict === 'out_of_step' ? 'fail' : 'warn',
                      message: judged.summary,
                      paths: [where],
                    },
                  ] as VerificationFinding[],
                },
        },
        true,
      );
      logger.info('clean install checked', { task_id: taskId, lockfile: where, verdict: judged.verdict });
    }

    // 4. The configured checks for this type of task, in the checkout it worked in.
    for (const check of fitted.run) {
      const cwd = check.cwd ? path.resolve(root, check.cwd) : root;
      if (check.targeted_args?.length && related.length) {
        const files = related.map((t) => path.relative(cwd, path.join(root, t)).split(path.sep).join('/'));
        const args = check.targeted_args.flatMap((a) => (a === '{files}' ? files : [a]));
        const ok = await runConfigured(ctx, {
          name: `${check.name} (targeted)`,
          kind: check.kind,
          command: check.command,
          args,
          root,
          cwd,
          env: check.env,
          timeoutMs: check.timeout_ms,
          origin: 'targeted',
          files: related,
          record: (c) => record(c, check.required),
        });
        if (!ok) continue; // the full form would fail the same tests: skip it
      }
      await runConfigured(ctx, {
        name: check.name,
        kind: check.kind,
        command: check.command,
        args: check.args,
        root,
        cwd,
        env: check.env,
        timeoutMs: check.timeout_ms,
        origin: 'configured',
        record: (c) => record(c, check.required),
      });
    }

    // 5. One revision: code that changed while it was checked was not verified (ADR-0024 §2), and
    // code git can no longer read is not known to be the same (review F05). The trees compare the
    // content itself, so an approximate identity is never taken as proof (review F13).
    if (git && before && content) {
      let reason: string | null = null;
      try {
        const after = await git.identity();
        const afterContent = await git.contentTree();
        if (after.version !== before.version || afterContent.head !== content.head) {
          reason = 'the code changed while the checks were running. Run the checks again';
        } else if (afterContent.tree !== content.tree) {
          const paths = await changedBetween(git.root, content.tree, afterContent.tree).catch(() => []);
          reason = `the code changed while the checks were running (${paths.slice(0, 5).join(', ') || 'its files'} changed). Run the checks again`;
        }
      } catch (e) {
        reason = `Git couldn’t read the task’s files after the checks (${(e as Error).message}). Run the checks again`;
      }
      if (reason) {
        logger.warn('verification interrupted', { task_id: taskId, reason });
        const interrupted = state.interruptVerification(pid, actor, verification_id, reason);
        return { task: interrupted, verification: state.q.verification(verification_id) };
      }
    }
    // 5a. Work made in the project folder itself is kept as a commit of its own (2026-11-17): this
    // task's files only (those Friday's hooks saw it write, or its claim lists), on the commit the
    // attempt began at, under a ref named after this verification. Integration brings that commit
    // to the goal branch, so a task that depends on this one starts with its work. The folder, its
    // index and its branch are not touched, and nobody else's edits are taken. Before, such work
    // stayed uncommitted in the folder, and every task folder was cut without it.
    if (shared && git && base && task.goal_id && requiredFailed === 0) {
      const mine = [
        ...new Set(changes.flatMap((c) => (c.origPath && c.origPath !== c.path ? [c.path, c.origPath] : [c.path]))),
      ];
      const kept = mine.length ? await git.pathsTree(base, mine) : null;
      if (kept && kept !== (await treeOf(git.root, base))) {
        const agentKey = (run && state.q.findAgent(run.agent_id)?.agent_key) || 'agent';
        const commit = await commitTree(
          git.root,
          kept,
          [base],
          // Plain words, no ids (2026-11-19): it lands in the project's history.
          commitMessage(
            commitSubject(task.summary),
            task.summary,
            'Made in the project folder. Checked by Friday: its checks passed.',
          ),
          agentIdentity(agentKey),
        );
        await moveRef(git.root, verifiedRef(taskId, verification_id), commit, null);
      }
    }
  } catch (e) {
    logger.error('verification runner failed', { task_id: taskId, message: (e as Error).message });
    const failed = state.finishVerification(
      pid,
      actor,
      verification_id,
      false,
      `runner error: ${(e as Error).message}`,
    );
    return { task: failed, verification: state.q.verification(verification_id) };
  } finally {
    ctx.verifying.delete(verification_id);
  }
  // 6. Nor was work judged by an authority that changed while it was checked: the policy or an
  // approval the verdict relied on (review F03). This is the last decision before the verdict is
  // recorded, after every read of the checkout, with nothing awaited in between (review M7.1 R03).
  if (authority() !== judgedBy) {
    const now = ctx.policy().version;
    const reason =
      now !== policy.version
        ? 'the project’s permissions changed while the checks were running. Run the checks again under the new ones'
        : 'something you allowed, which these checks relied on, changed while the checks were running. Run the checks again';
    logger.warn('verification interrupted', { task_id: taskId, reason });
    const interrupted = state.interruptVerification(pid, actor, verification_id, reason);
    return { task: interrupted, verification: state.q.verification(verification_id) };
  }
  const ok = requiredFailed === 0;
  // A project check that failed where the folder's dependencies were never installed is said as
  // what it most likely is; the question that follows offers to run the install again.
  const last = ok ? null : state.latestWorktreeSetup(pid, taskId);
  const notInstalled =
    last &&
    (last.setup.status === 'failed' || last.setup.status === 'refused') &&
    state.q.verification(verification_id)?.checks.some((c) => c.status === 'FAILED' && c.origin !== 'friday')
      ? last.setup.reason
      : null;
  const parts = [
    `${requiredRan - requiredFailed}/${requiredRan} required checks passed`,
    ...(notInstalled
      ? [
          `the project’s dependencies weren’t installed in this task’s worktree (${notInstalled}), so a failing check may be the setup and not the changes`,
        ]
      : []),
    ...(fitted.why === 'nothing_changed'
      ? [`nothing was changed, so the project checks weren’t run (${fitted.skipped.map((c) => c.name).join(', ')})`]
      : fitted.why === 'documents_only'
        ? [
            `only documents were changed, so ${fitted.skipped.map((c) => c.name).join(', ')} ${fitted.skipped.length === 1 ? 'was' : 'were'} not run`,
          ]
        : []),
    ...(advisoryFailed ? [`${advisoryFailed} advisory check(s) failed`] : []),
    ...(warnings ? [`${warnings} warning(s)`] : []),
    ...(configured.length === 0
      ? [
          'no project checks are set up. Friday’s built-in checks confirmed that only the task’s files changed and that no passwords or keys were added',
        ]
      : checks.length === 0
        ? [`none of your project's checks is for ${task.kind} tasks`]
        : []),
  ];
  // The outcome counts with others judged by the same checks (review F15).
  const finished = state.finishVerification(
    pid,
    actor,
    verification_id,
    ok,
    parts.join('; '),
    checksVersion(configured, task.kind),
  );
  return { task: finished, verification: state.q.verification(verification_id) };
}

/** Runs one configured check and records it; true when it passed. */
async function runConfigured(
  ctx: DaemonContext,
  c: {
    name: string;
    kind: string;
    command: string;
    args: string[];
    /** The checkout being verified; `cwd` stays inside it. */
    root: string;
    cwd: string;
    env: Record<string, string>;
    timeoutMs: number;
    origin: 'configured' | 'targeted';
    files?: string[];
    record: (check: Parameters<DaemonContext['state']['recordVerificationCheck']>[3]) => void;
  },
): Promise<boolean> {
  const { state, project, logger } = ctx;
  // In the execution profile (ADR-0029 §6): the checks run code an agent may have written. One that
  // runs out of time is tried once more with twice the time (2026-11-19): a busy computer is not
  // the work failing.
  const timed = await runCheckWithSecondTry(
    ctx.profile(),
    {
      name: c.name,
      command: c.command,
      args: c.args,
      root: c.root,
      cwd: c.cwd,
      env: c.env,
      timeoutMs: c.timeoutMs,
    },
    ctx.groups,
  );
  const { outcome } = timed;
  const said = timedSummary(c.name, timed, c.timeoutMs);
  const artifact = state.artifacts?.storeText(
    project.project_id,
    'verification',
    `$ ${c.command} ${c.args.join(' ')}\n(in ${c.cwd})\n${outcome.output}`,
  );
  const details = {
    ...(c.files ? { files: c.files } : {}),
    ...(said.finding ? { findings: [said.finding] } : {}),
  };
  c.record({
    name: c.name,
    kind: c.kind,
    origin: c.origin,
    status: outcome.passed ? 'PASSED' : 'FAILED',
    exit_code: outcome.exit_code,
    artifact_ref: artifact ? `artifact:${artifact.artifact_id}` : null,
    summary: said.summary,
    duration_ms: outcome.duration_ms,
    details: Object.keys(details).length ? details : null,
  });
  logger.info('verification check finished', {
    check: c.name,
    passed: outcome.passed,
    ms: outcome.duration_ms,
    ...(timed.first_limit_ms !== null ? { second_try_after_ms: timed.first_limit_ms } : {}),
  });
  return outcome.passed;
}

/** When the task's first attempt was accepted (ms), else null: nothing is older than the task then. */
function firstAttemptAt(runs: readonly RunView[]): number | null {
  const times = runs.map((r) => Date.parse(r.accepted_at ?? r.created_at ?? '')).filter((t) => Number.isFinite(t));
  return times.length ? Math.min(...times) : null;
}

/** Two seconds of slack between a file written and an attempt accepted, as clocks and writes land. */
const PREEXISTING_SLACK_MS = 2000;

/**
 * Whether an untracked file predates the task: added, never committed, written before the first
 * attempt, and neither claimed nor seen written by the hooks.
 */
function preexisting(
  c: { path: string; change: string; committed: boolean },
  root: string,
  firstAccepted: number | null,
  observed: readonly string[],
  claimed: readonly string[] | null,
): boolean {
  if (firstAccepted === null || c.change !== 'added' || c.committed) return false;
  const fold = (p: string) => (WINDOWS ? p.toLowerCase() : p);
  if (observed.some((p) => fold(p) === fold(c.path)) || (claimed ?? []).some((p) => fold(p) === fold(c.path))) {
    return false;
  }
  try {
    return statSync(path.join(root, c.path)).mtimeMs < firstAccepted - PREEXISTING_SLACK_MS;
  } catch {
    return false;
  }
}

/** The checks the claim names, as the agent reported them. */
function claimChecks(run: RunView | undefined): ClaimedCheck[] {
  const claim = run?.claim as { checks?: unknown } | null | undefined;
  if (!claim || !Array.isArray(claim.checks)) return [];
  return claim.checks.flatMap((c): ClaimedCheck[] => {
    const x = c as Partial<ClaimedCheck>;
    return typeof x.name === 'string' && (x.outcome === 'passed' || x.outcome === 'failed' || x.outcome === 'skipped')
      ? [{ name: x.name, outcome: x.outcome, ...(typeof x.command === 'string' ? { command: x.command } : {}) }]
      : [];
  });
}

interface ClaimedCheck {
  name: string;
  outcome: 'passed' | 'failed' | 'skipped';
  command?: string;
}

interface ExecutedCommand {
  text: string;
  command_class: string | null;
}

/** Commands the hooks saw this attempt run (allowed, in the attempt's window), from the task's events. */
function executedCommands(state: DaemonContext['state'], pid: string, taskId: string, run: RunView): ExecutedCommand[] {
  const from = Date.parse(run.accepted_at ?? run.created_at ?? '');
  const to = run.ended_at ? Date.parse(run.ended_at) : Number.POSITIVE_INFINITY;
  const out: ExecutedCommand[] = [];
  for (const e of state.store.readByRef(pid, 'task', taskId, { types: ['policy.evaluated'], limit: 5000 })) {
    const at = Date.parse(e.occurred_at);
    if (Number.isFinite(from) && (at < from || at > to + PREEXISTING_SLACK_MS)) continue;
    const p = e.payload as { kind?: string; decision?: string; targets?: unknown; command_class?: string | null };
    if (p.kind !== 'command' || p.decision !== 'allow') continue;
    const targets = Array.isArray(p.targets) ? p.targets.filter((t): t is string => typeof t === 'string') : [];
    for (const text of targets) out.push({ text, command_class: p.command_class ?? null });
  }
  return out;
}

/** Command classes whose run is evidence that the code ran: tests, a build, a lint or type check. */
const EXECUTING_CLASSES = new Set(['test.local', 'build.local', 'lint.local']);

/**
 * Evidence that the work was run: a test, build or lint command the hooks saw, or a check the claim
 * names as passed. A claimed check whose command matches no command seen is a warning, not a
 * failure: the claim is the agent's word, bounded by what the hooks recorded. A check the claim
 * itself reports as failed is no evidence that the work is done (2026-11-17: it used to count as
 * one, so a claim saying "tests: failed" passed for the want of anything else).
 */
export function evidenceOfRunning(input: { claimed: readonly ClaimedCheck[]; executed: readonly ExecutedCommand[] }): {
  ok: boolean;
  summary: string;
  findings: Finding[];
} {
  const ran = input.executed.filter((c) => c.command_class !== null && EXECUTING_CLASSES.has(c.command_class));
  const named = input.claimed.filter((c) => c.outcome !== 'skipped');
  const claimed = named.filter((c) => c.outcome !== 'failed');
  const failedByClaim = named.filter((c) => c.outcome === 'failed');
  const findings: Finding[] = [];
  for (const c of failedByClaim) {
    findings.push({
      rule: 'evidence.claimed_failed',
      severity: 'warn',
      message: `the claim itself reports its check "${c.name}" as failed`,
      paths: [],
    });
  }
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
  const seen = input.executed.map((c) => norm(c.text));
  const unconfirmed = named.filter((c) => {
    if (!c.command) return false;
    const cmd = norm(c.command);
    return !seen.some((t) => t.includes(cmd) || cmd.includes(t));
  });
  for (const c of unconfirmed) {
    findings.push({
      rule: 'evidence.unconfirmed',
      severity: 'warn',
      message: `the claim's check "${c.name}" (${c.command}) matches no command Friday saw run in this attempt`,
      paths: [],
    });
  }
  if (ran.length === 0 && claimed.length === 0) {
    findings.push({
      rule: 'evidence.none',
      severity: 'fail',
      message: failedByClaim.length
        ? `no evidence the work is done: the only check(s) the claim lists failed by its own word (${failedByClaim.map((c) => c.name).join(', ')}), and no test, build or lint command ran in this attempt. Make them pass, then claim again`
        : 'no evidence the work was run: the claim lists no check, and no test, build or lint command ran in this attempt. Run the code or its tests, then claim again, listing what you ran under checks',
      paths: [],
    });
    return {
      ok: false,
      summary: failedByClaim.length ? "the claim's own checks failed" : 'nothing shows the work was run',
      findings,
    };
  }
  const parts = [
    ...(ran.length ? [`${ran.length} test, build or lint command(s) ran`] : []),
    ...(named.length
      ? [
          `the claim names ${named.length} check(s)${failedByClaim.length ? `, ${failedByClaim.length} failed by its own word` : ''}${unconfirmed.length ? `, ${unconfirmed.length} not seen run` : ''}`,
        ]
      : []),
  ];
  return { ok: true, summary: parts.join('; '), findings };
}

/** The claim's paths relative to the checkout, forward slashes (absolute ones made relative). */
function claimedPaths(run: RunView | undefined, root: string): string[] | null {
  const claim = run?.claim as { changed_paths?: unknown } | null | undefined;
  if (!claim || !Array.isArray(claim.changed_paths)) return null;
  return claim.changed_paths
    .filter((p): p is string => typeof p === 'string' && p.length > 0)
    .map((p) => {
      const rel = path.isAbsolute(p) ? path.relative(root, p) : p;
      return rel.split(path.sep).join('/').replaceAll('\\', '/').replace(/^\.\//, '');
    });
}

/** Text of changed files for the credential scan: bounded; what was not read is listed with why. */
function readChangedText(root: string, changes: readonly { path: string; change: string }[]) {
  const scanned: { path: string; text: string }[] = [];
  const skipped: { path: string; why: string }[] = [];
  for (const c of changes) {
    if (c.change === 'deleted') continue;
    if (scanned.length >= SCAN_MAX_FILES) {
      skipped.push({ path: c.path, why: `past the first ${SCAN_MAX_FILES}` });
      continue;
    }
    const abs = path.join(root, c.path);
    try {
      const st = statSync(abs);
      if (!st.isFile()) {
        skipped.push({ path: c.path, why: 'not a regular file' });
        continue;
      }
      if (st.size > SCAN_MAX_BYTES) {
        skipped.push({ path: c.path, why: 'larger than 1 MB' });
        continue;
      }
      const bytes = readFileSync(abs);
      if (bytes.subarray(0, 8000).includes(0)) {
        skipped.push({ path: c.path, why: 'binary' });
        continue;
      }
      scanned.push({ path: c.path, text: bytes.toString('utf8') });
    } catch (e) {
      skipped.push({ path: c.path, why: `unreadable: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}` });
    }
  }
  return { scanned, skipped };
}

function diffSummary(changed: number, findings: readonly Finding[]): string {
  const fail = findings.filter((f) => f.severity === 'fail');
  const warn = findings.filter((f) => f.severity === 'warn');
  if (fail.length) return `${changed} changed file(s); failed: ${fail.map((f) => f.rule).join(', ')}`;
  const head = `${changed} changed file(s) within scope`;
  return warn.length ? `${head}; ${warn.length} warning(s): ${warn.map((f) => f.rule).join(', ')}` : head;
}
