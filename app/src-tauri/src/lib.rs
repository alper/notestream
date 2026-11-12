mod notes;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use notes::Note;
use tauri::{Manager, State};

/// The explicitly selected folder; writes are confined to it.
#[derive(Default)]
struct Root(Mutex<Option<PathBuf>>);

/// An explicit folder takes precedence; otherwise reopen the last successfully loaded folder.
#[tauri::command]
fn initial_dir(app: tauri::AppHandle) -> Option<String> {
    let canonical_dir = |p| fs::canonicalize(p).ok().filter(|p| p.is_dir());
    std::env::args()
        .nth(1)
        .or_else(|| std::env::var("NOTESTREAM_DIR").ok())
        .and_then(canonical_dir)
        .or_else(|| {
            let path = last_dir_file(&app).ok()?;
            fs::read_to_string(path).ok().and_then(canonical_dir)
        })
        .map(|p| p.display().to_string())
}

fn last_dir_file(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join("last-notes-folder"))
        .map_err(|e| format!("finding app config folder: {e}"))
}

fn remember_dir(app: &tauri::AppHandle, dir: &Path) -> Result<(), String> {
    let path = last_dir_file(app)?;
    if fs::read(&path).ok().as_deref() == Some(dir.as_os_str().as_encoded_bytes()) {
        return Ok(());
    }
    fs::create_dir_all(path.parent().unwrap()).map_err(|e| format!("creating app config folder: {e}"))?;
    fs::write(&path, dir.as_os_str().as_encoded_bytes()).map_err(|e| format!("saving last notes folder: {e}"))
}

/// Reading notes never changes the selected folder, including when a reload finishes late.
#[tauri::command]
async fn list_notes(dir: String) -> Result<Vec<Note>, String> {
    let dir = fs::canonicalize(&dir).map_err(|e| format!("{dir}: {e}"))?;
    if !dir.is_dir() {
        return Err(format!("{} is not a folder", dir.display()));
    }
    notes::scan(&dir)
}

#[tauri::command]
async fn select_folder(dir: String, root: State<'_, Root>, app: tauri::AppHandle) -> Result<(), String> {
    let dir = fs::canonicalize(&dir).map_err(|e| format!("{dir}: {e}"))?;
    if !dir.is_dir() {
        return Err(format!("{} is not a folder", dir.display()));
    }
    remember_dir(&app, &dir)?;
    *root.0.lock().unwrap() = Some(dir);
    Ok(())
}

/// `expected` is the file content the edit is based on; `None` overwrites unconditionally.
#[tauri::command]
async fn save_note(path: String, raw: String, expected: Option<String>, root: State<'_, Root>) -> Result<Note, String> {
    let root = root.0.lock().unwrap().clone().ok_or("no folder is open")?;
    let path = fs::canonicalize(&path).map_err(|e| format!("{path}: {e}"))?;
    if !path.starts_with(&root) || !notes::is_note_file(&path) {
        return Err(format!("refusing to write {}: not a note in the open folder", path.display()));
    }
    notes::save(&path, &root, &raw, expected.as_deref())
}

/// Creates a new note in the open folder; `tags` are typically the active tag filter.
#[tauri::command]
async fn create_note(title: String, tags: Vec<String>, root: State<'_, Root>) -> Result<Note, String> {
    let root = root.0.lock().unwrap().clone().ok_or("no folder is open")?;
    notes::create(&root, &title, &tags)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(Root::default())
        .invoke_handler(tauri::generate_handler![initial_dir, list_notes, select_folder, save_note, create_note])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
