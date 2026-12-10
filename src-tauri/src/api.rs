//! 通用 Gnoth API 调用：自动带令牌，401 时刷新一次再重试
use crate::auth;
use crate::state::AppState;
use serde_json::{json, Value};
use tauri::State;

pub async fn request(state: &AppState, method: &str, path: &str, body: Option<Value>) -> Result<(u16, Value), String> {
    request_with(state, method, path, body, None).await
}

pub async fn request_with(
    state: &AppState,
    method: &str,
    path: &str,
    body: Option<Value>,
    headers: Option<std::collections::HashMap<String, String>>,
) -> Result<(u16, Value), String> {
    let server = state.server().await;
    let url = if path.starts_with("/api/") || path.starts_with("/oauth/") {
        format!("{server}{path}")
    } else {
        format!("{server}/api/gnoth/v1{path}")
    };
    let m = reqwest::Method::from_bytes(method.to_uppercase().as_bytes()).map_err(|_| "不支持的请求方法")?;
    let mut retried = false;
    loop {
        let mut req = state.http.request(m.clone(), &url);
        if let Ok(tok) = auth::access_token(state).await {
            req = req.bearer_auth(tok);
        }
        if let Some(h) = &headers {
            for (k, v) in h {
                // 只放行少数安全的自定义头
                if matches!(k.to_ascii_lowercase().as_str(), "idempotency-key" | "x-gnoth-branch-password") {
                    req = req.header(k.as_str(), v.as_str());
                }
            }
        }
        if let Some(b) = &body {
            req = req.json(b);
        }
        let res = req.send().await.map_err(|e| format!("连不上服务器：{e}"))?;
        let status = res.status().as_u16();
        if status == 401 && !retried && state.tokens.lock().await.is_some() {
            retried = true;
            if auth::refresh(state).await.is_ok() {
                continue;
            }
        }
        let text = res.text().await.unwrap_or_default();
        let v = serde_json::from_str::<Value>(&text).unwrap_or_else(|_| json!({ "raw": text }));
        return Ok((status, v));
    }
}

/// 前端调用任意 Gnoth 接口：返回 { status, data }
#[tauri::command]
pub async fn api(
    state: State<'_, AppState>,
    method: String,
    path: String,
    body: Option<Value>,
    headers: Option<std::collections::HashMap<String, String>>,
) -> Result<Value, String> {
    let (status, data) = request_with(&state, &method, &path, body, headers).await?;
    Ok(json!({ "status": status, "data": data }))
}

/// 上传云存档（二进制，乐观锁）
#[tauri::command]
pub async fn cloud_upload(
    state: State<'_, AppState>,
    app_id: i64,
    slot: String,
    file: String,
    base_revision: Option<i64>,
    force: bool,
) -> Result<Value, String> {
    let bytes = tokio::fs::read(&file).await.map_err(|e| format!("读取存档失败：{e}"))?;
    let server = state.server().await;
    let slot_enc: String = slot.split('/').map(|s| url::form_urlencoded::byte_serialize(s.as_bytes()).collect::<String>()).collect::<Vec<_>>().join("/");
    let mut url = format!("{server}/api/gnoth/v1/apps/{app_id}/cloud/{slot_enc}");
    if force {
        url.push_str("?force=1");
    }
    let tok = auth::access_token(&state).await?;
    let mut req = state.http.put(url).bearer_auth(tok).header("Content-Type", "application/octet-stream").body(bytes);
    if let Some(r) = base_revision {
        req = req.header("X-Gnoth-Base-Revision", r.to_string());
    }
    let res = req.send().await.map_err(|e| e.to_string())?;
    let status = res.status().as_u16();
    let data: Value = res.json().await.unwrap_or(Value::Null);
    Ok(json!({ "status": status, "data": data }))
}

/// 下载云存档到指定文件
#[tauri::command]
pub async fn cloud_download(state: State<'_, AppState>, app_id: i64, slot: String, file: String) -> Result<u64, String> {
    let server = state.server().await;
    let slot_enc: String = slot.split('/').map(|s| url::form_urlencoded::byte_serialize(s.as_bytes()).collect::<String>()).collect::<Vec<_>>().join("/");
    let tok = auth::access_token(&state).await?;
    let res = state
        .http
        .get(format!("{server}/api/gnoth/v1/apps/{app_id}/cloud/{slot_enc}"))
        .bearer_auth(tok)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        return Err(format!("下载失败（{}）", res.status()));
    }
    let bytes = res.bytes().await.map_err(|e| e.to_string())?;
    tokio::fs::write(&file, &bytes).await.map_err(|e| e.to_string())?;
    Ok(bytes.len() as u64)
}
