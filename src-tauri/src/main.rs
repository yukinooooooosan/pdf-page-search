#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    collections::HashMap,
    fs::File,
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
};

use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, DragDropEvent, Emitter, Manager, State, WebviewEvent};
use tauri_plugin_dialog::DialogExt;

mod ndlocr;

#[cfg(feature = "smoke-test")]
mod smoke;

const SAMPLE: &[u8] = include_bytes!("../../dist/sample.pdf");
const CHUNK_SIZE: u64 = 4 * 1024 * 1024;

type CommandResult<T> = Result<T, String>;

enum Content {
    Disk(Mutex<File>),
    Sample,
}

struct OpenFile {
    content: Content,
    size: u64,
}

impl OpenFile {
    fn read_range(&self, start: u64, end: u64) -> CommandResult<Vec<u8>> {
        if start > end || end > self.size || end - start > CHUNK_SIZE {
            return Err("ファイルの読み込み範囲が正しくありません。".into());
        }
        match &self.content {
            Content::Sample => Ok(SAMPLE[start as usize..end as usize].to_vec()),
            Content::Disk(file) => {
                let mut bytes = vec![0; (end - start) as usize];
                let mut file = file.lock().map_err(|error| error.to_string())?;
                file.seek(SeekFrom::Start(start))
                    .and_then(|_| file.read_exact(&mut bytes))
                    .map_err(|error| format!("ファイルを読み込めませんでした。 {error}"))?;
                Ok(bytes)
            }
        }
    }

    fn fingerprint(&self) -> CommandResult<String> {
        // Match the block-based SHA-256 in the portable HTML's TXT format.
        let mut digest = Sha256::new();
        digest.update(format!("pdf-page-search sha256-blocks-v1 {}\n", self.size));
        let mut start = 0;
        while start < self.size {
            let end = (start + CHUNK_SIZE).min(self.size);
            digest.update(Sha256::digest(self.read_range(start, end)?));
            start = end;
        }
        Ok(format!("sha256-blocks-v1:{:x}", digest.finalize()))
    }
}

#[derive(Clone, Serialize)]
struct FileDescriptor {
    id: String,
    name: String,
    size: u64,
}

#[derive(Default)]
struct OpenFiles {
    next_id: AtomicU64,
    files: Mutex<HashMap<String, Arc<OpenFile>>>,
}

impl OpenFiles {
    fn register(&self, files: Vec<(String, OpenFile)>) -> CommandResult<Vec<FileDescriptor>> {
        let mut open = self.files.lock().map_err(|error| error.to_string())?;
        Ok(files
            .into_iter()
            .map(|(name, file)| {
                let id = self.next_id.fetch_add(1, Ordering::Relaxed).to_string();
                let size = file.size;
                open.insert(id.clone(), Arc::new(file));
                FileDescriptor { id, name, size }
            })
            .collect())
    }

    fn register_paths(&self, paths: Vec<PathBuf>) -> CommandResult<Vec<FileDescriptor>> {
        let mut pdf_count = 0;
        let mut txt_count = 0;
        for path in &paths {
            match path.extension().and_then(|part| part.to_str()) {
                Some(extension) if extension.eq_ignore_ascii_case("pdf") => pdf_count += 1,
                Some(extension) if extension.eq_ignore_ascii_case("txt") => txt_count += 1,
                _ => {}
            }
        }
        if pdf_count > 1 || txt_count > 1 || pdf_count + txt_count != paths.len() {
            return Err("PDFと、このアプリが書き出したTXTを各1ファイルまで開けます。".into());
        }
        let files = paths
            .into_iter()
            .map(|path| {
                let name = path
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned();
                let error_message = |error| format!("「{name}」を開けませんでした。 {error}");
                let file = File::open(&path).map_err(error_message)?;
                let metadata = file.metadata().map_err(error_message)?;
                if !metadata.is_file() {
                    return Err(format!("「{name}」はファイルではありません。"));
                }
                let item = OpenFile {
                    content: Content::Disk(Mutex::new(file)),
                    size: metadata.len(),
                };
                Ok((name, item))
            })
            .collect::<CommandResult<_>>()?;
        self.register(files)
    }

    fn get(&self, id: &str) -> CommandResult<Arc<OpenFile>> {
        self.files
            .lock()
            .map_err(|error| error.to_string())?
            .get(id)
            .cloned()
            .ok_or_else(|| "ファイルはすでに閉じられています。".into())
    }
}

