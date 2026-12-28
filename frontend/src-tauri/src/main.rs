// Without this, Windows opens a terminal together with the app. Debug builds keep it for messages.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod graphics;
mod media_protocol;
mod package;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use serde_json::{json, Map, Value};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex, OnceLock,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{
    path::BaseDirectory, webview::PageLoadEvent, window::Color, AppHandle, Emitter, LogicalSize, Manager, Monitor,
    RunEvent, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use tauri_plugin_dialog::DialogExt;

struct AppState {
    settings_path: PathBuf,
    render_process: Mutex<Option<Arc<Mutex<Child>>>>,
    render_cancel_requested: Arc<AtomicBool>,
    smooth_process: Mutex<Option<Child>>,
    splash_since: OnceLock<Instant>,
    /// Processor threads and megabytes of memory for the renderer; 0 is no limit.
    renderer_limits: Mutex<(u32, u32)>,
}

/// Long enough for the animation of the splash screen to play once.
const SPLASH_TIME: Duration = Duration::from_millis(1500);
/// A page that has not reported by then is shown as it is.
const START_LIMIT: Duration = Duration::from_secs(10);

fn read_settings(path: &Path) -> Value {
    fs::read_to_string(path)
        .ok()
        .and_then(|contents| serde_json::from_str(&contents).ok())
        .unwrap_or_else(|| json!({ "onboardingCompleted": false }))
}

fn write_settings(path: &Path, settings: &Value) -> Result<(), String> {
    let parent = path.parent().ok_or("Settings path has no parent directory")?;
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let contents = serde_json::to_string_pretty(settings).map_err(|error| error.to_string())?;
    fs::write(path, contents).map_err(|error| error.to_string())
}

fn normalize_path(value: &str) -> PathBuf {
    if let Ok(url) = url::Url::parse(value) {
        if url.scheme() == "file" {
            if let Ok(path) = url.to_file_path() {
                return path;
            }
        }
    }
    PathBuf::from(value)
}

fn path_string(path: PathBuf) -> Result<String, String> {
    path.into_os_string()
        .into_string()
        .map_err(|_| "Path could not be represented as UTF-8".to_string())
}

fn unique_sibling_path(path: &Path, marker: &str) -> PathBuf {
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let mut name = std::ffi::OsString::from(".");
    name.push(path.file_name().unwrap_or_else(|| std::ffi::OsStr::new("render")));
    name.push(format!(".vdot-{marker}-{}-{nonce}", std::process::id()));
    name.push(".");
    name.push(path.extension().unwrap_or_else(|| std::ffi::OsStr::new("mp4")));
    parent.join(name)
}

fn commit_render_output(temporary: &Path, target: &Path) -> Result<(), String> {
    if !target.exists() {
        return fs::rename(temporary, target)
            .map_err(|error| format!("Could not finalize the render output: {error}"));
    }

    let backup = unique_sibling_path(target, "backup");
    fs::rename(target, &backup)
        .map_err(|error| format!("Could not preserve the existing output file: {error}"))?;
    if let Err(error) = fs::rename(temporary, target) {
        if let Err(restore_error) = fs::rename(&backup, target) {
            return Err(format!(
                "Could not finalize the new render ({error}); the previous file remains at {} because restoring it also failed: {restore_error}",
                backup.display()
            ));
        }
        return Err(format!("Could not finalize the render output: {error}"));
    }

    let _ = fs::remove_file(backup);
    Ok(())
}

fn sanitize_filename(name: &str) -> String {
    name.chars()
        .map(|character| {
            if matches!(character, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
                '_'
            } else {
                character
            }
        })
        .collect()
}

fn settings_value(state: &AppState) -> Value {
    read_settings(&state.settings_path)
}

fn update_settings(state: &AppState, updates: Map<String, Value>) -> Result<Value, String> {
    let mut settings = settings_value(state);
    if !settings.is_object() {
        settings = json!({});
    }
    let target = settings.as_object_mut().ok_or("Settings are not an object")?;
    for (key, value) in updates {
        target.insert(key, value);
    }
    write_settings(&state.settings_path, &settings)?;
    Ok(settings)
}

#[tauri::command]
fn get_documents_path(app: AppHandle) -> Result<String, String> {
    path_string(app.path().document_dir().map_err(|error| error.to_string())?)
}

#[tauri::command]
fn get_app_data_path(app: AppHandle) -> Result<String, String> {
    path_string(app.path().app_data_dir().map_err(|error| error.to_string())?)
}

#[tauri::command]
fn get_temp_path() -> Result<String, String> {
    path_string(std::env::temp_dir().join("vDot-Temp"))
}

#[tauri::command]
fn create_folder(folder_path: String) -> Result<Value, String> {
    fs::create_dir_all(normalize_path(&folder_path)).map_err(|error| error.to_string())?;
    Ok(json!({ "success": true }))
}

#[tauri::command]
fn list_files(dir_path: String) -> Vec<String> {
    fs::read_dir(normalize_path(&dir_path))
        .map(|entries| {
            entries
                .filter_map(Result::ok)
                .filter_map(|entry| entry.file_name().into_string().ok())
                .collect()
        })
        .unwrap_or_default()
}

#[tauri::command]
fn read_file(file_path: String) -> Result<String, String> {
    fs::read_to_string(normalize_path(&file_path)).map_err(|error| error.to_string())
}

#[tauri::command]
fn write_file(file_path: String, content: String) -> Result<Value, String> {
    let path = normalize_path(&file_path);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    fs::write(path, content).map_err(|error| error.to_string())?;
    Ok(json!({ "success": true }))
}

#[tauri::command]
fn delete_file(file_path: String) -> Result<Value, String> {
    let path = normalize_path(&file_path);
    if path.exists() {
        fs::remove_file(path).map_err(|error| error.to_string())?;
    }
    Ok(json!({ "success": true }))
}

#[tauri::command]
fn delete_folder(folder_path: String) -> Result<Value, String> {
    let path = normalize_path(&folder_path);
    if path.exists() {
        fs::remove_dir_all(path).map_err(|error| error.to_string())?;
    }
    Ok(json!({ "success": true }))
}

#[tauri::command]
fn file_exists(file_path: String) -> bool {
    normalize_path(&file_path).exists()
}

/// Projects use media files where they are. The preview streams them, which needs permission for
/// every single file. Tells for each path whether the file exists.
#[tauri::command]
async fn link_media_files(app: AppHandle, paths: Vec<String>) -> Result<Vec<bool>, String> {
    // Looking up a network drive that is offline can take a while.
    tauri::async_runtime::spawn_blocking(move || {
        paths
            .iter()
            .map(|path| {
                let path = normalize_path(path);
                Ok(path.is_file() && {
                    app.asset_protocol_scope()
                        .allow_file(&path)
                        .map_err(|error| error.to_string())?;
                    true
                })
            })
            .collect()
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
fn open_path(target_path: String) -> Result<(), String> {
    let path = normalize_path(&target_path);
    #[cfg(target_os = "windows")]
    let mut command = {
        let mut command = Command::new("explorer.exe");
        command.arg(path);
        command
    };
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = Command::new("open");
        command.arg(path);
        command
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut command = {
        let mut command = Command::new("xdg-open");
        command.arg(path);
        command
    };
    command.spawn().map(|_| ()).map_err(|error| error.to_string())
}

/// Opens the donation page in the browser. The address is fixed, so a page cannot open anything else.
#[tauri::command]
fn open_support_page() -> Result<(), String> {
    Command::new("rundll32.exe")
        .args(["url.dll,FileProtocolHandler", "https://ko-fi.com/nathallia"])
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn show_open_dialog(app: AppHandle, options: Option<Value>) -> Vec<String> {
    let options = options.unwrap_or_else(|| json!({}));
    let properties = options
        .get("properties")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let title = options.get("title").and_then(Value::as_str);
    let mut builder = app.dialog().file();
    if let Some(title) = title {
        builder = builder.set_title(title);
    }
    if let Some(filters) = options.get("filters").and_then(Value::as_array) {
        for filter in filters {
            let Some(name) = filter.get("name").and_then(Value::as_str) else {
                continue;
            };
            let extensions: Vec<&str> = filter
                .get("extensions")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .filter(|extension| *extension != "*")
                .collect();
            if !extensions.is_empty() {
                builder = builder.add_filter(name, &extensions);
            }
        }
    }
    if properties.iter().any(|property| property == "openDirectory") {
        return builder
            .blocking_pick_folder()
            .and_then(|path| path.into_path().ok())
            .and_then(|path| path_string(path).ok())
            .into_iter()
            .collect();
    }
    if properties.iter().any(|property| property == "multiSelections") {
        return builder
            .blocking_pick_files()
            .unwrap_or_default()
            .into_iter()
            .filter_map(|path| path.into_path().ok().and_then(|path| path_string(path).ok()))
            .collect();
    }
    builder
        .blocking_pick_file()
        .and_then(|path| path.into_path().ok())
        .and_then(|path| path_string(path).ok())
        .into_iter()
        .collect()
}

#[tauri::command]
fn get_file_metadata(file_path: String) -> Result<Value, String> {
    let path = normalize_path(&file_path);
    let metadata = fs::metadata(&path).map_err(|error| error.to_string())?;
    let name = path
        .file_name()
        .and_then(|part| part.to_str())
        .ok_or("File name could not be represented as UTF-8")?;
    Ok(json!({ "name": name, "size": metadata.len() }))
}

#[tauri::command]
fn show_save_dialog(app: AppHandle, options: Option<Value>) -> Value {
    let options = options.unwrap_or_else(|| json!({}));
    let mut builder = app.dialog().file();
    if let Some(title) = options.get("title").and_then(Value::as_str) {
        builder = builder.set_title(title);
    }
    if let Some(default_path) = options.get("defaultPath").and_then(Value::as_str) {
        builder = builder.set_file_name(default_path);
    }
    if let Some(filters) = options.get("filters").and_then(Value::as_array) {
        for filter in filters {
            let Some(name) = filter.get("name").and_then(Value::as_str) else {
                continue;
            };
            let extensions: Vec<&str> = filter
                .get("extensions")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .filter(|extension| *extension != "*")
                .collect();
            if !extensions.is_empty() {
                builder = builder.add_filter(name, &extensions);
            }
        }
    }
    match builder.blocking_save_file() {
        Some(path) => match path.into_path().ok().and_then(|path| path_string(path).ok()) {
            Some(file_path) => json!({ "canceled": false, "filePath": file_path }),
            None => json!({ "canceled": true }),
        },
        None => json!({ "canceled": true }),
    }
}

#[tauri::command]
fn read_as_data_url(file_path: String) -> Result<String, String> {
    let path = normalize_path(&file_path);
    let bytes = fs::read(&path).map_err(|error| error.to_string())?;
    let mime = match path.extension().and_then(|extension| extension.to_str()).unwrap_or("").to_lowercase().as_str() {
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "m4a" => "audio/mp4",
        _ => "application/octet-stream",
    };
    Ok(format!("data:{mime};base64,{}", BASE64.encode(bytes)))
}

#[tauri::command]
fn get_appearance(state: tauri::State<'_, AppState>) -> Value {
    let settings = settings_value(&state);
    json!({
        "theme": settings.get("theme").and_then(Value::as_str).unwrap_or("dark"),
        "layout": settings.get("layout").and_then(Value::as_str).unwrap_or("rounded")
    })
}

#[tauri::command]
fn set_appearance(state: tauri::State<'_, AppState>, settings: Value) -> Result<Value, String> {
    let mut updates = Map::new();
    for key in ["theme", "layout"] {
        if let Some(value) = settings.get(key) {
            updates.insert(key.to_string(), value.clone());
        }
    }
    let saved = update_settings(&state, updates)?;
    Ok(json!({
        "theme": saved.get("theme").and_then(Value::as_str).unwrap_or("dark"),
        "layout": saved.get("layout").and_then(Value::as_str).unwrap_or("rounded")
    }))
}

#[tauri::command]
fn finish_onboarding(state: tauri::State<'_, AppState>) -> Result<(), String> {
    let mut updates = Map::new();
    updates.insert("onboardingCompleted".to_string(), json!(true));
    update_settings(&state, updates)?;
    Ok(())
}

#[tauri::command]
fn get_gpu_preference(state: tauri::State<'_, AppState>) -> Value {
    settings_value(&state)
        .get("gpuPreference")
        .cloned()
        .unwrap_or_else(|| json!({ "gpuId": "auto" }))
}

/// The web view and the renderer read these; the first two count from the next start of the app.
#[tauri::command]
fn set_gpu_preference(
    state: tauri::State<'_, AppState>,
    preference: Value,
    hardware_acceleration: bool,
    use_gpu: bool,
) -> Result<Value, String> {
    let mut updates = Map::new();
    updates.insert("gpuPreference".to_string(), preference.clone());
    updates.insert("hardwareAcceleration".to_string(), json!(hardware_acceleration));
    updates.insert("useGPU".to_string(), json!(use_gpu));
    update_settings(&state, updates)?;
    Ok(preference)
}

/// CREATE_NO_WINDOW: console programs run without a terminal.
#[cfg(target_os = "windows")]
const NO_WINDOW: u32 = 0x08000000;

#[tauri::command]
fn open_windows_graphics_settings() -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        Command::new("cmd")
            .args(["/C", "start", "", "ms-settings:display-advancedgraphics"])
            .creation_flags(NO_WINDOW)
            .spawn()
            .map(|_| ())
            .map_err(|error| error.to_string())
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("Windows graphics settings are only available on Windows".to_string())
    }
}

#[tauri::command]
fn open_windows_sound_settings() -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        Command::new("cmd")
            .args(["/C", "start", "", "ms-settings:sound"])
            .creation_flags(NO_WINDOW)
            .spawn()
            .map(|_| ())
            .map_err(|error| error.to_string())
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("Windows sound settings are only available on Windows".to_string())
    }
}

/// Seconds until the last clip of a project ends.
fn timeline_length(project: &Value) -> f64 {
    project
        .get("clips")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|clip| clip.get("endTime").and_then(Value::as_f64))
        .fold(0.0, f64::max)
}

