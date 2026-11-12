---
title: Tauri IPC, the short version
created: 2026-09-05T10:02:00+02:00
modified: 2026-09-05T10:31:00+02:00
tags: [rust, tauri, programming]
---

Commands are plain Rust functions annotated with `#[tauri::command]` and registered via `invoke_handler`.

```rust
#[tauri::command]
fn greet(name: &str) -> String {
    format!("Hello, {name}!")
}
```

From the frontend:

```ts
import { invoke } from "@tauri-apps/api/core";
const msg = await invoke<string>("greet", { name: "Ada" });
```

Things to remember:

- Argument names are converted from `snake_case` (Rust) to `camelCase` (JS).
- Returning `Result<T, String>` rejects the promise with the error string.
- Long-running work should be `async` so it doesn't block the main thread.
