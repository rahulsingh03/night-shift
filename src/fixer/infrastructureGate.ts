import { isEnvironmentFailure, type InfrastructureFailureKind } from "../testrunner/infrastructureFailure.js";

export interface ProbeResult {
  readonly ok: boolean;
  /** What answered or did not. Never contains a secret. */
  readonly detail: string;
}

export type InfrastructureProbe = () => Promise<ProbeResult>;

export interface FailureJudgement {
  /** True: the environment's fault, so the task keeps its attempt. False: tied to this task. */
  readonly outage: boolean;
  readonly reason: string;
}

/**
 * Tells an outage (database, Redis or the test binary unavailable) from a failure of one task.
 *
 * A connectivity failure is recognised by words in the test output, which a test's own failure can
 * also contain ("connection refused" from a mocked service). Taken at face value, such a task would
 * be retried forever. So the services are asked directly: if they are down it is an outage; if they
 * are up, the task is excused once (they may just have come back), and the next time it is the task.
 */
export class InfrastructureGate {
  private readonly excused = new Set<number>();

  constructor(readonly probe: InfrastructureProbe) {}

  async judge(taskId: number, kind: InfrastructureFailureKind): Promise<FailureJudgement> {
    if (!isEnvironmentFailure(kind)) return { outage: false, reason: kind };
    const probed = await this.probe();
    if (!probed.ok) {
      this.excused.delete(taskId);
      return { outage: true, reason: `${kind}: ${probed.detail}` };
    }
    if (this.excused.has(taskId)) return { outage: false, reason: `${kind} in this test only: ${probed.detail}` };
    this.excused.add(taskId);
    return { outage: true, reason: `${kind} during the run, though services answer now: ${probed.detail}` };
  }
}
