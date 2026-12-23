import type { TerrainTheme } from '../../config/terrain';
import { leadSlot } from '../../config/multiplayer';
import { isTerrainTheme } from '../../config/terrain';
import type { FormationPlan, FormationRequest } from '../formation/approved';
import { planFormation } from '../formation/approved';
import { initialFormationPoses } from '../formation/initial';
import { assertScheduleBounds, MIN_SCHEDULE_DURATION } from './schedule-bounds';
import { HostSession, MAX_SESSION_ADVANCE } from './session';
import type { CommandResult, SessionOptions } from './session';

export type FormationAuthor = (request: FormationRequest) => ReturnType<typeof planFormation>;
export const MAX_SCHEDULE_WORK = Math.ceil(MAX_SESSION_ADVANCE / MIN_SCHEDULE_DURATION) + 1;

export class FormationScheduler {
  readonly session: HostSession;
  private readonly plans = new Map<number, FormationPlan>();
  private current = 0;
  private highest = 0;
  private error: string | null = null;
  private external = false;

  constructor(readonly terrain: TerrainTheme, readonly seed: number, private readonly author: FormationAuthor = planFormation,
    options: SessionOptions = {}) {
    if (!isTerrainTheme(terrain) || !Number.isSafeInteger(seed)) throw new Error('Invalid shared course configuration.');
    const first = this.authorPlan(0);
    assertScheduleBounds(first, undefined, options.releaseGraceSeconds);
    this.session = new HostSession(first, options);
    this.plans.set(0, first);
    this.lookAhead();
  }

  get sequence(): number { return this.current; }
  get failure(): string | null { return this.error; }
  get retainedSequences(): number[] { return [...this.plans.keys()]; }
  useExternalLookahead(): void { this.external = true; }
  nextRequest(): FormationRequest | null {
    if (!this.external || this.highest > this.current + 1 || this.session.status === 'over') return null;
    return this.request(this.highest + 1, this.plan(this.highest));
  }
  installLookahead(sequence: number, plan: FormationPlan): void {
    if (!this.external || sequence !== this.highest + 1 || this.highest > this.current + 1 ||
      plan.encounterId !== `formation-${sequence}`) throw new Error('Unexpected external lookahead.');
    assertScheduleBounds(plan, this.plan(this.highest), this.session.releaseGraceSeconds);
    this.session.installPlan(sequence, plan); this.plans.set(sequence, plan); this.highest = sequence;
  }

  plan(sequence = this.current): FormationPlan {
    const plan = this.plans.get(sequence);
    if (!plan) throw new Error('Unknown scheduled encounter.');
    return plan;
  }

  advanceTo(target: number, canRetire: () => boolean = () => true): CommandResult {
    if (this.error) return { ok: false, reason: 'blocked' };
    if (!Number.isFinite(target) || target < this.session.time || target - this.session.time > MAX_SESSION_ADVANCE) {
      throw new Error('Invalid bounded schedule advance.');
    }
    if (this.session.status !== 'running') return { ok: false, reason: this.session.status };
    if (target === this.session.time) return this.session.advanceTo(target);
    let work = 0;
    while (this.session.time < target) {
      const end = Math.min(target, this.plan().handoffAt);
      const result = this.session.advanceTo(end);
      if (!result.ok || this.session.status !== 'running') return result;
      if (canRetire()) this.retire();
      if (this.session.time === this.plan().handoffAt) {
        this.current++;
        if (++work > MAX_SCHEDULE_WORK) this.fail('Schedule advance exceeded its planning work bound.');
        if (!this.external) this.lookAhead();
      }
    }
    return { ok: true };
  }

  private retire(): void {
    for (const sequence of this.session.retireReadyPlans()) this.plans.delete(sequence);
  }

  private lookAhead(): void {
    if (this.highest > this.current) return;
    const sequence = this.highest + 1, previous = this.plan(this.highest);
    const wasRunning = this.session.status === 'running';
    this.error = `Encounter ${sequence} lookahead is incomplete.`;
    this.session.pause();
    const plan = this.authorPlan(sequence, previous);
    assertScheduleBounds(plan, previous, this.session.releaseGraceSeconds);
    this.session.installPlan(sequence, plan);
    this.plans.set(sequence, plan);
    this.highest = sequence;
    this.error = null;
    if (wasRunning) this.session.resume();
  }

  private request(sequence: number, previous?: FormationPlan): FormationRequest {
    const startAt = previous?.handoffAt ?? 0;
    const lead = leadSlot(this.seed), wing = lead === 0 ? 1 : 0;
    const first = previous?.attempts[lead], second = previous?.attempts[wing];
    return {
      guestLeads: lead === 1,
      encounterId: `formation-${sequence}`, count: sequence, seed: this.seed, terrain: this.terrain, startAt,
      previous: first && second ? [
        first.track.at(startAt - first.releaseAt),
        second.track.at(startAt - second.releaseAt),
      ] : initialFormationPoses(this.terrain),
      previousViews: first && second ? [
        first.camera.at(startAt - first.releaseAt),
        second.camera.at(startAt - second.releaseAt),
      ] : [null, null],
    };
  }
  private authorPlan(sequence: number, previous?: FormationPlan): FormationPlan {
    const result = this.author(this.request(sequence, previous));
    if (!result.ok) this.fail(`Could not author encounter ${sequence}: ${JSON.stringify(result.failures)}`);
    return result.plan;
  }

  private fail(message: string): never {
    this.error = message;
    this.session?.pause();
    throw new Error(message);
  }
}
