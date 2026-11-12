import type { BlockContext, LeafBlock, LeafBlockParser, MarkdownConfig } from "@lezer/markdown";

/**
 * GFM task list items, located by line so they can be rewritten in place.
 * Groups: 1 = everything before `[`, 2 = indentation, 3 = mark, 4 = gap, 5 = text, 6 = `\r` if CRLF.
 * Leading `>` allows tasks inside blockquotes.
 */
const TASK_RE = /^((?:[ \t]*>)*([ \t]*)(?:[-*+]|\d{1,9}[.)])[ \t]+)\[([ xX-])\]([ \t]+)(.*?)(\r?)$/;
const FENCE_RE = /^(?:[ \t]*>)*[ \t]{0,3}(`{3,}|~{3,})/;

export type TodoState = "open" | "done" | "cancelled";

/** `[ ]` open, `[x]`/`[X]` done, `[-]` cancelled (Obsidian Tasks convention; GitHub shows `[-]` as plain text). */
export function todoState(mark: string): TodoState {
  return mark === " " ? "open" : mark === "-" ? "cancelled" : "done";
}

/** The click cycle: open → done → cancelled → open. Takes and returns the mark character. */
export function nextTodoMark(mark: string): string {
  return { open: "x", done: "-", cancelled: " " }[todoState(mark)];
}

/** Insert the task marker after an existing list marker, or start a new list item. */
export function taskLineInsert(line: string): { at: number; insert: string } | null {
  const prefix = /^((?:[ \t]*>[ \t]?)*[ \t]*)(?:([-*+]|\d{1,9}[.)])[ \t]+)?/.exec(line)!;
  const at = prefix[0].length;
  if (prefix[2] && /^\[[ xX-]\](?:[ \t]|$)/.test(line.slice(at)))
    return line.length === at + 3 ? { at: line.length, insert: " " } : null;
  return { at, insert: prefix[2] ? "[ ] " : "- [ ] " };
}

class TaskParser implements LeafBlockParser {
  nextLine() {
    return false;
  }
  finish(cx: BlockContext, leaf: LeafBlock) {
    cx.addLeafElement(
      leaf,
      cx.elt("Task", leaf.start, leaf.start + leaf.content.length, [
        cx.elt("TaskMarker", leaf.start, leaf.start + 3),
        ...cx.parser.parseInline(leaf.content.slice(3), leaf.start + 3),
      ]),
    );
    return true;
  }
}

/** Markdown parser extension: the stock GFM task rule only knows `[ ]`/`[x]`; this one also accepts `[-]`. */
export const cancellableTasks: MarkdownConfig = {
  parseBlock: [
    {
      name: "TaskList", // same name: overrides the built-in rule
      leaf: (cx, leaf) => (/^\[[ xX-]\][ \t]/.test(leaf.content) && cx.parentType().name === "ListItem" ? new TaskParser() : null),
    },
  ],
};

export type Todo = {
  /** 0-based line index in the full file (front matter included). */
  line: number;
  state: TodoState;
  text: string;
  /** Nesting level, from indentation. */
  depth: number;
};

/** Task items in `body`, which is the tail of `raw` after the front matter. Skips fenced code. */
export function parseTodos(raw: string, body: string): Todo[] {
  const lines = raw.split("\n");
  const firstBodyLine = raw.slice(0, raw.length - body.length).split("\n").length - 1;
  const todos: Todo[] = [];
  let fence: string | null = null;
  for (let i = firstBodyLine; i < lines.length; i++) {
    const f = FENCE_RE.exec(lines[i]);
    if (f) {
      if (fence === null) fence = f[1];
      else if (f[1][0] === fence[0] && f[1].length >= fence.length) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const m = TASK_RE.exec(lines[i]);
    if (m) {
      const indent = m[2].replace(/\t/g, "    ").length;
      todos.push({ line: i, state: todoState(m[3]), text: m[5], depth: Math.floor(indent / 2) });
    }
  }
  return todos;
}

/** Advance the task one step through the click cycle, or replace its text. */
export type TodoChange = "cycle" | { text: string };

/** Returns `raw` with the task on `line` changed, or null if that line is no longer a task. */
export function updateTodoLine(raw: string, line: number, change: TodoChange): string | null {
  const lines = raw.split("\n");
  const m = TASK_RE.exec(lines[line] ?? "");
  if (!m) return null;
  const mark = change === "cycle" ? nextTodoMark(m[3]) : m[3];
  const text = change === "cycle" ? m[5] : change.text;
  lines[line] = `${m[1]}[${mark}]${m[4]}${text}${m[6]}`;
  return lines.join("\n");
}
