use crate::db;
use crate::model::{Provider, Result};
use crate::storage::{self, Roots};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use uuid::Uuid;

/// Generate an RFC 9562 time-ordered UUIDv7 matching modern Codex thread ID conventions.
pub(super) fn mint_codex_uuid(now_ms: i64) -> String {
    let ts = now_ms.max(0) as u64;
    let mut bytes = *Uuid::new_v4().as_bytes();
    bytes[0] = ((ts >> 40) & 0xff) as u8;
    bytes[1] = ((ts >> 32) & 0xff) as u8;
    bytes[2] = ((ts >> 24) & 0xff) as u8;
    bytes[3] = ((ts >> 16) & 0xff) as u8;
    bytes[4] = ((ts >> 8) & 0xff) as u8;
    bytes[5] = (ts & 0xff) as u8;
    bytes[6] = (bytes[6] & 0x0f) | 0x70;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Uuid::from_bytes(bytes).to_string()
}

pub(super) fn latest_headers(roots: &Roots, provider: Provider, cwd: &str) -> Vec<Value> {
    let mut paths: Vec<_> = roots
        .session_roots(provider)
        .iter()
        .flat_map(|r| storage::files(r))
        .filter(|p| p.extension().is_some_and(|e| e == "jsonl" || e == "zst"))
        .collect();
    paths.sort_by_cached_key(|p| {
        std::cmp::Reverse(fs::metadata(p).ok().and_then(|m| m.modified().ok()))
    });
    for p in paths.into_iter().take(10) {
        if let Ok(lines) = storage::head(&p, 40) {
            if lines.iter().any(|v| {
                v["cwd"]
                    .as_str()
                    .or_else(|| v["payload"]["cwd"].as_str())
                    .is_some_and(|dir| {
                        storage::normalize_dir_key(dir) == storage::normalize_dir_key(cwd)
                    })
            }) {
                return lines;
            }
        }
    }
    vec![]
}

pub(super) fn resolve_claude_project_dir(roots: &Roots, cwd: &str) -> PathBuf {
    let projects_root = roots.claude.join("projects");
    let target_key = storage::normalize_dir_key(cwd);
    if let Ok(entries) = fs::read_dir(&projects_root) {
        for entry in entries.flatten() {
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            let Ok(sub_entries) = fs::read_dir(&dir) else {
                continue;
            };
            for f in sub_entries.flatten() {
                let p = f.path();
                let name = p.file_name().unwrap_or_default().to_string_lossy();
                if !name.ends_with(".jsonl") || name.starts_with("agent-") {
                    continue;
                }
                if let Ok(lines) = storage::head(&p, 40) {
                    if let Some(found) = lines.iter().find_map(|v| v["cwd"].as_str()) {
                        if storage::normalize_dir_key(found) == target_key {
                            return dir;
                        }
                        break;
                    }
                }
            }
        }
    }
    let escaped: String = cwd
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    projects_root.join(escaped)
}

pub(super) struct CodexCopyMeta<'a> {
    pub(super) id: &'a str,
    pub(super) file: &'a Path,
    pub(super) cwd: &'a str,
    pub(super) title: &'a str,
    pub(super) first_user_message: &'a str,
    pub(super) originator: &'a str,
    pub(super) version: &'a str,
    pub(super) model_provider: &'a str,
    pub(super) model: &'a str,
    pub(super) approval_mode: &'a str,
    pub(super) sandbox_policy_json: &'a str,
    pub(super) now_ms: i64,
}

pub(super) fn register_codex_copy(
    roots: &Roots,
    meta: &CodexCopyMeta<'_>,
    warnings: &mut Vec<String>,
) -> Result<()> {
    // Use `history_mode: "legacy"` because `paginated` requires pre-projected rows in
    // `thread_history_1.sqlite`; `legacy` instructs Codex to load directly from `rollout_path`.
    let row = json!({
        "id": meta.id,
        "rollout_path": meta.file.to_string_lossy(),
        "created_at": meta.now_ms / 1000,
        "updated_at": meta.now_ms / 1000,
        "source": "cli",
        "model_provider": meta.model_provider,
        "cwd": meta.cwd,
        "title": meta.title,
        "name": meta.title,
        "sandbox_policy": meta.sandbox_policy_json,
        "approval_mode": meta.approval_mode,
        "tokens_used": 0,
        "has_user_event": 1,
        "archived": 0,
        "cli_version": meta.version,
        "first_user_message": meta.first_user_message,
        "memory_mode": "enabled",
        "model": meta.model,
        "reasoning_effort": "medium",
        "created_at_ms": meta.now_ms,
        "updated_at_ms": meta.now_ms,
        "thread_source": "user",
        "preview": meta.first_user_message,
        "recency_at": meta.now_ms / 1000,
        "recency_at_ms": meta.now_ms,
        "history_mode": "legacy",
        "originator": meta.originator,
    });
    let (registered, errors) = db::register(roots, &row);
    if registered == 0 && roots.db_paths().iter().any(|p| p.exists()) {
        // Only remove the newly created unregistered copy, never the source.
        let cleanup = fs::remove_file(meta.file);
        return Err(format!(
            "Codex 数据库注册失败，{}：{}",
            if cleanup.is_ok() {
                "已撤销本次副本"
            } else {
                "副本保留在目标会话目录"
            },
            errors.join("；")
        ));
    }
    if registered == 0 {
        warnings.push(
            "未找到 Codex 状态数据库；副本已生成，需由 Codex 扫描发现。如无法恢复，请先运行一次 Codex 后再操作。"
                .into(),
        );
    }
    warnings.extend(errors.into_iter().map(|s| format!("部分数据库未注册：{s}")));
    if let Err(e) = storage::append_limited(
        &roots.codex.join("session_index.jsonl"),
        &json!({"id":meta.id,"thread_name":meta.title,"updated_at":storage::iso(Some(meta.now_ms))}),
        storage::MAX_HISTORY,
    ) {
        warnings.push(format!("副本已生成，标题索引写入失败：{e}"));
    }
    Ok(())
}

pub(super) fn stamp(lines: &mut Vec<Value>, kind: &str, payload: Value, ts: Option<i64>) {
    lines.push(
        json!({"type":kind,"payload":payload,"timestamp":storage::iso(ts),"ordinal":lines.len()}),
    );
}

pub(super) fn default_codex_policies(baseline: &[Value], config: &toml::Value) -> (String, Value) {
    let baseline_turn = baseline
        .iter()
        .find(|v| v["type"] == "turn_context")
        .map(|v| &v["payload"]);
    let approval = config
        .get("approval_policy")
        .and_then(toml::Value::as_str)
        .or_else(|| baseline_turn.and_then(|p| p["approval_policy"].as_str()))
        .unwrap_or("on-request")
        .to_owned();
    let sandbox = baseline_turn
        .and_then(|p| p.get("sandbox_policy"))
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| {
            json!({
                "type": "workspace-write",
                "network_access": false,
                "exclude_tmpdir_env_var": false,
                "exclude_slash_tmp": false,
            })
        });
    (approval, sandbox)
}