/// The standard projects folder and the one chosen in the settings.
fn project_folders(app: &AppHandle, custom: Option<String>) -> Vec<PathBuf> {
    let custom = custom.filter(|path| !path.trim().is_empty()).map(|path| normalize_path(&path));
    let standard = app.path().document_dir().ok().map(|documents| documents.join("vDot").join("Projects"));
    let mut folders: Vec<PathBuf> = Vec::new();
    for folder in custom.into_iter().chain(standard) {
        let real_path = fs::canonicalize(&folder).ok();
        if real_path.is_some() && !folders.iter().any(|other| fs::canonicalize(other).ok() == real_path) {
            folders.push(folder);
        }
    }
    folders
}

/// Every project in these folders, with the folder of its own.
fn read_projects(folders: Vec<PathBuf>) -> Vec<(PathBuf, Value)> {
    folders
        .into_iter()
        .filter_map(|folder| fs::read_dir(folder).ok())
        .flat_map(|entries| entries.flatten())
        .filter_map(|entry| {
            let contents = fs::read_to_string(entry.path().join("project.vdot")).ok()?;
            Some((entry.path(), serde_json::from_str(&contents).ok()?))
        })
        .collect()
}

#[tauri::command]
fn get_recent_projects(app: AppHandle, custom_folder: Option<String>) -> Vec<Value> {
    let mut projects = Vec::new();
    for (folder, data) in read_projects(project_folders(&app, custom_folder)) {
        projects.push(json!({
            "id": data.get("id"),
            "name": data.get("name"),
            "lastModified": data.get("updatedAt"),
            "createdAt": data.get("createdAt"),
            // Older versions copied the media into the project.
            "hasMediaCopies": fs::read_dir(folder.join("media"))
                .is_ok_and(|mut files| files.next().is_some()),
            "clipCount": data.get("clips").and_then(Value::as_array).map(Vec::len).unwrap_or(0),
            "duration": timeline_length(&data)
        }));
    }
    projects.sort_by(|left, right| {
        right
            .get("lastModified")
            .and_then(Value::as_str)
            .unwrap_or("")
            .cmp(left.get("lastModified").and_then(Value::as_str).unwrap_or(""))
    });
    projects
}

