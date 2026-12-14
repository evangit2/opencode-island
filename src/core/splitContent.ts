export function splitContent(content: string, maxLength = 2000): string[] {
  if (content.length === 0) return [""];
  const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
  const graphemes = [...segmenter.segment(content)].map((s) => s.segment);
  const cpLen = (s: string) => Array.from(s).length;
  const total = graphemes.reduce((n, g) => n + cpLen(g), 0);
  if (total <= maxLength) return [content];

  const chunks: string[] = [];
  let start = 0;
  while (start < graphemes.length) {
    let len = 0;
    let end = start;
    while (end < graphemes.length && len + cpLen(graphemes[end]!) <= maxLength) {
      len += cpLen(graphemes[end]!);
      end++;
    }
    if (end === start) {
      // Single grapheme bigger than the budget: take it whole, never split it.
      end = start + 1;
    } else if (end < graphemes.length) {
      // Backtrack to a clean boundary so messages never end mid-word:
      // blank line > newline > sentence end > space. Only accept cuts in
      // the back 60% so chunks stay reasonably full.
      const window = graphemes.slice(start, end).join("");
      const floor = Math.floor(window.length * 0.4);
      let cut = -1;
      for (const marker of ["\n\n", "\n", ". ", "? ", "! ", " "]) {
        const i = window.lastIndexOf(marker);
        if (i >= floor) {
          cut = i + marker.length;
          break;
        }
      }
      if (cut > 0) {
        // Map the UTF-16 offset back to a grapheme index (never mid-emoji).
        let acc = 0;
        let gi = start;
        while (gi < end && acc < cut) {
          acc += graphemes[gi]!.length;
          gi++;
        }
        end = gi;
      }
    }
    const piece = graphemes.slice(start, end).join("").trimEnd();
    if (piece.length > 0) chunks.push(piece);
    start = end;
    while (start < graphemes.length && /^\s$/.test(graphemes[start]!)) start++;
  }
  return chunks.length > 0 ? chunks : [""];
}
