// Tiny status badge shown on workspace/tab rows in the sidebar and in
// the ⌘J session switcher. Kept in one place so every surface renders
// the identical glyph.
//   done      → solid blue bullet (work finished, untouched until input)
//   attention → orange bell (agent explicitly blocked on user)
// The "working" spinner is intentionally NOT rendered — too many false
// positives in real-world TUIs (Claude Code's continuous redraws,
// Codex's status counter). The internal workState=="working" is still
// tracked so the done detector can fire on busy→idle transitions.

import { Bell } from "lucide-react";

export function TabBadge({ reason }: { reason: "attention" | "done" }) {
  if (reason === "attention") {
    return (
      <span className="shrink-0 text-[var(--color-warn)]" title="Agent needs your input">
        <Bell className="h-3 w-3" strokeWidth={2.5} />
      </span>
    );
  }
  // done — solid blue bullet, iTerm2-style. Uses --color-info if defined,
  // falls back to a literal blue. h-3.5 visually matches the bell + spinner.
  return (
    <span
      className="shrink-0 flex items-center justify-center"
      title="Agent finished a turn"
      aria-label="Work done"
    >
      <span
        className="block h-2 w-2 rounded-full"
        style={{ backgroundColor: "var(--color-info, #4aa3ff)" }}
      />
    </span>
  );
}