/// Whether a project uses files inside `folder`.
fn uses_media_in(project: &Value, folder: &Path) -> bool {
    // The same place can also be written differently, or lie behind a link.
    let real_folder = fs::canonicalize(folder);
    ["clips", "mediaFiles"]
        .iter()
        .filter_map(|list| project.get(*list).and_then(Value::as_array))
        .flatten()
        .filter_map(|item| {
            ["_filePath", "filePath", "path"].iter().find_map(|key| item.get(*key).and_then(Value::as_str))
        })
        .map(normalize_path)
        .any(|path| {
            path.starts_with(folder)
                || matches!((fs::canonicalize(&path), &real_folder), (Ok(path), Ok(folder)) if path.starts_with(folder))
        })
}

/// Deletes the project and the media copies that older versions made, but no other files.
#[tauri::command]
fn delete_project(app: AppHandle, project_id: String, custom_folder: Option<String>) -> bool {
    let mut target = None;
    let mut others = Vec::new();
    for (folder, data) in read_projects(project_folders(&app, custom_folder)) {
        if target.is_none() && data.get("id").and_then(Value::as_str) == Some(project_id.as_str()) {
            target = Some(folder);
        } else {
            others.push(data);
        }
    }
    let Some(folder) = target else {
        return false;
    };
    if fs::remove_file(folder.join("project.vdot")).is_err() {
        return false;
    }
    let media = folder.join("media");
    if media.is_dir() && !others.iter().any(|project| uses_media_in(project, &media)) {
        let _ = fs::remove_dir_all(&media);
    }
    // Stays if the user keeps other files in it.
    let _ = fs::remove_dir(&folder);
    true
}

#[tauri::command]
fn project_open_file(app: AppHandle) -> Option<String> {
    app.dialog()
        .file()
        .add_filter("vDot Project", &["vdot", "json"])
        .blocking_pick_file()
        .and_then(|path| path.into_path().ok())
        .and_then(|path| path_string(path).ok())
}

