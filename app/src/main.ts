import type { EditorView } from "@codemirror/view";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import DOMPurify from "dompurify";
import { marked } from "marked";
import { createBodyEditor, createFrontMatterEditor, setDocFromDisk } from "./editor";
import { joinNote, type NoteParts, splitNote } from "./note-text";
import { parseTodos, type Todo, type TodoChange, type TodoState, updateTodoLine } from "./todos";

/** Mirrors `notes::Note` in src-tauri/src/notes.rs. */
type Note = {
  path: string;
  relPath: string;
  title: string;
  tags: string[];
  created: string | null;
  modified: string | null;
  fileModified: string | null;
  body: string;
  raw: string;
  error: string | null;
};

type Sort = "modified" | "created" | "title";
type View = "notes" | "todos";

/** A note's card in the stream; kept alive while filtered out so unsaved text and undo history survive. */
type Card = {
  path: string;
  el: HTMLElement;
  /** Raw YAML, shown in place of the header while being edited. */
  front: EditorView;
  body: EditorView;
  /** Delimiters around the front matter, so the file can be rebuilt byte-for-byte. */
  parts: NoteParts;
  /** File content on disk the editors' text is based on; sent as the conflict check. */
  base: string;
  state: "idle" | "dirty" | "saving" | "saved" | "error";
  error?: string;
  timer?: number;
};

const DIR_KEY = "notestream.dir";
const AUTOSAVE_MS = 600;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const folderEl = $<HTMLSpanElement>("folder");
const searchEl = $<HTMLInputElement>("search");
const sortEl = $<HTMLSelectElement>("sort");
const tagsEl = $<HTMLElement>("tags");
const statusEl = $<HTMLDivElement>("status");
const streamEl = $<HTMLElement>("stream");
const viewButtons: Record<View, HTMLButtonElement> = { notes: $("view-notes"), todos: $("view-todos") };

let root: string | null = null;
let notes: Note[] = [];
let view: View = "notes";
/** Title prompt at the top of the stream while a new note is being named. */
let composer: HTMLElement | null = null;
/** Just-created note, shown first regardless of sort and filters until those change. */
let pinned: string | null = null;
const activeTags = new Set<string>();
const cards = new Map<string, Card>();
const writeQueues = new Map<string, Promise<unknown>>();
/** When each file was last written by us; lets `load` ignore listings that raced a save. */
const lastWrite = new Map<string, number>();
/** Only the latest listing may update the UI or select a new folder. */
let loadRequest = 0;
let choosingFolder = false;

const norm = (s: string) => s.toLowerCase();
const findNote = (path: string) => notes.find((n) => n.path === path);
const docText = (card: Card) => joinNote(card.parts, card.front.state.doc.toString(), card.body.state.doc.toString());

// ---------- disk ----------

/** (Re)reads the folder. Cards without unsaved edits take the disk version; `revertPath` is forced to. */
async function load(dir: string, revertPath?: string) {
  const request = ++loadRequest;
  const started = performance.now();
  let loaded: Note[];
  try {
    loaded = await invoke<Note[]>("list_notes", { dir });
    if (request !== loadRequest) return;
    if (dir !== root) await invoke("select_folder", { dir });
    if (request !== loadRequest) return;
  } catch (e) {
    if (request === loadRequest) showError(String(e));
    return;
  }
  if (dir !== root) {
    for (const card of cards.values()) destroyCard(card);
    cards.clear();
  }
  root = dir;
  folderEl.textContent = dir;
  folderEl.title = dir;

  const previous = notes;
  notes = loaded.map((n) => ((lastWrite.get(n.path) ?? 0) > started ? (findNote(n.path) ?? n) : n));
  // A note created while this listing was in flight isn't in it yet.
  for (const n of previous)
    if ((lastWrite.get(n.path) ?? 0) > started && !loaded.some((l) => l.path === n.path)) notes.push(n);
  for (const n of notes) syncCard(n, n.path === revertPath);
  for (const [path, card] of cards)
    if (!findNote(path)) {
      destroyCard(card);
      cards.delete(path);
    }
  render();
}

async function chooseFolder() {
  if (choosingFolder) return;
  choosingFolder = true;
  try {
    const picked = await open({ directory: true, defaultPath: root ?? undefined });
    if (typeof picked !== "string" || !(await flushAll())) return;
    activeTags.clear();
    pinned = null;
    composer = null;
    await load(picked);
  } finally {
    choosingFolder = false;
  }
}

