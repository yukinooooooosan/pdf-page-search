use crate::CommandResult;
use serde_json::Value;
use tauri::{ipc::Request, AppHandle};

#[tauri::command]
pub fn ndlocr_available() -> bool {
    #[cfg(windows)]
    {
        windows::available()
    }
    #[cfg(not(windows))]
    {
        false
    }
}

#[tauri::command]
pub async fn run_ndlocr(app: AppHandle, request: Request<'_>) -> CommandResult<Value> {
    #[cfg(windows)]
    {
        use tauri::{ipc::InvokeBody, Manager};

        let InvokeBody::Raw(image) = request.body() else {
            return Err("OCRにページ画像を渡せませんでした。".into());
        };
        if image.len() > 32 * 1024 * 1024 || !image.starts_with(b"\x89PNG\r\n\x1a\n") {
            return Err("OCRに渡すPNG画像の形式または容量が正しくありません。".into());
        }
        let image = image.clone();
        tauri::async_runtime::spawn_blocking(move || {
            app.state::<windows::WorkerSlot>().recognize(&image)
        })
        .await
        .map_err(|error| error.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = (app, request);
        Err("NDLOCR-LiteはWindows x64版で利用できます。".into())
    }
}

#[cfg(windows)]
pub mod windows {
    use std::{
        io::{BufRead, BufReader, Write},
        os::windows::process::CommandExt,
        path::PathBuf,
        process::{Child, ChildStdin, Command, Stdio},
        sync::{mpsc, Mutex},
        time::Duration,
    };

    use super::{CommandResult, Value};
    use serde::Deserialize;

    const CREATE_NO_WINDOW: u32 = 0x08000000;

    fn directory() -> CommandResult<PathBuf> {
        let exe = std::env::current_exe().map_err(|error| error.to_string())?;
        let folder = exe
            .parent()
            .ok_or("実行ファイルのフォルダーを取得できません。")?;
        Ok(folder.join("ndlocr"))
    }

    pub fn available() -> bool {
        directory().is_ok_and(|root| {
            root.join("runtime/python.exe").is_file() && root.join("worker.py").is_file()
        })
    }

    #[derive(Default)]
    pub struct WorkerSlot(Mutex<Option<Worker>>);

    impl WorkerSlot {
        pub fn recognize(&self, image: &[u8]) -> CommandResult<Value> {
            let mut slot = self.0.lock().map_err(|error| error.to_string())?;
            if slot.is_none() {
                *slot = Some(Worker::start()?);
            }
            let worker = slot.as_mut().expect("worker initialized");
            let reply = worker.exchange(image);
            if reply.is_err() {
                // Broken pipe or timeout. A subsequent request can start a fresh worker.
                *slot = None;
            }
            reply?.result()
        }
    }

    #[derive(Deserialize)]
    struct Reply {
        result: Option<Value>,
        error: Option<String>,
    }

    impl Reply {
        fn result(self) -> CommandResult<Value> {
            self.result.ok_or_else(|| {
                self.error
                    .unwrap_or_else(|| "NDLOCR-Liteから結果を受信できませんでした。".into())
            })
        }
    }

    struct Worker {
        process: Child,
        input: ChildStdin,
        replies: mpsc::Receiver<std::io::Result<String>>,
    }

    impl Worker {
        fn start() -> CommandResult<Self> {
            let root = directory()?;
            let mut process = Command::new(root.join("runtime/python.exe"))
                .args(["-I", "-B", "-u"])
                .arg(root.join("worker.py"))
                .current_dir(&root)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
                .map_err(|error| format!("NDLOCR-Liteを起動できませんでした。 {error}"))?;
            let input = process.stdin.take().expect("worker stdin is piped");
            let output = process.stdout.take().expect("worker stdout is piped");
            let (sender, replies) = mpsc::sync_channel(1);
            std::thread::spawn(move || {
                for line in BufReader::new(output).lines() {
                    if sender.send(line).is_err() {
                        break;
                    }
                }
            });
            let mut worker = Self {
                process,
                input,
                replies,
            };
            worker.receive(Duration::from_secs(90))?.result()?;
            Ok(worker)
        }

        fn exchange(&mut self, image: &[u8]) -> CommandResult<Reply> {
            self.input
                .write_all(&(image.len() as u32).to_le_bytes())
                .and_then(|_| self.input.write_all(image))
                .and_then(|_| self.input.flush())
                .map_err(|error| format!("NDLOCR-Liteに画像を送信できませんでした。 {error}"))?;
            self.receive(Duration::from_secs(120))
        }

        fn receive(&mut self, timeout: Duration) -> CommandResult<Reply> {
            let line = self
                .replies
                .recv_timeout(timeout)
                .map_err(|error| match error {
                    mpsc::RecvTimeoutError::Timeout => "NDLOCR-Liteがタイムアウトしました。".into(),
                    mpsc::RecvTimeoutError::Disconnected => {
                        let status = self.process.try_wait().ok().flatten();
                        format!(
                            "NDLOCR-Liteが応答前に終了しました。 {}",
                            status.map(|s| s.to_string()).unwrap_or_default()
                        )
                    }
                })?
                .map_err(|error| error.to_string())?;
            serde_json::from_str(&line)
                .map_err(|error| format!("NDLOCR-Liteの応答を読み取れませんでした。 {error}"))
        }
    }

    impl Drop for Worker {
        fn drop(&mut self) {
            let _ = self.process.kill();
            let _ = self.process.wait();
        }
    }
}
