// Tab strip with CLI brand icons / file glyphs and a "+" popover for new agents.

import { useEffect, useRef, useState } from "react";
import type { Workspace, Tab } from "@/lib/types";
import { useApp, useWorkspaceTabs, useActiveTabId, useVSplit } from "@/store/app";
import { leftTabs as splitLeftTabs, rightTabs as splitRightTabs } from "@/lib/split";
import { useElementWidth } from "@/hooks/useElementWidth";
import { Button } from "@/components/ui/Button";
import { DropdownRoot, DropdownTrigger, DropdownMenu, DropdownItem, DropdownLabel, DropdownSeparator } from "@/components/ui/Dropdown";
import { CliIcon, CLI_BRAND_COLOR, CLI_LABEL } from "@/icons/cli";
import { Plus, X, GitCompare, FileText, SquareSplitVertical, SquareSplitHorizontal, Bell, Megaphone } from "lucide-react";
import { Tip } from "@/components/ui/Tooltip";
import { useUI } from "@/store/ui";
import { requestCloseTab } from "@/lib/closeTab";
import { visibleCliIds, agentDisplayName } from "@/lib/agents";
import { cn } from "@/lib/utils";
import { fileIconUrl } from "@/lib/explorer/iconResolver";

const CLIS = ["claude", "codex", "agy", "gemini", "grok"] as const;

// One strip = one tab GROUP. Unsplit workspaces render a single full-width
// strip (group 0). A vertically split workspace renders two strips side by
// side (left=0, right=1), each owning its own "+" picker, rename state, and
// ⌘T/⌘D listener. The strips align with the panes below because TabBar and
// WorkspaceView measure the same width and round to the same split point.
export function TabBar({ ws }: { ws: Workspace }) {
  const tabs = useWorkspaceTabs(ws.id);
  const activeId = useActiveTabId(ws.id);
  const vs = useVSplit(ws.id);
  const barRef = useRef<HTMLDivElement>(null);
  const barW = useElementWidth(barRef, !!vs);

  const chrome = <Chrome ws={ws} split={!!vs} />;

  return (
    <div
      ref={barRef}
      className="flex h-9 shrink-0 border-b border-[var(--color-border-soft)] bg-[var(--color-bg-1)]"
    >
      {!vs ? (
        <TabStrip ws={ws} group={0} tabs={tabs} activeId={activeId} className="flex-1" chrome={chrome} />
      ) : (
        <>
          <TabStrip
            ws={ws} group={0}
            tabs={splitLeftTabs(tabs, vs)} activeId={vs.activeLeft}
            focused={vs.focused === 0}
            className="border-r border-[var(--color-border-soft)]"
            style={{ width: Math.round(barW * vs.ratio) }}
          />
          <TabStrip
            ws={ws} group={1}
            tabs={splitRightTabs(tabs, vs)} activeId={vs.activeRight}
            focused={vs.focused === 1}
            className="min-w-0 flex-1"
            chrome={chrome}
          />
        </>
      )}
    </div>
  );
}

/** Workspace-level chrome: Broadcast, the bottom scratch-shell split toggle,
 *  and (only while vertically split) the non-destructive un-split button. */
function Chrome({ ws, split }: { ws: Workspace; split: boolean }) {
  const openBroadcast = useUI(s => s.openBroadcast);
  return (
    <div className="ml-auto flex shrink-0 items-center pr-1">
      <Tip content="Broadcast a message to all agents from this workspace (⇧⌘B)" side="bottom">
        <Button size="icon" variant="icon" onClick={() => openBroadcast(ws.id)}>
          <Megaphone className="h-4 w-4" />
        </Button>
      </Tip>
      {split && <UnsplitButton wsId={ws.id} />}
      <SplitToggle wsId={ws.id} />
    </div>
  );
}

