mod records;
pub use records::{
    claude_markers, head, head_skipping, history, read_lines, reader, strict_history, tail,
    Records, MAX_HISTORY,
};

use crate::model::{Provider, Result};
use chrono::{DateTime, Utc};
use serde_json::Value;
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub struct Roots {
    pub claude: PathBuf,
    pub codex: PathBuf,
    pub gemini: PathBuf,
    pub sqlite_home: Option<PathBuf>,
}

impl Roots {
    pub fn discover() -> Result<Self> {
        let home = dirs::home_dir().ok_or("找不到当前用户目录")?;
        Ok(Self {
            claude: env::var_os("CLAUDE_CONFIG_DIR")
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".claude")),
            codex: env::var_os("CODEX_HOME")
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".codex")),
            gemini: env::var_os("GEMINI_CLI_HOME")
                .filter(|s| !s.is_empty())
                .map(|h| PathBuf::from(h).join(".gemini"))
                .unwrap_or_else(|| home.join(".gemini")),
            sqlite_home: env::var_os("CODEX_SQLITE_HOME")
                .filter(|s| !s.is_empty())
                .map(PathBuf::from),
        })
    }

    pub fn session_roots(&self, provider: Provider) -> Vec<PathBuf> {
        match provider {
            Provider::Claude => vec![self.claude.join("projects")],
            Provider::Codex => vec![
                self.codex.join("sessions"),
                self.codex.join("archived_sessions"),
            ],
            Provider::Gemini => vec![self.gemini.join("tmp")],
        }
    }

    pub fn db_paths(&self) -> Vec<PathBuf> {
        let mut paths = vec![
            self.codex.join("state_5.sqlite"),
            self.codex.join("sqlite/state_5.sqlite"),
        ];
        if let Ok(text) = fs::read_to_string(self.codex.join("config.toml")) {
            if let Ok(config) = toml::from_str::<toml::Value>(&text) {
                if let Some(dir) = config.get("sqlite_home").and_then(toml::Value::as_str) {
                    let p = PathBuf::from(dir);
                    paths.push(
                        if p.is_absolute() {
                            p
                        } else {
                            self.codex.join(p)
                        }
                        .join("state_5.sqlite"),
                    );
                }
            }
        }
        if let Some(dir) = &self.sqlite_home {
            paths.push(dir.join("state_5.sqlite"));
        }
        let mut unique = Vec::new();
        for path in paths {
            if !unique.contains(&path) {
                unique.push(path);
            }
        }
        unique
    }

    pub fn verify(
        &self,
        provider: Provider,
        source: &str,
        session_id: Option<&str>,
    ) -> Result<PathBuf> {
        let p = fs::canonicalize(source).map_err(|e| format!("无法读取会话：{e}"))?;
        if !p.is_file()
            || !self
                .session_roots(provider)
                .iter()
                .any(|root| fs::canonicalize(root).is_ok_and(|r| p.starts_with(r)))
        {
            return Err("会话路径不在允许范围内".into());
        }
        let name = p.file_name().and_then(|n| n.to_str()).unwrap_or_default();
        if provider == Provider::Gemini {
            let gemini_tmp = fs::canonicalize(self.gemini.join("tmp"))
                .map_err(|_| String::from("会话路径不在允许范围内"))?;
            if !crate::gemini::is_valid_chat_file_layout(&gemini_tmp, &p) {
                return Err("不是受支持的 Gemini 会话文件".into());
            }
            if let Some(id) = session_id {
                let valid_id = !id.trim().is_empty()
                    && id.len() <= 128
                    && id
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
                if !valid_id {
                    return Err("sessionId 无效".into());
                }
                let header_id = crate::gemini::read_header_session_id(&p)?;
                if !crate::gemini::filename_matches_session_id(name, id)
                    || header_id.as_deref() != Some(id)
                {
                    return Err("会话文件与 sessionId 不匹配".into());
                }
            }
            return Ok(p);
        }
        if !(name.ends_with(".jsonl")
            || (provider == Provider::Codex && name.ends_with(".jsonl.zst")))
        {
            return Err("不是受支持的会话文件".into());
        }
        if let Some(id) = session_id {
            if uuid::Uuid::parse_str(id).is_err() {
                return Err("sessionId 无效".into());
            }
            let header_id = head(&p, 40)?.iter().find_map(|v| match provider {
                Provider::Claude => v["sessionId"].as_str().map(str::to_owned),
                Provider::Codex if v["type"] == "session_meta" => v["payload"]["id"]
                    .as_str()
                    .or(v["payload"]["session_id"].as_str())
                    .map(str::to_owned),
                _ => None,
            });
            let named = match provider {
                Provider::Claude => name == format!("{id}.jsonl"),
                Provider::Codex => {
                    name.ends_with(&format!("-{id}.jsonl"))
                        || name.ends_with(&format!("-{id}.jsonl.zst"))
                }
                Provider::Gemini => unreachable!(),
            };
            if !named || header_id.as_deref().is_some_and(|actual| actual != id) {
                return Err("会话文件与 sessionId 不匹配".into());
            }
        }
        Ok(p)
    }
}

#[derive(Default, serde::Serialize)]
pub struct ScanIssues {
    pub count: usize,
    pub first: Option<String>,
}

impl ScanIssues {
    pub fn record(&mut self, path: &Path, error: impl std::fmt::Display) {
        self.count += 1;
        if self.first.is_none() {
            self.first = Some(format!("{} · {error}", path.display()));
        }
    }