#[tauri::command]
fn save_project(app: AppHandle, project_data: Value) -> Result<(), String> {
    let documents = app.path().document_dir().map_err(|error| error.to_string())?;
    let name = project_data.get("name").and_then(Value::as_str).unwrap_or("Untitled");
    let folder = documents
        .join("vDot")
        .join("Projects")
        .join(sanitize_filename(name));
    fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
    let contents = serde_json::to_vec_pretty(&project_data).map_err(|error| error.to_string())?;
    fs::write(folder.join("project.vdot"), contents).map_err(|error| error.to_string())
}

/// Title and size of the window for one of the app's pages, smaller where the screen is.
fn window_layout(mode: &str, monitor: Option<Monitor>) -> Option<(&'static str, LogicalSize<f64>)> {
    let (title, mut size): (_, LogicalSize<f64>) = match mode {
        "onboarding" => ("Welcome to vDot", LogicalSize::new(1200.0, 800.0)),
        "projects" => ("vDot - Project Manager", LogicalSize::new(1400.0, 900.0)),
        "editor" => ("vDot", LogicalSize::new(1600.0, 1000.0)),
        _ => return None,
    };
    if let Some(monitor) = monitor {
        let available = monitor.work_area().size.to_logical::<f64>(monitor.scale_factor());
        size.width = size.width.min(available.width - 40.0);
        size.height = size.height.min(available.height - 40.0);
    }
    Some((title, size))
}

/// Shows the main window in place of the splash screen.
fn show_main_window(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    if window.is_visible().unwrap_or(false) {
        return;
    }
    if let Some(since) = app.state::<AppState>().splash_since.get() {
        thread::sleep(SPLASH_TIME.saturating_sub(since.elapsed()));
    }
    let _ = window.show();
    let _ = window.set_focus();
    if let Some(splash) = app.get_webview_window("splash") {
        let _ = splash.close();
    }
}

/// Called by the first page when it has loaded. Returns when its window is visible.
#[tauri::command]
async fn window_ready(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || show_main_window(&app))
        .await
        .map_err(|error| error.to_string())
}

/// The pages are the app, not a website: no browser menu, inspector, reload, search or print. The
/// app's own menus and shortcuts still get these events.
const NO_BROWSER_FEATURES: &str = r#"
    window.addEventListener("contextmenu", (event) => event.preventDefault(), true);
    window.addEventListener("keydown", (event) => {
        const key = event.key.toLowerCase();
        const isBrowserKey =
            ["f3", "f5", "f7", "f12"].includes(key) ||
            (event.ctrlKey && (event.shiftKey ? "cijr" : "fgjpru").includes(key));
        if (isBrowserKey) event.preventDefault();
    }, true);
"#;

/// Opens the splash screen, and behind it the main window, which stays hidden until its page is ready.
fn open_windows(app: &tauri::App, show_onboarding: bool, background: Color, browser_args: String) -> tauri::Result<()> {
    let (loaded, splash_loaded) = mpsc::channel();
    WebviewWindowBuilder::new(app, "splash", WebviewUrl::App("splash.html".into()))
        .title("vDot")
        .inner_size(460.0, 300.0)
        .resizable(false)
        .skip_taskbar(true)
        .background_color(background)
        .additional_browser_args(&browser_args)
        .devtools(false)
        .initialization_script(NO_BROWSER_FEATURES)
        .decorations(false)
        .center()
        .on_page_load(move |_, payload| {
            if payload.event() == PageLoadEvent::Finished {
                let _ = loaded.send(());
            }
        })
        .build()?;

    let app = app.handle().clone();
    // Not in the setup, which would keep the splash screen from being drawn.
    thread::spawn(move || {
        let _ = splash_loaded.recv_timeout(Duration::from_secs(3));
        let _ = app.state::<AppState>().splash_since.set(Instant::now());
        let (mode, page) = if show_onboarding {
            ("onboarding", "vdot-onboarding.html")
        } else {
            ("projects", "vdot-proj-manager.html")
        };
        let (title, size) = window_layout(mode, app.primary_monitor().ok().flatten()).expect("a known page");
        let window = WebviewWindowBuilder::new(&app, "main", WebviewUrl::App(page.into()))
            .title(title)
            .inner_size(size.width, size.height)
            .visible(false)
            .background_color(background)
            .additional_browser_args(&browser_args)
            .devtools(false)
            .initialization_script(NO_BROWSER_FEATURES)
            .decorations(false)
            .center()
            .build();
        if let Err(error) = window {
            eprintln!("Could not open the main window: {error}");
            app.exit(1);
            return;
        }
        thread::sleep(START_LIMIT);
        show_main_window(&app);
    });
    Ok(())
}

#[tauri::command]
fn window_set_mode(window: WebviewWindow, mode: String) -> Result<(), String> {
    let monitor = window.current_monitor().map_err(|error| error.to_string())?;
    let (title, size) = window_layout(&mode, monitor).ok_or("Unsupported window mode")?;
    window.set_title(title).map_err(|error| error.to_string())?;
    window.set_size(size).map_err(|error| error.to_string())?;
    window.center().map_err(|error| error.to_string())
}

#[tauri::command]
fn window_minimize(window: WebviewWindow) -> Result<(), String> {
    window.minimize().map_err(|error| error.to_string())
}

#[tauri::command]
fn window_toggle_maximize(window: WebviewWindow) -> Result<(), String> {
    if window.is_maximized().map_err(|error| error.to_string())? {
        window.unmaximize().map_err(|error| error.to_string())
    } else {
        window.maximize().map_err(|error| error.to_string())
    }
}

#[tauri::command]
fn window_close(window: WebviewWindow) -> Result<(), String> {
    window.close().map_err(|error| error.to_string())
}

fn renderer_runtime_paths(app: &AppHandle) -> Result<(PathBuf, PathBuf), String> {
    let packaged_renderer = app
        .path()
        .resolve("renderer/vdot-renderer.exe", BaseDirectory::Resource)
        .ok();
    let packaged_runtime = app
        .path()
        .resolve("gstreamer", BaseDirectory::Resource)
        .ok();
    if let (Some(renderer), Some(runtime)) = (packaged_renderer, packaged_runtime) {
        if renderer.is_file() && runtime.join("plugins").is_dir() {
            return Ok((renderer, runtime));
        }
    }

    // `tauri dev` uses the renderer from the source folder.
    #[cfg(debug_assertions)]
    {
        let source_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let renderer = [
            source_root.join("render-engine/target/release/vdot-renderer.exe"),
            source_root.join("render-engine/target/debug/vdot-renderer.exe"),
        ]
        .into_iter()
        .find(|path| path.is_file())
        .ok_or_else(|| "The Rust renderer was not built. Run `npm run renderer:prepare` from the frontend folder.".to_string())?;
        let runtime = source_root.join("runtime/gstreamer");
        if !runtime.join("plugins").is_dir() || !runtime.join("bin").is_dir() {
            return Err("The GStreamer runtime is not staged. Run `npm run renderer:prepare` from the frontend folder.".to_string());
        }
        return Ok((renderer, runtime));
    }
    #[cfg(not(debug_assertions))]
    Err("Parts of vDot are missing. Install it again.".to_string())
}