function TabStrip({ ws, group, tabs, activeId, focused, className, style, chrome }: {
  ws: Workspace;
  group: 0 | 1;
  tabs: Tab[];
  activeId: string | undefined;
  /** True when this group has keyboard focus (only meaningful when split). */
  focused?: boolean;
  className?: string;
  style?: React.CSSProperties;
  chrome?: React.ReactNode;
}) {
  const setActive = useApp(s => s.setActiveTabId);
  const addTab = useApp(s => s.addTab);
  const renameTab = useApp(s => s.renameTab);
  const registry = useApp(s => s.agents);
  const detectedClis = useApp(s => s.detectedClis);
  const visibleClis = visibleCliIds(registry.map(a => a.id), registry, detectedClis);
  const [open, setOpen] = useState(false);
  // When spawnTab fires, suppress Radix's auto focus-return so it doesn't
  // yank focus back to the '+' trigger before our terminal-focus lands.
  const suppressDropdownReturn = useRef(false);
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  // Drag-and-drop: index where a dragged tab would land in this strip (null
  // when nothing is hovering). Drives the insertion bar + the drop position.
  const [dropIndex, setDropIndex] = useState<number | null>(null);

  // Insertion index from the pointer x relative to this strip's pills.
  function dropIndexFromEvent(e: React.DragEvent): number {
    const pills = Array.from((e.currentTarget as HTMLElement).querySelectorAll("[data-pill]")) as HTMLElement[];
    for (let i = 0; i < pills.length; i++) {
      const r = pills[i].getBoundingClientRect();
      if (e.clientX < r.left + r.width / 2) return i;
    }
    return pills.length;
  }
  const isTabDrag = (e: React.DragEvent) => e.dataTransfer.types.includes("application/x-termic-tab");

  // ⌘T / ⌘D (handled in useShortcuts) open this menu. Scoped by wsId AND
  // group so, when split, only the targeted strip reacts (⌘D → right group).
  useEffect(() => {
    const onMenu = (e: Event) => {
      const d = (e as CustomEvent<{ wsId?: string; group?: number }>).detail;
      if (d?.wsId === ws.id && (d.group ?? 0) === group) setOpen(true);
    };
    window.addEventListener("termic-new-tab-menu", onMenu);
    return () => window.removeEventListener("termic-new-tab-menu", onMenu);
  }, [ws.id, group]);

  function commitRename() {
    if (!renaming) return;
    renameTab(ws.id, renaming.id, renaming.value);
    setRenaming(null);
  }

  // Add a freshly-built terminal tab into THIS strip's group. When split we
  // focus this group first so the store's group-aware addTab routes the new
  // tab here (not into whichever group last had focus).
  function addAndFocusTab(tab: Tab) {
    suppressDropdownReturn.current = true;
    const st = useApp.getState();
    if (st.verticalSplit[ws.id]) st.setSplitFocus(ws.id, group);
    addTab(ws.id, tab);
    setOpen(false);
  }

  function spawnTab(cli: string) {
    const displayName = agentDisplayName(cli, registry);
    addAndFocusTab({ id: crypto.randomUUID(), type: "terminal", title: displayName, cli });
  }

  function spawnShellTab(sandboxed: boolean) {
    addAndFocusTab({
      id: crypto.randomUUID(),
      type: "terminal",
      title: sandboxed ? "Sandboxed" : "Terminal",
      cli: "shell",
      sandboxed,
    });
  }

  return (
    <div
      data-strip-group={group}
      style={style}
      className={cn(
        "termic-tabstrip flex h-full min-w-0 items-center gap-0 px-2 overflow-x-auto overflow-y-hidden",
        className,
      )}
      onDragOver={(e) => {
        if (!isTabDrag(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        setDropIndex(dropIndexFromEvent(e));
      }}
      onDragLeave={(e) => {
        // Ignore leaves into descendant elements; clear only when the pointer
        // actually exits the strip.
        if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null)) setDropIndex(null);
      }}
      onDrop={(e) => {
        const id = e.dataTransfer.getData("application/x-termic-tab");
        let idx = dropIndexFromEvent(e);
        setDropIndex(null);
        if (!id) return;
        e.preventDefault();
        // The dragged pill is still in the DOM, so the visual index counts it.
        // moveTabToPane indexes the target group EXCLUDING the dragged tab, so
        // a rightward reorder within this same strip must drop one slot left.
        const origIdx = tabs.findIndex(t => t.id === id);
        if (origIdx !== -1 && origIdx < idx) idx -= 1;
        useApp.getState().moveTabToPane(ws.id, id, group, idx);
      }}
    >
      {tabs.map((t, i) => (
        <TabPill
          key={t.id} ws={ws} tab={t} active={t.id === activeId} focused={focused}
          dropEdge={dropIndex === i ? "left" : (dropIndex === tabs.length && i === tabs.length - 1 ? "right" : null)}
          onSelect={() => setActive(ws.id, t.id)} onClose={() => requestCloseTab(ws.id, t.id)}
          renaming={renaming?.id === t.id ? renaming.value : null}
          onStartRename={() => setRenaming({ id: t.id, value: t.title })}
          onChangeRename={(v) => setRenaming(r => r ? { ...r, value: v } : r)}
          onCommitRename={commitRename}
          onCancelRename={() => setRenaming(null)}
        />
      ))}

      <DropdownRoot
        open={open}
        onOpenChange={(o) => {
          setOpen(o);
          // ⌘D opens the right group + this picker. If the user dismisses it
          // with the right group still empty, collapse (no empty pane).
          if (!o && group === 1) {
            const st = useApp.getState();
            const split = st.verticalSplit[ws.id];
            if (split && split.rightIds.length === 0) st.mergePanes(ws.id);
          }
        }}
      >
        <DropdownTrigger asChild>
          <Button size="icon" variant="icon" className="ml-1"><Plus className="h-4 w-4" /></Button>
        </DropdownTrigger>
        <DropdownMenu
          align="start"
          onCloseAutoFocus={(e) => {
            if (suppressDropdownReturn.current) {
              suppressDropdownReturn.current = false;
              e.preventDefault();
            }
          }}
        >
          <DropdownLabel>New agent</DropdownLabel>
          {registry.filter(a => visibleClis.has(a.id)).map(a => (
            <DropdownItem key={a.id} onSelect={() => spawnTab(a.id)}>
              <span className={cn("shrink-0", CLI_BRAND_COLOR[a.id] || "text-[var(--color-fg-dim)]")}><CliIcon cli={a.id} className="h-4 w-4" /></span>
              {a.display_name}
            </DropdownItem>
          ))}
          <DropdownSeparator />
          <DropdownLabel>New terminal</DropdownLabel>
          {/* Plain login shell. "Terminal" is the full-reach shell
              (always offered). When the workspace is sandboxed, the
              user can also spawn one inside the cage. CliIcon keeps
              the glyph aligned + sized exactly like the agent rows. */}
          <DropdownItem onSelect={() => spawnShellTab(false)}>
            <span className="text-[var(--color-fg-dim)]"><CliIcon cli="shell" className="h-4 w-4" /></span>
            Terminal
          </DropdownItem>
          {ws.sandbox_enabled && (
            <DropdownItem onSelect={() => spawnShellTab(true)}>
              <span className="text-[var(--color-ok)]"><CliIcon cli="shell" className="h-4 w-4" /></span>
              Sandboxed
            </DropdownItem>
          )}
        </DropdownMenu>
      </DropdownRoot>

      {chrome}
    </div>
  );
}

