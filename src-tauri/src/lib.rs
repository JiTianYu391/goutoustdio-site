mod api;
mod auth;
mod depot;
mod launcher;
mod state;

use serde_json::json;
use state::{platform, AppState};
use tauri::{Emitter, Manager, State};

#[tauri::command]
async fn get_settings(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let cfg = state.config.lock().await.clone();
    Ok(json!({
        "server": cfg.server,
        "libraryDir": cfg.library_dir,
        "platform": platform(),
        "version": env!("CARGO_PKG_VERSION"),
    }))
}

#[tauri::command]
async fn set_settings(state: State<'_, AppState>, server: Option<String>, library_dir: Option<String>) -> Result<(), String> {
    {
        let mut cfg = state.config.lock().await;
        if let Some(s) = server {
            let s = s.trim().trim_end_matches('/').to_string();
            let u = url::Url::parse(&s).map_err(|_| "服务器地址格式不对")?;
            let local = matches!(u.host_str(), Some("localhost") | Some("127.0.0.1"));
            if u.scheme() != "https" && !local {
                return Err("服务器地址必须是 https（本机调试除外）".into());
            }
            cfg.server = s;
        }
        if let Some(d) = library_dir {
            cfg.library_dir = std::path::PathBuf::from(d);
        }
    }
    state.save_config().await?;
    *state.tokens.lock().await = None;
    auth::restore(&state).await;
    Ok(())
}

fn forward_deep_links(app: &tauri::AppHandle, urls: Vec<String>) {
    for u in urls {
        if u.starts_with("gnoth://") {
            let _ = app.emit("deep-link", u);
        }
    }
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// gimg:// 协议：替网页从 Gnoth 服务器取封面、截图和登录二维码。
/// 服务器给图片加了 Cross-Origin-Resource-Policy: same-origin，webview 直接跨域加载会被拦，所以走 Rust 转一下。
/// 只放行媒体和二维码两个路径，避免变成任意代理。
fn image_protocol(app: &tauri::AppHandle, req: tauri::http::Request<Vec<u8>>, responder: tauri::UriSchemeResponder) {
    let path_q = req
        .uri()
        .path_and_query()
        .map(|p| p.as_str().to_string())
        .unwrap_or_default();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let fail = |code: u16| tauri::http::Response::builder().status(code).body(Vec::new()).unwrap();
        let allowed = (path_q.starts_with("/api/gnoth/v1/media/") || path_q.starts_with("/oauth/device/qr?")) && !path_q.contains("..");
        if !allowed {
            return responder.respond(fail(403));
        }
        let state = app.state::<AppState>();
        let url = format!("{}{}", state.server().await, path_q);
        let res = match state.http.get(url).send().await {
            Ok(r) if r.status().is_success() => r,
            Ok(r) => return responder.respond(fail(r.status().as_u16())),
            Err(_) => return responder.respond(fail(502)),
        };
        let ctype = res
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("application/octet-stream")
            .to_string();
        if !ctype.starts_with("image/") {
            return responder.respond(fail(415));
        }
        let cache = if path_q.starts_with("/oauth/") { "no-store" } else { "max-age=86400" };
        match res.bytes().await {
            Ok(b) => responder.respond(
                tauri::http::Response::builder()
                    .header("Content-Type", ctype)
                    .header("Cache-Control", cache)
                    .header("X-Content-Type-Options", "nosniff")
                    .body(b.to_vec())
                    .unwrap(),
            ),
            Err(_) => responder.respond(fail(502)),
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            forward_deep_links(app, argv.into_iter().filter(|a| a.starts_with("gnoth://")).collect());
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .register_asynchronous_uri_scheme_protocol("gimg", |ctx, req, responder| {
            image_protocol(ctx.app_handle(), req, responder)
        })
        .setup(|app| {
            let config_dir = app.path().app_config_dir()?;
            let data_dir = app.path().app_data_dir()?;
            let st = AppState::load(config_dir, data_dir);
            tauri::async_runtime::block_on(auth::restore(&st));
            app.manage(st);

            #[cfg(any(windows, target_os = "linux"))]
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                let _ = app.deep_link().register_all();
            }
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                let handle = app.handle().clone();
                app.deep_link().on_open_url(move |event| {
                    forward_deep_links(&handle, event.urls().iter().map(|u| u.to_string()).collect());
                });
                if let Ok(Some(urls)) = app.deep_link().get_current() {
                    let handle = app.handle().clone();
                    let list: Vec<String> = urls.iter().map(|u| u.to_string()).collect();
                    // 等页面加载好再转发启动时带进来的链接
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
                        forward_deep_links(&handle, list);
                    });
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_settings,
            set_settings,
            auth::auth_session,
            auth::auth_start,
            auth::auth_poll,
            auth::auth_logout,
            auth::presence_url,
            api::api,
            api::cloud_upload,
            api::cloud_download,
            depot::installed_games,
            depot::install_game,
            depot::cancel_install,
            depot::uninstall_game,
            launcher::launch_game,
            launcher::running_games,
            launcher::open_game_folder,
        ])
        .run(tauri::generate_context!())
        .expect("Gnoth 启动失败");
}
