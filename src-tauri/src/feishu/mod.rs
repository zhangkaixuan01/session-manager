mod credentials;
pub mod image;
mod inbound;
mod post;
mod protocol;
pub mod reactions;
mod socket;

use crate::model::Result;
use inbound::Gate;
use reqwest::Client;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{ipc::Channel, State};
use tokio::sync::Mutex as AsyncMutex;

#[derive(Default)]
pub struct Bridge {
    connection: Mutex<Option<Connection>>,
    // Serialize lifecycle changes, including potentially slow keychain prompts.
    changes: AsyncMutex<()>,
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Settings {
    projects: Vec<String>,
    share_todos: bool,
    preview: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    allow_prompts: Option<bool>,
}

impl Settings {
    fn prompts_enabled(&self) -> bool {
        // Older profiles used one opt-in for both reply excerpts and questions.
        self.allow_prompts.unwrap_or(self.preview)
    }
}

struct Connection {
    api: Arc<Bot>,
    task: tauri::async_runtime::JoinHandle<()>,
}
impl Drop for Connection {
    fn drop(&mut self) {
        self.task.abort();
    }
}

struct Bot {
    link: String,
    id: String,
    secret: String,
    settings: Settings,
    http: Client,
    gate: Mutex<Gate>,
    token: AsyncMutex<Option<(String, Instant)>>,
}

async fn response(request: reqwest::RequestBuilder) -> Result<Value> {
    let reply = request
        .send()
        .await
        .map_err(|_| "飞书网络请求失败，请检查网络")?;
    let data = reply
        .json::<Value>()
        .await
        .map_err(|_| "飞书响应格式异常")?;
    if data["code"] != 0 {
        return Err(format!(
            "飞书接口错误 {}，请核对凭证、权限和应用发布范围",
            data["code"].as_i64().unwrap_or(-1)
        ));
    }
    Ok(data)
}

impl Bot {
    async fn access_token(&self) -> Result<String> {
        let mut cache = self.token.lock().await;
        if let Some((token, until)) = &*cache {
            if *until > Instant::now() {
                return Ok(token.clone());
            }
        }
        let result = response(
            self.http
                .post("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal")
                .json(&json!({"app_id":self.id,"app_secret":self.secret})),
        )
        .await?;
        let token = result["tenant_access_token"]
            .as_str()
            .ok_or("飞书授权失败")?
            .to_string();
        let ttl = result["expire"]
            .as_u64()
            .unwrap_or(3600)
            .min(7200)
            .saturating_sub(120);
        *cache = Some((token.clone(), Instant::now() + Duration::from_secs(ttl)));
        Ok(token)
    }