/** Runs writes to one file strictly in order, so each conflict check sees the previous write. */
function serialized<T>(path: string, task: () => Promise<T>): Promise<T> {
  const run = (writeQueues.get(path) ?? Promise.resolve()).then(task, task);
  writeQueues.set(path, run.catch(() => {}));
  return run;
}

/** Writes `raw` unless the file no longer equals `expected` (null = overwrite). */
async function writeNote(path: string, raw: string, expected: string | null): Promise<Note> {
  const saved = await invoke<Note>("save_note", { path, raw, expected });
  lastWrite.set(path, performance.now());
  notes = notes.map((n) => (n.path === saved.path ? saved : n));
  renderTagBar();
  return saved;
}

/** Saves the card's text if it differs from disk. Resolves false if the save failed. */
function flush(card: Card, force = false): Promise<boolean> {
  clearTimeout(card.timer);
  return serialized(card.path, async () => {
    const sent = docText(card);
    if (!force && sent === card.base) {
      if (card.state === "dirty") setCardState(card, "idle");
      return card.state !== "error";
    }
    setCardState(card, "saving");
    try {
      const saved = await writeNote(card.path, sent, force ? null : card.base);
      card.base = saved.raw;
      card.error = undefined;
      // Pull in the bumped `modified:` line, unless the user kept typing meanwhile.
      if (docText(card) === sent) showDiskText(card, saved.raw);
      setCardState(card, docText(card) === card.base ? "saved" : "dirty");
      refreshHead(card, saved);
      return true;
    } catch (e) {
      card.error = String(e);
      setCardState(card, "error");
      return false;
    }
  });
}

async function flushAll(): Promise<boolean> {
  const results = await Promise.all([...cards.values()].map((c) => flush(c)));
  return !results.includes(false);
}

/** Rewrites one task line of a note (open-todos view). Resolves to an error message, or null. */
function changeTodo(path: string, line: number, change: TodoChange): Promise<string | null> {
  return serialized(path, async () => {
    const note = findNote(path);
    const raw = note && updateTodoLine(note.raw, line, change);
    if (!note || !raw) return "This todo has moved in the file; reload and try again.";
    try {
      syncCard(await writeNote(path, raw, note.raw));
      return null;
    } catch (e) {
      return String(e);
    }
  });
}

// ---------- note cards ----------

const dateFmt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function button(label: string, cls: string, onClick: (e: MouseEvent) => void): HTMLButtonElement {
  const b = el("button", cls, label);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

function tagButton(tag: string, count?: number): HTMLButtonElement {
  const b = button(`#${tag}`, "tag", (e) => selectTag(tag, e.shiftKey));
  b.title = "Click to filter by this tag · Shift-click to add it to the filter";
  if (activeTags.has(norm(tag))) b.classList.add("active");
  if (count !== undefined) b.append(el("span", "count", String(count)));
  return b;
}

function renderHead(note: Note): HTMLElement {
  const head = el("header", "note-head");
  const meta = el("div", "meta");
  meta.append(el("span", "note-title", note.title));
  for (const [label, value] of [["created", note.created], ["edited", note.modified]] as const) {
    if (!value) continue;
    const span = el("span", undefined, `${label} `);
    const time = el("time", undefined, Number.isNaN(Date.parse(value)) ? value : dateFmt.format(Date.parse(value)));
    time.dateTime = value;
    time.title = value;
    span.append(time);
    meta.append(span);
  }
  meta.append(el("span", "path", note.relPath));
  head.append(meta);

  if (note.tags.length) {
    const tags = el("div", "note-tags");
    tags.append(...note.tags.map((t) => tagButton(t)));
    head.append(tags);
  }
  if (note.error) head.append(el("div", "fm-error", note.error));
  return head;
}

function refreshHead(card: Card, note: Note) {
  card.el.querySelector(".note-head")?.replaceWith(renderHead(note));
}

function setCardState(card: Card, state: Card["state"]) {
  card.state = state;
  const status = el("div", `edit-status ${state}`);
  if (state === "error") {
    status.append(
      el("span", "edit-error", card.error),
      button("Overwrite file", "", () => void flush(card, true)),
      button("Revert to disk", "", () => root && void load(root, card.path)),
    );
  } else {
    status.textContent = { idle: "", dirty: "Unsaved", saving: "Saving…", saved: "Saved" }[state];
  }
  if (state === "saved") window.setTimeout(() => card.state === "saved" && setCardState(card, "idle"), 1500);
  card.el.querySelector(".edit-status")?.replaceWith(status);
}

/** Header click target: swaps the rendered header for the raw front matter editor. */
function openFrontMatter(card: Card, onTitle: boolean) {
  card.el.classList.add("fm-open");
  card.front.requestMeasure();
  card.front.focus();
  const doc = card.front.state.doc;
  let anchor = 0;
  for (let n = 1; onTitle && n <= doc.lines; n++)
    if (doc.line(n).text.startsWith("title:")) {
      anchor = doc.line(n).to;
      break;
    }
  card.front.dispatch({ selection: { anchor } });
}

function cardFor(note: Note): Card {
  const existing = cards.get(note.path);
  if (existing) return existing;
  const parts = splitNote(note.raw);
  const onChange = () => {
    if (card.state !== "error") setCardState(card, "dirty");
    clearTimeout(card.timer);
    card.timer = window.setTimeout(() => void flush(card), AUTOSAVE_MS);
  };
  const onSave = () => void flush(card);
  const front = createFrontMatterEditor(parts.front ?? "", {
    onChange,
    onSave,
    onBlur: () => {
      card.el.classList.remove("fm-open");
      void flush(card); // refreshes the rendered header
    },
  });
  const body = createBodyEditor(parts.body, {
    onChange,
    onSave,
    openLink: (url) => {
      if (/^(https?|mailto):/i.test(url)) void openUrl(url);
    },
  });

  const article = el("article", "note");
  const top = el("div", "note-top");
  const frontWrap = el("div", "fm-editor");
  frontWrap.append(front.dom);
  top.append(renderHead(note), frontWrap);
  top.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    if (!target.closest(".note-head") || target.closest("button")) return; // tag chips filter
    openFrontMatter(card, target.closest(".note-title") !== null);
  });
  article.append(top, body.dom, el("div", "edit-status"));

  const card: Card = { path: note.path, el: article, front, body, parts, base: note.raw, state: "idle" };
  cards.set(note.path, card);
  return card;
}

