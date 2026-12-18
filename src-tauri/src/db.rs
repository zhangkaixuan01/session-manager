use crate::{
    model::Result,
    storage::{self, Roots},
};
use chrono::Utc;
use rusqlite::{types::Value as SqlValue, Connection, OpenFlags};
use serde_json::Value;
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};

type FileStamp = (PathBuf, Option<u64>, Option<SystemTime>);

#[derive(Default)]
pub struct TitleCache {
    stamps: Vec<FileStamp>,
    titles: HashMap<String, String>,
}

impl TitleCache {
    pub fn invalidate(&mut self) {
        self.stamps.clear();
    }
}

fn stamp_of(p: &Path) -> FileStamp {
    match fs::metadata(p) {
        Ok(m) => (p.to_path_buf(), Some(m.len()), m.modified().ok()),
        Err(_) => (p.to_path_buf(), None, None),
    }
}

fn collect_stamps(roots: &Roots) -> Vec<FileStamp> {
    let mut stamps = vec![stamp_of(&roots.codex.join("session_index.jsonl"))];
    for db_path in roots.db_paths() {
        let wal = PathBuf::from(format!("{}-wal", db_path.display()));
        stamps.push(stamp_of(&db_path));
        stamps.push(stamp_of(&wal));
    }
    stamps
}

fn open(path: &Path, write: bool) -> Result<Connection> {
    let flags = if write {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    } else {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    };
    let db = Connection::open_with_flags(path, flags).map_err(|e| e.to_string())?;
    db.busy_timeout(Duration::from_millis(500))
        .map_err(|e| e.to_string())?;
    Ok(db)
}

fn columns(db: &Connection) -> Result<Vec<String>> {
    let mut stmt = db
        .prepare("PRAGMA table_info(threads)")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| r.get(1))
        .map_err(|e| e.to_string())?;
    Ok(rows.filter_map(std::result::Result::ok).collect())
}

pub fn titles_cached(roots: &Roots, cache: &mut TitleCache) -> HashMap<String, String> {
    let stamps = collect_stamps(roots);
    if !cache.stamps.is_empty() && cache.stamps == stamps {
        return cache.titles.clone();
    }
    let fresh = titles(roots);
    cache.stamps = stamps;
    cache.titles = fresh.clone();
    fresh
}

pub fn titles(roots: &Roots) -> HashMap<String, String> {
    let mut map: HashMap<String, (i64, String)> = HashMap::new();
    for row in storage::history(&roots.codex.join("session_index.jsonl")).unwrap_or_default() {
        if let (Some(id), Some(title)) = (row["id"].as_str(), row["thread_name"].as_str()) {
            merge(
                &mut map,
                id.into(),
                title.into(),
                storage::timestamp(&row["updated_at"]).unwrap_or(0),
            );
        }
    }
    for path in roots.db_paths() {
        let Ok(db) = open(&path, false) else {
            continue;
        };
        let cols = columns(&db).unwrap_or_default();
        let has_name = cols.iter().any(|c| c == "name");
        let has_first = cols.iter().any(|c| c == "first_user_message");
        let ts_expr = if cols.iter().any(|c| c == "updated_at_ms") {
            "COALESCE(updated_at_ms, updated_at)"
        } else {
            "updated_at"
        };
        let name_expr = if has_name { "name" } else { "NULL" };
        let first_expr = if has_first {
            "first_user_message"
        } else {
            "NULL"
        };
        let sql = format!("SELECT id, {name_expr}, title, {first_expr}, {ts_expr} FROM threads");
        let Ok(mut stmt) = db.prepare(&sql) else {
            continue;
        };
        let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(1).unwrap_or(None),
                r.get::<_, Option<String>>(2).unwrap_or(None),
                r.get::<_, Option<String>>(3).unwrap_or(None),
                r.get::<_, i64>(4).unwrap_or(0),
            ))
        }) else {
            continue;
        };
        for (id, custom_name, raw_title, first_msg, ts) in rows.flatten() {
            let effective = custom_name.filter(|s| !s.trim().is_empty()).or_else(|| {
                let t = raw_title.filter(|s| !s.trim().is_empty())?;
                if first_msg.as_deref().is_some_and(|f| f.trim() == t.trim()) {
                    None
                } else {
                    Some(t)
                }
            });
            if let Some(chosen) = effective {
                merge(
                    &mut map,
                    id,
                    chosen,
                    if ts < 10_000_000_000 { ts * 1000 } else { ts },
                );
            }
        }
    }
    map.into_iter().map(|(k, (_, v))| (k, v)).collect()
}

fn merge(map: &mut HashMap<String, (i64, String)>, id: String, title: String, ts: i64) {
    if !title.trim().is_empty() && map.get(&id).is_none_or(|(old, _)| ts >= *old) {
        map.insert(id, (ts, title));
    }
}

pub fn rename(roots: &Roots, id: &str, title: &str) -> bool {
    let now_ms = Utc::now().timestamp_millis();
    let now_sec = now_ms / 1000;
    let mut any = false;
    for path in roots.db_paths().into_iter().filter(|p| p.exists()) {
        if let Ok(db) = open(&path, true) {
            let cols = columns(&db).unwrap_or_default();
            let mut sets = vec!["title = ?"];
            let mut params: Vec<SqlValue> = vec![SqlValue::Text(title.to_owned())];
            if cols.iter().any(|c| c == "name") {
                sets.push("name = ?");
                params.push(SqlValue::Text(title.to_owned()));
            }
            if cols.iter().any(|c| c == "updated_at") {
                sets.push("updated_at = ?");
                params.push(SqlValue::Integer(now_sec));
            }
            if cols.iter().any(|c| c == "updated_at_ms") {
                sets.push("updated_at_ms = ?");
                params.push(SqlValue::Integer(now_ms));
            }
            params.push(SqlValue::Text(id.to_owned()));
            let sql = format!("UPDATE threads SET {} WHERE id = ?", sets.join(", "));
            any |= db
                .execute(&sql, rusqlite::params_from_iter(params))
                .is_ok_and(|n| n > 0);
        }
    }
    any
}

// Insert only known columns; never replace an existing thread or create a CLI-owned database.
pub fn register(roots: &Roots, row: &Value) -> (usize, Vec<String>) {
    let mut count = 0;
    let mut errors = Vec::new();
    for path in roots.db_paths().into_iter().filter(|p| p.exists()) {
        let result = (|| -> Result<()> {
            let db = open(&path, true)?;
            let cols: Vec<_> = columns(&db)?
                .into_iter()
                .filter(|c| row.get(c).is_some())
                .collect();
            if cols.is_empty() {
                return Err("threads 表结构不受支持".into());
            }
            let names = cols
                .iter()
                .map(|c| format!("\"{}\"", c.replace('"', "\"\"")))
                .collect::<Vec<_>>()
                .join(",");
            let values: Vec<SqlValue> = cols
                .iter()
                .map(|c| match &row[c] {
                    Value::String(s) => SqlValue::Text(s.clone()),
                    Value::Number(n) => SqlValue::Integer(n.as_i64().unwrap_or(0)),
                    Value::Bool(b) => SqlValue::Integer(i64::from(*b)),
                    _ => SqlValue::Null,
                })
                .collect();
            db.execute(
                &format!(
                    "INSERT INTO threads ({names}) VALUES ({})",
                    vec!["?"; cols.len()].join(",")
                ),
                rusqlite::params_from_iter(values),
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })();
        match result {
            Ok(()) => count += 1,
            Err(e) => errors.push(format!("{}：{e}", path.display())),
        }
    }
    (count, errors)
}
