//! 登录：OAuth 2.0 设备授权（RFC 8628），令牌存系统钥匙串，取不到钥匙串时退回本地文件（仅当前用户可读）
use crate::state::{now_ms, AppState, Tokens, CLIENT_ID, SCOPES};
use serde::Serialize;
use serde_json::{json, Value};
use tauri::State;

const KEYRING_SERVICE: &str = "top.goutoustdio.gnoth";

fn token_file(state: &AppState) -> std::path::PathBuf {
    state.config_dir.join("session.json")
}

async fn account_key(state: &AppState) -> String {
    let server = state.server().await;
    url::Url::parse(&server)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_string()))
        .unwrap_or(server)
}

pub async fn persist(state: &AppState, tokens: Option<&Tokens>) {
    let key = account_key(state).await;
    let file = token_file(state);
    match tokens {
        Some(t) => {
            let raw = serde_json::to_string(t).unwrap_or_default();
            let stored = keyring::Entry::new(KEYRING_SERVICE, &key)
                .and_then(|e| e.set_password(&raw))
                .is_ok();
            if stored {
                let _ = std::fs::remove_file(&file);
            } else {
                let _ = std::fs::write(&file, raw);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600));
                }
            }
        }
        None => {
            if let Ok(e) = keyring::Entry::new(KEYRING_SERVICE, &key) {
                let _ = e.delete_credential();
            }
            let _ = std::fs::remove_file(&file);
        }
    }
}

pub async fn restore(state: &AppState) {
    let key = account_key(state).await;
    let raw = keyring::Entry::new(KEYRING_SERVICE, &key)
        .and_then(|e| e.get_password())
        .ok()
        .or_else(|| std::fs::read_to_string(token_file(state)).ok());
    if let Some(t) = raw.and_then(|r| serde_json::from_str::<Tokens>(&r).ok()) {
        *state.tokens.lock().await = Some(t);
    }
}

fn tokens_from(v: &Value, fallback_refresh: Option<String>) -> Option<Tokens> {
    let access = v.get("access_token")?.as_str()?.to_string();
    let expires_in = v.get("expires_in").and_then(|x| x.as_u64()).unwrap_or(3600);
    Some(Tokens {
        access_token: access,
        refresh_token: v
            .get("refresh_token")
            .and_then(|x| x.as_str())
            .map(String::from)
            .or(fallback_refresh),
        expires_at: now_ms() + expires_in.saturating_sub(30) * 1000,
        scope: v.get("scope").and_then(|x| x.as_str()).unwrap_or(SCOPES).to_string(),
    })
}

/// 刷新访问令牌；refresh_token 失效时清掉登录状态
pub async fn refresh(state: &AppState) -> Result<String, String> {
    let current = state.tokens.lock().await.clone();
    let Some(t) = current else { return Err("未登录".into()) };
    let Some(rt) = t.refresh_token.clone() else { return Err("登录已过期，请重新登录".into()) };
    let server = state.server().await;
    let res = state
        .http
        .post(format!("{server}/oauth/token"))
        .form(&[("grant_type", "refresh_token"), ("refresh_token", rt.as_str()), ("client_id", CLIENT_ID)])
        .send()
        .await
        .map_err(|e| format!("网络错误：{e}"))?;
    let status = res.status();
    let body: Value = res.json().await.unwrap_or(Value::Null);
    if !status.is_success() {
        *state.tokens.lock().await = None;
        persist(state, None).await;
        return Err("登录已过期，请重新登录".into());
    }
    let nt = tokens_from(&body, Some(rt)).ok_or("令牌响应格式不对")?;
    let access = nt.access_token.clone();
    persist(state, Some(&nt)).await;
    *state.tokens.lock().await = Some(nt);
    Ok(access)
}

