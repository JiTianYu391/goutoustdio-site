//! 下载与安装：支持 gnoth-wharf-v1（按 SHA-256 分块，本地已有的块直接跳过）
//! 和 gnoth-package-v1（单包 + HTTP Range 断点续传，zip 自动解压）。每块、每个文件都做 SHA-256 校验。
use crate::auth;
use crate::state::{now_ms, platform, AppState, InstalledGame};
use futures_util::StreamExt;
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    app_id: i64,
    phase: &'static str,
    done: u64,
    total: u64,
    bytes_per_sec: u64,
    message: String,
}

struct Reporter {
    app: AppHandle,
    app_id: i64,
    total: u64,
    done: u64,
    started: std::time::Instant,
    last: std::time::Instant,
}

impl Reporter {
    fn emit(&mut self, phase: &'static str, force: bool) {
        if !force && self.last.elapsed().as_millis() < 200 {
            return;
        }
        self.last = std::time::Instant::now();
        let secs = self.started.elapsed().as_secs_f64().max(0.001);
        let _ = self.app.emit(
            "download-progress",
            Progress {
                app_id: self.app_id,
                phase,
                done: self.done,
                total: self.total,
                bytes_per_sec: (self.done as f64 / secs) as u64,
                message: String::new(),
            },
        );
    }
}

fn safe_join(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let p = Path::new(rel);
    if p.components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err(format!("清单里有不安全的路径：{rel}"));
    }
    Ok(root.join(p))
}

fn sha_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

async fn file_sha(path: &Path) -> Option<String> {
    let mut f = tokio::fs::File::open(path).await.ok()?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf).await.ok()?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Some(hex::encode(h.finalize()))
}

async fn get_json(state: &AppState, path: &str) -> Result<Value, String> {
    let (status, v) = crate::api::request(state, "GET", path, None).await?;
    if status >= 400 {
        return Err(v.get("error").and_then(|x| x.as_str()).unwrap_or("请求失败").to_string());
    }
    Ok(v)
}

#[cfg(unix)]
async fn mark_exec(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = tokio::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).await;
}
#[cfg(not(unix))]
async fn mark_exec(_path: &Path) {}

#[tauri::command]
pub async fn installed_games(state: State<'_, AppState>) -> Result<Vec<InstalledGame>, String> {
    Ok(state.installed.lock().await.values().cloned().collect())
}

#[tauri::command]
pub async fn cancel_install(state: State<'_, AppState>, app_id: i64) -> Result<(), String> {
    if let Some(c) = state.cancels.lock().await.get(&app_id) {
        c.store(true, Ordering::SeqCst);
    }
    Ok(())
}

#[tauri::command]
pub async fn uninstall_game(state: State<'_, AppState>, app_id: i64) -> Result<(), String> {
    let entry = state.installed.lock().await.remove(&app_id);
    if let Some(g) = entry {
        let root = state.config.lock().await.library_dir.clone();
        // 只删客户端自己的游戏目录，防止索引被改成别处
        if g.path.starts_with(&root) && g.path != root {
            let _ = tokio::fs::remove_dir_all(&g.path).await;
        }
    }
    state.save_installed().await
}

#[tauri::command]
pub async fn install_game(app: AppHandle, state: State<'_, AppState>, app_id: i64, channel: Option<String>, branch_password: Option<String>) -> Result<InstalledGame, String> {
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut c = state.cancels.lock().await;
        if c.contains_key(&app_id) {
            return Err("这个游戏已经在下载了".into());
        }
        c.insert(app_id, cancel.clone());
    }
    let result = do_install(&app, &state, app_id, channel, branch_password, cancel).await;
    state.cancels.lock().await.remove(&app_id);
    if let Err(e) = &result {
        let _ = app.emit(
            "download-progress",
            Progress { app_id, phase: "error", done: 0, total: 0, bytes_per_sec: 0, message: e.clone() },
        );
    }
    result
}

