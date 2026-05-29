// Track an element's rendered pixel width via ResizeObserver. Used by the
// vertical split so the tab-strip divider and the pane divider compute the
// SAME integer split point (round(width * ratio)) and stay pixel-aligned —
// fractional widths blur every glyph in WKWebView (see CLAUDE.md).

import { useState, useLayoutEffect, type RefObject } from "react";

// `enabled` gates the observer: pass false when the width isn't needed (e.g.
// an unsplit workspace) so a plain window resize doesn't re-render the
// component for a value nothing reads. Toggling it true re-measures pre-paint.
export function useElementWidth<T extends HTMLElement>(ref: RefObject<T | null>, enabled = true): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !enabled) return;
    // clientWidth is already integer; React bails out on equal setState so a
    // ResizeObserver firing with an unchanged width costs nothing.
    const update = () => setWidth(el.clientWidth);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, enabled]);
  return width;
}