/** Toggle a horizontal split with a scratch shell on the bottom half of the
 *  main pane. State is per-workspace (so each workspace remembers its own
 *  split preference) and persists via the app store. */
function SplitToggle({ wsId }: { wsId: string }) {
  const split = useApp(s => !!s.terminalSplit[wsId]);
  const toggleSplit = useApp(s => s.toggleTerminalSplit);
  return (
    <Tip content={split ? "Close split terminal" : "Split: open shell below"} side="bottom">
      <Button
        size="icon" variant="icon"
        onClick={() => toggleSplit(wsId)}
      >
        <SquareSplitVertical className={cn("h-4 w-4", split && "text-[var(--color-accent)]")} />
      </Button>
    </Tip>
  );
}

/** Merge the two vertical-split groups back into one strip. Non-destructive:
 *  every tab survives. Shown only while split. */
function UnsplitButton({ wsId }: { wsId: string }) {
  const mergePanes = useApp(s => s.mergePanes);
  return (
    <Tip content="Merge panes (un-split)" side="bottom">
      <Button size="icon" variant="icon" onClick={() => mergePanes(wsId)}>
        <SquareSplitHorizontal className="h-4 w-4 text-[var(--color-accent)]" />
      </Button>
    </Tip>
  );
}

function TabPill({ ws, tab, active, focused, dropEdge, onSelect, onClose, renaming, onStartRename, onChangeRename, onCommitRename, onCancelRename }: {
  ws: Workspace; tab: Tab; active: boolean; onSelect: () => void; onClose: () => void;
  /** When split, whether this tab's GROUP has keyboard focus. undefined when
   *  unsplit (treated as focused). Drives the active-underline color so the
   *  non-focused pane's active tab reads as secondary. */
  focused?: boolean;
  /** Drag-and-drop insertion indicator: an accent bar on this pill's left or
   *  right edge while a tab is being dragged to that slot. */
  dropEdge?: "left" | "right" | null;
  renaming: string | null;  // current draft value while renaming, else null
  onStartRename: () => void;
  onChangeRename: (v: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
}) {
  const isUnread = !!tab.unread;
  // iTerm2-parity status indicator on the tab.
  //   attention (orange bell) → agent explicitly blocked on user.
  //   done      (blue bullet) → agent finished a turn; clears on input.
  // Priority: attention > done > brand icon. ("working" spinner +
  // progress bar removed — too many false positives in real-world TUIs.)
  const reason = tab.unread?.reason;
  const workState = tab.type === "terminal" ? tab.workState : undefined;
  const showBell    = reason === "attention";
  const showDone    = !showBell && workState === "done";
  const color = tab.type === "terminal" ? CLI_BRAND_COLOR[tab.cli] : "text-[var(--color-fg-dim)]";
  const isRenaming = renaming !== null;

  let fileIcon: string | null = null;
  if ((tab.type === "edit" || tab.type === "diff") && (tab as any).path) {
    const path = (tab as any).path;
    const name = path.split("/").pop() || tab.title;
    fileIcon = fileIconUrl(name);
  }

  return (
    <div
      data-pill=""
      data-pill-id={tab.id}
      // Native HTML5 drag — move the tab between (or within) group strips.
      // Disabled while renaming so the inline input stays usable.
      draggable={!isRenaming}
      onDragStart={(e) => {
        if (isRenaming) { e.preventDefault(); return; }
        e.dataTransfer.setData("application/x-termic-tab", tab.id);
        e.dataTransfer.effectAllowed = "move";
      }}
      onClick={() => { if (!isRenaming) onSelect(); }}
      onDoubleClick={(e) => {
        e.stopPropagation();
        if (tab.preview) {
          useApp.getState().persistTab(ws.id, tab.id);
        } else {
          onStartRename();
        }
      }}
      // Active state needs to win at-a-glance. Three signals stacked:
      //   1. Brighter bg (color-bg-3 vs the bar's color-bg-1).
      //   2. Accent-colored border (vs near-invisible border-soft).
      //   3. Semibold weight on the label.
      // Inactive: muted bg-1 hover, fg-dim text, no border — sinks back.
      // Width: basis is one-third of the bar (minus ~5rem reserved for
      // the +/split buttons), flex-grow 0 so tabs DON'T balloon to fill
      // the bar — two tabs stay one-third-width each instead of each
      // eating half the bar. flex-shrink 1 lets a 4th+ tab squeeze the
      // set down toward min-w before the strip scrolls. Net: the bar is
      // always sized to comfortably fit 3 tabs; min-w floors
      // readability, max-w caps a lone tab on a very wide bar.
      style={{ flex: "0 1 calc((100% - 5rem) / 3)" }}
      className={cn(
        "group flex h-full self-stretch cursor-pointer items-center gap-1.5 px-3.5 text-[12.5px] transition-colors relative select-none border-r border-[var(--color-border-soft)]",
        "min-w-[140px] max-w-[260px]",
        active
          ? "bg-[var(--color-bg)] text-[var(--color-fg)]"
          : "text-[var(--color-fg-dim)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]",
      )}
    >
      {/* Drag-and-drop insertion bar — absolute so it never shifts layout. */}
      {dropEdge && (
        <span className={cn(
          "absolute inset-y-0 z-10 w-0.5 bg-[var(--color-accent)]",
          dropEdge === "left" ? "left-0" : "right-0",
        )} />
      )}
      {/* Work-state badge moved to the trailing slot — see below. */}
      {/* Icon slot: Terminals get CLI brand icons, Edit/Diff tabs get dynamic Catppuccin file icons if path is available, else fallback / none */}
      {(tab.type === "terminal" || fileIcon || tab.type === "diff") && (
        <span className={cn("shrink-0 flex items-center justify-center", color)}>
          {tab.type === "terminal" && <CliIcon cli={tab.cli} className="h-4 w-4" />}
          {tab.type === "edit" && fileIcon && <img src={fileIcon} alt="" className="h-4 w-4 shrink-0 file-icon" />}
          {tab.type === "diff" && (fileIcon ? <img src={fileIcon} alt="" className="h-4 w-4 shrink-0 file-icon" /> : <GitCompare className="h-4 w-4" />)}
        </span>
      )}
      {isRenaming ? (
        <input
          autoFocus
          value={renaming!}
          // `size` is the input width in characters — clamping to [4, 28] keeps
          // it from collapsing to nothing or eating the whole tab bar.
          size={Math.min(28, Math.max(4, renaming!.length + 1))}
          onChange={e => onChangeRename(e.target.value)}
          onBlur={onCommitRename}
          onKeyDown={(e) => {
            if (e.key === "Enter") { e.preventDefault(); onCommitRename(); }
            else if (e.key === "Escape") { e.preventDefault(); onCancelRename(); }
            e.stopPropagation();
          }}
          onClick={e => e.stopPropagation()}
          onDoubleClick={e => e.stopPropagation()}
          autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
          className="w-auto min-w-0 rounded border border-[var(--color-accent)] bg-[var(--color-bg)] px-1 text-[12.5px] text-[var(--color-fg)] outline-none"
        />
      ) : (
        // Manual rename wins (customTitle locked at rename time).
        // Otherwise show the live OSC 0/2 title the agent set, falling
        // back to the static cli/type label when none arrived yet.
        // min-w-0 + flex-1 so `truncate` actually clips inside the
        // flex pill — without min-w-0 the span keeps its intrinsic
        // width and pushes the pill larger, defeating the fixed-cell
        // layout. Title attr surfaces the full text on hover.
        <span className={cn("min-w-0 flex-1 truncate", tab.preview && "italic")} title={tab.liveTitle && !tab.customTitle ? tab.liveTitle : undefined}>
          {tab.customTitle ? tab.title : (tab.liveTitle || tab.title)}
        </span>
      )}
      {/* Trailing slot — iTerm2 convention: status badge / dirty dot
          by default; close × on hover. Fixed cell so the pill never
          jiggles. Priority: attention > done > dirty > none. */}
      {!isRenaming && (
        <span className="relative flex h-4 w-4 shrink-0 items-center justify-center">
          {(showBell || showDone) ? (
            <span className="absolute inset-0 flex items-center justify-center transition-opacity group-hover:opacity-0">
              {showBell && (
                <span className="text-[var(--color-warn)]" title="Agent needs your input">
                  <Bell className="h-3.5 w-3.5" strokeWidth={2.5} />
                </span>
              )}
              {showDone && (
                <span title="Agent finished a turn" aria-label="Work done">
                  <span
                    className="block h-2 w-2 rounded-full"
                    style={{ backgroundColor: "var(--color-info, #4aa3ff)" }}
                  />
                </span>
              )}
            </span>
          ) : tab.dirty && (
            <span
              aria-hidden
              title="Unsaved changes"
              className="absolute h-[7px] w-[7px] rounded-full bg-[var(--color-fg-dim)] transition-opacity group-hover:opacity-0"
            />
          )}
          <button
            title="Close tab"
            className={cn(
              "absolute inset-0 flex items-center justify-center rounded p-0.5 text-[var(--color-fg-faint)] transition-opacity hover:bg-[var(--color-bg-3)] hover:text-[var(--color-fg)]",
              (!active || tab.dirty || showBell || showDone) && "opacity-0 group-hover:opacity-100",
            )}
            onClick={(e) => { e.stopPropagation(); onClose(); }}
          ><X className="h-3 w-3" /></button>
        </span>
      )}
      {active && (
        <span className={cn(
          "absolute inset-x-0 bottom-0 h-[2.5px]",
          // Non-focused pane's active tab gets a muted underline so it's
          // clear which side ⌘1-9 / ⌘W / new tabs will act on.
          focused === false ? "bg-[var(--color-fg-faint)]" : "bg-[var(--color-accent)]",
        )} />
      )}
    </div>
  );
}