/// 取一个可用的访问令牌，快过期时先刷新
pub async fn access_token(state: &AppState) -> Result<String, String> {
    let t = state.tokens.lock().await.clone();
    match t {
        None => Err("未登录".into()),
        Some(t) if t.expires_at > now_ms() => Ok(t.access_token),
        Some(_) => refresh(state).await,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    logged_in: bool,
    server: String,
    user: Option<Value>,
}

#[tauri::command]
pub async fn auth_session(state: State<'_, AppState>) -> Result<Session, String> {
    let server = state.server().await;
    if state.tokens.lock().await.is_none() {
        return Ok(Session { logged_in: false, server, user: None });
    }
    let result = crate::api::request(&state, "GET", "/ping", None).await;
    if state.tokens.lock().await.is_none() {
        return Ok(Session { logged_in: false, server, user: None });
    }
    match result {
        Ok((200, v)) if v.get("authenticated").and_then(|x| x.as_bool()) == Some(true) => {
            Ok(Session { logged_in: true, server, user: v.get("user").cloned() })
        }
        Ok((200, _)) => {
            *state.tokens.lock().await = None;
            persist(&state, None).await;
            Ok(Session { logged_in: false, server, user: None })
        }
        Ok((status, v)) => Err(format!("服务器返回 {status}：{}", v.get("error").and_then(|x| x.as_str()).unwrap_or(""))),
        Err(e) => Err(e),
    }
}

#[tauri::command]
pub async fn auth_start(state: State<'_, AppState>) -> Result<Value, String> {
    let server = state.server().await;
    let res = state
        .http
        .post(format!("{server}/oauth/device_authorization"))
        .form(&[("client_id", CLIENT_ID), ("scope", SCOPES)])
        .send()
        .await
        .map_err(|e| format!("连不上服务器：{e}"))?;
    let status = res.status();
    let body: Value = res.json().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(body.get("error_description").and_then(|x| x.as_str()).unwrap_or("无法开始登录").to_string());
    }
    Ok(body)
}

/// 轮询一次设备码；返回 { status: "pending" | "slow_down" | "ok" | "denied" | "expired" }
#[tauri::command]
pub async fn auth_poll(state: State<'_, AppState>, device_code: String) -> Result<Value, String> {
    let server = state.server().await;
    let res = state
        .http
        .post(format!("{server}/oauth/token"))
        .form(&[
            ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
            ("device_code", device_code.as_str()),
            ("client_id", CLIENT_ID),
        ])
        .send()
        .await
        .map_err(|e| format!("网络错误：{e}"))?;
    let ok = res.status().is_success();
    let body: Value = res.json().await.unwrap_or(Value::Null);
    if ok {
        let t = tokens_from(&body, None).ok_or("令牌响应格式不对")?;
        persist(&state, Some(&t)).await;
        *state.tokens.lock().await = Some(t);
        return Ok(json!({ "status": "ok" }));
    }
    let err = body.get("error").and_then(|x| x.as_str()).unwrap_or("error");
    let status = match err {
        "authorization_pending" => "pending",
        "slow_down" => "slow_down",
        "access_denied" => "denied",
        "expired_token" => "expired",
        _ => "error",
    };
    Ok(json!({ "status": status, "message": body.get("error_description") }))
}

#[tauri::command]
pub async fn auth_logout(state: State<'_, AppState>) -> Result<(), String> {
    let server = state.server().await;
    let t = state.tokens.lock().await.take();
    if let Some(t) = t {
        let tok = t.refresh_token.unwrap_or(t.access_token);
        let _ = state
            .http
            .post(format!("{server}/oauth/revoke"))
            .form(&[("token", tok.as_str()), ("client_id", CLIENT_ID)])
            .send()
            .await;
    }
    persist(&state, None).await;
    Ok(())
}

/// 给前端的实时在线 WebSocket 用：带令牌的连接地址
#[tauri::command]
pub async fn presence_url(state: State<'_, AppState>) -> Result<String, String> {
    let token = access_token(&state).await?;
    let server = state.server().await;
    let ws = if let Some(rest) = server.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = server.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        server
    };
    Ok(format!("{ws}/ws/gnoth?token={}", url::form_urlencoded::byte_serialize(token.as_bytes()).collect::<String>()))
}