/// The editor reports these from its settings, when it opens and when they change.
#[tauri::command]
fn set_renderer_limits(state: State<'_, AppState>, max_threads: u32, max_memory_mb: u32) {
    if let Ok(mut limits) = state.renderer_limits.lock() {
        *limits = (max_threads, max_memory_mb);
    }
}

fn configure_renderer_command(
    app: &AppHandle,
    command: &mut Command,
    runtime: &Path,
    cache_dir: &Path,
    registry_file: &str,
) -> Result<(), String> {
    let plugins = runtime.join("plugins");
    command
        .env("GST_PLUGIN_PATH_1_0", &plugins)
        .env("GST_PLUGIN_SYSTEM_PATH_1_0", &plugins)
        .env("GST_PLUGIN_PATH", &plugins)
        .env("GST_PLUGIN_SYSTEM_PATH", &plugins)
        .env("GST_PLUGIN_SCANNER", runtime.join("libexec/gstreamer-1.0/gst-plugin-scanner.exe"))
        .env("GST_REGISTRY", cache_dir.join(registry_file));
    let (threads, memory_mb) =
        app.state::<AppState>().renderer_limits.lock().map(|limits| *limits).unwrap_or_default();
    command
        .env("VDOT_MAX_THREADS", threads.to_string())
        .env("VDOT_MAX_MEMORY_MB", memory_mb.to_string());

    let mut paths = vec![runtime.join("bin")];
    if let Some(current_path) = std::env::var_os("PATH") {
        paths.extend(std::env::split_paths(&current_path));
    }
    command.env(
        "PATH",
        std::env::join_paths(paths).map_err(|error| format!("Could not prepare renderer PATH: {error}"))?,
    );

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(NO_WINDOW);
    }
    Ok(())
}

fn run_media_tool(app: &AppHandle, arguments: &[&std::ffi::OsStr]) -> Result<Vec<u8>, String> {
    let (renderer, runtime) = renderer_runtime_paths(app)?;
    let cache_dir = app.path().app_cache_dir().map_err(|error| error.to_string())?;
    fs::create_dir_all(&cache_dir).map_err(|error| error.to_string())?;
    let mut command = Command::new(renderer);
    command
        .args(arguments)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    configure_renderer_command(app, &mut command, &runtime, &cache_dir, "gstreamer-probe-registry.bin")?;

    let output = command
        .output()
        .map_err(|error| format!("Could not start the Rust media probe: {error}"))?;
    if !output.status.success() {
        let stdout = String::from_utf8_lossy(&output.stdout);
        if let Ok(message) = serde_json::from_str::<Value>(stdout.trim()) {
            if let Some(error) = message.get("error").and_then(Value::as_str) {
                return Err(error.to_string());
            }
        }
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(if stderr.trim().is_empty() {
            "The Rust media probe stopped unexpectedly.".to_string()
        } else {
            stderr.trim().to_string()
        });
    }
    Ok(output.stdout)
}

fn probe_media_blocking(app: AppHandle, file_path: String) -> Result<Value, String> {
    let output = run_media_tool(&app, &["--probe".as_ref(), file_path.as_ref()])?;
    serde_json::from_slice(&output)
        .map_err(|error| format!("The Rust media probe returned invalid metadata: {error}"))
}

/// Runs a renderer mode that turns a media file into another file. Decoding a long file takes a
/// while, so the result is cached until the file changes. `variant` is the audio stream or the
/// quality of the thumbnails.
fn cached_media_file(
    app: &AppHandle,
    file_path: &str,
    variant: u32,
    mode: &str,
    folder: &str,
    extension: &str,
) -> Result<PathBuf, String> {
    use std::hash::{Hash, Hasher};

    let source = normalize_path(file_path);
    let metadata = fs::metadata(&source)
        .map_err(|error| format!("Media file could not be opened: {error}"))?;
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    (&source, metadata.len(), metadata.modified().ok(), variant).hash(&mut hasher);
    let folder = app
        .path()
        .app_cache_dir()
        .map_err(|error| error.to_string())?
        .join(folder);
    fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
    let cached = folder.join(format!("{:016x}.{extension}", hasher.finish()));
    if cached.is_file() {
        return Ok(cached);
    }

    let temporary = unique_sibling_path(&cached, "analysing");
    let result = run_media_tool(
        app,
        &[
            mode.as_ref(),
            source.as_os_str(),
            variant.to_string().as_ref(),
            temporary.as_os_str(),
        ],
    )
    .and_then(|_| {
        fs::rename(&temporary, &cached)
            .map_err(|error| format!("Could not store the media data: {error}"))
    });
    if let Err(error) = result {
        let _ = fs::remove_file(&temporary);
        // The same file may have been prepared by another request in the meantime.
        if !cached.is_file() {
            return Err(error);
        }
    }
    Ok(cached)
}

/// Peak levels for the timeline's waveforms and meters.
#[tauri::command]
async fn get_audio_peaks(
    app: AppHandle,
    file_path: String,
    audio_stream: u32,
) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let peaks = cached_media_file(&app, &file_path, audio_stream, "--peaks", "audio-peaks", "bin")?;
        fs::read(peaks).map_err(|error| format!("Audio levels are missing: {error}"))
    })
    .await
    .map_err(|error| format!("Audio analysis task failed: {error}"))?
    .map(tauri::ipc::Response::new)
}

