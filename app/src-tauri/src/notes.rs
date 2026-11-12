//! Reading, parsing and writing markdown notes with YAML front matter.

use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::Path;
use std::time::SystemTime;

use chrono::{DateTime, Local, SecondsFormat};
use serde::Serialize;
use serde_yaml_ng::Value;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    /// Absolute, canonical path; used as the note's identity.
    pub path: String,
    /// Path relative to the opened folder, for display.
    pub rel_path: String,
    pub title: String,
    pub tags: Vec<String>,
    pub created: Option<String>,
    pub modified: Option<String>,
    /// Filesystem mtime; sort fallback when front matter lacks dates.
    pub file_modified: Option<String>,
    /// Markdown after the front matter block.
    pub body: String,
    /// Full file contents; what the editor operates on.
    pub raw: String,
    /// Front matter problem, if any. The note still renders.
    pub error: Option<String>,
}

/// Byte offsets of a front matter block inside a file.
#[derive(Debug, PartialEq)]
struct Span {
    /// Start of the first YAML line (just after the opening `---` line).
    start: usize,
    /// Start of the closing `---` line.
    end: usize,
    /// Start of the body (just after the closing line).
    body: usize,
}

fn bom_len(raw: &str) -> usize {
    if raw.starts_with('\u{feff}') { '\u{feff}'.len_utf8() } else { 0 }
}

fn front_matter_span(raw: &str) -> Option<Span> {
    let open = bom_len(raw);
    let first_end = open + raw[open..].find('\n')?;
    if raw[open..first_end].trim_end_matches('\r') != "---" {
        return None;
    }
    let start = first_end + 1;
    let mut pos = start;
    loop {
        let line_end = raw[pos..].find('\n').map(|i| pos + i);
        let line = raw[pos..line_end.unwrap_or(raw.len())].trim_end_matches('\r');
        if line == "---" || line == "..." {
            let body = line_end.map_or(raw.len(), |e| e + 1);
            return Some(Span { start, end: pos, body });
        }
        pos = line_end? + 1;
    }
}

fn line_ending(raw: &str) -> &'static str {
    match raw.find('\n') {
        Some(i) if i > 0 && raw.as_bytes()[i - 1] == b'\r' => "\r\n",
        _ => "\n",
    }
}

fn scalar(value: &Value) -> Option<String> {
    match value {
        Value::String(s) => Some(s.trim().to_owned()).filter(|s| !s.is_empty()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

fn normalize_tag(tag: &str) -> Option<String> {
    let tag = tag.trim().trim_start_matches('#').trim();
    (!tag.is_empty()).then(|| tag.to_owned())
}

/// Accepts `tags: [a, b]`, a block list, or a single `"a, b"` / `"a b"` string.
fn parse_tags(value: Option<&Value>) -> Vec<String> {
    let mut tags: Vec<String> = match value {
        Some(Value::Sequence(items)) => items.iter().filter_map(scalar).filter_map(|t| normalize_tag(&t)).collect(),
        Some(v) => scalar(v)
            .map(|s| s.split([',', ' ']).filter_map(normalize_tag).collect())
            .unwrap_or_default(),
        None => Vec::new(),
    };
    let mut seen = std::collections::HashSet::new();
    tags.retain(|t| seen.insert(t.clone()));
    tags
}

/// Parses front matter YAML. `Ok(None)` when the block is empty.
fn parse_yaml(front: &str) -> Result<Option<Value>, String> {
    match serde_yaml_ng::from_str::<Value>(front) {
        Ok(Value::Null) => Ok(None),
        Ok(v @ Value::Mapping(_)) => Ok(Some(v)),
        Ok(_) => Err("front matter is not a key/value mapping".into()),
        Err(e) => Err(format!("invalid front matter: {e}")),
    }
}

fn first_heading(body: &str) -> Option<String> {
    body.lines()
        .find_map(|l| l.strip_prefix("# "))
        .map(|h| h.trim().to_owned())
        .filter(|h| !h.is_empty())
}

fn rfc3339(time: SystemTime) -> String {
    DateTime::<Local>::from(time).to_rfc3339_opts(SecondsFormat::Secs, false)
}

pub fn parse_note(raw: String, path: &Path, root: &Path, file_modified: Option<SystemTime>) -> Note {
    let span = front_matter_span(&raw);
    let (meta, error) = match &span {
        Some(s) => match parse_yaml(&raw[s.start..s.end]) {
            Ok(meta) => (meta, None),
            Err(e) => (None, Some(e)),
        },
        None => (None, None),
    };
    let body = match &span {
        Some(s) => raw[s.body..].to_owned(),
        None => raw[bom_len(&raw)..].to_owned(),
    };
    let field = |key: &str| meta.as_ref().and_then(|m| m.get(key));

    let title = field("title")
        .and_then(scalar)
        .or_else(|| first_heading(&body))
        .unwrap_or_else(|| path.file_stem().unwrap_or_default().to_string_lossy().into_owned());

    Note {
        path: path.display().to_string(),
        rel_path: path.strip_prefix(root).unwrap_or(path).display().to_string(),
        title,
        tags: parse_tags(field("tags")),
        created: field("created").and_then(scalar),
        modified: field("modified").and_then(scalar),
        file_modified: file_modified.map(rfc3339),
        body,
        raw,
        error,
    }
}

/// Sets the top-level `modified:` key to `now`, touching nothing else in the file.
/// Adds the key (or a whole front matter block) when missing.
fn bump_modified(raw: &str, now: &str) -> String {
    let eol = line_ending(raw);
    let new_line = format!("modified: {now}");
    let Some(span) = front_matter_span(raw) else {
        let bom = bom_len(raw);
        return format!("{}---{eol}{new_line}{eol}---{eol}{}", &raw[..bom], &raw[bom..]);
    };

    let mut out = String::with_capacity(raw.len() + new_line.len() + eol.len());
    out.push_str(&raw[..span.start]);
    let mut replaced = false;
    let mut skipping_continuation = false;
    for line in raw[span.start..span.end].split_inclusive('\n') {
        if skipping_continuation && line.starts_with([' ', '\t']) {
            continue; // value of the old key spilled onto indented lines
        }
        skipping_continuation = false;
        if !replaced && line.starts_with("modified:") {
            out.push_str(&new_line);
            out.push_str(eol);
            replaced = true;
            skipping_continuation = true;
        } else {
            out.push_str(line);
        }
    }
    if !replaced {
        out.push_str(&new_line);
        out.push_str(eol);
    }
    out.push_str(&raw[span.end..]);
    out
}

pub fn is_note_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("md") || e.eq_ignore_ascii_case("markdown"))
}

fn hidden(path: &Path) -> bool {
    path.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with('.'))
}

