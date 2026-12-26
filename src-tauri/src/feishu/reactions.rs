use super::{response, Bridge};
use crate::model::Result;
use serde_json::json;
use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};
use tauri::State;
use tokio::sync::Mutex;

// Only messages admitted by Gate can be reacted to. The renderer receives a
// short-lived reference, never a path or a reaction ID that it could replace.
#[derive(Default)]
pub(super) struct Receipts(HashMap<String, Arc<Receipt>>);

struct Receipt {
    message: String,
    at: Instant,
    current: Mutex<Option<(Status, String)>>,
}

impl Receipts {
    pub(super) fn register(&mut self, message: &str) -> Option<String> {
        if !message.starts_with("om_")
            || message.len() > 256
            || !message
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
        {
            return None;
        }
        self.0.retain(|_, r| r.at.elapsed().as_secs() < 3600);
        if self.0.len() >= 2048 {
            return None;
        }
        let key = uuid::Uuid::new_v4().simple().to_string();
        self.0.insert(
            key.clone(),
            Arc::new(Receipt {
                message: message.into(),
                at: Instant::now(),
                current: Mutex::new(None),
            }),
        );
        Some(key)
    }
    fn get(&self, key: &str) -> Result<Arc<Receipt>> {
        self.0
            .get(key)
            .filter(|r| r.at.elapsed().as_secs() < 3600)
            .cloned()
            .ok_or_else(|| "原消息已过期".into())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Working,
    Done,
    Attention,
    Failed,
}

impl Status {
    fn emoji(self) -> &'static str {
        match self {
            Self::Working => "OnIt",
            Self::Done => "CheckMark",
            Self::Attention => "Alarm",
            Self::Failed => "CrossMark",
        }
    }
}

#[tauri::command]
pub async fn feishu_react(
    state: State<'_, Bridge>,
    link: String,
    receipt: String,
    status: Status,
) -> Result<()> {
    let bot = state.active(&link)?;
    let target = bot
        .gate
        .lock()
        .map_err(|_| "连接状态异常")?
        .receipts
        .get(&receipt)?;
    let mut current = target.current.lock().await;
    if current.as_ref().is_some_and(|(old, _)| *old == status) {
        return Ok(());
    }
    let token = bot.access_token().await?;
    let mut url = reqwest::Url::parse("https://open.feishu.cn/open-apis/im/v1/messages/")
        .map_err(|_| "表情地址无效")?;
    url.path_segments_mut()
        .map_err(|_| "表情地址无效")?
        .pop_if_empty()
        .push(&target.message)
        .push("reactions");
    let timeout = Duration::from_secs(5);
    state.active(&link)?;
    let added = response(
        bot.http
            .post(url.clone())
            .timeout(timeout)
            .bearer_auth(&token)
            .json(&json!({"reaction_type":{"emoji_type":status.emoji()}})),
    )
    .await
    .and_then(|data| {
        data["data"]["reaction_id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| "表情回执缺失".into())
    });
    // Remove the previous *bot* reaction even if adding the new state failed.
    let previous = current.take();
    if let Ok(id) = &added {
        *current = Some((status, id.clone()));
    }
    if let Some((_, id)) = previous {
        url.path_segments_mut()
            .map_err(|_| "表情地址无效")?
            .push(&id);
        state.active(&link)?;
        response(bot.http.delete(url).timeout(timeout).bearer_auth(&token)).await?;
    }
    added.map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_registered_message_references_are_usable() {
        let mut records = Receipts::default();
        assert!(records.register("om_bad/../../x").is_none());
        let key = records.register("om_fixture").unwrap();
        assert!(records.get("om_fixture").is_err());
        assert_eq!(records.get(&key).unwrap().message, "om_fixture");
        assert!(Receipts::default().get(&key).is_err());
        Arc::get_mut(records.0.get_mut(&key).unwrap()).unwrap().at -= Duration::from_secs(3601);
        assert!(records.get(&key).is_err());
    }
}