#[tauri::command]
async fn choose_files(app: AppHandle, text_only: bool) -> CommandResult<Vec<FileDescriptor>> {
    #[cfg(feature = "smoke-test")]
    if let Some(test) = app.try_state::<smoke::Smoke>() {
        return app
            .state::<OpenFiles>()
            .register_paths(test.take_selection()?);
    }
    tauri::async_runtime::spawn_blocking(move || {
        let window = app
            .get_webview_window("main")
            .ok_or("ウィンドウが閉じられました。")?;
        let dialog = app.dialog().file().set_parent(&window);
        let selection = if text_only {
            dialog
                .set_title("検索用TXTを選択")
                .add_filter("検索用TXT", &["txt"])
                .blocking_pick_file()
                .map(|file| vec![file])
        } else {
            dialog
                .set_title("PDFを選択（検索用TXTも同時に選択できます）")
                .add_filter("PDF・検索用TXT", &["pdf", "txt"])
                .blocking_pick_files()
        };
        let paths = selection
            .unwrap_or_default()
            .into_iter()
            .map(|file| file.into_path().map_err(|error| error.to_string()))
            .collect::<CommandResult<_>>()?;
        app.state::<OpenFiles>().register_paths(paths)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
fn open_sample(files: State<'_, OpenFiles>) -> CommandResult<FileDescriptor> {
    let mut sample = files.register(vec![(
        "検索サンプル.pdf".into(),
        OpenFile {
            content: Content::Sample,
            size: SAMPLE.len() as u64,
        },
    )])?;
    Ok(sample.remove(0))
}

#[tauri::command]
async fn read_range(
    app: AppHandle,
    id: String,
    start: u64,
    end: u64,
) -> CommandResult<tauri::ipc::Response> {
    let file = app.state::<OpenFiles>().get(&id)?;
    tauri::async_runtime::spawn_blocking(move || {
        file.read_range(start, end).map(tauri::ipc::Response::new)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn file_fingerprint(app: AppHandle, id: String) -> CommandResult<String> {
    let file = app.state::<OpenFiles>().get(&id)?;
    tauri::async_runtime::spawn_blocking(move || file.fingerprint())
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
fn close_file(files: State<'_, OpenFiles>, id: String) -> CommandResult<()> {
    files
        .files
        .lock()
        .map_err(|error| error.to_string())?
        .remove(&id);
    Ok(())
}

fn write_text(path: &Path, text: &str) -> std::io::Result<()> {
    let directory = path.parent().unwrap_or_else(|| Path::new("."));
    let mut temporary = tempfile::NamedTempFile::new_in(directory)?;
    temporary.write_all(text.as_bytes())?;
    temporary.as_file().sync_all()?;
    temporary.persist(path)?;
    Ok(())
}

#[tauri::command]
async fn save_text(app: AppHandle, name: String, text: String) -> CommandResult<bool> {
    #[cfg(feature = "smoke-test")]
    if let Some(test) = app.try_state::<smoke::Smoke>() {
        write_text(&test.export_path(), &text).map_err(|error| error.to_string())?;
        return Ok(true);
    }
    tauri::async_runtime::spawn_blocking(move || {
        let window = app
            .get_webview_window("main")
            .ok_or("ウィンドウが閉じられました。")?;
        let selected = app
            .dialog()
            .file()
            .set_parent(&window)
            .set_title("検索用TXTを書き出す")
            .add_filter("検索用TXT", &["txt"])
            .set_file_name(&name)
            .blocking_save_file();
        let Some(path) = selected else {
            return Ok(false);
        };
        let path = path.into_path().map_err(|error| error.to_string())?;
        write_text(&path, &text).map_err(|error| format!("TXTを書き出せませんでした。 {error}"))?;
        Ok(true)
    })
    .await
    .map_err(|error| error.to_string())?
}

fn emit_dropped_files(webview: &tauri::Webview, paths: Vec<PathBuf>) {
    let _ = webview.emit("pdf-drop-overlay", false);
    let webview = webview.clone();
    tauri::async_runtime::spawn_blocking(move || {
        match webview.state::<OpenFiles>().register_paths(paths) {
            Ok(files) => {
                let _ = webview.emit("pdf-drop-files", files);
            }
            Err(error) => {
                let _ = webview.emit("pdf-drop-error", error);
            }
        }
    });
}

macro_rules! desktop_commands {
    ($($extra:path),*) => {
        tauri::generate_handler![
            choose_files, open_sample, read_range, file_fingerprint, close_file, save_text,
            ndlocr::ndlocr_available, ndlocr::run_ndlocr
            $(, $extra)*
        ]
    };
}

fn main() {
    let builder = tauri::Builder::default()
        .manage(OpenFiles::default())
        .plugin(tauri_plugin_dialog::init())
        .on_webview_event(|webview, event| {
            if let WebviewEvent::DragDrop(event) = event {
                match event {
                    DragDropEvent::Enter { .. } => {
                        let _ = webview.emit("pdf-drop-overlay", true);
                    }
                    DragDropEvent::Leave => {
                        let _ = webview.emit("pdf-drop-overlay", false);
                    }
                    DragDropEvent::Drop { paths, .. } => emit_dropped_files(webview, paths.clone()),
                    _ => {}
                }
            }
        });

    #[cfg(windows)]
    let builder = builder.manage(ndlocr::windows::WorkerSlot::default());

    #[cfg(feature = "smoke-test")]
    let builder = smoke::install(builder).invoke_handler(desktop_commands!(smoke::smoke_control));
    #[cfg(not(feature = "smoke-test"))]
    let builder = builder.invoke_handler(desktop_commands!());

    builder
        .run(tauri::generate_context!())
        .expect("failed to run PDF Page Search");
}
