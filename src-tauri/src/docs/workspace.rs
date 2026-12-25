use crate::model::Result;
use crate::persistence::{checked_write, read_optional};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::HashSet;
use std::fs;
use std::path::Path;
use std::sync::Mutex;

const TODOS_FILE_NAME: &str = "todos.json";
const WORKSPACE_FILE: &str = "doc-workspace-v2.json";

fn parse_workspace(raw: &[u8]) -> Result<serde_json::Value> {
    let workspace: serde_json::Value =
        serde_json::from_slice(raw).map_err(|e| format!("无法解析草稿文件，已保留原文件：{e}"))?;
    if !workspace["tabs"].is_array() {
        return Err("草稿文件格式异常，已保留原文件".into());
    }
    Ok(workspace)
}

pub fn read_workspace(dir: &Path) -> Result<Option<serde_json::Value>> {
    read_optional(&dir.join(WORKSPACE_FILE))?
        .as_deref()
        .map(parse_workspace)
        .transpose()
}

pub fn write_workspace(dir: &Path, workspace: serde_json::Value) -> Result<()> {
    static WORKSPACE_LOCK: Mutex<()> = Mutex::new(());
    let _guard = WORKSPACE_LOCK.lock().map_err(|_| "草稿保存锁异常")?;
    fs::create_dir_all(dir).map_err(|e| format!("创建草稿目录失败：{e}"))?;
    let path = dir.join(WORKSPACE_FILE);
    if !workspace["tabs"].is_array() {
        return Err("无法保存格式异常的工作区".into());
    }
    let bytes = serde_json::to_vec(&workspace).map_err(|e| e.to_string())?;
    let original = read_optional(&path)?;
    if let Some(raw) = &original {
        if *raw == bytes {
            return Ok(());
        }
        parse_workspace(raw)?;
    }
    checked_write(&path, &bytes, original.as_deref())
}

const MAX_TODOS_ITEMS: usize = 5_000;
static TODOS_IO_LOCK: Mutex<()> = Mutex::new(());

/// 应用退出或自动升级重启前的屏障：确保所有在途 `write_todos` 原子重命名均已落盘完成。
pub fn flush_todos_io_barrier() {
    let _guard = TODOS_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TodoEntry {
    pub id: String,
    pub text: String,
    pub active_date: String,
    pub created_date: String,
    pub completed: bool,
    pub completed_at: Option<i64>,
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sort_order: Option<i64>,
}

/// 超过上限裁剪时 100% 保留未完成项，仅按完成时间淘汰最早的历史已完成项。
fn cap_todos_preserving_unfinished(items: &[TodoEntry], max_items: usize) -> Cow<'_, [TodoEntry]> {
    if items.len() <= max_items {
        return Cow::Borrowed(items);
    }
    let pending_count = items.iter().filter(|it| !it.completed).count();
    if pending_count >= max_items {
        return Cow::Owned(items.iter().filter(|it| !it.completed).cloned().collect());
    }
    let done_quota = max_items - pending_count;
    let mut done_indices: Vec<usize> = items
        .iter()
        .enumerate()
        .filter(|(_, it)| it.completed)
        .map(|(i, _)| i)
        .collect();
    done_indices.sort_by_key(|&i| {
        let it = &items[i];
        (it.completed_at.unwrap_or(it.created_at), it.created_at)
    });
    let drop_count = done_indices.len().saturating_sub(done_quota);
    let keep_done: HashSet<usize> = done_indices.into_iter().skip(drop_count).collect();
    let kept: Vec<TodoEntry> = items
        .iter()
        .enumerate()
        .filter(|(i, it)| !it.completed || keep_done.contains(i))
        .map(|(_, it)| it.clone())
        .collect();
    Cow::Owned(kept)
}

fn parse_todos(bytes: &[u8]) -> Result<Vec<TodoEntry>> {
    serde_json::from_slice(bytes).map_err(|e| format!("待办记录无法解析，已保留原文件：{e}"))
}

