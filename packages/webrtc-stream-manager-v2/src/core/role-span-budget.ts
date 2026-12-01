// Copyright 2018-present Network Optix, Inc. Licensed under MPL 2.0: www.mozilla.org/MPL/2.0/

/** A span covers positions this close to its first failure. */
export const SPAN_RADIUS_MS = 10_000;

/** Frames for this long clear the spans and the failure count of a role. */
export const STABLE_MS = 15_000;

/** This many failures of one role in the window make the role terminal at every position. */
export const ROLE_FAILURE_CAP = 6;
export const ROLE_FAILURE_WINDOW_MS = 600_000;

export type BudgetRole = 'base' | 'upgrade';
export type BudgetFailureKind = 'codecMismatch' | 'codecChange' | 'noMedia' | 'stall';

/** Rebuilds allowed per span. `noMedia` and `stall` share one count. */
const CODEC_CHANGE_REBUILDS = 2;
const NO_MEDIA_REBUILDS = 1;

interface Span {
  startMs: number;
  codecChanges: number;
  noMedia: number;
  terminal: boolean;
}

interface RoleBudget {
  spans: Span[];
  failuresAt: number[];
  terminal: boolean;
  stableSinceMs: number | null;
}

/**
 * Bounds the automatic rebuilds of each PC role. Failures are grouped in
 * spans of archive position. When a span runs out of rebuilds, the role is
 * terminal there. A user action calls `clear()` for a new budget.
 */
export class RoleSpanBudget {
  private readonly roles = new Map<BudgetRole, RoleBudget>();

  /** Records one failure. `'retry'` allows one rebuild; `'terminal'` allows none. */
  record(role: BudgetRole, kind: BudgetFailureKind, positionMs: number, nowMs: number): 'retry' | 'terminal' {
    const budget = this.budgetOf(role);
    budget.stableSinceMs = null;

    budget.failuresAt = budget.failuresAt.filter((t) => nowMs - t < ROLE_FAILURE_WINDOW_MS);
    budget.failuresAt.push(nowMs);
    if (budget.failuresAt.length >= ROLE_FAILURE_CAP) budget.terminal = true;

    let span = this.spanAt(budget, positionMs);
    if (!span) {
      span = { startMs: positionMs, codecChanges: 0, noMedia: 0, terminal: false };
      budget.spans.push(span);
    }
    if (kind === 'codecMismatch') {
      span.terminal = true;
    } else if (kind === 'codecChange') {
      span.terminal ||= ++span.codecChanges > CODEC_CHANGE_REBUILDS;
    } else {
      span.terminal ||= ++span.noMedia > NO_MEDIA_REBUILDS;
    }
    return this.isTerminalAt(role, positionMs) ? 'terminal' : 'retry';
  }

  clear(role?: BudgetRole): void {
    if (role) {
      this.roles.delete(role);
    } else {
      this.roles.clear();
    }
  }

  isTerminalAt(role: BudgetRole, positionMs: number): boolean {
    const budget = this.roles.get(role);
    if (!budget) return false;
    // Spans can overlap: a position inside any terminal span is terminal.
    return budget.terminal || budget.spans.some((s) => s.terminal && this.isInSpan(s, positionMs));
  }

  /** Called while the role presents frames. After `STABLE_MS` its spans and failures are cleared. */
  noteStable(role: BudgetRole, nowMs: number): void {
    const budget = this.roles.get(role);
    if (!budget) return;
    budget.stableSinceMs ??= nowMs;
    if (nowMs - budget.stableSinceMs >= STABLE_MS) {
      budget.spans = [];
      budget.failuresAt = [];
      budget.stableSinceMs = null;
    }
  }

  private budgetOf(role: BudgetRole): RoleBudget {
    let budget = this.roles.get(role);
    if (!budget) {
      budget = { spans: [], failuresAt: [], terminal: false, stableSinceMs: null };
      this.roles.set(role, budget);
    }
    return budget;
  }

  private spanAt(budget: RoleBudget, positionMs: number): Span | undefined {
    return budget.spans.find((s) => this.isInSpan(s, positionMs));
  }

  private isInSpan(span: Span, positionMs: number): boolean {
    return Math.abs(positionMs - span.startMs) <= SPAN_RADIUS_MS;
  }
}