/// Pictures of a video for the timeline; quality is 0 (one picture) to 2.
#[tauri::command]
async fn get_thumbnails(
    app: AppHandle,
    file_path: String,
    quality: u32,
) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let pictures = cached_media_file(&app, &file_path, quality, "--thumbnails", "thumbnails", "bin")?;
        fs::read(pictures).map_err(|error| format!("The thumbnails are missing: {error}"))
    })
    .await
    .map_err(|error| format!("Thumbnail task failed: {error}"))?
    .map(tauri::ipc::Response::new)
}

/// A playable copy of one audio stream, for files that hold more than one.
#[tauri::command]
async fn extract_audio_stream(
    app: AppHandle,
    file_path: String,
    audio_stream: u32,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let file = cached_media_file(
            &app,
            &file_path,
            audio_stream,
            "--extract-audio",
            "audio-streams",
            "mp4",
        )?;
        app.asset_protocol_scope()
            .allow_file(&file)
            .map_err(|error| error.to_string())?;
        path_string(file)
    })
    .await
    .map_err(|error| format!("Audio stream task failed: {error}"))?
}

const SMOOTH_MOTION_FOLDER: &str = "smooth-motion";
/// Raise this when the renderer's in-between frames change, so that old copies are not reused.
const SMOOTH_MOTION_VERSION: u32 = 3;
const SMOOTH_MOTION_CACHE_BYTES: u64 = 2 * 1024 * 1024 * 1024;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct SmoothMotionRequest {
    file_path: String,
    method: String,
    speed: f64,
    start: f64,
    end: f64,
    width: u32,
    height: u32,
    frame_rate: u32,
}

fn stop_smooth_process(state: &AppState) {
    if let Ok(mut current) = state.smooth_process.lock() {
        if let Some(mut child) = current.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn is_exporting(state: &AppState) -> bool {
    let process = state.render_process.lock().ok().and_then(|current| current.clone());
    process.is_some_and(|process| {
        process.lock().is_ok_and(|mut child| matches!(child.try_wait(), Ok(None)))
    })
}

/// Removes the copies that were used longest ago once they take up too much space.
fn trim_smooth_motion_cache(folder: &Path, keep: &Path) {
    let Ok(entries) = fs::read_dir(folder) else { return };
    let mut files: Vec<_> = entries
        .flatten()
        .filter_map(|entry| {
            let metadata = entry.metadata().ok()?;
            metadata.is_file().then(|| (metadata.modified().ok(), metadata.len(), entry.path()))
        })
        .collect();
    files.sort();
    let mut total: u64 = files.iter().map(|(_, size, _)| size).sum();
    for (_, size, path) in files {
        if total <= SMOOTH_MOTION_CACHE_BYTES {
            break;
        }
        if path != keep && fs::remove_file(&path).is_ok() {
            total -= size;
        }
    }
}

fn make_smooth_motion_blocking(
    app: &AppHandle,
    request: SmoothMotionRequest,
) -> Result<Option<PathBuf>, String> {
    use std::hash::{Hash, Hasher};

    let source = normalize_path(&request.file_path);
    let metadata = fs::metadata(&source)
        .map_err(|error| format!("Media file could not be opened: {error}"))?;
    let duration = (request.end - request.start) / request.speed;
    if !duration.is_finite() || duration <= 0.0 {
        return Err("The clip has no length.".to_string());
    }
    let settings = json!({
        "startTime": 0,
        "endTime": duration,
        "duration": duration,
        "clips": [{
            "id": "smooth",
            "name": "smooth motion preview",
            "filePath": source.to_string_lossy(),
            "trackIndex": 0,
            "startTime": 0,
            "endTime": duration,
            "duration": duration,
            "trimStartTime": request.start,
            "playbackSpeed": request.speed,
            "timeInterpolation": request.method,
            "opacity": 100,
        }],
        "container": "MP4 (AV1/Opus)",
        "video": {
            "width": request.width,
            "height": request.height,
            "frameRate": request.frame_rate,
            "bitrate": 20000,
            "quality": 26,
            "preset": "Ultrafast",
            // Lets the preview jump to any moment without decoding seconds of video first.
            "keyframeInterval": (request.frame_rate / 3).max(1),
        },
    });
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    (SMOOTH_MOTION_VERSION, metadata.len(), metadata.modified().ok(), settings.to_string())
        .hash(&mut hasher);

    let cache_dir = app.path().app_cache_dir().map_err(|error| error.to_string())?;
    let folder = cache_dir.join(SMOOTH_MOTION_FOLDER);
    fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
    let cached = folder.join(format!("{:016x}.mp4", hasher.finish()));
    if cached.is_file() {
        // Marks it as recently used.
        if let Ok(file) = fs::File::options().append(true).open(&cached) {
            let _ = file.set_modified(SystemTime::now());
        }
        return Ok(Some(cached));
    }

    let state = app.state::<AppState>();
    if is_exporting(&state) {
        return Ok(None);
    }
    stop_smooth_process(&state);

    let temporary = unique_sibling_path(&cached, "rendering");
    let mut settings = settings;
    settings["outputPath"] = json!(temporary.to_string_lossy());
    let (renderer, runtime) = renderer_runtime_paths(app)?;
    let mut command = Command::new(renderer);
    command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    configure_renderer_command(app, &mut command, &runtime, &cache_dir, "gstreamer-registry.bin")?;
    if let Some(ranks) = graphics::renderer_ranks(&settings_value(&app.state())) {
        command.env("GST_PLUGIN_FEATURE_RANK", ranks);
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        // No window, and below normal priority: editing goes on in the meantime.
        command.creation_flags(NO_WINDOW | 0x00004000);
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("Could not start the Rust renderer: {error}"))?;
    let sent = child
        .stdin
        .take()
        .ok_or_else(|| "Could not open the renderer request pipe".to_string())
        .and_then(|mut stdin| {
            serde_json::to_writer(&mut stdin, &settings).map_err(|error| error.to_string())
        });
    let stdout = child.stdout.take();
    let id = child.id();
    if let Ok(mut current) = state.smooth_process.lock() {
        *current = Some(child);
    }
    let mut failure = sent.err();
    let mut complete = false;
    if let Some(stdout) = stdout {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let Ok(message) = serde_json::from_str::<Value>(&line) else { continue };
            match message.get("type").and_then(Value::as_str) {
                Some("complete") => complete = true,
                Some("error") => {
                    failure = message.get("error").and_then(Value::as_str).map(str::to_string);
                }
                _ => {}
            }
        }
    }
    // It is gone when it was stopped, and replaced when another one was started.
    let finished = state.smooth_process.lock().ok().and_then(|mut current| {
        current.as_ref().is_some_and(|child| child.id() == id).then(|| current.take()).flatten()
    });
    let Some(mut child) = finished else {
        let _ = fs::remove_file(&temporary);
        return Ok(None);
    };
    let _ = child.wait();
    if !complete {
        let _ = fs::remove_file(&temporary);
        return Err(failure.unwrap_or_else(|| "The Rust renderer stopped unexpectedly.".to_string()));
    }
    fs::rename(&temporary, &cached)
        .map_err(|error| format!("Could not store the smooth motion preview: {error}"))?;
    trim_smooth_motion_cache(&folder, &cached);
    Ok(Some(cached))
}

/// A small copy of part of a video with its in-between frames, for the preview. None when it was
/// stopped or an export is running.
#[tauri::command]
async fn make_smooth_motion(
    app: AppHandle,
    request: SmoothMotionRequest,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(file) = make_smooth_motion_blocking(&app, request)? else {
            return Ok(None);
        };
        app.asset_protocol_scope()
            .allow_file(&file)
            .map_err(|error| error.to_string())?;
        path_string(file).map(Some)
    })
    .await
    .map_err(|error| format!("Smooth motion task failed: {error}"))?
}