function destroyCard(card: Card) {
  card.front.destroy();
  card.body.destroy();
}

/** Puts disk text into both editors without counting it as an edit. */
function showDiskText(card: Card, raw: string) {
  card.parts = splitNote(raw);
  setDocFromDisk(card.front, card.parts.front ?? "");
  setDocFromDisk(card.body, card.parts.body);
}

/** Brings a card up to date with the disk version, unless it holds unsaved edits (`revert` discards them). */
function syncCard(note: Note, revert = false) {
  const card = cards.get(note.path);
  if (!card) return;
  refreshHead(card, note);
  if (!revert && docText(card) !== card.base) return; // conflict, if any, surfaces on save
  showDiskText(card, note.raw);
  card.base = note.raw;
  card.error = undefined;
  setCardState(card, "idle");
}

// ---------- open-todos view ----------

/** All note-derived HTML outside the editors goes through here so it is always sanitized. */
function renderInline(md: string): string {
  return DOMPurify.sanitize(marked.parseInline(md, { async: false }));
}

function editTodoText(path: string, line: number, textEl: HTMLElement) {
  const note = findNote(path);
  const current = note && parseTodos(note.raw, note.body).find((t) => t.line === line);
  if (!current) return;
  const input = el("input", "todo-input");
  input.value = current.text;
  let finished = false;
  const finish = async (commit: boolean) => {
    if (finished) return;
    finished = true;
    const value = input.value.trim();
    let text = current.text;
    if (commit && value && value !== current.text) {
      const error = await changeTodo(path, line, { text: value });
      if (error) showError(error);
      else text = value;
    }
    textEl.innerHTML = renderInline(text);
    input.replaceWith(textEl);
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") void finish(true);
    else if (e.key === "Escape") void finish(false);
  });
  input.addEventListener("blur", () => void finish(true));
  textEl.replaceWith(input);
  input.focus();
}

function renderTodoRow(path: string, todo: Todo): HTMLElement {
  const row = el("li", "todo");
  row.style.marginLeft = `${todo.depth * 22}px`;
  const box = el("input");
  box.type = "checkbox";
  const show = (state: TodoState) => {
    box.checked = state === "done";
    box.indeterminate = state === "cancelled";
    row.classList.toggle("done", state === "done");
    row.classList.toggle("cancelled", state === "cancelled");
  };
  show(todo.state);
  box.addEventListener("click", async (e) => {
    e.preventDefault(); // the state shown comes from the file, not the browser's own toggle
    const error = await changeTodo(path, todo.line, "cycle");
    if (error) showError(error);
    const note = findNote(path);
    const current = note && parseTodos(note.raw, note.body).find((t) => t.line === todo.line);
    if (current) show(current.state); // the row stays visible until the next render
  });
  const text = el("span", "todo-text");
  text.innerHTML = renderInline(todo.text);
  text.title = "Click to edit";
  text.addEventListener("click", (e) => {
    const link = (e.target as HTMLElement).closest("a");
    if (!link) editTodoText(path, todo.line, text);
  });
  row.append(box, text);
  return row;
}