fn walk(dir: &Path, root: &Path, out: &mut Vec<Note>) -> io::Result<()> {
    for entry in fs::read_dir(dir)? {
        let path = entry?.path();
        if hidden(&path) {
            continue;
        }
        if path.is_dir() {
            walk(&path, root, out)?;
        } else if is_note_file(&path) {
            match fs::read_to_string(&path) {
                Ok(raw) => {
                    let mtime = fs::metadata(&path).and_then(|m| m.modified()).ok();
                    out.push(parse_note(raw, &path, root, mtime));
                }
                // Non-UTF-8 or unreadable: skip rather than risk a lossy round trip.
                Err(e) => eprintln!("skipping {}: {e}", path.display()),
            }
        }
    }
    Ok(())
}

pub fn scan(root: &Path) -> Result<Vec<Note>, String> {
    let mut notes = Vec::new();
    walk(root, root, &mut notes).map_err(|e| format!("scanning {}: {e}", root.display()))?;
    Ok(notes)
}

/// Writes `raw` to `path` with a refreshed `modified` date.
/// Fails if the file no longer matches `expected` (it changed on disk since the edit began;
/// `None` skips this check), or if `raw` has broken front matter (which would silently drop tags/dates).
pub fn save(path: &Path, root: &Path, raw: &str, expected: Option<&str>) -> Result<Note, String> {
    if let Some(expected) = expected {
        let current = fs::read_to_string(path).map_err(|e| format!("reading {}: {e}", path.display()))?;
        if current != expected {
            return Err("the file changed on disk since you started editing".into());
        }
    }
    if let Some(span) = front_matter_span(raw) {
        parse_yaml(&raw[span.start..span.end])?;
    }
    let now = Local::now().to_rfc3339_opts(SecondsFormat::Secs, false);
    let updated = bump_modified(raw, &now);
    fs::write(path, &updated).map_err(|e| format!("writing {}: {e}", path.display()))?;
    let mtime = fs::metadata(path).and_then(|m| m.modified()).ok();
    Ok(parse_note(updated, path, root, mtime))
}

/// Filename-safe, lowercase form of a title: `"Ramen: v2!"` → `"ramen-v2"`.
fn slug(title: &str) -> String {
    let mut slug = String::new();
    for c in title.chars().flat_map(char::to_lowercase) {
        if c.is_alphanumeric() {
            slug.push(c);
        } else if !slug.is_empty() && !slug.ends_with('-') {
            slug.push('-');
        }
    }
    let slug: String = slug.chars().take(60).collect();
    let slug = slug.trim_end_matches('-');
    if slug.is_empty() { "untitled".into() } else { slug.to_owned() }
}

/// A string as a YAML scalar, quoted only when needed. `in_flow` also quotes `,[]{}`
/// so the value is safe inside `[a, b]`.
fn yaml_string(s: &str, in_flow: bool) -> String {
    let yaml = serde_yaml_ng::to_string(s).unwrap_or_default();
    let yaml = yaml.trim_end();
    let quoted = yaml.starts_with(['\'', '"']);
    if in_flow && !quoted && yaml.contains([',', '[', ']', '{', '}']) {
        serde_json::to_string(s).unwrap_or_default() // JSON strings are valid double-quoted YAML
    } else {
        yaml.to_owned()
    }
}