    fn owner(&self) -> Result<String> {
        self.gate
            .lock()
            .map_err(|_| "配对状态异常")?
            .owner
            .clone()
            .ok_or_else(|| "请先配对".into())
    }
}

fn validate(app_id: &str, secret: &str, settings: &Settings) -> Result<()> {
    if !app_id.starts_with("cli_")
        || app_id.len() > 128
        || secret.trim().is_empty()
        || secret.len() > 256
    {
        return Err("请检查 App ID 和 App Secret".into());
    }
    if settings.projects.iter().any(|dir| dir.trim().is_empty()) {
        return Err("授权项目目录不能为空".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn feishu_connect(
    state: State<'_, Bridge>,
    link: String,
    app_id: String,
    secret: String,
    settings: Settings,
    on_event: Channel<Value>,
) -> Result<()> {
    validate(&app_id, &secret, &settings)?;
    // An owner may subsequently revoke every grant while keeping the pairing.
    if !settings.share_todos && settings.projects.is_empty() {
        return Err("请授权项目目录或每日待办".into());
    }
    let _guard = state.changes.lock().await;
    state.start(link, app_id, secret, settings, Gate::new(), on_event)
}

#[tauri::command]
pub fn feishu_refresh_pairing(state: State<'_, Bridge>, link: String) -> Result<Value> {
    state
        .active(&link)?
        .gate
        .lock()
        .map_err(|_| "配对状态异常")?
        .pairing()
        .ok_or_else(|| "该连接已完成配对。".into())
}

// A local namespace for read-only task hints, never an authorization token.
// Keep the app secret out of both the digest input and the IPC response.
fn recovery_key(id: &str, owner: &str, settings: &Settings) -> Result<String> {
    let scope = serde_json::to_vec(&(id, owner, settings)).map_err(|_| "飞书授权范围无效")?;
    Ok(format!("{:x}", Sha256::digest(scope)))
}

#[tauri::command]
pub async fn feishu_remember(state: State<'_, Bridge>, link: String) -> Result<String> {
    let _guard = state.changes.lock().await;
    let bot = state.active(&link)?;
    let owner = bot.owner()?;
    let key = recovery_key(&bot.id, &owner, &bot.settings)?;
    credentials::save(credentials::Profile {
        owner,
        id: bot.id.clone(),
        secret: bot.secret.clone(),
        settings: bot.settings.clone(),
    })
    .await?;
    Ok(key)
}

#[tauri::command]
pub async fn feishu_reconfigure(
    state: State<'_, Bridge>,
    link: String,
    next_link: String,
    settings: Settings,
    on_event: Channel<Value>,
) -> Result<()> {
    let _guard = state.changes.lock().await;
    let bot = state.active(&link)?;
    if next_link.is_empty() || next_link == link {
        return Err("请重新连接飞书".into());
    }
    validate(&bot.id, &bot.secret, &settings)?;
    let gate = bot
        .gate
        .lock()
        .map_err(|_| "配对状态异常")?
        .reconfigured(chrono::Utc::now().timestamp_millis())
        .ok_or("请先配对")?;
    // Discard outstanding callbacks, receipts and the old socket together.
    // Old senders must fail active(&link) even if the owner did not change.
    state.start(
        next_link,
        bot.id.clone(),
        bot.secret.clone(),
        settings,
        gate,
        on_event,
    )
}

#[tauri::command]
pub async fn feishu_restore(
    state: State<'_, Bridge>,
    link: String,
    on_event: Channel<Value>,
) -> Result<Value> {
    let _guard = state.changes.lock().await;
    let profile = credentials::load().await?;
    let key = recovery_key(&profile.id, &profile.owner, &profile.settings)?;
    let gate = Gate::restored(profile.owner, chrono::Utc::now().timestamp_millis());
    state.start(
        link,
        profile.id,
        profile.secret,
        profile.settings.clone(),
        gate,
        on_event,
    )?;
    Ok(json!({ "settings": profile.settings, "recoveryKey": key }))
}

#[tauri::command]
pub async fn feishu_disconnect(state: State<'_, Bridge>, forget: bool) -> Result<()> {
    let _guard = state.changes.lock().await;
    state.connection.lock().map_err(|_| "连接状态异常")?.take();
    if forget {
        credentials::forget().await?;
    }
    Ok(())
}

impl Bridge {
    fn start(
        &self,
        link: String,
        app_id: String,
        secret: String,
        settings: Settings,
        gate: Gate,
        on_event: Channel<Value>,
    ) -> Result<()> {
        let http = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(12))
            .build()
            .map_err(|_| "网络初始化失败")?;
        let mut slot = self.connection.lock().map_err(|_| "连接状态异常")?;
        slot.take();
        let api = Arc::new(Bot {
            link,
            id: app_id,
            secret,
            settings,
            http,
            gate: Mutex::new(gate),
            token: AsyncMutex::new(None),
        });
        let task = tauri::async_runtime::spawn(socket::run(Arc::clone(&api), on_event));
        *slot = Some(Connection { api, task });
        Ok(())
    }

    fn active(&self, link: &str) -> Result<Arc<Bot>> {
        self.connection
            .lock()
            .map_err(|_| "连接状态异常")?
            .as_ref()
            .filter(|s| s.api.link == link)
            .map(|s| s.api.clone())
            .ok_or_else(|| "飞书连接已失效".into())
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)] // Keep the existing Tauri named arguments compatible.
pub async fn feishu_send(
    state: State<'_, Bridge>,
    link: String,
    card: Option<Value>,
    post: Option<Value>,
    update: Option<String>,
    fallback: String,
    update_only: Option<bool>,
    uuid: Option<String>,
) -> Result<Value> {
    let bot = state.active(&link)?;
    let recipient = bot.owner()?;
    let (card, mut rich) = post::select(card.as_ref(), post.as_ref());
    let content = serde_json::to_string(&card).map_err(|_| "卡片格式错误")?;
    let edit = update.and_then(|id| bot.gate.lock().ok()?.take_update(&id));
    let mut token = bot.access_token().await?;
    // Plain replies can also originate from a button. Consume its token,
    // but never try to edit the source card into a text message.
    if let (Some(ticket), Some(card)) = (edit, card) {
        state.active(&link)?;
        let result = response(
            bot.http
                .post("https://open.feishu.cn/open-apis/interactive/v1/card/update")
                .timeout(Duration::from_secs(4))
                .bearer_auth(&token)
                .json(&json!({"token":ticket,"card":card})),
        )
        .await;
        if result.is_ok() {
            return Ok(json!({"status":"updated"}));
        }
    }
    // A consumed input or selection can be collapsed in place. Never send
    // a new acknowledgement if the token expired or the edit failed.
    if update_only == Some(true) {
        return Ok(json!({"status":"skipped"}));
    }
    // Retrying delivery must never execute the action twice. Reuse the UUID
    // for transport retries. Rejected or oversized cards fall back to text.
    let mut interactive = card.is_some() && content.len() <= 28_000;
    let uuid = uuid
        .as_deref()
        .map(uuid::Uuid::parse_str)
        .transpose()
        .map_err(|_| "无效的投递编号")?
        .unwrap_or_else(uuid::Uuid::new_v4);
    for attempt in 0..3 {
        state.active(&link)?;
        let (kind, body) = if interactive {
            ("interactive", content.clone())
        } else {
            post::body(rich.as_deref(), &fallback)
        };
        let message =
            json!({"receive_id":recipient,"msg_type":kind,"content":body,"uuid":uuid.to_string()});
        let result = response(
            bot.http
                .post("https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=open_id")
                .bearer_auth(&token)
                .json(&message),
        )
        .await;
        match result {
            Ok(reply) => {
                return Ok(json!({
                    "status": if interactive { "sent" } else { "text" },
                    "messageId":reply["data"]["message_id"]
                }))
            }
            Err(e) if attempt == 0 && (e.contains("99991663") || e.contains("99991668")) => {
                *bot.token.lock().await = None;
                token = bot.access_token().await?;
            }
            Err(e) if interactive && e.starts_with("飞书接口错误 23") => {
                interactive = false;
            }
            Err(e) if rich.is_some() && post::rejected(&e) => {
                rich = None;
            }
            Err(e) if attempt == 0 && (e.contains("网络请求失败") || e.contains("99991400")) =>
            {
                tokio::time::sleep(Duration::from_millis(900)).await;
            }
            Err(e) => return Err(e),
        }
    }
    Err("飞书消息未送达，请检查网络和发消息权限".into())
}

#[derive(serde::Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum Input {
    Paste(String),
    Task {
        message: String,
        #[serde(rename = "imageId")]
        image_id: Option<String>,
    },
}

#[tauri::command]
pub async fn feishu_input(
    state: State<'_, Bridge>,
    pty: State<'_, crate::SharedPty>,
    link: String,
    pane_id: String,
    generation: String,
    text: Option<Input>,
    on_prompt: Channel<Value>,
) -> Result<String> {
    let bot = state.active(&link)?;
    bot.owner()?;
    let key = uuid::Uuid::new_v4().to_string();
    let turn = crate::pty::claude_hook::Turn {
        preview: bot.settings.preview,
        allow_prompts: bot.settings.prompts_enabled(),
        link,
        key: key.clone(),
        events: on_prompt,
    };
    let projects = &bot.settings.projects;
    match text {
        Some(Input::Task { message, image_id }) => {
            let image = if let Some(id) = image_id {
                Some(image::inline(&state, &bot, &id).await?)
            } else {
                None
            };
            pty.send_agent(&pane_id, &generation, projects, &message, image, turn)?
        }
        Some(Input::Paste(text)) => {
            pty.remote_input(&pane_id, &generation, projects, Some(&text), None)
                .await?
        }
        None => {
            pty.remote_input(
                &pane_id,
                &generation,
                projects,
                None,
                bot.settings.prompts_enabled().then_some(turn),
            )
            .await?
        }
    }
    Ok(key)
}

#[tauri::command]
pub async fn feishu_control(
    state: State<'_, Bridge>,
    pty: State<'_, crate::SharedPty>,
    link: String,
    pane_id: String,
    generation: String,
    action: crate::pty::claude_hook::Control,
) -> Result<()> {
    let bot = state.active(&link)?;
    bot.owner()?;
    pty.remote_control(&pane_id, &generation, &bot.settings.projects, &link, action)
        .await
}

#[cfg(test)]
mod recovery_tests {
    use super::*;

    #[test]
    fn recovery_is_scoped_to_the_same_bot_owner_and_grants() {
        let mut grants = Settings {
            projects: vec!["/example".into()],
            share_todos: false,
            preview: false,
            allow_prompts: None,
        };
        let key = recovery_key("cli_app", "owner", &grants).unwrap();
        assert_eq!(key.len(), 64);
        assert_eq!(key, recovery_key("cli_app", "owner", &grants).unwrap());
        assert_ne!(key, recovery_key("cli_other", "owner", &grants).unwrap());
        assert_ne!(key, recovery_key("cli_app", "other", &grants).unwrap());
        grants.allow_prompts = Some(true);
        assert_ne!(key, recovery_key("cli_app", "owner", &grants).unwrap());
        grants.allow_prompts = None;
        grants.projects.clear();
        assert_ne!(key, recovery_key("cli_app", "owner", &grants).unwrap());
    }
}
