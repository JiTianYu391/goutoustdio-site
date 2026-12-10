//! 客户端全局状态与本地持久化（配置、已安装游戏索引）
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use tokio::sync::Mutex;

pub const DEFAULT_SERVER: &str = "https://goutoustdio.top";
pub const CLIENT_ID: &str = "gs_app_gnoth";
pub const SCOPES: &str = "profile gnoth.library gnoth.cloud gnoth.stats gnoth.social gnoth.store";

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub server: String,
    pub library_dir: PathBuf,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tokens {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_at: u64,
    pub scope: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledGame {
    pub app_id: i64,
    pub title: String,
    pub build_id: i64,
    pub version: String,
    pub channel: String,
    pub platform: String,
    pub path: PathBuf,
    pub launch_exec: String,
    pub launch_args: String,
    pub size_bytes: u64,
    pub installed_at: u64,
}

pub struct AppState {
    pub http: reqwest::Client,
    pub config_dir: PathBuf,
    pub config: Mutex<Config>,
    pub tokens: Mutex<Option<Tokens>>,
    pub installed: Mutex<HashMap<i64, InstalledGame>>,
    pub cancels: Mutex<HashMap<i64, Arc<AtomicBool>>>,
    pub running: Mutex<HashMap<i64, u32>>,
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn platform() -> &'static str {
    match std::env::consts::OS {
        "windows" => "windows",
        "macos" => "macos",
        _ => "linux",
    }
}

impl AppState {
    pub fn load(config_dir: PathBuf, data_dir: PathBuf) -> Self {
        let _ = std::fs::create_dir_all(&config_dir);
        let cfg_path = config_dir.join("config.json");
        let config = std::fs::read(&cfg_path)
            .ok()
            .and_then(|b| serde_json::from_slice::<Config>(&b).ok())
            .unwrap_or(Config {
                server: std::env::var("GNOTH_SERVER").unwrap_or_else(|_| DEFAULT_SERVER.into()),
                library_dir: data_dir.join("games"),
            });
        let installed = std::fs::read(config.library_dir.join("installed.json"))
            .ok()
            .and_then(|b| serde_json::from_slice::<HashMap<i64, InstalledGame>>(&b).ok())
            .unwrap_or_default();
        let http = reqwest::Client::builder()
            .user_agent(concat!("Gnoth-Desktop/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(std::time::Duration::from_secs(15))
            .build()
            .expect("http client");
        AppState {
            http,
            config_dir,
            config: Mutex::new(config),
            tokens: Mutex::new(None),
            installed: Mutex::new(installed),
            cancels: Mutex::new(HashMap::new()),
            running: Mutex::new(HashMap::new()),
        }
    }

    pub async fn save_config(&self) -> Result<(), String> {
        let cfg = self.config.lock().await.clone();
        let bytes = serde_json::to_vec_pretty(&cfg).map_err(|e| e.to_string())?;
        tokio::fs::write(self.config_dir.join("config.json"), bytes)
            .await
            .map_err(|e| e.to_string())
    }

    pub async fn save_installed(&self) -> Result<(), String> {
        let dir = self.config.lock().await.library_dir.clone();
        tokio::fs::create_dir_all(&dir).await.map_err(|e| e.to_string())?;
        let map = self.installed.lock().await.clone();
        let bytes = serde_json::to_vec_pretty(&map).map_err(|e| e.to_string())?;
        tokio::fs::write(dir.join("installed.json"), bytes)
            .await
            .map_err(|e| e.to_string())
    }

    pub async fn server(&self) -> String {
        self.config.lock().await.server.trim_end_matches('/').to_string()
    }
}