#[tauri::command]
fn stop_smooth_motion(state: State<'_, AppState>) {
    stop_smooth_process(&state);
}

#[tauri::command]
async fn probe_media(app: AppHandle, file_path: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || probe_media_blocking(app, file_path))
        .await
        .map_err(|error| format!("Media probe task failed: {error}"))?
}

#[tauri::command]
fn start_render(
    app: AppHandle,
    state: State<'_, AppState>,
    mut settings: Value,
) -> Result<(), String> {
    {
        let current = state.render_process.lock().map_err(|_| "Renderer process lock is unavailable")?;
        if let Some(process) = current.as_ref() {
            let mut child = process.lock().map_err(|_| "Renderer process lock is unavailable")?;
            if child.try_wait().map_err(|error| error.to_string())?.is_none() {
                return Err("A render is already running.".to_string());
            }
        }
    }

    let target_output_path = normalize_path(
        settings
            .get("outputPath")
            .and_then(Value::as_str)
            .unwrap_or(""),
    );
    if target_output_path.as_os_str().is_empty() {
        return Err("Choose an output path before rendering.".to_string());
    }
    // Projects use the original recordings, so an export must never replace one of them.
    if let Ok(target) = fs::canonicalize(&target_output_path) {
        let is_source = settings
            .get("clips")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|clip| clip.get("filePath").and_then(Value::as_str))
            .any(|path| fs::canonicalize(normalize_path(path)).is_ok_and(|path| path == target));
        if is_source {
            return Err("The export would replace a file that this project uses. Choose another name.".to_string());
        }
    }

    // The export needs the processor more than a preview does.
    stop_smooth_process(&state);

    let temporary_output_path = unique_sibling_path(&target_output_path, "rendering");
    let Some(settings_object) = settings.as_object_mut() else {
        return Err("The render request must be a JSON object.".to_string());
    };
    settings_object.insert(
        "outputPath".to_string(),
        Value::String(temporary_output_path.to_string_lossy().into_owned()),
    );

    let (renderer, runtime) = renderer_runtime_paths(&app)?;
    let cache_dir = app.path().app_cache_dir().map_err(|error| error.to_string())?;
    fs::create_dir_all(&cache_dir).map_err(|error| error.to_string())?;
    let mut command = Command::new(renderer);
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    configure_renderer_command(&app, &mut command, &runtime, &cache_dir, "gstreamer-registry.bin")?;
    if let Some(ranks) = graphics::renderer_ranks(&settings_value(&app.state())) {
        command.env("GST_PLUGIN_FEATURE_RANK", ranks);
    }

    let mut child = command.spawn().map_err(|error| format!("Could not start the Rust renderer: {error}"))?;
    let mut stdin = child.stdin.take().ok_or("Could not open the renderer request pipe")?;
    if let Err(error) = serde_json::to_writer(&mut stdin, &settings) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error.to_string());
    }
    if let Err(error) = stdin.flush() {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error.to_string());
    }
    drop(stdin);

    let stdout = child.stdout.take().ok_or("Could not open the renderer output pipe")?;
    let stderr = child.stderr.take().ok_or("Could not open the renderer error pipe")?;
    let process = Arc::new(Mutex::new(child));
    {
        let mut current = state.render_process.lock().map_err(|_| "Renderer process lock is unavailable")?;
        *current = Some(process.clone());
    }

    let app_handle = app.clone();
    let cancel_flag = state.render_cancel_requested.clone();
    cancel_flag.store(false, Ordering::SeqCst);
    let _ = app.emit("renderer-started", json!({}));

    thread::spawn(move || {
        let mut error_message = String::new();
        let mut stdout_reader = BufReader::new(stdout);
        let stdout_app = app_handle.clone();
        let stdout_task = thread::spawn(move || {
            let mut saw_error = false;
            let mut completion_message = None;
            let mut line = String::new();
            while stdout_reader.read_line(&mut line).unwrap_or(0) > 0 {
                if let Ok(message) = serde_json::from_str::<Value>(line.trim()) {
                    match message.get("type").and_then(Value::as_str).unwrap_or("") {
                        "progress" => { let _ = stdout_app.emit("renderer-progress", message); }
                        "complete" => {
                            completion_message = Some(message);
                            eprintln!("[vdot-renderer] complete: {}", line.trim());
                        }
                        "error" => {
                            saw_error = true;
                            eprintln!("[vdot-renderer] error: {}", line.trim());
                            let _ = stdout_app.emit("renderer-error", message);
                        }
                        _ => {}
                    }
                }
                line.clear();
            }
            (saw_error, completion_message)
        });
        let stderr_log = Arc::new(Mutex::new(String::new()));
        let stderr_log_task = stderr_log.clone();
        let stderr_task = thread::spawn(move || {
            let stderr_reader = BufReader::new(stderr);
            let mut line = String::new();
            let mut reader = stderr_reader;
            loop {
                line.clear();
                if reader.read_line(&mut line).unwrap_or(0) == 0 {
                    break;
                }
                eprintln!("[vdot-renderer] {}", line.trim_end());
                if let Ok(mut log) = stderr_log_task.lock() {
                    log.push_str(line.trim_end());
                    log.push('\n');
                }
            }
        });

        let exit_status = loop {
            let result = process
                .lock()
                .map_err(|_| "Renderer process lock is unavailable".to_string())
                .and_then(|mut child| child.try_wait().map_err(|error| error.to_string()));
            match result {
                Ok(Some(status)) => break Some(status),
                Ok(None) => thread::sleep(Duration::from_millis(100)),
                Err(error) => { error_message = error; break None; }
            }
        };
        let (render_error_emitted, completion_message) =
            stdout_task.join().unwrap_or((false, None));
        let _ = stderr_task.join();
        if let Ok(log) = stderr_log.lock() {
            error_message = log.clone();
        }

        let was_cancelled = cancel_flag.swap(false, Ordering::SeqCst);
        if was_cancelled {
            let _ = fs::remove_file(&temporary_output_path);
            let _ = app_handle.emit("renderer-cancelled", json!({}));
        } else if exit_status.as_ref().is_some_and(|status| status.success()) {
            if let Some(mut message) = completion_message {
                match commit_render_output(&temporary_output_path, &target_output_path) {
                    Ok(()) => {
                        if let Some(object) = message.as_object_mut() {
                            object.insert(
                                "outputPath".to_string(),
                                json!(target_output_path.to_string_lossy()),
                            );
                        }
                        let _ = app_handle.emit("renderer-complete", message);
                    }
                    Err(error) => {
                        let _ = fs::remove_file(&temporary_output_path);
                        let _ = app_handle.emit("renderer-error", json!({ "error": error }));
                    }
                }
            } else {
                let _ = fs::remove_file(&temporary_output_path);
                let _ = app_handle.emit("renderer-error", json!({
                    "error": "The Rust renderer exited without confirming a completed output file."
                }));
            }
        } else {
            let _ = fs::remove_file(&temporary_output_path);
            if !render_error_emitted {
                let _ = app_handle.emit("renderer-error", json!({
                    "error": if error_message.trim().is_empty() { "The Rust renderer stopped unexpectedly.".to_string() } else { error_message.trim().to_string() }
                }));
            }
        }

        if let Some(state) = app_handle.try_state::<AppState>() {
            let mut current = state.render_process.lock().expect("renderer process lock");
            if current.as_ref().is_some_and(|running| Arc::ptr_eq(running, &process)) {
                *current = None;
            }
        }
    });

    Ok(())
}

