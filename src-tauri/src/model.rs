use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    Claude,
    Codex,
    Gemini,
}

impl Provider {
    pub fn command(self, id: &str) -> String {
        match self {
            Self::Claude => format!("claude --resume {id}"),
            Self::Codex => format!("codex resume {id}"),
            Self::Gemini => format!("gemini --resume {id}"),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub provider_id: Provider,
    pub session_id: String,
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub editable_title: Option<String>,
    #[serde(default)]
    pub content_revision: String,
    pub title_source: String,
    pub summary: Option<String>,
    pub project_dir: Option<String>,
    pub created_at: Option<i64>,
    pub last_active_at: Option<i64>,
    pub source_path: String,
    pub resume_command: String,
    pub archived: bool,
    pub running: bool,
    /// Recent file activity may belong to a CLI without an explicit session ID.
    /// Use this to guard remote resumes, never to assert that a task is running.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub possibly_running: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct PreviewMessage {
    pub role: String,
    pub ts: Option<i64>,
    pub text: String,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewRange {
    pub start: usize,
    pub end: usize,
    pub total: usize,
    pub revision: String,
    pub split: bool,
    pub recovered: bool,
    pub continues_after: bool,
    /// Page-relative offsets whose text continues the preceding message.
    pub continuations: Vec<usize>,
    pub previous_match: Option<usize>,
    pub next_match: Option<usize>,
}

#[derive(Debug, Serialize)]
pub struct Preview {
    #[serde(skip)]
    pub session_id: Option<String>,
    pub warning: Option<String>,
    pub messages: Vec<PreviewMessage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page: Option<PreviewRange>,
    pub truncated: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileArgs {
    pub session_id: String,
    pub content_revision: Option<String>,
    pub provider_id: Provider,
    pub source_path: String,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameArgs {
    pub provider_id: Provider,
    pub source_path: String,
    pub session_id: String,
    pub new_title: String,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConvertArgs {
    pub provider_id: Provider,
    #[serde(default)]
    pub target_provider: Option<Provider>,
    pub source_path: String,
    pub session_id: String,
    /// History selections pin a snapshot. A live terminal converts the current log.
    pub content_revision: Option<String>,
    pub title: Option<String>,
}

pub type Result<T> = std::result::Result<T, String>;
