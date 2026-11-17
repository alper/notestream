/**
 * Always-editable note editors: CodeMirror over the exact file text. The body editor is styled
 * like rendered markdown, with markup hidden except on lines holding the cursor; the front
 * matter editor is plain YAML. What is saved is always byte-for-byte what the user typed.
 */
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { ensureSyntaxTree, HighlightStyle, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { Annotation, type Extension, Prec, type Range, Transaction } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  placeholder,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import type { SyntaxNode } from "@lezer/common";
import { cancellableTasks, nextTodoMark, taskLineInsert, type TodoState, todoState } from "./todos";

export type EditorOptions = {
  /** Called after every user edit (not after `setDocFromDisk`). */
  onChange: () => void;
  /** Mod-S. */
  onSave: () => void;
};

/** Marks transactions that mirror disk state, so they don't count as user edits. */
const fromDisk = Annotation.define<boolean>();

// ---------- live preview of the body ----------

class CheckboxWidget extends WidgetType {
  constructor(readonly state: TodoState) {
    super();
  }
  eq(other: CheckboxWidget) {
    return other.state === this.state;
  }
  toDOM(view: EditorView) {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.className = "cm-task";
    box.checked = this.state === "done";
    box.indeterminate = this.state === "cancelled"; // renders as a dash
    box.addEventListener("mousedown", (e) => {
      e.preventDefault(); // cycle without moving the cursor onto the line
      const at = view.posAtDOM(box) + 1; // the mark inside `[ ]`
      view.dispatch({ changes: { from: at, to: at + 1, insert: nextTodoMark(view.state.sliceDoc(at, at + 1)) } });
    });
    return box;
  }
  ignoreEvent() {
    return true;
  }
}

class TextWidget extends WidgetType {
  constructor(
    readonly text: string,
    readonly cls: string,
  ) {
    super();
  }
  eq(other: TextWidget) {
    return other.text === this.text && other.cls === this.cls;
  }
  toDOM() {
    const span = document.createElement("span");
    span.className = this.cls;
    span.textContent = this.text;
    return span;
  }
}

const hidden = Decoration.replace({});
const bullet = Decoration.replace({ widget: new TextWidget("•", "cm-bullet") });
const rule = Decoration.replace({ widget: new TextWidget("", "cm-hr") });
const checkbox: Record<TodoState, Decoration> = {
  open: Decoration.replace({ widget: new CheckboxWidget("open") }),
  done: Decoration.replace({ widget: new CheckboxWidget("done") }),
  cancelled: Decoration.replace({ widget: new CheckboxWidget("cancelled") }),
};
const mark = (cls: string) => Decoration.mark({ class: cls });

function previewDecorations(view: EditorView): DecorationSet {
  const { state } = view;
  const doc = state.doc;
  const first = doc.lineAt(view.viewport.from);
  const last = doc.lineAt(view.viewport.to);
  const visibleFrom = first.from;
  const visibleTo = last.to;

  // Lines touched by a selection show raw markdown; everything else is "rendered".
  const active = new Set<number>();
  if (view.hasFocus)
    for (const r of state.selection.ranges) {
      const from = Math.max(first.number, doc.lineAt(r.from).number);
      const to = Math.min(last.number, doc.lineAt(r.to).number);
      for (let n = from; n <= to; n++) active.add(n);
    }
  const isActive = (pos: number) => active.has(doc.lineAt(pos).number);

  const out: Range<Decoration>[] = [];
  const listDepths = new Map<number, number>();
  const lineClass = (from: number, to: number, cls: string) => {
    if (to < visibleFrom || from > visibleTo) return;
    const start = doc.lineAt(Math.max(from, visibleFrom)).number;
    const end = doc.lineAt(Math.min(to, visibleTo)).number;
    for (let n = start; n <= end; n++) out.push(Decoration.line({ class: cls }).range(doc.line(n).from));
  };
  const within = (decoration: Decoration, from: number, to: number) => {
    const start = Math.max(from, visibleFrom);
    const end = Math.min(to, visibleTo);
    if (end > start) out.push(decoration.range(start, end));
  };
  /** Hides [from, to), plus one following space (for `# `, `> `, `- `). */
  const hide = (from: number, to: number, withSpace = false) => {
    const end = withSpace && doc.sliceString(to, to + 1) === " " ? to + 1 : to;
    within(hidden, from, end);
  };

  const tree = ensureSyntaxTree(state, visibleTo, 10) ?? syntaxTree(state);
  tree.iterate({ from: visibleFrom, to: visibleTo,
    enter(node) {
      const parent = node.node.parent?.name ?? "";
      const off = !isActive(node.from);
      if (node.name === "ListItem") {
        let depth = 0;
        for (let ancestor = node.node.parent; ancestor; ancestor = ancestor.parent)
          if (ancestor.name === "ListItem") depth++;
        if (depth) {
          const start = doc.lineAt(Math.max(node.from, visibleFrom)).number;
          const end = doc.lineAt(Math.min(node.to, visibleTo)).number;
          for (let n = start; n <= end; n++) listDepths.set(doc.line(n).from, depth);
        }
      }
      switch (node.name) {
        case "ATXHeading1":
        case "ATXHeading2":
        case "ATXHeading3":
        case "ATXHeading4":
        case "ATXHeading5":
        case "ATXHeading6":
          lineClass(node.from, node.from, `cm-h cm-h${node.name.at(-1)}`);
          break;
        case "SetextHeading1":
        case "SetextHeading2":
          lineClass(node.from, doc.lineAt(node.to).from - 1, `cm-h cm-h${node.name.at(-1)}`);
          break;
        case "HeaderMark":
          if (off && parent.startsWith("ATX")) hide(node.from, node.to, true);
          break;
        case "EmphasisMark":
        case "StrikethroughMark":
          if (off) hide(node.from, node.to);
          break;
        case "InlineCode":
          within(mark("cm-inline-code"), node.from, node.to);
          break;
        case "CodeMark":
          if (off && parent === "InlineCode") hide(node.from, node.to);
          break;
        case "FencedCode":
        case "CodeBlock":
          lineClass(node.from, node.to, "cm-codeblock");
          return false;
        case "Blockquote":
          lineClass(node.from, node.to, "cm-quote");
          break;
        case "QuoteMark":
          if (off) hide(node.from, node.to, true);
          break;
        case "Table":
          lineClass(node.from, node.to, "cm-table");
          return false;
        case "HorizontalRule":
          if (off) within(rule, node.from, node.to);
          break;
        case "Link":
          within(mark("cm-link"), node.from, node.to);
          break;
        case "LinkMark":
        case "LinkTitle":
          if (off && parent === "Link") hide(node.from, node.to);
          break;
        case "URL":
          if (parent === "Link") {
            if (off) hide(node.from, node.to);
          } else within(mark("cm-link"), node.from, node.to);
          break;
        case "ListMark":
          if (!off) break;
          if (node.node.nextSibling?.name === "Task") hide(node.from, node.to, true);
          else if (node.node.parent?.parent?.name === "BulletList") within(bullet, node.from, node.to);
          break;
        case "TaskMarker": {
          const state = todoState(doc.sliceString(node.from + 1, node.from + 2));
          if (state !== "open") lineClass(node.from, node.from, `cm-task-${state}`);
          if (off) within(checkbox[state], node.from, node.to);
          break;
        }
      }
    },
  });
  const indents: Decoration[] = [];
  for (const [pos, depth] of listDepths) {
    const indent = indents[depth] ??= Decoration.line({ attributes: { style: `padding-left: ${depth}em` } });
    out.push(indent.range(pos));
  }
  return Decoration.set(out, true);
}

const livePreview = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    private activeLines: number[] = [];
    constructor(view: EditorView) {
      this.selectionLinesChanged(view);
      this.decorations = previewDecorations(view);
    }
    private selectionLinesChanged(view: EditorView): boolean {
      const ranges = view.state.selection.ranges;
      let changed = this.activeLines.length !== ranges.length * 2;
      for (let i = 0; i < ranges.length; i++) {
        const from = view.state.doc.lineAt(ranges[i].from).number;
        const to = view.state.doc.lineAt(ranges[i].to).number;
        if (this.activeLines[i * 2] !== from || this.activeLines[i * 2 + 1] !== to) changed = true;
        this.activeLines[i * 2] = from;
        this.activeLines[i * 2 + 1] = to;
      }
      this.activeLines.length = ranges.length * 2;
      return changed;
    }
    update(u: ViewUpdate) {
      const activeChanged = (u.docChanged || u.selectionSet) && this.selectionLinesChanged(u.view);
      if (u.docChanged || u.viewportChanged || u.focusChanged || activeChanged || syntaxTree(u.startState) !== syntaxTree(u.state))
        this.decorations = previewDecorations(u.view);
    }
  },
  { decorations: (v) => v.decorations },
);

