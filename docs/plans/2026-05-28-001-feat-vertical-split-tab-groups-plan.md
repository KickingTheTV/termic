---
title: "feat: Vertical split (VS Code-style tab groups) bound to ⌘D"
status: active
date: 2026-05-28
type: feat
depth: deep
branch: feature/vertical-split
---

# feat: Vertical split (VS Code-style tab groups) bound to ⌘D

## Summary

Add a VS Code-style **vertical (side-by-side) tab-group split** to a workspace's main pane. **⌘D** opens a second tab group on the right and starts a new agent there. Each group owns its own tab strip and active tab; **⌘\\** moves keyboard focus between panes; tabs can be **dragged between the two group strips**; and files opened from *All files* / *Changes* / the file finder / find-in-files land in the **right** group while split. The existing bottom scratch-shell split (⇧⌘D) stays orthogonal and unchanged.

The split is **per-workspace, in-memory** (resets to unsplit on relaunch, matching how `tabs`/`bottomTabs` already work — PTYs die with the app), **capped at two groups**, with an explicit non-destructive **un-split** control. The defining implementation constraint: all terminal panes must remain mounted under a **single stable parent fiber** so toggling the split or moving a tab between groups never unmounts an `xterm` instance or respawns its PTY.

---

## Problem Frame

termic today shows exactly one active tab per workspace in the main pane (`activeTab[wsId]`). To compare two agents, or watch an agent on the left while reading a diff on the right, the user must tab back and forth. The product's core identity is "one window, many parallel agents" — but within a single workspace, parallelism is invisible.

A bottom scratch-shell split already exists (`terminalSplit`, ⇧⌘D) and is the direct architectural precedent: a second pane with its own tab list and its own active pointer, focus-scoped by a `[data-bottom-split]` DOM ancestor. It is, however, terminal-only (`AuxTerminal`, lightweight `{id,title}` tabs) and stacks vertically. The missing capability is a **side-by-side split that shows two first-class workspace tabs** (agent, terminal, editor, or diff) at once.

This plan adds that capability as a second view layer over the existing per-workspace tab list, deliberately reusing the established patterns (per-`wsId` state maps, visibility-toggled mounting, focus-following close, `ResizeHandle`, frozen-constant selectors) rather than inventing new ones.

---

## Requirements

Traceability is to the brainstorm decisions captured in this session (no separate requirements doc was written; this plan is the durable artifact).

- **R1 — ⌘D splits right (open/extend only, never close).** When unsplit, ⌘D creates a right group, focuses it, and opens the "+" agent picker there. When already split, ⌘D re-opens the picker in the right group. ⌘D never collapses the split.
- **R2 — Two independent tab groups.** Each group has its own tab strip and its own active tab. Both groups' active tabs are visible simultaneously, side by side, divided by a draggable vertical handle.
- **R3 — Single tab pool, no PTY churn.** Groups are two views over the one `tabs[wsId]` list. Toggling the split, switching the active tab in either group, and moving a tab between groups must NOT unmount/remount any pane or respawn any PTY.
- **R4 — ⌘\\ switches pane focus.** Only meaningful when split. Moves keyboard focus (and the "focused group" pointer) to the other pane's active terminal.
- **R5 — Focused-group-aware shortcuts.** ⌘T, ⌘W, and ⌘1–9 act on the focused group when split (unsplit behavior unchanged). Clicking/typing into a pane focuses that group.
- **R6 — Drag tabs between groups (v1).** A tab pill can be dragged from one group's strip and dropped on the other; drop position reorders within the single `tabs[wsId]` pool.
- **R7 — File opens prefer the right group when split.** `openPreviewTab` (the single path used by *All files*, *Changes*, ⌘P file finder, and ⇧⌘F find-in-files) routes new edit/diff tabs into the right group and focuses it. Unsplit behavior unchanged.
- **R8 — Non-destructive un-split.** An explicit control merges the two groups back into one strip, preserving every tab (nothing closed). Draining a group's last tab also auto-merges (mirroring the bottom split's "last shell closes → collapse").
- **R9 — Orthogonal to the bottom split.** ⌘D (vertical) and ⇧⌘D (bottom scratch shell) compose: the bottom split spans the full width below both groups, unchanged.
- **R10 — Performance parity.** Pane widths rounded to integer px (no sub-pixel glyph blur), grid/flex transitions disabled during divider drag, both visible WebGL terminals refit on resize.

