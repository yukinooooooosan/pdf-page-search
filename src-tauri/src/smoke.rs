use std::{fs, path::PathBuf, sync::Mutex};

use tauri::{webview::PageLoadEvent, Builder, State, Webview, Wry};

use crate::{emit_dropped_files, write_text, CommandResult};

pub struct Smoke {
    directory: PathBuf,
    selection: Mutex<Vec<PathBuf>>,
}

impl Smoke {
    pub fn export_path(&self) -> PathBuf {
        self.directory.join("exported.pages.txt")
    }

    pub fn take_selection(&self) -> CommandResult<Vec<PathBuf>> {
        let mut paths = self.selection.lock().map_err(|error| error.to_string())?;
        Ok(std::mem::take(&mut *paths))
    }
}

pub fn install(builder: Builder<Wry>) -> Builder<Wry> {
    let Some(directory) = std::env::var_os("PDF_PAGE_SEARCH_SMOKE_DIR") else {
        return builder;
    };
    builder
        .manage(Smoke {
            directory: directory.into(),
            selection: Mutex::new(Vec::new()),
        })
        .on_page_load(|webview, payload| {
            if payload.event() == PageLoadEvent::Finished {
                webview
                    .eval(include_str!("../../scripts/native_smoke.js"))
                    .expect("inject smoke test into the desktop WebView");
            }
        })
}

#[tauri::command]
pub fn smoke_control(
    webview: Webview,
    smoke: State<'_, Smoke>,
    action: String,
    report: Option<String>,
) -> CommandResult<Option<String>> {
    match action.as_str() {
        "exported" => match fs::read_to_string(smoke.export_path()) {
            Ok(text) => Ok(Some(text)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.to_string()),
        },
        "select-pair" => {
            *smoke.selection.lock().map_err(|error| error.to_string())? =
                vec![smoke.directory.join("sample.pdf"), smoke.export_path()];
            Ok(None)
        }
        "drop-mismatch" => {
            emit_dropped_files(
                &webview,
                vec![smoke.directory.join("other.pdf"), smoke.export_path()],
            );
            Ok(None)
        }
        "finish" => {
            let text = report.ok_or("The smoke report is missing")?;
            write_text(&smoke.directory.join("report.txt"), &text)
                .map_err(|error| error.to_string())?;
            Ok(None)
        }
        _ => Err(format!("Unknown smoke action: {action}")),
    }
}