async fn do_install(app: &AppHandle, state: &AppState, app_id: i64, channel: Option<String>, branch_password: Option<String>, cancel: Arc<AtomicBool>) -> Result<InstalledGame, String> {
    let plat = platform();
    let mut q = format!("/apps/{app_id}/channels?platform={plat}");
    if let Some(pw) = branch_password.filter(|s| !s.is_empty()) {
        q.push_str("&branchPassword=");
        q.push_str(&url::form_urlencoded::byte_serialize(pw.as_bytes()).collect::<String>());
    }
    let ch = get_json(state, &q).await?;
    let channels = ch.get("channels").and_then(|x| x.as_array()).cloned().unwrap_or_default();
    let wanted = channel.unwrap_or_else(|| "stable".into());
    let pick = channels
        .iter()
        .filter(|c| c.get("buildId").map(|b| !b.is_null()).unwrap_or(false))
        .find(|c| c.get("name").and_then(|n| n.as_str()) == Some(wanted.as_str()))
        .or_else(|| channels.iter().find(|c| c.get("buildId").map(|b| !b.is_null()).unwrap_or(false)))
        .cloned()
        .ok_or_else(|| format!("这个游戏还没有 {plat} 平台的可用版本"))?;
    let build_id = pick.get("buildId").and_then(|x| x.as_i64()).unwrap_or(0);
    let channel_name = pick.get("name").and_then(|x| x.as_str()).unwrap_or("stable").to_string();
    let mf = get_json(state, &format!("/apps/{app_id}/builds/{build_id}/manifest")).await?;
    let build = mf.get("build").cloned().unwrap_or(Value::Null);
    let manifest = mf.get("manifest").cloned().unwrap_or(Value::Null);
    let format = manifest.get("format").and_then(|x| x.as_str()).unwrap_or("");
    let detail = get_json(state, &format!("/store/apps/{app_id}")).await.unwrap_or(Value::Null);
    let title = detail.pointer("/app/title").and_then(|x| x.as_str()).unwrap_or("游戏").to_string();
    let slug = detail.pointer("/app/slug").and_then(|x| x.as_str()).unwrap_or("app").to_string();

    let root = state.config.lock().await.library_dir.clone();
    let dir = root.join(format!("{app_id}-{slug}"));
    tokio::fs::create_dir_all(&dir).await.map_err(|e| format!("建目录失败：{e}"))?;
    let server = state.server().await;

    let total = match format {
        "gnoth-wharf-v1" => manifest.get("files").and_then(|f| f.as_array()).map(|a| a.iter().map(|f| f.get("size").and_then(|s| s.as_u64()).unwrap_or(0)).sum()).unwrap_or(0),
        _ => manifest.get("size").and_then(|x| x.as_u64()).unwrap_or(0),
    };
    let mut rep = Reporter { app: app.clone(), app_id, total, done: 0, started: std::time::Instant::now(), last: std::time::Instant::now() };
    rep.emit("start", true);

    let launch_exec;
    match format {
        "gnoth-wharf-v1" => {
            let files = manifest.get("files").and_then(|f| f.as_array()).cloned().unwrap_or_default();
            for f in files {
                let rel = f.get("path").and_then(|x| x.as_str()).unwrap_or("");
                let target = safe_join(&dir, rel)?;
                let want = f.get("sha256").and_then(|x| x.as_str()).unwrap_or("").to_lowercase();
                let size = f.get("size").and_then(|x| x.as_u64()).unwrap_or(0);
                if let Some(parent) = target.parent() {
                    tokio::fs::create_dir_all(parent).await.map_err(|e| e.to_string())?;
                }
                if file_sha(&target).await.as_deref() == Some(want.as_str()) {
                    rep.done += size;
                    rep.emit("downloading", false);
                    continue;
                }
                // 先写临时文件，旧文件里内容相同的块直接复用（增量更新）
                let tmp = target.with_extension("gnoth-part");
                let mut old = tokio::fs::File::open(&target).await.ok();
                let mut out = tokio::fs::File::create(&tmp).await.map_err(|e| e.to_string())?;
                let chunks = f.get("chunks").and_then(|x| x.as_array()).cloned().unwrap_or_default();
                for c in chunks {
                    if cancel.load(Ordering::SeqCst) {
                        return Err("已取消下载".into());
                    }
                    let csha = c.get("sha256").and_then(|x| x.as_str()).unwrap_or("").to_lowercase();
                    let off = c.get("offset").and_then(|x| x.as_u64()).unwrap_or(0);
                    let csize = c.get("size").and_then(|x| x.as_u64()).unwrap_or(0) as usize;
                    let mut reused = None;
                    if let Some(o) = old.as_mut() {
                        let mut buf = vec![0u8; csize];
                        if o.seek(std::io::SeekFrom::Start(off)).await.is_ok() && o.read_exact(&mut buf).await.is_ok() && sha_hex(&buf) == csha {
                            reused = Some(buf);
                        }
                    }
                    let data = match reused {
                        Some(b) => b,
                        None => {
                            let tok = auth::access_token(state).await?;
                            let res = state.http.get(format!("{server}/api/gnoth/v1/apps/{app_id}/chunks/{csha}")).bearer_auth(tok).send().await.map_err(|e| format!("下载失败：{e}"))?;
                            if !res.status().is_success() {
                                return Err(format!("分块下载失败（{}）", res.status()));
                            }
                            let b = res.bytes().await.map_err(|e| e.to_string())?.to_vec();
                            if sha_hex(&b) != csha {
                                return Err("分块校验失败，文件可能被篡改，已停止安装".into());
                            }
                            b
                        }
                    };
                    out.write_all(&data).await.map_err(|e| e.to_string())?;
                    rep.done += data.len() as u64;
                    rep.emit("downloading", false);
                }
                out.flush().await.map_err(|e| e.to_string())?;
                drop(out);
                drop(old);
                rep.emit("verifying", true);
                if file_sha(&tmp).await.as_deref() != Some(want.as_str()) {
                    let _ = tokio::fs::remove_file(&tmp).await;
                    return Err(format!("{rel} 校验失败"));
                }
                tokio::fs::rename(&tmp, &target).await.map_err(|e| e.to_string())?;
                if f.get("executable").and_then(|x| x.as_bool()).unwrap_or(false) {
                    mark_exec(&target).await;
                }
            }
            launch_exec = build.get("launchExec").and_then(|x| x.as_str()).unwrap_or("").to_string();
        }
        "gnoth-package-v1" => {
            let file_name = manifest.get("fileName").and_then(|x| x.as_str()).unwrap_or("package.bin").to_string();
            let want = manifest.get("sha256").and_then(|x| x.as_str()).unwrap_or("").to_lowercase();
            let part = dir.join(".download.gnoth-part");
            let mut have = tokio::fs::metadata(&part).await.map(|m| m.len()).unwrap_or(0);
            if total > 0 && have > total {
                let _ = tokio::fs::remove_file(&part).await;
                have = 0;
            }
            if have < total || total == 0 {
                let tok = auth::access_token(state).await?;
                let mut req = state.http.get(format!("{server}/api/gnoth/v1/apps/{app_id}/builds/{build_id}/download")).bearer_auth(tok);
                if have > 0 {
                    req = req.header("Range", format!("bytes={have}-"));
                }
                let res = req.send().await.map_err(|e| format!("下载失败：{e}"))?;
                let resumed = res.status().as_u16() == 206;
                if !res.status().is_success() {
                    return Err(format!("安装包下载失败（{}）", res.status()));
                }
                if !resumed {
                    have = 0;
                }
                let mut out = tokio::fs::OpenOptions::new().create(true).write(true).append(resumed).truncate(!resumed).open(&part).await.map_err(|e| e.to_string())?;
                rep.done = have;
                let mut stream = res.bytes_stream();
                while let Some(chunk) = stream.next().await {
                    if cancel.load(Ordering::SeqCst) {
                        out.flush().await.ok();
                        return Err("已暂停，下次会从断点继续".into());
                    }
                    let chunk = chunk.map_err(|e| format!("网络中断：{e}"))?;
                    out.write_all(&chunk).await.map_err(|e| e.to_string())?;
                    rep.done += chunk.len() as u64;
                    rep.emit("downloading", false);
                }
                out.flush().await.map_err(|e| e.to_string())?;
            }
            rep.emit("verifying", true);
            if !want.is_empty() && file_sha(&part).await.as_deref() != Some(want.as_str()) {
                let _ = tokio::fs::remove_file(&part).await;
                return Err("安装包校验失败，已删除，请重试".into());
            }
            if file_name.to_lowercase().ends_with(".zip") {
                rep.emit("extracting", true);
                let part2 = part.clone();
                let dir2 = dir.clone();
                tokio::task::spawn_blocking(move || extract_zip(&part2, &dir2)).await.map_err(|e| e.to_string())??;
                let _ = tokio::fs::remove_file(&part).await;
            } else {
                let target = safe_join(&dir, &file_name)?;
                tokio::fs::rename(&part, &target).await.map_err(|e| e.to_string())?;
                mark_exec(&target).await;
            }
            launch_exec = build
                .get("launchExec")
                .and_then(|x| x.as_str())
                .filter(|s| !s.is_empty())
                .map(String::from)
                .or_else(|| manifest.get("launchExec").and_then(|x| x.as_str()).map(String::from))
                .unwrap_or(file_name);
        }
        other => return Err(format!("不认识的分发格式：{other}")),
    }

    let game = InstalledGame {
        app_id,
        title,
        build_id,
        version: build.get("version").and_then(|x| x.as_str()).unwrap_or("").to_string(),
        channel: channel_name,
        platform: plat.to_string(),
        path: dir,
        launch_exec,
        launch_args: build.get("launchArgs").and_then(|x| x.as_str()).unwrap_or("").to_string(),
        size_bytes: total,
        installed_at: now_ms(),
    };
    state.installed.lock().await.insert(app_id, game.clone());
    state.save_installed().await?;
    rep.done = rep.total;
    rep.emit("done", true);
    let _ = app.get_webview_window("main").map(|w| w.emit("library-changed", app_id));
    Ok(game)
}

fn extract_zip(zip_path: &Path, dest: &Path) -> Result<(), String> {
    let f = std::fs::File::open(zip_path).map_err(|e| e.to_string())?;
    let mut zip = zip::ZipArchive::new(f).map_err(|e| format!("解压失败：{e}"))?;
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i).map_err(|e| e.to_string())?;
        let Some(rel) = entry.enclosed_name() else { continue };
        let out = dest.join(rel);
        if entry.is_dir() {
            std::fs::create_dir_all(&out).map_err(|e| e.to_string())?;
            continue;
        }
        if let Some(p) = out.parent() {
            std::fs::create_dir_all(p).map_err(|e| e.to_string())?;
        }
        let mut w = std::fs::File::create(&out).map_err(|e| e.to_string())?;
        std::io::copy(&mut entry, &mut w).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        if let Some(mode) = entry.unix_mode() {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&out, std::fs::Permissions::from_mode(mode & 0o777));
        }
    }
    Ok(())
}
