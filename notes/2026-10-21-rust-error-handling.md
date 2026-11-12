---
title: Error handling in small Rust apps
created: 2026-10-21T09:10:00+02:00
modified: 2026-10-24T13:55:00+02:00
tags: [rust, programming]
---

For binaries and Tauri backends I've settled on:

- `anyhow` internally when I only need context and `?`.
- Convert to `String` at the command boundary, because that's what the frontend sees anyway.

```rust
fn load(path: &Path) -> anyhow::Result<Note> {
    let raw = fs::read_to_string(path)
        .with_context(|| format!("reading {}", path.display()))?;
    parse(&raw)
}
```

Libraries are different: a proper `enum Error` with `thiserror`, so callers can match on it.
