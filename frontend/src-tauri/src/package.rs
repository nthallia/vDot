//! "Save with all files": a folder with the project and copies of everything it uses, to move it to
//! another computer. The project file comes first, then the copies, which can take minutes.

use crate::{normalize_path, sanitize_filename};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    io::{ErrorKind, Read, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter};

static CANCELLED: AtomicBool = AtomicBool::new(false);
const PIECE: usize = 4 * 1024 * 1024;

struct Copy {
    source: PathBuf,
    target: PathBuf,
    size: u64,
}

/// What this run added to the folder, to take it away again when it does not finish.
struct Added {
    project_file: PathBuf,
    previous_project: Option<Vec<u8>>,
    files: Vec<PathBuf>,
    /// Folders that were not there before, innermost first.
    folders: Vec<PathBuf>,
}

impl Added {
    fn undo(&self) {
        for file in &self.files {
            let _ = fs::remove_file(file);
        }
        let _ = match &self.previous_project {
            Some(contents) => fs::write(&self.project_file, contents),
            None => fs::remove_file(&self.project_file),
        };
        // Only removes empty folders.
        for folder in &self.folders {
            let _ = fs::remove_dir(folder);
        }
    }
}

/// Picks a free name in the folder. A copy from an earlier time is used again when it is the same.
fn target_for(source: &Path, folder: &Path, taken: &[Copy]) -> Result<(PathBuf, bool), String> {
    let metadata = fs::metadata(source).map_err(|error| format!("{}: {error}", source.display()))?;
    let part = |part: Option<&std::ffi::OsStr>| part.map(|part| part.to_string_lossy().into_owned());
    let stem = part(source.file_stem()).unwrap_or_else(|| "media".to_string());
    let extension = part(source.extension()).map_or(String::new(), |extension| format!(".{extension}"));
    let lower = |path: &Path| path.to_string_lossy().to_lowercase();
    for index in 0.. {
        let suffix = if index == 0 { String::new() } else { format!("_{index}") };
        let target = folder.join(format!("{stem}{suffix}{extension}"));
        if taken.iter().any(|copy| lower(&copy.target) == lower(&target)) {
            continue;
        }
        let Ok(existing) = fs::metadata(&target) else { return Ok((target, false)) };
        // Copies keep the time of the last change.
        if existing.len() == metadata.len() && existing.modified().ok() == metadata.modified().ok() {
            return Ok((target, true));
        }
    }
    unreachable!("there is always a free number")
}

/// Copies under a temporary name, so that a file with its real name is always complete.
/// Returns false when it was cancelled.
fn copy_file(copy: &Copy, added: &mut Added, mut progress: impl FnMut(u64)) -> std::io::Result<bool> {
    let mut temporary = copy.target.clone().into_os_string();
    temporary.push(".part");
    let temporary = PathBuf::from(temporary);
    added.files.push(temporary.clone());
    let mut from = fs::File::open(&copy.source)?;
    let mut to = fs::File::create(&temporary)?;
    let mut piece = vec![0; PIECE];
    loop {
        if CANCELLED.load(Ordering::SeqCst) {
            return Ok(false);
        }
        let length = match from.read(&mut piece) {
            Ok(0) => break,
            Ok(length) => length,
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        };
        to.write_all(&piece[..length])?;
        progress(length as u64);
    }
    if let Ok(modified) = from.metadata()?.modified() {
        to.set_modified(modified)?;
    }
    drop(to);
    fs::rename(&temporary, &copy.target)?;
    added.files.pop();
    added.files.push(copy.target.clone());
    Ok(true)
}