pub fn read_todos(data_dir: &Path) -> Result<Option<Vec<TodoEntry>>> {
    let _guard = TODOS_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let path = data_dir.join(TODOS_FILE_NAME);
    read_optional(&path)?
        .as_deref()
        .map(parse_todos)
        .transpose()
}

pub fn write_todos(data_dir: &Path, items: &[TodoEntry]) -> Result<()> {
    let _guard = TODOS_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    fs::create_dir_all(data_dir).map_err(|e| format!("创建数据目录失败：{e}"))?;
    let capped = cap_todos_preserving_unfinished(items, MAX_TODOS_ITEMS);
    let json = serde_json::to_string_pretty(capped.as_ref())
        .map_err(|e| format!("序列化待办记录失败：{e}"))?;
    let target = data_dir.join(TODOS_FILE_NAME);
    let original = read_optional(&target)?;
    if let Some(raw) = &original {
        parse_todos(raw)?;
        if raw == json.as_bytes() {
            return Ok(());
        }
        let backup = data_dir.join("todos.json.bak");
        checked_write(&backup, raw, read_optional(&backup)?.as_deref())?;
    }
    checked_write(&target, json.as_bytes(), original.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn todos_roundtrip_persists_cleanly() {
        let dir = tempfile::tempdir().unwrap();
        assert!(read_todos(dir.path()).unwrap().is_none());

        let sample = vec![
            TodoEntry {
                id: "t-1".into(),
                text: "完成接口联调".into(),
                active_date: "2026-12-22".into(),
                created_date: "2026-12-21".into(),
                completed: false,
                completed_at: None,
                created_at: 1797938880000,
                sort_order: Some(1797938879000),
            },
            TodoEntry {
                id: "t-2".into(),
                text: "兼容旧记录无 sortOrder 字段".into(),
                active_date: "2026-12-22".into(),
                created_date: "2026-12-22".into(),
                completed: false,
                completed_at: None,
                created_at: 1797938890000,
                sort_order: None,
            },
        ];
        write_todos(dir.path(), &sample).unwrap();
        let loaded = read_todos(dir.path()).unwrap().unwrap();
        assert_eq!(loaded, sample);
    }

    #[test]
    fn todos_cap_never_drops_unfinished_items_at_head() {
        let items = vec![
            TodoEntry {
                id: "p-top".into(),
                text: "置顶未完成项".into(),
                active_date: "2026-12-22".into(),
                created_date: "2026-12-20".into(),
                completed: false,
                completed_at: None,
                created_at: 100,
                sort_order: Some(1),
            },
            TodoEntry {
                id: "d-old-1".into(),
                text: "最早已完成 1".into(),
                active_date: "2026-12-18".into(),
                created_date: "2026-12-18".into(),
                completed: true,
                completed_at: Some(200),
                created_at: 150,
                sort_order: None,
            },
            TodoEntry {
                id: "d-old-2".into(),
                text: "较早已完成 2".into(),
                active_date: "2026-12-19".into(),
                created_date: "2026-12-19".into(),
                completed: true,
                completed_at: Some(300),
                created_at: 250,
                sort_order: None,
            },
            TodoEntry {
                id: "d-recent".into(),
                text: "最近已完成".into(),
                active_date: "2026-12-21".into(),
                created_date: "2026-12-21".into(),
                completed: true,
                completed_at: Some(900),
                created_at: 850,
                sort_order: None,
            },
            TodoEntry {
                id: "p-new".into(),
                text: "今日未完成项".into(),
                active_date: "2026-12-22".into(),
                created_date: "2026-12-22".into(),
                completed: false,
                completed_at: None,
                created_at: 1000,
                sort_order: Some(1000),
            },
        ];

        let capped = cap_todos_preserving_unfinished(&items, 3);
        let ids: Vec<&str> = capped.iter().map(|it| it.id.as_str()).collect();
        assert_eq!(ids, vec!["p-top", "d-recent", "p-new"]);
    }
}
