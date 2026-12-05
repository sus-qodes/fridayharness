import {
  type Actor,
  type FailoverFrom,
  FridayError,
  type HarnessView,
  type HostFailure,
  HostFailureKind,
  type ReadinessEvidenceView,
  ReadinessRecordRequest,
  type RunView,
} from '@friday/protocol';
import { assessReadiness, type ReadinessAssessment } from '@friday/routing';
import type { z } from 'zod';
import type { CommandContext } from './bus.js';
import type { FridayState } from './service.js';

/** A completed attempt shows the host and model signed in for this long, renewed by each success (ADR-0035 §1). */
export const AUTHENTICATED_TTL_MS = 7 * 86_400_000;
/** What a doctor check saw counts for this long. */
export const DOCTOR_TTL_MS = 86_400_000;
/** A crash, a lost connection, a failed start or a timeout benches the host and model for this long (ADR-0035 §3). */
export const HOST_FAILURE_BENCH_MS = 10 * 60_000;
/** A rate limit without a reset time benches the model for this long; a used-up quota without one, the host. */
export const RATE_LIMIT_BENCH_MS = 30 * 60_000;

export type { HostFailure };

export interface ReadinessObservation {
  host: string;
  model: string | null;
  stage: ReadinessEvidenceView['stage'];
  status: ReadinessEvidenceView['status'];
  source: string;
  version?: string | null;
  detail?: string | null;
  expires_at: string | null;
  /** The session it came from; its evidence ends with the session. */
  harness_id?: string | null;
}

const plus = (iso: string, ms: number) => new Date(Date.parse(iso) + ms).toISOString();

/**
 * Runtime readiness (ADR-0035 §1–§3): what Friday has observed of each host and model on this
 * machine, as evidence with an expiry, never what the ranking declares. A session that registers
 * shows its host installed, configured and connected while it is live; a completed attempt shows
 * the host and model signed in for seven days; a doctor check counts for a day; a host failure
 * benches the host or model (slice 2.2). Routing filters on the verdict and never reorders.
 */
export class ReadinessService {
  constructor(private readonly state: FridayState) {}

  /** Records observations inside a command; the newest of a stage is the one that counts. */
  recordWithin(ctx: CommandContext, projectId: string, observations: readonly ReadinessObservation[]): string[] {
    if (!observations.length) return [];
    const evidence = observations.map((o) => ({
      evidence_id: this.state.ids.next('rdy'),
      host: o.host,
      model: o.model,
      stage: o.stage,
      status: o.status,
      checked_at: ctx.now,
      expires_at: o.expires_at,
      source: o.source,
      version: o.version ?? null,
      // Never a credential: what a host prints can carry one.
      detail: o.detail ? this.state.redactor.redactString(o.detail.slice(0, 300)).value : null,
      harness_id: o.harness_id ?? null,
    }));
    const sessions = [...new Set(evidence.map((e) => e.harness_id).filter((h): h is string => h !== null))];
    ctx.emit({
      type: 'readiness.recorded',
      payload: { project_id: projectId, evidence },
      refs: sessions.map((id) => ({ kind: 'harness' as const, id })),
    });
    return evidence.map((e) => e.evidence_id);
  }

  /** A session registered: its host is installed, configured and connected while the session lives. */
  observeRegistration(ctx: CommandContext, projectId: string, harness: HarnessView): void {
    const detail = `${harness.name} registered (${harness.attach_mode})`;
    this.recordWithin(
      ctx,
      projectId,
      (['detected', 'configured', 'handshake'] as const).map((stage) => ({
        host: harness.vendor,
        model: null,
        stage,
        status: 'passed' as const,
        source: 'harness.register',
        version: harness.version,
        detail,
        expires_at: null,
        harness_id: harness.harness_id,
      })),
    );
  }

  /** An attempt ended in a completion claim: the host and model are signed in, for seven days. */
  observeCompletion(ctx: CommandContext, projectId: string, run: RunView, harness: HarnessView): void {
    const model = run.model_observed ?? run.model_requested ?? null;
    this.recordWithin(ctx, projectId, [
      {
        host: harness.vendor,
        model,
        stage: 'authenticated',
        status: 'passed',
        source: `run:${run.run_id}`,
        version: harness.version,
        detail: `attempt ${run.attempt} of ${run.task_id} claimed completion`,
        expires_at: plus(ctx.now, AUTHENTICATED_TTL_MS),
      },
    ]);
  }

  /** `POST readiness/evidence`: what a host check outside the daemon saw (`friday harness doctor`). */
  record(projectId: string, actor: Actor, input: z.input<typeof ReadinessRecordRequest>): ReadinessEvidenceView[] {
    const req = ReadinessRecordRequest.parse(input);
    if (actor.kind !== 'human' && actor.kind !== 'system') {
      throw new FridayError('permission_denied', 'only a human or Friday records readiness');
    }
    return this.state.bus.execute({ name: 'readiness.record', project_id: projectId, actor, params: req }, (ctx) => {
      const ids = this.recordWithin(
        ctx,
        projectId,
        req.stages.map((s) => ({
          host: req.host,
          model: s.model,
          stage: s.stage,
          status: s.status,
          source: req.source,
          version: req.version,
          detail: s.detail,
          expires_at: plus(ctx.now, req.ttl_s * 1000),
        })),
      );
      return this.state.q
        .readinessEvidence(projectId, { host: req.host, all: true })
        .filter((e) => ids.includes(e.evidence_id));
    }).result;
  }