// ---------- styling ----------

const mono = 'ui-monospace, "SF Mono", Menlo, monospace';

const highlight = HighlightStyle.define([
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strong, fontWeight: "700" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: [t.heading1, t.heading2, t.heading3, t.heading4, t.heading5, t.heading6], fontWeight: "700" },
  { tag: t.processingInstruction, color: "var(--muted)" },
  { tag: t.url, color: "var(--muted)" },
  { tag: t.monospace, fontFamily: mono, fontSize: "0.9em" },
  { tag: t.quote, color: "var(--muted)" },
]);

const theme = EditorView.theme({
  "&": { fontSize: "inherit", color: "var(--fg)" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "inherit", lineHeight: "1.6", overflow: "visible" },
  ".cm-content": { padding: "10px 0 2px", caretColor: "var(--fg)" },
  ".cm-line": { padding: "0" },
  ".cm-h": { fontWeight: "700", lineHeight: "1.35", paddingTop: "0.35em" },
  ".cm-h1": { fontSize: "1.3em" },
  ".cm-h2": { fontSize: "1.15em" },
  ".cm-h3": { fontSize: "1.05em" },
  ".cm-codeblock": { fontFamily: mono, fontSize: "0.9em", background: "var(--code-bg)", padding: "0 12px" },
  ".cm-table": { fontFamily: mono, fontSize: "0.9em" },
  ".cm-quote": { borderLeft: "3px solid var(--border)", paddingLeft: "12px", color: "var(--muted)" },
  ".cm-inline-code": { background: "var(--code-bg)", borderRadius: "4px", padding: "1px 3px" },
  ".cm-link": { color: "var(--accent)" },
  ".cm-bullet": { color: "var(--muted)", padding: "0 6px 0 2px" },
  ".cm-hr": { display: "inline-block", width: "100%", borderTop: "1px solid var(--border)", verticalAlign: "middle" },
  ".cm-task": { margin: "0 8px 0 0", verticalAlign: "-1px", cursor: "pointer" },
  ".cm-task-done": { color: "var(--muted)", textDecoration: "line-through" },
  ".cm-task-cancelled": { color: "var(--muted)", textDecoration: "line-through", fontStyle: "italic", opacity: "0.6" },
});