**Success criteria:** `npm run build` (tsc + vite) is clean; in the running app a user can ⌘D to get a second agent on the right, switch panes with ⌘\\, drag a tab across, open a diff into the right pane, un-split without losing tabs — and at no point does a terminal flicker/respawn or lose focus to the wrong pane.

---

## Key Technical Decisions

### KTD1 — Data model: a `VSplit` overlay over the single `tabs[wsId]` pool (not a second tab list)

Keep `tabs[wsId]: Tab[]` as the **single canonical, ordered pool** of every tab in a workspace. Add one new in-memory map, present only while a workspace is split:

```ts
interface VSplit {
  rightIds: string[];   // tab ids assigned to the RIGHT group (membership)
  activeLeft: string;   // active tab id in the left group
  activeRight: string;  // active tab id in the right group
  focused: 0 | 1;       // which group has keyboard focus (0 = left, 1 = right)
  ratio: number;        // left-group width fraction 0..1 (default 0.5)
}
verticalSplit: Record<string, VSplit | undefined>;
```

- **Left group** = `tabs[wsId]` filtered to ids NOT in `rightIds`. **Right group** = `tabs[wsId]` filtered to ids in `rightIds`. Ordering is always governed by `tabs[wsId]` — there is no second ordering source.
- `activeTab[wsId]` remains a **mirror** of the focused group's active id, so every legacy reader (`useActiveTabId`, sidebar highlight, etc.) keeps resolving correctly with zero changes.
- **Rationale:** the bottom split proves the "parallel `Record<wsId,…>` map" pattern, but it uses a *separate* tab list because its tabs are throwaway shells. Here the requirement is two views of the *same* first-class tabs, so two pointers + membership over one pool is both lighter and more truthful. Selecting `s.verticalSplit[wsId]` returns a stable object reference (no allocation), satisfying the React 19 / Zustand "getSnapshot should be cached" rule; left/right arrays are derived via `filter` in render bodies (allocation in render is fine — only the *selector return* must be stable).
- **Why not a second `Record<wsId, Tab[]>` list (bottom-split shape):** forces a second frozen-`EMPTY` constant, a second array-returning selector, duplicated CRUD, and split PTY-ownership bookkeeping — heavier and wrong for "two views of one set."

### KTD2 — Rendering: one stable parent fiber for all panes, positioned by inline style

This is the load-bearing correctness decision. React reuses a fiber (and its `xterm`/PTY subtree) only when the element keeps the **same parent fiber and same key**. Moving a `<div key={t.id}>` to a *different* parent `<div>` unmounts+remounts it even with an identical key.

Therefore:
- The pane container (`WorkspaceView.tsx`, the existing `<div className="relative min-h-0 flex-1">`) stays the **single, permanent parent** of every pane wrapper in BOTH split and unsplit states.
- Each tab's pane wrapper is positioned by **inline style** computed from its group + `ratio`: unsplit → `inset-0`; split-left → `left:0; right:(1-ratio)`; split-right → `left:ratio; right:0`. Visibility = "is this tab its group's active".
- The second tab strip and the vertical divider render as **additional siblings/overlays**, never by wrapping panes in per-column `<div>`s.
- **Never** branch `tabs.map(...)` between two different container elements based on `split` — that would mass-remount every PTY on each split toggle.

Consequence: toggling split, switching a group's active tab, and moving a tab between groups are all **pure style mutations** on existing fibers. The `xterm` instance and WebGL context are never touched; the in-component `ResizeObserver` re-runs `fit()` because the box width changed.

### KTD3 — `TerminalPane` `active` prop split into focus vs. visibility

`TerminalPane.tsx:909` focuses the terminal whenever `active && isActiveWorkspace`. With two simultaneously-visible active tabs, both would call `.focus()` and fight. Decision: drive the existing `active` prop from **"is this the focused group's active tab"** (exactly one terminal true app-wide → no fight). Pane visibility and layout come from **per-group active** (a separate render-time computation, not the focus prop). The non-focused-but-visible pane still refits via its `ResizeObserver` when it gains width. Verify nothing else in `TerminalPane` keys off `active` assuming app-wide singularity beyond the focus effect.