/// Creates `YYYY-MM-DD-<slug>.md` in `root` (adding `-2`, `-3`, … rather than ever
/// overwriting) with title, dates and tags in its front matter.
pub fn create(root: &Path, title: &str, tags: &[String]) -> Result<Note, String> {
    let title = title.split_whitespace().collect::<Vec<_>>().join(" ");
    let title = if title.is_empty() { "Untitled".to_owned() } else { title };
    let tags: Vec<String> = tags.iter().filter_map(|t| normalize_tag(t)).map(|t| yaml_string(&t, true)).collect();
    let now = Local::now();
    let stamp = now.to_rfc3339_opts(SecondsFormat::Secs, false);
    let raw = format!(
        "---\ntitle: {}\ncreated: {stamp}\nmodified: {stamp}\ntags: [{}]\n---\n\n",
        yaml_string(&title, false),
        tags.join(", ")
    );

    let stem = format!("{}-{}", now.format("%Y-%m-%d"), slug(&title));
    let mut n = 1;
    loop {
        let name = if n == 1 { format!("{stem}.md") } else { format!("{stem}-{n}.md") };
        let path = root.join(name);
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut file) => {
                file.write_all(raw.as_bytes()).map_err(|e| format!("writing {}: {e}", path.display()))?;
                let mtime = file.metadata().and_then(|m| m.modified()).ok();
                return Ok(parse_note(raw, &path, root, mtime));
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => n += 1,
            Err(e) => return Err(format!("creating {}: {e}", path.display())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: &str = "2026-11-03T13:00:00+01:00";

    #[test]
    fn bump_replaces_existing_key_only() {
        let raw = "---\ntitle: A\nmodified: 2020-01-01\ntags: [x]\n---\nbody modified: no\n";
        assert_eq!(
            bump_modified(raw, NOW),
            format!("---\ntitle: A\nmodified: {NOW}\ntags: [x]\n---\nbody modified: no\n")
        );
    }

    #[test]
    fn bump_drops_indented_continuation_of_old_value() {
        let raw = "---\nmodified:\n  2020-01-01\ntitle: A\n---\n";
        assert_eq!(bump_modified(raw, NOW), format!("---\nmodified: {NOW}\ntitle: A\n---\n"));
    }

    #[test]
    fn bump_appends_missing_key_preserving_crlf() {
        let raw = "---\r\ntitle: A\r\n---\r\nbody\r\n";
        assert_eq!(bump_modified(raw, NOW), format!("---\r\ntitle: A\r\nmodified: {NOW}\r\n---\r\nbody\r\n"));
    }

    #[test]
    fn bump_creates_front_matter_after_bom() {
        let raw = "\u{feff}# Hi\n";
        assert_eq!(bump_modified(raw, NOW), format!("\u{feff}---\nmodified: {NOW}\n---\n# Hi\n"));
    }

    #[test]
    fn unterminated_front_matter_is_body() {
        let note = parse_note("---\ntitle: A\nno close".into(), Path::new("/n/x.md"), Path::new("/n"), None);
        assert_eq!(note.title, "x");
        assert_eq!(note.body, "---\ntitle: A\nno close");
    }

    #[test]
    fn parses_metadata_and_tag_forms() {
        let raw = "---\ntitle: T\ncreated: 2026-01-01T10:00:00+01:00\ntags: \"#a, b a\"\n---\n\nText\n";
        let note = parse_note(raw.into(), Path::new("/n/sub/x.md"), Path::new("/n"), None);
        assert_eq!(note.title, "T");
        assert_eq!(note.created.as_deref(), Some("2026-01-01T10:00:00+01:00"));
        assert_eq!(note.tags, ["a", "b"]);
        assert_eq!(note.rel_path, "sub/x.md");
        assert_eq!(note.body, "\nText\n");
        assert!(note.error.is_none());
    }

    #[test]
    fn broken_yaml_reports_error_and_falls_back_to_heading() {
        let raw = "---\ntags: [a\n---\n# Heading\n";
        let note = parse_note(raw.into(), Path::new("/n/x.md"), Path::new("/n"), None);
        assert!(note.error.is_some());
        assert_eq!(note.title, "Heading");
        assert!(note.tags.is_empty());
    }

    #[test]
    fn create_never_overwrites_and_round_trips_tricky_metadata() {
        let root = std::env::temp_dir().join(format!("notestream-test-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        let tags = ["work".to_owned(), "#a, b".to_owned(), "true".to_owned()];

        let first = create(&root, "Ramen: v2 #1", &tags).unwrap();
        let second = create(&root, "  Ramen:   v2 #1 ", &[]).unwrap();
        let raw_first = fs::read_to_string(&first.path).unwrap();
        fs::remove_dir_all(&root).unwrap();

        let date = Local::now().format("%Y-%m-%d");
        assert_eq!(first.rel_path, format!("{date}-ramen-v2-1.md"));
        assert_eq!(second.rel_path, format!("{date}-ramen-v2-1-2.md"));
        assert_eq!(first.raw, raw_first);
        assert!(first.error.is_none(), "{:?}", first.error);
        assert_eq!(first.title, "Ramen: v2 #1");
        assert_eq!(second.title, "Ramen: v2 #1");
        assert_eq!(first.tags, ["work", "a, b", "true"]);
        assert_eq!(first.created, first.modified);
    }
}