function renderTodoGroup(note: Note, todos: Todo[]): HTMLElement {
  const group = el("article", "note todo-group");
  const list = el("ul", "todo-list");
  list.append(...todos.map((t) => renderTodoRow(note.path, t)));
  group.append(renderHead(note), list);
  return group;
}

// ---------- filtering and top-level render ----------

function timestamp(s: string): number {
  const t = Date.parse(s);
  return Number.isNaN(t) ? 0 : t;
}

function sortKey(n: Note, sort: Sort): string {
  if (sort === "title") return n.title;
  return (sort === "created" ? n.created : n.modified) ?? n.fileModified ?? "";
}

/** Notes passing the tag filter, sorted; the text search is applied per view. */
function taggedNotes(): Note[] {
  const sort = sortEl.value as Sort;
  return notes
    .filter((n) => [...activeTags].every((t) => n.tags.some((nt) => norm(nt) === t)))
    .sort((a, b) =>
      sort === "title"
        ? sortKey(a, sort).localeCompare(sortKey(b, sort))
        : timestamp(sortKey(b, sort)) - timestamp(sortKey(a, sort)),
    );
}

/**
 * Plain click: filter by just this tag (clicking the sole active tag clears it).
 * Shift-click: add the tag to the filter, or remove it if already there.
 */
function selectTag(tag: string, additive: boolean) {
  const t = norm(tag);
  const wasActive = activeTags.has(t);
  if (!additive) {
    const onlyThis = wasActive && activeTags.size === 1;
    activeTags.clear();
    if (!onlyThis) activeTags.add(t);
  } else if (wasActive) activeTags.delete(t);
  else activeTags.add(t);
  refilter();
}

/** Re-renders after a sort/filter change; the just-created note goes back to its normal place. */
function refilter() {
  pinned = null;
  render();
}

async function openComposer() {
  if (!root) return;
  if (view !== "notes") await setView("notes");
  if (!composer) {
    const card = el("article", "note composer");
    const input = el("input", "composer-title");
    input.placeholder = "Title of the new note — Enter to create, Esc to cancel";
    input.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeComposer();
      if (e.key !== "Enter" || input.disabled) return;
      e.preventDefault();
      input.disabled = true; // one note per Enter
      void createNote(input.value).finally(() => (input.disabled = false));
    });
    input.addEventListener("blur", () => {
      if (!input.value.trim()) closeComposer();
    });
    card.append(input, el("div", "meta composer-tags"));
    composer = card;
  }
  render();
  composer.querySelector("input")!.focus();
}

function closeComposer() {
  composer = null;
  render();
}

/** Creates the file (tagged with the active tag filter), pins it on top and puts the cursor in its body. */
async function createNote(title: string) {
  let note: Note;
  try {
    note = await invoke<Note>("create_note", { title, tags: [...activeTags] });
  } catch (e) {
    showError(String(e));
    return;
  }
  lastWrite.set(note.path, performance.now());
  notes = [note, ...notes];
  composer = null;
  pinned = note.path;
  render();
  const card = cards.get(note.path)!;
  card.body.focus();
  card.body.dispatch({ selection: { anchor: card.body.state.doc.length } });
  card.el.scrollIntoView({ block: "nearest" });
}

async function setView(next: View) {
  if (next === view) return;
  if (!(await flushAll())) {
    showError("A note could not be saved; resolve that before switching views.");
    return;
  }
  view = next;
  pinned = null;
  for (const [v, b] of Object.entries(viewButtons)) b.classList.toggle("active", v === view);
  render();
}

function renderTagBar() {
  const counts = new Map<string, { label: string; n: number }>();
  for (const n of notes)
    for (const t of n.tags) {
      const entry = counts.get(norm(t)) ?? { label: t, n: 0 };
      entry.n++;
      counts.set(norm(t), entry);
    }
  const sorted = [...counts.values()].sort((a, b) => b.n - a.n || a.label.localeCompare(b.label));
  tagsEl.replaceChildren(...sorted.map(({ label, n }) => tagButton(label, n)));
}

function renderStatus(summary: string, filtered: boolean) {
  statusEl.classList.remove("error");
  statusEl.replaceChildren(el("span", undefined, summary));
  if (!filtered) return;
  for (const t of activeTags) statusEl.append(tagButton(t));
  statusEl.append(
    button("Clear filters", "link", () => {
      activeTags.clear();
      searchEl.value = "";
      refilter();
    }),
  );
}

