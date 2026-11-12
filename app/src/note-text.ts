/**
 * Splits a note file into front matter and body so they can be edited separately,
 * and joins them back byte-for-byte. Mirrors `front_matter_span` in src-tauri/src/notes.rs.
 */
export type NoteParts = {
  /** Everything before the YAML: optional BOM + opening `---` line. Empty if there is no front matter. */
  open: string;
  /** YAML text without its final line break, or null if the file has no front matter. */
  front: string | null;
  /** The line break that ended the YAML (empty for an empty block); reused verbatim on join. */
  frontEol: string;
  /** Line ending of the file's first line; used for blocks created from scratch. */
  eol: string;
  /** Closing `---`/`...` line including its line break (if any). */
  close: string;
  body: string;
};

export function splitNote(raw: string): NoteParts {
  const eol = raw.slice(0, raw.indexOf("\n") + 1).endsWith("\r\n") ? "\r\n" : "\n";
  const none: NoteParts = { open: "", front: null, frontEol: "", eol, close: "", body: raw };
  const bom = raw.startsWith("\uFEFF") ? 1 : 0;
  const firstEnd = raw.indexOf("\n", bom);
  if (firstEnd < 0 || raw.slice(bom, firstEnd).replace(/\r$/, "") !== "---") return none;

  const start = firstEnd + 1;
  for (let pos = start; pos <= raw.length; ) {
    const lineEnd = raw.indexOf("\n", pos);
    const line = raw.slice(pos, lineEnd < 0 ? raw.length : lineEnd).replace(/\r$/, "");
    if (line === "---" || line === "...") {
      const bodyStart = lineEnd < 0 ? raw.length : lineEnd + 1;
      const yaml = raw.slice(start, pos);
      const frontEol = /\r?\n$/.exec(yaml)?.[0] ?? "";
      return {
        open: raw.slice(0, start),
        front: yaml.slice(0, yaml.length - frontEol.length),
        frontEol,
        eol,
        close: raw.slice(pos, bodyStart),
        body: raw.slice(bodyStart),
      };
    }
    if (lineEnd < 0) break;
    pos = lineEnd + 1;
  }
  return none;
}

/** Inverse of `splitNote`; a note without front matter gains a block once `front` is non-empty. */
export function joinNote(parts: NoteParts, front: string, body: string): string {
  if (parts.front === null && front === "") return body;
  const open = parts.open || `---${parts.eol}`;
  const close = parts.close || `---${parts.eol}`;
  if (front === "" && !parts.frontEol) return open + close + body;
  return open + front + (parts.frontEol || parts.eol) + close + body;
}
