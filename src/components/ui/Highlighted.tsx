// Renders text with the fuzzy-matched character indexes bolded in the
// accent color. Shared by the ⌘P file finder and the ⌘J session switcher
// so both pickers highlight matches identically.

export function Highlighted({ text, matches }: { text: string; matches: number[] }) {
  if (!matches.length) return <>{text}</>;
  const set = new Set(matches);
  const out: React.ReactNode[] = [];
  let buf = "";
  for (let i = 0; i < text.length; i++) {
    if (set.has(i)) {
      if (buf) { out.push(buf); buf = ""; }
      out.push(<b key={i} className="text-[var(--color-accent)] font-semibold">{text[i]}</b>);
    } else {
      buf += text[i];
    }
  }
  if (buf) out.push(buf);
  return <>{out}</>;
}