/// Saves everything and reports as `(file name, bytes done, bytes in total)`.
fn save(package: &Value, mut report: impl FnMut(&str, u64, u64)) -> Result<Value, String> {
    let destination = package
        .get("destinationPath")
        .and_then(Value::as_str)
        .map(normalize_path)
        .ok_or("Missing destination folder")?;
    let mut project = package.get("project").cloned().ok_or("Missing project")?;
    let name = project.get("name").and_then(Value::as_str).unwrap_or("vDot Project").to_string();
    let media_folder = destination.join("media");

    // The copies are stored relative to the project file, so the folder can be moved.
    let mut links: HashMap<PathBuf, Option<String>> = HashMap::new();
    let mut copies: Vec<Copy> = Vec::new();
    let mut missing = Vec::new();
    for (list, link) in [("clips", "filePath"), ("mediaFiles", "path")] {
        for item in project.get_mut(list).and_then(Value::as_array_mut).into_iter().flatten() {
            let Some(object) = item.as_object_mut() else { continue };
            let source = ["_filePath", link]
                .iter()
                .filter_map(|key| object.get(*key).and_then(Value::as_str))
                .find(|path| !path.is_empty() && !path.starts_with("blob:") && !path.starts_with("data:"))
                .map(normalize_path);
            let Some(source) = source else { continue };
            if !links.contains_key(&source) {
                let relative = if source.is_file() {
                    let (target, is_there) = target_for(&source, &media_folder, &copies)?;
                    let size = if is_there { 0 } else { fs::metadata(&source).map_or(0, |data| data.len()) };
                    let file_name = target.file_name().unwrap_or_default().to_string_lossy().into_owned();
                    if !is_there {
                        copies.push(Copy { source: source.clone(), target, size });
                    }
                    Some(format!("media/{file_name}"))
                } else {
                    missing.push(source.to_string_lossy().into_owned());
                    None
                };
                links.insert(source.clone(), relative);
            }
            if let Some(Some(relative)) = links.get(&source) {
                object.insert(link.to_string(), json!(relative));
                object.insert("_filePath".to_string(), json!(relative));
            }
        }
    }

    let project_file = destination.join(format!("{}.vdot", sanitize_filename(&name)));
    let mut added = Added {
        previous_project: fs::read(&project_file).ok(),
        project_file: project_file.clone(),
        files: Vec::new(),
        folders: [&media_folder, &destination].into_iter().filter(|folder| !folder.exists()).cloned().collect(),
    };
    let total = copies.iter().map(|copy| copy.size).sum();
    let mut done = 0;
    let mut run = || -> Result<bool, String> {
        fs::create_dir_all(&media_folder).map_err(|error| error.to_string())?;
        let contents = serde_json::to_vec_pretty(&project).map_err(|error| error.to_string())?;
        fs::write(&project_file, contents)
            .map_err(|error| format!("{}: {error}", project_file.display()))?;
        for copy in &copies {
            let file_name = copy.target.file_name().unwrap_or_default().to_string_lossy();
            report(&file_name, done, total);
            let finished = copy_file(copy, &mut added, |bytes| {
                done += bytes;
                report(&file_name, done, total);
            })
            .map_err(|error| format!("{}: {error}", copy.source.display()))?;
            if !finished {
                return Ok(false);
            }
        }
        Ok(true)
    };
    let result = run();
    if !matches!(result, Ok(true)) {
        added.undo();
    }
    Ok(json!({
        "cancelled": !result?,
        "missing": missing,
        "folder": destination.to_string_lossy(),
        "projectFile": project_file.to_string_lossy(),
    }))
}

#[tauri::command]
pub async fn save_project_with_files(app: AppHandle, package_data: Value) -> Result<Value, String> {
    CANCELLED.store(false, Ordering::SeqCst);
    tauri::async_runtime::spawn_blocking(move || {
        let mut last: Option<Instant> = None;
        save(&package_data, |file, done, total| {
            if last.is_none_or(|time| time.elapsed() > Duration::from_millis(80)) {
                last = Some(Instant::now());
                let _ = app.emit("package-progress", json!({ "file": file, "done": done, "total": total }));
            }
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn cancel_save_with_files() {
    CANCELLED.store(true, Ordering::SeqCst);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_file_comes_first_and_nothing_stays_after_cancelling() {
        let root = std::env::temp_dir().join(format!("vdot-package-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        for folder in ["a", "b"] {
            fs::create_dir_all(root.join(folder)).unwrap();
            fs::write(root.join(folder).join("clip.mp4"), vec![7; PIECE + 5]).unwrap();
        }
        let path = |name: &str| root.join(name).join("clip.mp4").to_string_lossy().into_owned();
        let gone = root.join("gone.mp4").to_string_lossy().into_owned();
        let destination = root.join("out");
        let package = json!({
            "destinationPath": destination.to_string_lossy(),
            "project": {
                "name": "My film",
                "clips": [{ "filePath": path("a") }, { "filePath": path("b") }, { "filePath": path("a") }],
                "mediaFiles": [{ "path": path("a") }, { "path": gone }],
            },
        });
        let project_file = destination.join("My film.vdot");

        CANCELLED.store(true, Ordering::SeqCst);
        let result = save(&package, |_, _, _| assert!(project_file.is_file())).unwrap();
        assert_eq!(result["cancelled"], true);
        assert!(!destination.exists());

        CANCELLED.store(false, Ordering::SeqCst);
        let mut last = (0, 0);
        let result = save(&package, |_, done, total| last = (done, total)).unwrap();
        assert_eq!(result["cancelled"], false);
        assert_eq!(result["missing"], json!([gone]));
        assert_eq!(last, (2 * (PIECE as u64 + 5), 2 * (PIECE as u64 + 5)));
        let saved: Value = serde_json::from_slice(&fs::read(&project_file).unwrap()).unwrap();
        let links: Vec<_> = (0..3).map(|index| saved["clips"][index]["filePath"].as_str().unwrap()).collect();
        assert_eq!(links, ["media/clip.mp4", "media/clip_1.mp4", "media/clip.mp4"]);
        assert_eq!(saved["mediaFiles"][1]["path"], json!(gone));
        assert_eq!(fs::read_dir(destination.join("media")).unwrap().count(), 2);

        // Saving to the same place again uses the copies that are there.
        let mut copied = false;
        save(&package, |_, _, _| copied = true).unwrap();
        assert!(!copied);
        fs::remove_dir_all(&root).unwrap();
    }
}
