//! 启动游戏：先换取 App Session Ticket 交给游戏，运行期间每分钟上报一次游玩时长
use crate::state::{AppState, InstalledGame};
use serde_json::json;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};

fn resolve_exec(g: &InstalledGame) -> Result<std::path::PathBuf, String> {
    if g.launch_exec.trim().is_empty() {
        return Err("这个版本没有设置启动文件，请联系开发者".into());
    }
    let p = g.path.join(g.launch_exec.trim());
    let canon_root = std::fs::canonicalize(&g.path).map_err(|e| e.to_string())?;
    let canon = std::fs::canonicalize(&p).map_err(|_| format!("找不到启动文件：{}", g.launch_exec))?;
    if !canon.starts_with(&canon_root) {
        return Err("启动文件不在游戏目录里，已拒绝".into());
    }
    Ok(canon)
}

#[tauri::command]
pub async fn launch_game(app: AppHandle, state: State<'_, AppState>, app_id: i64) -> Result<(), String> {
    if state.running.lock().await.contains_key(&app_id) {
        return Err("游戏已经在运行了".into());
    }
    let g = state.installed.lock().await.get(&app_id).cloned().ok_or("这个游戏还没安装")?;
    let exec = resolve_exec(&g)?;
    let (status, ticket) = crate::api::request(&state, "POST", "/tickets", Some(json!({ "appId": app_id }))).await?;
    if status >= 400 {
        return Err(ticket.get("error").and_then(|x| x.as_str()).unwrap_or("无法验证所有权").to_string());
    }
    let server = state.server().await;
    let mut cmd = tokio::process::Command::new(&exec);
    cmd.current_dir(&g.path)
        .args(g.launch_args.split_whitespace())
        .env("GNOTH_APP_ID", app_id.to_string())
        .env("GNOTH_API_BASE", format!("{server}/api/gnoth/v1"))
        .env("GNOTH_TICKET", ticket.get("ticket").and_then(|x| x.as_str()).unwrap_or(""))
        .env("GNOTH_BUILD_ID", g.build_id.to_string())
        .env("GNOTH_CHANNEL", &g.channel);
    let mut child = cmd.spawn().map_err(|e| format!("启动失败：{e}"))?;
    let pid = child.id().unwrap_or(0);
    state.running.lock().await.insert(app_id, pid);
    let _ = app.emit("game-state", json!({ "appId": app_id, "running": true, "title": g.title }));
    let _ = crate::api::request(&state, "PUT", "/presence", Some(json!({ "status": "ingame", "appId": app_id, "appTitle": g.title }))).await;

    let app2 = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app2.state::<AppState>();
        let mut last = Instant::now();
        loop {
            tokio::select! {
                _ = child.wait() => break,
                _ = tokio::time::sleep(Duration::from_secs(60)) => {
                    let delta = last.elapsed().as_secs();
                    last = Instant::now();
                    let _ = crate::api::request(&state, "POST", &format!("/apps/{app_id}/playtime/heartbeat"), Some(json!({ "deltaSeconds": delta }))).await;
                }
            }
        }
        let delta = last.elapsed().as_secs();
        if delta > 0 {
            let _ = crate::api::request(&state, "POST", &format!("/apps/{app_id}/playtime/heartbeat"), Some(json!({ "deltaSeconds": delta, "updatePresence": false }))).await;
        }
        let _ = crate::api::request(&state, "PUT", "/presence", Some(json!({ "status": "online" }))).await;
        state.running.lock().await.remove(&app_id);
        let _ = app2.emit("game-state", json!({ "appId": app_id, "running": false }));
    });
    Ok(())
}

#[tauri::command]
pub async fn running_games(state: State<'_, AppState>) -> Result<Vec<i64>, String> {
    Ok(state.running.lock().await.keys().copied().collect())
}

#[tauri::command]
pub async fn open_game_folder(app: AppHandle, state: State<'_, AppState>, app_id: i64) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let g = state.installed.lock().await.get(&app_id).cloned().ok_or("这个游戏还没安装")?;
    app.opener().open_path(g.path.to_string_lossy(), None::<&str>).map_err(|e| e.to_string())
}