// ---------- public API ----------

function linkAt(view: EditorView, x: number, y: number): string | null {
  const pos = view.posAtCoords({ x, y });
  if (pos === null) return null;
  for (let node: SyntaxNode | null = syntaxTree(view.state).resolveInner(pos, 1); node; node = node.parent) {
    const url = node.name === "URL" ? node : node.name === "Link" ? node.getChild("URL") : null;
    if (url) return view.state.sliceDoc(url.from, url.to);
  }
  return null;
}

/** At the start of list text, unlist the line along with its indentation in one edit. */
function backspaceListPrefix(view: EditorView): boolean {
  const { state } = view;
  if (state.selection.ranges.length !== 1 || !state.selection.main.empty) return false;
  const cursor = state.selection.main.head;
  const line = state.doc.lineAt(cursor);
  const quoteLength = /^(?:[ \t]*>[ \t]?)+/.exec(line.text)?.[0].length ?? 0;
  const content = line.text.slice(quoteLength);
  const list = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX-]\][ \t]+)?/.exec(content);
  const start = line.from + quoteLength;
  if (list ? cursor !== start + list[0].length : cursor !== line.to || !/^[ \t]+$/.test(content)) return false;

  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(cursor - 1, 1); node; node = node.parent)
    if (node.name === "FencedCode" || node.name === "CodeBlock") return false;
  view.dispatch({ changes: { from: start, to: cursor }, selection: { anchor: start } });
  return true;
}