### KTD4 — Drag-and-drop: native HTML5 DnD, no library

No DnD precedent or library exists in the repo. Use native HTML5 DnD (`draggable` tab pills, `dragstart` carrying the tab id, `dragover`/`drop` on each strip) — zero new dependency. Drop calls a single store action `moveTabToGroup(wsId, tabId, targetGroup, dropIndex)` that updates `rightIds` membership and reorders `tabs[wsId]`. Guard against interfering with the existing inline-rename input and xterm focus.

### KTD5 — Verification via build + manual QA (no test framework added)

The repo has **no test runner, no test files, no `make test` target** (project-memory's `make test` is stale). Adding a framework is out of scope for this feature. Verification = `npm run build` clean + enumerated manual in-app QA scenarios (below). To keep the logic honest and future-testable, pure split reducers live in a new `src/lib/split.ts` (no React/DOM imports) so a future vitest setup can cover them without a DOM.

### KTD6 — File opens route to the right group, not the focused group

Per R7, `openPreviewTab` targets the **right** group specifically (not whichever group is focused) when split, giving a stable "agent left, code/diff right" workflow. This intentionally also affects ⌘P and ⇧⌘F since they share the `openPreviewTab` path (consistent "code goes right"). Easy to narrow to only the right-panel callers later if desired.

---

## High-Level Technical Design

### State and view layers

```
tabs[wsId]:        [A, B, C, D]          ← single canonical pool (unchanged)
activeTab[wsId]:   "C"                    ← mirror of focused group's active (unchanged readers)

verticalSplit[wsId] = {                   ← NEW overlay, present only when split
  rightIds:    ["C", "D"],
  activeLeft:  "A",                        left group  = [A, B]  (pool − rightIds)
  activeRight: "C",                        right group = [C, D]  (pool ∩ rightIds)
  focused:     1,                          right pane has focus → activeTab mirror = "C"
  ratio:       0.5,
}
```

### DOM shape (single parent fiber — KTD2)

```
WorkspaceView
├─ Strip row
│   ├─ TabStrip(group=left,  tabs=[A,B], active=A)        ← two strips only when split;
│   └─ TabStrip(group=right, tabs=[C,D], active=C) + chrome  strips hold no PTY state
├─ Pane container  <div class="relative min-h-0 flex-1">  ← PERMANENT single parent
│   ├─ pane[A]  style: left:0   right:50%  vis: visible (left active)
│   ├─ pane[B]  style: left:0   right:50%  vis: hidden
│   ├─ pane[C]  style: left:50% right:0    vis: visible (right active, FOCUSED)
│   ├─ pane[D]  style: left:50% right:0    vis: hidden
│   └─ ResizeHandle direction="x" @ ratio boundary (overlay sibling)
├─ Bottom split (⇧⌘D)   ← unchanged, spans full width below both groups
└─ FooterBar (sandbox)  ← unchanged, visual bottom
```

### ⌘D decision flow

```mermaid
flowchart TD
  D["⌘D pressed (active workspace)"] --> S{split open?}
  S -- no --> Open["create VSplit: rightIds=[], activeLeft=current activeTab,\nfocused=1, ratio=0.5; mirror unchanged"]
  Open --> Menu["focus right strip + open '+' agent picker"]
  S -- yes --> Menu
  Menu --> Pick{user picks an agent?}
  Pick -- yes --> Add["addTab → id joins rightIds, activeRight=id, focus right pane"]
  Pick -- "dismiss, right group still empty" --> Collapse["clear VSplit (no empty pane)"]
```

### Close / un-split reconciliation

```mermaid
flowchart TD
  C["close tab T in group g"] --> R["remove T from tabs[wsId] + rightIds; kill PTY"]
  R --> A{T was g's active?}
  A -- yes --> N["g.active = neighbor in g (prev, else first)"]
  A -- no --> K[keep actives]
  N --> E{group g now empty?}
  K --> E
  E -- yes --> M["merge: clear VSplit; surviving group becomes single strip;\nfocus follows to survivor"]
  E -- no --> F["focus follows within g; mirror activeTab = focused group active"]
```

---

## Implementation Units

### U1. Pure split helpers + store state & group-aware mutators

**Goal:** Establish the `VSplit` data model and all store logic so the UI units have a complete, correct API to render against.

**Requirements:** R1, R3, R7, R8, KTD1, KTD6.

**Dependencies:** none.

**Files:**
- `src/lib/split.ts` (new) — pure, DOM-free reducers/helpers.
- `src/store/app.ts` — new state field, actions, and group-aware edits to existing actions.

**Approach:**
- Add `verticalSplit: Record<string, VSplit | undefined>` to `AppState` + initial `{}`. Persist only `ratio` per `wsId` to localStorage (mirror `terminalSplitHeight`'s LS pattern; round on write and on read). `rightIds`/actives/`focused` are in-memory only.
- New pure helpers in `src/lib/split.ts`: `leftIds(tabs, rightIds)`, `rightTabs(tabs, rightIds)`, `groupOf(rightIds, id) → 0|1`, `neighborAfterClose(orderedIds, closingId) → string`, `reconcileClose(vsplit, tabs, closingId) → { vsplit|undefined, focusId }`, `mirrorActive(vsplit) → string`. These take plain data, return plain data — no store access.
- New actions: `openVerticalSplit(wsId)` (R1: create VSplit if absent, focused=1, activeLeft=current activeTab), `mergePanes(wsId)` (R8: delete VSplit, mirror activeTab=focused active, return focus id), `setSplitFocus(wsId, group)` (R4/R5: set `focused`, update mirror, return active id to focus), `setSplitRatio(wsId, ratio)` (rounded, clamped), `moveTabToGroup(wsId, tabId, targetGroup, dropIndex)` (R6: update `rightIds` + reorder `tabs[wsId]`; if a group empties → merge).
- Edit existing actions to be split-aware (no behavior change when `verticalSplit[wsId]` is undefined):
  - `addTab`: when split, append new id to the **focused** group (push to `rightIds` if focused=1), set that group's active, mirror. (⌘D's picker sets focused=1 first, so picked agents land right.)
  - `openPreviewTab`: when split, add/route the tab into the **right** group (KTD6) and set `focused=1`, `activeRight`, mirror. Reuse existing preview-tab-reuse logic; ensure a reused tab that already lives in the left group is surfaced where it is (don't yank it right).
  - `closeTab`: when split, use `reconcileClose` to fix `rightIds`, both actives, possible merge, and focus id; mirror activeTab. Preserve existing last-tab-in-workspace sleep behavior (evict from `mountedWorkspaces`, clear `activeWorkspaceId`).
  - `setActiveTabId`: when split, set the active for whichever group contains `tabId`, set `focused` to that group, mirror. Keep the existing unread/workState clear-on-focus logic.
  - `markAttention`: when split, treat BOTH group actives as "looked at" so neither visible active tab gets an attention dot (extend the existing "never mark the active tab in the active workspace" gate to two visible actives).
- `ensureDefaultTab` is unaffected (only runs when the workspace has zero tabs → never split).

**Patterns to follow:** `activeBottomTab`/`bottomTabs` parallel-map pattern and `closeBottomTab`'s focus-following close (`app.ts:391`); `setActiveBottomTab` slice-rebuild (`app.ts:426`); `EMPTY_TABS` frozen-constant rule (`app.ts:730`); `terminalSplitHeight` LS round-on-read/write (`app.ts:151`, `:334`).

**Test scenarios** (manual/store-logic; pure helpers in `src/lib/split.ts` are unit-testable if vitest is added):
- Happy: `openVerticalSplit` on a workspace with tabs [A,B] (active A) → VSplit{rightIds:[], activeLeft:A, focused:1}; mirror still A until a right tab exists.
- Happy: `addTab` while split+focused-right → new id in `rightIds`, `activeRight`=new, mirror=new.
- Happy: `openPreviewTab(diff X)` while split → X in right group, `focused`=1, mirror=X; opening the same path again reuses the tab, doesn't duplicate.
- Edge: close the right group's only tab → `mergePanes` fires (VSplit cleared), surviving left tab keeps its PTY, focus lands on it.
- Edge: close a left tab that is `activeLeft` while split → `activeLeft` advances to neighbor; right group untouched; mirror reflects focused group only.
- Edge: `moveTabToGroup` moving the last left tab to the right → left empties → merge (don't leave an empty left pane).
- Edge: `openVerticalSplit` then picker dismissed (no `addTab`) → caller collapses; assert no empty VSplit lingers (covered in U3 wiring; here ensure `mergePanes` is idempotent on empty right group).
- Error/guard: actions on a `wsId` with no VSplit are no-ops/return cleanly; `ratio` clamped to `[minPaneFrac, 1-minPaneFrac]` and rounded.
- Integration: after any split mutation, `verticalSplit[wsId]` is a new object only for the touched `wsId` (unrelated workspaces keep selector identity → no spurious re-renders).

**Verification:** `npm run build` clean; no "getSnapshot should be cached" console warnings when toggling split (checked in U2).

---

### U2. `TabStrip` extraction + two-pane single-parent rendering + un-split control

**Goal:** Render two strips and two side-by-side panes under one parent fiber, with a draggable divider and a non-destructive un-split button — the visible feature.

**Requirements:** R2, R3, R8, R9, R10, KTD2, KTD3.

**Dependencies:** U1.

**Files:**
- `src/components/workspace/TabBar.tsx` — extract a `TabStrip` component (tab pills + "+" picker + inline rename), keyed by `(wsId, group)`; `TabBar` becomes the orchestrator that renders one strip (unsplit) or two (split) plus workspace chrome (Broadcast, bottom-split toggle, and the new un-split button).
- `src/components/workspace/WorkspaceView.tsx` — single-parent pane positioning, vertical `ResizeHandle`, focus/visibility wiring.
- `src/components/workspace/TerminalPane.tsx` — `active` prop now means "focused group's active" (KTD3); confirm no other `active`-keyed assumption.

**Approach:**
- **TabStrip:** parameterize the current strip body by `tabs`, `activeId`, `group`, and callbacks (`onSelect`, `onClose`, rename handlers, `onNewTab`). The "+" menu and `termic-new-tab-menu` listener gain a `group` so ⌘D/⌘T target the correct strip (event detail carries `{wsId, group}`; a strip opens only when both match).
- **TabBar:** when `verticalSplit[wsId]` is undefined → one `TabStrip` (today's layout). When split → a flex row: left `TabStrip` (width `ratio`), right `TabStrip` (width `1-ratio`) with workspace chrome + an un-split button (`SquareSplitHorizontal` icon, accent when active) calling `mergePanes`. Strips carry no PTY state, so two strips is free.
- **WorkspaceView panes (KTD2):** keep the existing `<div className="relative min-h-0 flex-1">` as the permanent parent. For each tab in `tabs[wsId]`, compute group + visibility and render `<div key={t.id}>` with inline `left/right` (rounded px or `calc(% )` from `ratio`) and `visibility`. Do not introduce per-column wrappers; do not branch `tabs.map` on `split`.
- **Divider:** `ResizeHandle direction="x"` positioned at the ratio boundary; `onDrag(dx)` measures the pane container width via a ref, converts dx→ratio delta, `Math.round`s the resulting left px, clamps to a min pane width, calls `setSplitRatio`. Inherits `--cols-transition:none` drag-disable from the handle.
- **Focus/visibility (KTD3):** pass `active = (t.id === focusedGroupActive)` (one true) to drive `.focus()`; drive each pane's `visibility` from its own group active. Verify the non-focused visible pane refits (ResizeObserver) when the split opens and on divider drag.
- **FooterBar + bottom split:** unchanged; remain siblings below the pane container so they still span full width (R9).

**Patterns to follow:** existing `WorkspaceView` visibility-toggle + `zIndex` stacking (`WorkspaceView.tsx:90-101`); bottom-split sibling rendering (`:105-201`); `ResizeHandle direction="x"` usage in `Sidebar.tsx:570` and `RightPanel.tsx:176`; `Math.round` width discipline (CLAUDE.md "Math.round every dimension").

**Test scenarios** (manual in-app):
- Happy: ⌘D (via U3) shows two panes side by side; the left agent keeps running (no flicker/respawn) — watch the terminal, it must not clear.
- Happy: switching the active tab within a group swaps only that pane's visible terminal; the other pane is untouched.
- Edge (the remount test): toggle split on then un-split repeatedly — every terminal in both panes keeps its scrollback and PTY across all toggles (proves single-parent fiber).
- Edge: drag the divider full range — glyphs stay crisp (no sub-pixel blur), no trailing lerp during drag, both terminals reflow to the new width.
- Edge: open the bottom split (⇧⌘D) while vertically split — bottom shell spans full width below both groups; sandbox footer stays at the very bottom.
- Focus: with focus in the left pane, the right pane's visible terminal renders correctly sized but does NOT steal focus; clicking the right pane moves focus there.
- `Test expectation:` build + manual; rendering/focus behavior is DOM/xterm-coupled and not unit-testable without the app.

**Verification:** `npm run build` clean; manual scenarios pass; no console getSnapshot warnings.

---

### U3. Keyboard shortcuts: ⌘D, ⌘\\, and focused-group-aware ⌘1–9 / ⌘T / ⌘W

**Goal:** Wire the keyboard surface so the split is fully operable without the mouse.

**Requirements:** R1, R4, R5, R8.

**Dependencies:** U1, U2.

**Files:** `src/hooks/useShortcuts.ts`.

**Approach:**
- **⌘D** (new; `e.key === "d"`, no shift, requires `wsId`; preventDefault; no `isTyping` guard, matching ⇧⌘D's rationale): call `openVerticalSplit(wsId)` (no-op if already split), then dispatch `termic-new-tab-menu` with `{wsId, group:"right"}` and poll-focus the right strip's picker. If the picker closes without an `addTab` and the right group is still empty, call `mergePanes` (collapse — no empty pane). Never closes an existing split.
- **⌘\\** (new; `e.key === "\\"`, requires split): `setSplitFocus(wsId, otherGroup)` and `focusTerminalTab(newFocusedActive)`. No-op when unsplit.
- **⌘1–9:** when split, index into the **focused** group's tab list (`leftIds`/`rightTabs` from `src/lib/split.ts`); when unsplit, current behavior (index `tabs[wsId]`).
- **⌘T:** main-pane branch dispatches `termic-new-tab-menu` with the focused group (right strip when focused-right). Bottom-split branch unchanged.
- **⌘W:** already routes through `requestCloseTab(wsId, activeTabId)`; since `activeTab[wsId]` mirrors the focused group's active, this closes the focused group's active tab. `closeTab` (U1) handles membership + auto-merge + focus. Keep the existing `[data-bottom-split]` branch for the bottom split.
- Reuse `focusTerminalTab` (`src/lib/tabFocus.ts`) and the `[data-pane]` ancestor idea: tag each pane wrapper with `data-pane="0|1"` so click-to-focus (U2) and ⌘\\ can resolve panes the way ⌘W/⌘T resolve `[data-bottom-split]` today.

**Patterns to follow:** ⇧⌘D handler (`useShortcuts.ts:206-224`) for "open split + focus poll, no isTyping guard"; ⌘T focused-pane branching (`:239-253`); ⌘W focus-aware close (`:269-290`).

**Test scenarios** (manual in-app):
- Happy: ⌘D opens the picker on the right; choosing codex starts it in the right pane next to a running claude.
- Happy: ⌘\\ toggles focus left↔right; the focused pane's cursor blinks and accepts typing.
- Happy: while focused-right, ⌘2 selects the right group's 2nd tab; while focused-left, ⌘2 selects the left group's 2nd tab.
- Edge: ⌘D, then Escape out of the picker with the right group empty → split collapses (no empty pane).
- Edge: ⌘W through the right group's tabs; when the last one closes, the split merges and focus lands in the (former) left group.
- Edge: ⌘D never closes — pressing it while split re-opens the right picker, it does not unsplit.
- Edge: ⌘\\ is a no-op (and does not preventDefault-trap) when unsplit.
- `Covers R1, R4, R5, R8.`

**Verification:** `npm run build` clean; manual scenarios pass; existing shortcuts (⌘1–9/⌘T/⌘W/⇧⌘D unsplit) regression-checked.

---

### U4. Drag-and-drop tabs between group strips (native HTML5 DnD)

**Goal:** Let the user drag a tab pill from one strip to the other (R6).

**Requirements:** R6, KTD4.

**Dependencies:** U1 (`moveTabToGroup`), U2 (`TabStrip`).

**Files:** `src/components/workspace/TabBar.tsx` (the `TabStrip` + `TabPill`).

**Approach:**
- Make `TabPill` `draggable`; `onDragStart` sets `dataTransfer` with the tab id (and a custom mime, e.g. `application/x-termic-tab`) and a drag image; suppress drag while the inline-rename input is active.
- Each `TabStrip` is a drop target: `onDragOver` (preventDefault to allow drop, compute insertion index from pointer x relative to pills, show a thin insertion marker), `onDrop` → `moveTabToGroup(wsId, draggedId, thisGroup, dropIndex)`.
- Dropping within the same group reorders `tabs[wsId]`; dropping across groups flips membership + reorders. After drop, set the target group active to the moved tab and focus that group (so the user sees where it went).
- Don't interfere with xterm focus: the pills are in the strip, not the terminal; ensure `dragstart` doesn't steal/trap focus from the active terminal unexpectedly.

**Patterns to follow:** native DnD (no library); insertion-marker styling consistent with `--color-accent`; `cn()` for classes; geometry rounded.

**Test scenarios** (manual in-app):
- Happy: drag claude from the left strip onto the right strip → claude moves right (PTY intact, no respawn — same single-parent guarantee from KTD2), becomes the right group's active.
- Happy: reorder two tabs within the same strip by dragging.
- Edge: drag the last tab out of the left group → left empties → split merges into one strip (via `moveTabToGroup`'s empty-group → merge path).
- Edge: drag an edit/diff tab across — works identically to terminal tabs (no PTY, no special case).
- Edge: start a rename, then attempt drag — rename wins, drag suppressed; cancel rename, drag works.
- `Covers R6.`

**Verification:** `npm run build` clean; manual scenarios pass; dropped tabs never respawn their PTY.

---

### U5. Documentation + final integration verification

**Goal:** Update in-repo guidance for the new model and run the full cross-feature verification pass.

**Requirements:** R9, R10, success criteria.

**Dependencies:** U1–U4.

**Files:** `CLAUDE.md` (document ⌘D / ⌘\\ and the `verticalSplit` model alongside the existing `terminalSplit`), `src/hooks/useShortcuts.ts` (header comment lists ⌘D/⌘\\).

**Approach:** Add a short "Vertical split (tab groups)" subsection to CLAUDE.md mirroring the bottom-split docs: state shape, single-parent-fiber invariant (KTD2), focus-vs-visibility prop split (KTD3), file-opens-route-right (KTD6), orthogonality with the bottom split. Update the useShortcuts header comment block. No em dashes in any user-visible copy (CLAUDE.md copy rule applies to in-app strings/tooltips; the un-split button tooltip must comply).

**Test scenarios:** `Test expectation: none — documentation + the final manual QA sweep (combining U2/U3/U4 scenarios) is the gate.`

**Verification:** Full manual sweep in the running app (the combined scenario list); `npm run build` clean; quit-and-relaunch confirms the split resets to unsplit (in-memory) and `ratio` is restored on next split.

---

## Scope Boundaries

**In scope:** Everything in R1–R10 for a single workspace's main pane: two side-by-side tab groups, ⌘D / ⌘\\, focused-group-aware shortcuts, drag-between-groups, right-group file routing, non-destructive un-split, divider resize with persisted ratio.

### Outside this feature's identity
- **More than two groups / N-way or nested splits.** The split is binary (left/right). Matches the brainstorm decision.
- **Per-group bottom splits.** The bottom scratch shell stays a single full-width region below both groups.

### Deferred for later
- **Persisting the split layout across app restarts.** Tabs/PTYs don't persist, so a saved layout would reference dead tabs. Only `ratio` persists. Revisit only if tab/session persistence is ever added.
- **A 3rd "drop a tab to create a split" affordance** beyond ⌘D and DnD-between-existing-strips.

### Deferred to Follow-Up Work
- **Adding a test framework (vitest) + unit tests for `src/lib/split.ts`.** Pure reducers are written test-ready, but standing up the harness is its own change; not gating this feature.
- **Narrowing right-group routing to only the right-panel callers** (excluding ⌘P/⇧⌘F) — only if the consistent "code goes right" behavior proves undesirable.

---

## Risks & Mitigations

- **R-A (highest): PTY respawn / xterm remount on split toggle or tab move.** Cause: rendering panes under two parent fibers or branching `tabs.map` on `split`. Mitigation: KTD2 single-parent rule; explicit "repeated split/un-split keeps scrollback" QA scenario (U2). This is the make-or-break correctness item.
- **R-B: Focus fight between the two visible active terminals.** Cause: both passing `active=true` to `TerminalPane`'s focus effect (`:909`). Mitigation: KTD3 — `active` = focused-group active only (one true); QA scenario verifies the right pane doesn't steal focus.
- **R-C: WebGL dispose crash (`_isDisposed`).** Existing trap if a terminal ever unmounts mid-render. KTD2 avoids unmounts entirely during split ops; the only disposes happen on real tab close (existing, already-correct path).
- **R-D: Zustand selector instability / React 19 getSnapshot warnings.** Mitigation: `verticalSplit[wsId]` selector returns a stable object; derive arrays in render; rebuild only the touched `wsId` slice (KTD1). QA: watch console during split ops.
- **R-E: `closeTab` mis-reconciliation** (wrong pane active, lost focus, or failure to merge an emptied group). Mitigation: pure `reconcileClose` in `src/lib/split.ts` with enumerated edge scenarios (U1); preserve existing last-tab-sleep behavior.
- **R-F: Attention dots on a visible split tab.** Mitigation: `markAttention` treats both group actives as "looked at" when split (U1).
- **R-G: Sub-pixel divider widths blur glyphs.** Mitigation: `Math.round` left px on drag + clamp; inherit `--cols-transition:none` during drag (R10, U2).

---

## System-Wide Impact

- **Untouched (verified consumers keying by `wsId`):** `MainArea.tsx` (workspace stacking), the Sidebar's terminal-tab listing (reads `tabs[wsId]` flat — shows both groups' tabs, which is correct), `useActiveWorkspace`, `RightPanel` script streaming, notifications' workspace-focus suppression (`useAttentionNotifier` gates on active workspace, not tab — unaffected).
- **Changed store surface:** `src/store/app.ts` actions `addTab`, `openPreviewTab`, `closeTab`, `setActiveTabId`, `markAttention` gain split-aware branches (all no-op when `verticalSplit[wsId]` is undefined → unsplit workspaces are byte-identical).
- **New module:** `src/lib/split.ts` (pure helpers).
- **Affected users:** power users running parallel agents (primary beneficiaries); everyone else sees zero change until they press ⌘D.

---

## Sources & Research

- In-session brainstorm (this conversation): the three architectural decisions (full tab-group model, ⌘D spawns-new-right, drag-in-v1, ⌘\\ pane focus, file-opens-route-right, ⌘D-never-closes).
- Repo reconciliation analysis: single-parent-fiber requirement to avoid PTY remount on split toggle / tab move (informs KTD2).
- Repo data-model analysis: two-pointers-over-one-list + scalar/stable selectors + `closeTab` dual-pointer reconciliation (informs KTD1, U1).
- Direct code reads: `src/store/app.ts` (tab state + actions + `EMPTY_TABS`), `src/components/workspace/{WorkspaceView,TabBar,MainArea,RightPanel,FileTree,TerminalPane}.tsx`, `src/hooks/useShortcuts.ts`, `src/lib/{tabFocus,closeTab}.ts`, `src/components/ui/ResizeHandle.tsx`, `src/components/sidebar/Sidebar.tsx`.
- Tooling reality: no test runner/files/`make test` target; build gate is `npm run build` (`tsc -b && vite build`); no DnD library (native HTML5 DnD); `ResizeHandle` is delta-based with `--cols-transition:none` drag-disable.
- Guidance: `CLAUDE.md` (no StrictMode, xterm/WebGL dispose ordering, keep-mounted/visibility-toggle, Math.round dimensions, tight Zustand selectors, no em dashes in user-visible copy).