#[tauri::command]
fn cancel_render(state: State<'_, AppState>) -> Result<(), String> {
    let current = state.render_process.lock().map_err(|_| "Renderer process lock is unavailable")?;
    if let Some(process) = current.as_ref() {
        let mut child = process.lock().map_err(|_| "Renderer process lock is unavailable")?;
        if child.try_wait().map_err(|error| error.to_string())?.is_none() {
            state.render_cancel_requested.store(true, Ordering::SeqCst);
            child.kill().map_err(|error| format!("Could not cancel rendering: {error}"))?;
        }
    }
    Ok(())
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let app_data = app.path().app_data_dir()?;
            fs::create_dir_all(&app_data)?;
            let settings_path = app_data.join("settings.json");
            if !settings_path.exists() {
                if let Some(roaming) = std::env::var_os("APPDATA") {
                    for legacy_name in ["vdot", "vDot"] {
                        let legacy = PathBuf::from(&roaming).join(legacy_name).join("settings.json");
                        if legacy.exists() {
                            let _ = fs::copy(legacy, &settings_path);
                            break;
                        }
                    }
                }
            }
            let settings = read_settings(&settings_path);
            let show_onboarding = !settings
                .get("onboardingCompleted")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let state = AppState {
                settings_path,
                render_process: Mutex::new(None),
                render_cancel_requested: Arc::new(AtomicBool::new(false)),
                smooth_process: Mutex::new(None),
                splash_since: OnceLock::new(),
                renderer_limits: Mutex::new((0, 0)),
            };
            app.manage(state);
            // Shown until a page is ready, so that it does not start with a white flash.
            let background = match settings.get("theme").and_then(Value::as_str) {
                Some("light") => Color(214, 198, 187, 255),
                _ => Color(30, 26, 24, 255),
            };
            open_windows(app, show_onboarding, background, graphics::browser_args(&settings))?;
            Ok(())
        })
        .register_asynchronous_uri_scheme_protocol("asset", media_protocol::handle)
        .invoke_handler(tauri::generate_handler![
            get_documents_path,
            get_app_data_path,
            get_temp_path,
            create_folder,
            list_files,
            read_file,
            write_file,
            delete_file,
            delete_folder,
            file_exists,
            link_media_files,
            open_path,
            open_support_page,
            show_open_dialog,
            show_save_dialog,
            get_file_metadata,
            read_as_data_url,
            get_appearance,
            set_appearance,
            finish_onboarding,
            graphics::get_gpu_info,
            get_gpu_preference,
            set_gpu_preference,
            open_windows_graphics_settings,
            open_windows_sound_settings,
            get_recent_projects,
            delete_project,
            project_open_file,
            save_project,
            package::save_project_with_files,
            package::cancel_save_with_files,
            window_ready,
            window_set_mode,
            window_minimize,
            window_toggle_maximize,
            window_close,
            start_render,
            probe_media,
            get_audio_peaks,
            get_thumbnails,
            set_renderer_limits,
            extract_audio_stream,
            make_smooth_motion,
            stop_smooth_motion,
            cancel_render
        ])
        .build(tauri::generate_context!())
        .expect("error while building vDot");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            if let Some(state) = handle.try_state::<AppState>() {
                state.render_cancel_requested.store(true, Ordering::SeqCst);
                stop_smooth_process(&state);
                if let Some(process) = state.render_process.lock().expect("renderer process lock").take() {
                    if let Ok(mut child) = process.lock() {
                        let _ = child.kill();
                    }
                }
            }
        }
    });
}