/** Move the current list item and its continuation/children one indentation step. */
function changeListIndent(view: EditorView, direction: "indent" | "dedent"): boolean {
  const { state } = view;
  const doc = state.doc;
  const line = doc.lineAt(state.selection.main.head);
  const contentStart = /^(?:[ \t]*>[ \t]?)*[ \t]*/.exec(line.text)![0].length;
  const tree = ensureSyntaxTree(state, doc.length, 100) ?? syntaxTree(state);
  for (let node: SyntaxNode | null = tree.resolveInner(line.from + contentStart, 1); node; node = node.parent) {
    if (node.name !== "ListItem") continue;
    const changes = [];
    const first = doc.lineAt(node.from).number;
    const last = doc.lineAt(node.to).number;
    const quotePrefixLength = (text: string) => /^(?:[ \t]*>[ \t]?)+/.exec(text)?.[0].length ?? 0;
    const markerLine = doc.line(first);
    if (direction === "dedent" && !/^[ \t]/.test(markerLine.text.slice(quotePrefixLength(markerLine.text)))) return true;
    for (let n = first; n <= last; n++) {
      const itemLine = doc.line(n);
      const from = itemLine.from + quotePrefixLength(itemLine.text);
      if (direction === "indent") {
        changes.push({ from, insert: "  " });
      } else {
        const text = itemLine.text.slice(from - itemLine.from);
        const width = text.startsWith("\t") ? 1 : Math.min(2, /^ */.exec(text)![0].length);
        if (width) changes.push({ from, to: from + width });
      }
    }
    const tr = state.update({ changes });
    view.dispatch({ changes: tr.changes, selection: state.selection.map(tr.changes, 1) });
    return true;
  }
  return false;
}

function baseExtensions(opts: EditorOptions): Extension[] {
  return [
    history(),
    keymap.of([
      { key: "Mod-s", run: () => (opts.onSave(), true) },
      { key: "Escape", run: (v) => (v.contentDOM.blur(), true) },
      ...defaultKeymap,
      ...historyKeymap,
    ]),
    EditorView.lineWrapping,
    EditorView.updateListener.of((u) => {
      if (u.docChanged && !u.transactions.some((tr) => tr.annotation(fromDisk))) opts.onChange();
    }),
  ];
}

/** Note body with live preview. Mod-click on a link calls `openLink`. */
export function createBodyEditor(doc: string, opts: EditorOptions & { openLink: (url: string) => void }): EditorView {
  return new EditorView({
    doc,
    extensions: [
      Prec.highest(keymap.of([{ key: "Backspace", run: backspaceListPrefix }])),
      keymap.of([
        { key: "Tab", run: (view) => changeListIndent(view, "indent") },
        { key: "Shift-Tab", run: (view) => changeListIndent(view, "dedent") },
      ]),
      keymap.of([{
        key: "Mod-t",
        run: (view) => {
          const line = view.state.doc.lineAt(view.state.selection.main.head);
          const change = taskLineInsert(line.text);
          if (change) view.dispatch({
            changes: { from: line.from + change.at, insert: change.insert },
            selection: { anchor: line.to + change.insert.length },
          });
          return true;
        },
      }]),
      baseExtensions(opts),
      markdown({ base: markdownLanguage, extensions: [cancellableTasks] }),
      syntaxHighlighting(highlight),
      livePreview,
      theme,
      EditorView.domEventHandlers({
        mousedown(e, view) {
          if (!(e.metaKey || e.ctrlKey)) return false;
          const url = linkAt(view, e.clientX, e.clientY);
          if (!url) return false;
          e.preventDefault();
          opts.openLink(url);
          return true;
        },
      }),
    ],
  });
}

const frontMatterTheme = EditorView.theme({
  "&": { fontSize: "16px", color: "var(--fg)", background: "var(--code-bg)", borderRadius: "6px" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: mono, lineHeight: "1.55" },
  ".cm-content": { padding: "8px 10px", caretColor: "var(--fg)" },
  ".cm-line": { padding: "0" },
  ".cm-placeholder": { color: "var(--muted)" },
});

/** Raw YAML between the `---` lines. `onBlur` fires when focus leaves it. */
export function createFrontMatterEditor(doc: string, opts: EditorOptions & { onBlur: () => void }): EditorView {
  return new EditorView({
    doc,
    extensions: [
      baseExtensions(opts),
      frontMatterTheme,
      placeholder("title: …\ntags: [ … ]"),
      EditorView.domEventHandlers({ blur: () => opts.onBlur() }),
    ],
  });
}

/** Replaces the doc with `text` (e.g. after a save bumped `modified:`), keeping the cursor and not counting as an edit. */
export function setDocFromDisk(view: EditorView, text: string) {
  const old = view.state.doc.toString();
  if (old === text) return;
  let start = 0;
  while (start < old.length && start < text.length && old[start] === text[start]) start++;
  let end = 0;
  while (end < old.length - start && end < text.length - start && old[old.length - 1 - end] === text[text.length - 1 - end]) end++;
  view.dispatch({
    changes: { from: start, to: old.length - end, insert: text.slice(start, text.length - end) },
    annotations: [fromDisk.of(true), Transaction.addToHistory.of(false)],
  });
}