/** Shows `children` in the stream, leaving the DOM alone if nothing changed (keeps editor focus). */
function showInStream(children: HTMLElement[]) {
  const current = streamEl.children;
  if (children.length === current.length && children.every((c, i) => current[i] === c)) return;
  streamEl.replaceChildren(...children);
}

function render() {
  renderTagBar();
  if (!root) {
    statusEl.replaceChildren();
    showInStream([el("p", "empty", "Open a folder of markdown notes to get started.")]);
    return;
  }
  const terms = norm(searchEl.value).split(/\s+/).filter(Boolean);
  const filtered = activeTags.size > 0 || terms.length > 0;
  const tagged = taggedNotes();
  let children: HTMLElement[];

  if (view === "notes") {
    const pinnedNote = pinned ? findNote(pinned) : undefined;
    const shown = tagged.filter((n) => {
      const hay = norm(`${n.title}\n${n.tags.join(" ")}\n${n.body}`);
      return n !== pinnedNote && terms.every((t) => hay.includes(t));
    });
    if (pinnedNote) shown.unshift(pinnedNote);
    renderStatus(filtered ? `${shown.length} of ${notes.length} notes` : `${notes.length} notes`, filtered);
    const shownCards = shown.map(cardFor);
    children = shownCards.map((c) => c.el);
    if (composer) {
      const tags = [...activeTags].map((t) => `#${t}`).join(" ");
      composer.querySelector(".composer-tags")!.textContent = tags && `will be tagged ${tags}`;
      children.unshift(composer);
    }
    showInStream(children.length ? children : [el("p", "empty", notes.length ? "No notes match the filter." : "No .md files in this folder.")]);
    for (const c of shownCards) c.body.requestMeasure();
    return;
  }

  // A todo matches the search if each term appears in its text or its note's title/tags.
  const groups = tagged
    .map((note) => {
      const context = norm(`${note.title}\n${note.tags.join(" ")}`);
      const todos = parseTodos(note.raw, note.body).filter((t) => {
        const hay = `${norm(t.text)}\n${context}`;
        return t.state === "open" && terms.every((term) => hay.includes(term));
      });
      return { note, todos };
    })
    .filter((g) => g.todos.length > 0);
  const count = groups.reduce((sum, g) => sum + g.todos.length, 0);
  renderStatus(`${count} open todo${count === 1 ? "" : "s"} in ${groups.length} note${groups.length === 1 ? "" : "s"}`, filtered);
  children = groups.map((g) => renderTodoGroup(g.note, g.todos));
  showInStream(children.length ? children : [el("p", "empty", "No open todos match.")]);
}

function showError(msg: string) {
  statusEl.textContent = msg;
  statusEl.classList.add("error");
}

// ---------- wiring ----------

$("open-folder").addEventListener("click", () => void chooseFolder());
$("new-note").addEventListener("click", () => void openComposer());
document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === "n") {
    e.preventDefault();
    void openComposer();
  }
});
$("reload").addEventListener("click", async () => {
  if (!choosingFolder && root && (await flushAll())) await load(root);
});
viewButtons.notes.addEventListener("click", () => void setView("notes"));
viewButtons.todos.addEventListener("click", () => void setView("todos"));
searchEl.addEventListener("input", refilter);
sortEl.addEventListener("change", refilter);

// Pick up changes made in other editors when the window regains focus. Cards with
// unsaved edits keep them; an inline todo edit in progress is left alone.
window.addEventListener("focus", () => {
  const editingTodo = view === "todos" && streamEl.contains(document.activeElement);
  if (root && !choosingFolder && !editingTodo) void load(root);
});

// Links in the todos view open in the system browser instead of navigating the app away.
streamEl.addEventListener("click", (e) => {
  const link = (e.target as HTMLElement).closest<HTMLAnchorElement>("a[href]");
  if (!link) return;
  e.preventDefault();
  const href = link.getAttribute("href")!;
  if (/^(https?|mailto):/i.test(href)) void openUrl(href);
});

// Save pending edits before the window closes; keep it open if a save fails.
void getCurrentWindow().onCloseRequested(async (e) => {
  if (!(await flushAll())) e.preventDefault();
});

(async () => {
  // Migrate folders remembered by earlier versions in webview storage.
  const dir = (await invoke<string | null>("initial_dir")) ?? localStorage.getItem(DIR_KEY);
  if (dir) {
    await load(dir);
    if (root === dir) localStorage.removeItem(DIR_KEY);
  } else render();
})();
