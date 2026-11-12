---
title: Stream view for notes
created: 2026-11-01T10:30:00+01:00
modified: 2026-11-02T21:47:00+01:00
tags: [ideas, tools, tauri]
---

Instead of a file tree + single editor pane, show **every note in one scroll**, newest first, each as its own card.

Filtering narrows the stream rather than navigating away from it:

- click a tag to filter by it, click more to intersect
- free-text search over titles and bodies
- sort by created or last modified

Editing happens inline on the card and writes straight back to the `.md` file, bumping `modified` in the front matter.
