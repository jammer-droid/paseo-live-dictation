export type DraftSpan = { text: string; changed: boolean };

function graphemes(text: string) {
  if (typeof Intl === "undefined" || !Intl.Segmenter) return Array.from(text);
  const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text);
  return Array.from(segments, part => part.segment);
}

// Bounded Myers search: each diagonal stores the furthest original offset reached.
// For extensive rewrites keep the common edges and mark the middle as one edit.
const maxEdits = 128;
type Run = { x: number; y: number; length: number };
type Path = { x: number; run?: Run; previous?: Path };

function commonRuns(a: string[], b: string[]) {
  const runs: Run[] = [];
  const end = Math.min(a.length, b.length);
  let start = 0;
  while (start < end && a[start] === b[start]) start++;
  let suffix = 0;
  while (suffix < end - start && a[a.length - suffix - 1] === b[b.length - suffix - 1]) suffix++;
  const n = a.length - suffix, m = b.length - suffix;
  runs.push({ x: n, y: m, length: suffix });

  const paths = new Map<number, Path>([[0, { x: start }]]);
  search: for (let d = 1; d <= maxEdits && start < n && start < m; d++) {
    for (let k = -d; k <= d; k += 2) {
      const deletion = paths.get(k - 1);
      const insertion = paths.get(k + 1);
      const remove = deletion && (!insertion || deletion.x >= insertion.x);
      const previous = remove ? deletion : insertion!;
      const from = previous.x + (remove ? 1 : 0);
      let x = from;
      while (x < n && x - k < m && a[x] === b[x - k]) x++;
      const run = x > from ? { x: from, y: from - k, length: x - from } : undefined;
      paths.set(k, { x, run, previous });
      if (x !== n || x - k !== m) continue;

      for (let path = paths.get(k); path; path = path.previous) {
        if (path.run) runs.push(path.run);
      }
      break search;
    }
  }
  if (start) runs.push({ x: 0, y: 0, length: start });
  return runs.reverse();
}

export function correctionDiff(before: string, after: string) {
  const a = graphemes(before), b = graphemes(after);
  const runs = commonRuns(a, b);
  function spans(chars: string[], axis: "x" | "y") {
    const result: DraftSpan[] = [];
    let cursor = 0;
    for (const run of runs) {
      const offset = run[axis];
      if (cursor < offset) result.push({ text: chars.slice(cursor, offset).join(""), changed: true });
      cursor = offset + run.length;
      if (!run.length) continue;
      const text = chars.slice(offset, cursor).join("");
      const last = result.at(-1);
      if (last && !last.changed) last.text += text;
      else result.push({ text, changed: false });
    }
    return result;
  }
  return { before: spans(a, "x"), after: spans(b, "y") };
}