  /**
   * A human lifts what keeps a host, or one of its models, out: its benches and its failed sign-in
   * (ADR-0035 §3). Passed evidence stays. Returns the evidence ended.
   */
  clear(projectId: string, actor: Actor, host: string, model: string | null = null): ReadinessEvidenceView[] {
    if (actor.kind !== 'human') throw new FridayError('permission_denied', 'only a human clears readiness');
    return this.state.bus.execute(
      { name: 'readiness.clear', project_id: projectId, actor, params: { host, model } },
      (ctx) => {
        const ended = this.state.q
          .readinessEvidence(projectId, { host })
          .filter((e) => e.status === 'failed' && (model === null || e.model === null || e.model === model));
        if (ended.length) {
          ctx.emit({
            type: 'readiness.invalidated',
            payload: { evidence_ids: ended.map((e) => e.evidence_id), reason: `cleared by ${actor.id}`, host, model },
            refs: [],
          });
        }
        return this.state.q
          .readinessEvidence(projectId, { host, all: true })
          .filter((e) => ended.some((x) => x.evidence_id === e.evidence_id));
      },
    ).result;
  }

  /**
   * A host failed an attempt (ADR-0035 §3). A sign-in failure marks the host not signed in until
   * it is seen signed in again or a human clears it; a rate limit benches the model until its reset
   * time, else 30 minutes; a used-up quota benches the whole host for as long (its reset may be days
   * away), since a sign-in is one quota whatever model it runs (`quotaPool`): the host's other
   * models would only fail the same way; a failed start, a lost connection, a timeout or an
   * unavailable runtime benches the host and model for 10 minutes. Work failures never reach here.
   * The source names the attempt (`run:<run_id>`) and the detail starts with the kind, so the next
   * route and the next attempt's handoff can say what happened.
   */
  benchWithin(
    ctx: CommandContext,
    projectId: string,
    f: { host: string; model: string | null; failure: HostFailure; source: string; detail: string | null },
  ): string[] {
    const kind = f.failure.kind;
    const detail = `${kind}: ${f.detail?.trim() || 'no detail given'}`;
    if (kind === 'auth') {
      return this.recordWithin(ctx, projectId, [
        {
          host: f.host,
          model: null,
          stage: 'authenticated',
          status: 'failed',
          source: f.source,
          detail,
          expires_at: null,
        },
      ]);
    }
    const ms =
      kind === 'rate_limit' || kind === 'quota'
        ? f.failure.retry_after_s
          ? f.failure.retry_after_s * 1000
          : RATE_LIMIT_BENCH_MS
        : HOST_FAILURE_BENCH_MS;
    return this.recordWithin(ctx, projectId, [
      {
        host: f.host,
        model: kind === 'quota' ? null : f.model,
        stage: 'benched',
        status: 'failed',
        source: f.source,
        detail,
        expires_at: plus(ctx.now, ms),
      },
    ]);
  }

  /**
   * The host failure an earlier attempt of the task ended with, if any (ADR-0035 §4): the newest
   * bench or sign-in failure one of its other attempts recorded. A bench of the whole host (a
   * used-up quota) names no model: the model is the one that attempt ran.
   */
  failoverFrom(projectId: string, taskId: string, runId: string): FailoverFrom | null {
    const earlier = new Map<string, RunView>(
      this.state.q
        .runs(taskId)
        .filter((r) => r.run_id !== runId)
        .map((r) => [`run:${r.run_id}`, r]),
    );
    const e = this.state.q
      .readinessEvidence(projectId, { all: true })
      .find((x) => x.status === 'failed' && earlier.has(x.source));
    if (!e) return null;
    const m = /^([a-z_]+): ([\s\S]*)$/.exec(e.detail ?? '');
    const kind = HostFailureKind.safeParse(m?.[1]);
    const ran = earlier.get(e.source);
    return {
      run_id: e.source.slice('run:'.length),
      host: e.host,
      model:
        e.model ??
        (kind.success && kind.data === 'quota' ? (ran?.model_observed ?? ran?.model_requested ?? null) : null),
      kind: kind.success ? kind.data : 'transport',
      detail: m ? (m[2] ?? null) : e.detail,
      bench_until: e.expires_at,
      // Friday's test switch, not the host: its message says so first.
      ...(m?.[2]?.startsWith('Simulated:') ? { simulated: true } : {}),
    };
  }

  /**
   * The host failure each of these attempts ended with, by run id (2026-12-06): the attempt's own
   * bench or sign-in failure, newest first. An attempt that ended for any other reason (its work
   * failed, it was stopped, it handed its work in) is not in the map. The Chat says "reached its
   * quota" of an attempt here, where it said "failed". One query over those attempts' own evidence,
   * however much else the project recorded since.
   */
  endedBy(projectId: string, runIds: readonly string[]): Map<string, HostFailureKind> {
    const out = new Map<string, HostFailureKind>();
    if (!runIds.length) return out;
    for (const e of this.state.q.failedEvidenceOf(
      projectId,
      runIds.map((id) => `run:${id}`),
    )) {
      const id = e.source.slice('run:'.length);
      if (out.has(id)) continue;
      const kind = HostFailureKind.safeParse(/^([a-z_]+): /.exec(e.detail ?? '')?.[1]);
      out.set(id, kind.success ? kind.data : 'transport');
    }
    return out;
  }

  /** The loose-rule verdict for one host and model now (ADR-0035 §1). */
  assess(projectId: string, host: string, model: string | null, now = this.state.clock.now()): ReadinessAssessment {
    const live = (this.state.q.liveHarnessesByVendor(projectId, now).get(host) ?? 0) > 0;
    return assessReadiness(this.state.q.readinessEvidence(projectId, { host }), { host, model, live, now });
  }
}
