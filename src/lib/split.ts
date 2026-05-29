// Pure, DOM-free helpers for the vertical (side-by-side) tab-group split.
//
// The split is modeled as an OVERLAY over a workspace's single canonical tab
// pool (`tabs[wsId]`): which tab ids live in the RIGHT group, each group's
// active tab, which group has keyboard focus, and the left-group width ratio.
// Left group = pool tabs whose id is NOT in `rightIds`; right group = pool
// tabs whose id IS in `rightIds`. Ordering is always governed by the pool, so
// there is never a second source of truth for order.
//
// Keeping these helpers pure (plain data in, plain data out) keeps the split
// logic unit-testable without a DOM and keeps the Zustand store lean.

import type { Tab } from "./types";

export interface VSplit {
  /** Tab ids assigned to the right group (membership; order comes from the pool). */
  rightIds: string[];
  /** Active tab id in the left group. */
  activeLeft: string;
  /** Active tab id in the right group ("" while the right group is empty). */
  activeRight: string;
  /** Which group has keyboard focus: 0 = left, 1 = right. */
  focused: 0 | 1;
  /** Left-group width as a fraction of the pane container (0..1). */
  ratio: number;
}

/** Each pane keeps at least this fraction of the width so neither collapses. */
export const MIN_PANE_FRACTION = 0.15;
export const DEFAULT_RATIO = 0.5;

export function clampRatio(r: number): number {
  if (!Number.isFinite(r)) return DEFAULT_RATIO;
  return Math.max(MIN_PANE_FRACTION, Math.min(1 - MIN_PANE_FRACTION, r));
}

/** Group a tab id belongs to: 1 = right, 0 = left. */
export function groupOf(vs: VSplit, id: string): 0 | 1 {
  return vs.rightIds.includes(id) ? 1 : 0;
}

/** Left-group tab objects, in pool order. */
export function leftTabs(tabs: Tab[], vs: VSplit): Tab[] {
  return tabs.filter(t => !vs.rightIds.includes(t.id));
}

/** Right-group tab objects, in pool order. */
export function rightTabs(tabs: Tab[], vs: VSplit): Tab[] {
  return tabs.filter(t => vs.rightIds.includes(t.id));
}

/** Tab objects for a given group index, in pool order. */
export function groupTabs(tabs: Tab[], vs: VSplit, group: 0 | 1): Tab[] {
  return group === 1 ? rightTabs(tabs, vs) : leftTabs(tabs, vs);
}

/** The focused group's active tab id — the value `activeTab[wsId]` mirrors. */
export function mirrorActive(vs: VSplit): string {
  return vs.focused === 1 ? vs.activeRight : vs.activeLeft;
}

/** Tab id that should become active after `closingId` leaves an ordered list:
 *  the previous sibling, else the first survivor, else "". */
export function neighborAfterClose(orderedIds: string[], closingId: string): string {
  const idx = orderedIds.indexOf(closingId);
  const survivors = orderedIds.filter(id => id !== closingId);
  if (survivors.length === 0) return "";
  if (idx < 0) return survivors[0];
  return survivors[Math.max(0, idx - 1)] ?? survivors[0];
}

export interface CloseResult {
  /** New split state, or undefined when a group emptied and the panes merge. */
  vsplit: VSplit | undefined;
  /** Tab to move focus to after the close ("" = leave focus alone). */
  focusId: string;
}

/** Reconcile a VSplit after a tab closes. `leftOrderBefore` / `rightOrderBefore`
 *  are each group's ordered tab ids BEFORE the close (closingId still present in
 *  its group). When either group empties, the panes merge back to one strip and
 *  focus follows to the surviving group's active tab. */
export function reconcileClose(
  vs: VSplit,
  closingId: string,
  leftOrderBefore: string[],
  rightOrderBefore: string[],
): CloseResult {
  const wasMirror = mirrorActive(vs) === closingId;
  const inRight = rightOrderBefore.includes(closingId);

  const newLeftActive  = vs.activeLeft  === closingId ? neighborAfterClose(leftOrderBefore,  closingId) : vs.activeLeft;
  const newRightActive = vs.activeRight === closingId ? neighborAfterClose(rightOrderBefore, closingId) : vs.activeRight;

  const leftCount  = leftOrderBefore.length  - (inRight ? 0 : 1);
  const rightCount = rightOrderBefore.length - (inRight ? 1 : 0);

  // A group emptied → merge to a single strip; focus the survivor's active.
  if (leftCount === 0 || rightCount === 0) {
    const survivingActive = leftCount === 0 ? newRightActive : newLeftActive;
    return { vsplit: undefined, focusId: survivingActive };
  }

  const newVs: VSplit = {
    ...vs,
    rightIds: vs.rightIds.filter(id => id !== closingId),
    activeLeft: newLeftActive,
    activeRight: newRightActive,
  };
  return { vsplit: newVs, focusId: wasMirror ? mirrorActive(newVs) : "" };
}

export interface MoveResult {
  /** New pool order (tab ids) so the moved tab lands at the drop position. */
  poolIds: string[];
  /** New right-group membership. */
  rightIds: string[];
}

/** Move `tabId` into `targetGroup` at `dropIndex` (position within that group's
 *  visible strip). Returns the new pool ordering + right membership. Reordering
 *  the pool keeps the OTHER group's relative order intact because each group is
 *  an independent order-preserving filter of the pool. */
export function moveTabToGroup(
  poolIds: string[],
  rightIds: string[],
  tabId: string,
  targetGroup: 0 | 1,
  dropIndex: number,
): MoveResult {
  const newRight = targetGroup === 1
    ? [...rightIds.filter(id => id !== tabId), tabId]
    : rightIds.filter(id => id !== tabId);

  const inTarget = (id: string) => (targetGroup === 1 ? newRight.includes(id) : !newRight.includes(id));
  // Target group's order (excluding the dragged tab), in current pool order.
  const targetOrder = poolIds.filter(id => id !== tabId && inTarget(id));
  const at = Math.max(0, Math.min(dropIndex, targetOrder.length));
  const anchor = targetOrder[at]; // insert BEFORE this id; undefined = after group's end

  const without = poolIds.filter(id => id !== tabId);
  if (anchor !== undefined) {
    const ai = without.indexOf(anchor);
    return { poolIds: [...without.slice(0, ai), tabId, ...without.slice(ai)], rightIds: newRight };
  }
  // Dropping at/after the group's end: place right after the group's last member
  // (or at the pool end when the target group is currently empty).
  const lastTarget = targetOrder[targetOrder.length - 1];
  if (lastTarget === undefined) return { poolIds: [...without, tabId], rightIds: newRight };
  const li = without.indexOf(lastTarget);
  return { poolIds: [...without.slice(0, li + 1), tabId, ...without.slice(li + 1)], rightIds: newRight };
}