    pub fn entries(&mut self, root: &Path) -> Vec<(PathBuf, fs::FileType)> {
        let mut result = Vec::new();
        match fs::read_dir(root) {
            // Some platforms return NotFound for read_dir on a regular file.
            Err(e)
                if e.kind() == std::io::ErrorKind::NotFound
                    && matches!(root.try_exists(), Ok(false)) => {}
            Err(e) => self.record(root, e),
            Ok(entries) => {
                for entry in entries {
                    match entry.and_then(|v| Ok((v.path(), v.file_type()?))) {
                        Ok((path, kind)) if !kind.is_symlink() => result.push((path, kind)),
                        Ok(_) => (),
                        Err(e) => self.record(root, e),
                    }
                }
            }
        }
        result
    }

    pub fn files(&mut self, root: &Path) -> Vec<PathBuf> {
        let mut result = Vec::new();
        for (path, kind) in self.entries(root) {
            if kind.is_dir() {
                result.extend(self.files(&path));
            } else if kind.is_file() {
                result.push(path);
            }
        }
        result
    }
}

pub fn files(root: &Path) -> Vec<PathBuf> {
    ScanIssues::default().files(root)
}

fn read_small_text(p: &Path, max: u64) -> Option<String> {
    let mut s = String::new();
    File::open(p).ok()?.take(max).read_to_string(&mut s).ok()?;
    Some(s)
}

/// Current Git branch for `dir` by reading `.git/HEAD` directly (no `git` subprocess).
/// Handles worktrees / submodules where `.git` is a `gitdir: <path>` file, and returns
/// `@<sha7>` for a detached HEAD.
pub fn resolve_git_branch(dir: &Path) -> Option<String> {
    for d in dir.ancestors().take(32) {
        let dot_git = d.join(".git");
        let Ok(meta) = fs::metadata(&dot_git) else {
            continue;
        };
        let git_dir = if meta.is_dir() {
            dot_git
        } else if meta.is_file() {
            let text = read_small_text(&dot_git, 4096)?;
            let target = text.lines().next()?.strip_prefix("gitdir:")?.trim();
            let p = PathBuf::from(target);
            if p.is_absolute() {
                p
            } else {
                d.join(p)
            }
        } else {
            return None;
        };
        let head = read_small_text(&git_dir.join("HEAD"), 512)?;
        let head = head.trim();
        if let Some(r) = head.strip_prefix("ref:") {
            let r = r.trim();
            let name = r.strip_prefix("refs/heads/").unwrap_or(r);
            return (!name.is_empty()).then(|| name.to_owned());
        }
        if head.len() >= 7 && head.chars().all(|c| c.is_ascii_hexdigit()) {
            return Some(format!("@{}", &head[..7]));
        }
        return None;
    }
    None
}

pub fn normalize_dir_key(dir: &str) -> String {
    let raw = dir.trim();
    let mut trimmed = raw.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() && !raw.is_empty() {
        trimmed = &raw[..1];
    } else if trimmed.len() == 2 && trimmed.ends_with(':') && raw.len() > 2 {
        trimmed = &raw[..3];
    }
    if cfg!(windows) {
        trimmed.replace('/', "\\").to_lowercase()
    } else {
        trimmed.to_owned()
    }
}

pub fn timestamp(v: &Value) -> Option<i64> {
    v.as_i64().or_else(|| {
        v.as_str()
            .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
            .map(|d| d.timestamp_millis())
    })
}

pub fn iso(ts: Option<i64>) -> String {
    ts.and_then(DateTime::from_timestamp_millis)
        .unwrap_or_else(Utc::now)
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn truncate(s: &str, max: usize) -> String {
    let clean = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if clean.chars().count() > max {
        format!(
            "{}…",
            clean
                .chars()
                .take(max.saturating_sub(1))
                .collect::<String>()
        )
    } else {
        clean
    }
}

pub fn append(p: &Path, value: &Value) -> Result<()> {
    if let Some(parent) = p.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .read(true)
        .open(p)
        .map_err(|e| e.to_string())?;
    let len = file.metadata().map_err(|e| e.to_string())?.len();
    let mut data = Vec::new();
    if len > 0 {
        file.seek(SeekFrom::End(-1)).map_err(|e| e.to_string())?;
        let mut last = [0];
        file.read_exact(&mut last).map_err(|e| e.to_string())?;
        if last[0] != b'\n' {
            data.push(b'\n');
        }
    }
    serde_json::to_writer(&mut data, value).map_err(|e| e.to_string())?;
    data.push(b'\n');
    file.write_all(&data).map_err(|e| e.to_string())
}

pub fn write_new(p: &Path, lines: &[Value]) -> Result<()> {
    fs::create_dir_all(p.parent().ok_or("无效目标目录")?).map_err(|e| e.to_string())?;
    let mut file = tempfile::NamedTempFile::new_in(p.parent().ok_or("无效目录")?)
        .map_err(|e| e.to_string())?;
    {
        let mut output = std::io::BufWriter::new(&mut file);
        for line in lines {
            serde_json::to_writer(&mut output, line).map_err(|e| e.to_string())?;
            output.write_all(b"\n").map_err(|e| e.to_string())?;
        }
        output.flush().map_err(|e| e.to_string())?;
    }
    file.as_file().sync_all().map_err(|e| e.to_string())?;
    let mut check = Records::open(file.path(), true)?;
    for line in lines {
        if check.next_record()?.as_ref() != Some(line) {
            return Err("副本校验未通过".into());
        }
    }
    drop(check);
    file.persist_noclobber(p).map_err(|e| e.error.to_string())?;
    Ok(())
}
