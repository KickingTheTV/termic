// ⌘J quick-switch session palette. Lists every non-archived workspace
// ("session") in sidebar order, fuzzy-filters as you type (by workspace
// name AND project name), and jumps to the picked one. Reuses the ⌘P
// file finder's dialog chrome, fuzzy engine, and match-highlighting so
// the two pickers feel identical.

import { useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { Search } from "lucide-react";
import { useApp } from "@/store/app";
import { useUI } from "@/store/ui";
import { usePrefs } from "@/store/prefs";
import { CliIcon, CLI_BRAND_COLOR } from "@/icons/cli";
import { TabBadge } from "@/components/ui/TabBadge";
import { Highlighted } from "@/components/ui/Highlighted";
import { fuzzyScore } from "@/lib/fuzzy";
import { focusTerminalTab } from "@/lib/tabFocus";
import { cn } from "@/lib/utils";
import type { Project, Workspace } from "@/lib/types";

interface SessionEntry {
  ws: Workspace;
  project: Project;
  /** Fuzzy target: "<project>/<name>". The slash makes the matcher treat
   *  the workspace name as the basename (word-boundary + late-segment
   *  bonuses), so a name hit ranks above an incidental project hit — while
   *  typing a project name (e.g. "pers") still surfaces ALL of that
   *  project's workspaces, since each entry's target contains it. */
  search: string;
  /** Aggregated, sidebar-matching status. attention > done > none. */
  status: "attention" | "done" | null;
  /** Has a live PTY — i.e. the agent is actually running. Asleep
   *  workspaces (no terminal tab with a ptyId) render dimmed. */
  loaded: boolean;
}

interface ScoredSession {
  entry: SessionEntry;
  score: number;
  matches: number[];
}

/**
 * After switching to `wsId`, land keyboard focus in its agent terminal so
 * the user can type immediately. The terminal tab may not exist yet — an
 * asleep workspace spawns its default tab via WorkspaceView's mount effect
 * a few frames after `setActiveWorkspace` — so poll the store for it, then
 * hand off to `focusTerminalTab` (which itself retries for the DOM /
 * visibility transition). Bails if the user navigates away meanwhile.
 */
function focusSwitchedWorkspace(wsId: string, tries = 30): void {
  const st = useApp.getState();
  if (st.activeWorkspaceId !== wsId) return;
  const list = st.tabs[wsId] || [];
  const activeId = st.activeTab[wsId];
  const target =
    list.find(t => t.id === activeId && t.type === "terminal") ??
    list.find(t => t.type === "terminal");
  if (target) { focusTerminalTab(target.id); return; }
  if (tries > 0) requestAnimationFrame(() => focusSwitchedWorkspace(wsId, tries - 1));
}

// Outer shell subscribes to ONLY the open boolean (+ close). Radix renders
// the Portal/Content — and therefore <SessionSwitcherBody> — exclusively
// while open, so the body's heavier subscriptions (projects, workspaces,
// tabs) never run when the palette is closed: no tab/PTY-churn re-renders.
export function SessionSwitcherDialog() {
  const open = useUI(s => s.sessionSwitcherOpen);
  const close = useUI(s => s.closeSessionSwitcher);
  return (
    <Dialog.Root open={open} onOpenChange={(v) => { if (!v) close(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/40" />
        <Dialog.Content
          // Top-anchored (Sublime / VS Code convention) — matches ⌘P.
          className="fixed left-1/2 top-12 z-50 w-[min(640px,90vw)] -translate-x-1/2 overflow-hidden rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-1)] shadow-2xl outline-none"
        >
          <Dialog.Title className="sr-only">Switch session</Dialog.Title>
          <Dialog.Description className="sr-only">Type to fuzzy-search your workspaces by name or project, then press Enter to switch.</Dialog.Description>
          <SessionSwitcherBody close={close} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function SessionSwitcherBody({ close }: { close: () => void }) {
  const projects = useApp(s => s.projects);
  const workspaces = useApp(s => s.workspaces);
  const tabs = useApp(s => s.tabs);
  const activeWorkspaceId = useApp(s => s.activeWorkspaceId);
  const settledHighlight = usePrefs(s => s.settledHighlight);

  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  // Sidebar order: project order, then workspaces within each project
  // (repo-root first — same sort the sidebar applies), non-archived only.
  const entries = useMemo<SessionEntry[]>(() => {
    const out: SessionEntry[] = [];
    for (const p of projects) {
      const wsList = workspaces
        .filter(w => w.project_id === p.id && !w.archived)
        .sort((a, b) => Number(!!b.is_repo_root) - Number(!!a.is_repo_root));
      for (const w of wsList) {
        const wsTabs = tabs[w.id] || [];
        const hasAttention =
          settledHighlight && wsTabs.some(t => t.unread?.reason === "attention");
        const hasDone =
          settledHighlight && !hasAttention &&
          wsTabs.some(t => t.type === "terminal" && t.workState === "done");
        const loaded = wsTabs.some(t => t.type === "terminal" && t.ptyId);
        out.push({
          ws: w,
          project: p,
          search: `${p.name}/${w.name}`,
          status: hasAttention ? "attention" : hasDone ? "done" : null,
          loaded,
        });
      }
    }
    return out;
  }, [projects, workspaces, tabs, settledHighlight]);

  const results = useMemo<ScoredSession[]>(() => {
    if (!query) return entries.map(e => ({ entry: e, score: 0, matches: [] }));
    const scored: ScoredSession[] = [];
    for (const e of entries) {
      const s = fuzzyScore(e.search, query);
      if (s) scored.push({ entry: e, score: s.score, matches: s.matches });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored;
  }, [entries, query]);

  // Selection default: while typing, snap to the top (best) match; when
  // the query is empty (on open AND when the user clears the box back to
  // empty), preselect the currently-active workspace so the user sees
  // "you are here". Keyed on `query` only — deliberately NOT on `entries`,
  // so a live status-dot update mid-navigation can't yank the user's
  // arrow-key selection. The body mounts fresh each open (Radix unmounts
  // Content when closed), so the empty-query branch also covers mount.
  useEffect(() => {
    if (query) { setActiveIdx(0); return; }
    const cur = useApp.getState().activeWorkspaceId;
    const idx = cur ? entries.findIndex(e => e.ws.id === cur) : -1;
    setActiveIdx(idx >= 0 ? idx : 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  function pick(wsId: string) {
    useApp.getState().setActiveWorkspace(wsId);
    close();
    focusSwitchedWorkspace(wsId);
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIdx(i => Math.min(i + 1, results.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIdx(i => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const r = results[activeIdx];
      if (r) pick(r.entry.ws.id);
    } else if (e.key === "Escape") {
      e.preventDefault();
      close();
    }
  }

  // Keep the active row in view on keyboard nav.
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-row="${activeIdx}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [activeIdx]);

  return (
    <div onKeyDown={onKeyDown}>
      <div className="flex items-center gap-2 border-b border-[var(--color-border)] px-3 py-2.5">
        <Search className="h-4 w-4 shrink-0 text-[var(--color-fg-faint)]" />
        <input
          autoFocus
          value={query}
          onChange={e => setQuery(e.target.value)}
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          autoComplete="off"
          placeholder="Switch to a session"
          className="w-full bg-transparent pl-1 text-[14px] text-[var(--color-fg)] placeholder:text-[var(--color-fg-faint)] focus:outline-none"
        />
      </div>
      <div ref={listRef} className="max-h-[70vh] overflow-y-auto py-1">
        {results.length === 0 && (
          <div className="px-3 py-3 text-[13px] text-[var(--color-fg-faint)]">
            {entries.length === 0 ? "No open sessions yet" : "No matches"}
          </div>
        )}
        {results.map((r, i) => {
          const { ws, project, status, loaded } = r.entry;
          // search = "<project>/<name>": split the match indexes into
          // project-relative and name-relative subsets so each Highlighted
          // span bolds its own chars.
          const projLen = project.name.length;
          const nameStart = projLen + 1; // skip the "/" separator
          const nameMatches = r.matches.filter(m => m >= nameStart).map(m => m - nameStart);
          const projMatches = r.matches.filter(m => m < projLen);
          const isCurrent = ws.id === activeWorkspaceId;
          return (
            <button
              key={ws.id}
              data-row={i}
              onClick={() => pick(ws.id)}
              onMouseMove={() => setActiveIdx(i)}
              className={cn(
                "flex w-full items-center gap-2.5 px-3 py-1.5 text-left text-[13px]",
                i === activeIdx
                  ? "bg-[var(--color-bg-2)] text-[var(--color-fg)]"
                  : "text-[var(--color-fg)]",
                !loaded && "opacity-60",
              )}
            >
              <span className={cn("shrink-0", CLI_BRAND_COLOR[ws.cli] || "text-[var(--color-fg-dim)]")}>
                <CliIcon cli={ws.cli} className="h-4 w-4" />
              </span>
              <span className="min-w-0 truncate font-medium">
                <Highlighted text={ws.name} matches={nameMatches} />
              </span>
              <span className="shrink-0 text-[12px] text-[var(--color-fg-faint)]">
                <Highlighted text={project.name} matches={projMatches} />
              </span>
              <span className="ml-auto flex shrink-0 items-center gap-2 pl-2">
                {ws.branch && ws.branch !== ws.name && (
                  <span className="max-w-[200px] truncate font-mono text-[12px] text-[var(--color-fg-faint)]">
                    {ws.branch}
                  </span>
                )}
                {isCurrent && (
                  <span className="text-[10px] uppercase tracking-wide text-[var(--color-fg-faint)]">
                    current
                  </span>
                )}
                <span className="flex h-4 w-4 items-center justify-center">
                  {status && <TabBadge reason={status} />}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
