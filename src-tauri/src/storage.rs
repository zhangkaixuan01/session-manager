use crate::model::{Provider, Result};
use chrono::{DateTime, Utc};
use serde_json::Value;
use std::{
    collections::VecDeque,
    env,
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
};

pub const MAX_HISTORY: u64 = 64 * 1024 * 1024;
const MAX_LINE: u64 = 8 * 1024 * 1024;
const TAIL_BYTES: u64 = 256 * 1024;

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

pub fn files(root: &Path) -> Vec<PathBuf> {
    let mut result = Vec::new();
    let Ok(entries) = fs::read_dir(root) else {
        return result;
    };
    for entry in entries.flatten() {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_symlink() {
            continue;
        }
        if kind.is_dir() {
            result.extend(files(&entry.path()));
        } else if kind.is_file() {
            result.push(entry.path());
        }
    }
    result
}

pub fn reader(p: &Path) -> Result<Box<dyn BufRead>> {
    let file = File::open(p).map_err(|e| e.to_string())?;
    if p.extension().is_some_and(|x| x == "zst") {
        Ok(Box::new(BufReader::new(
            zstd::stream::read::Decoder::new(file).map_err(|e| e.to_string())?,
        )))
    } else {
        Ok(Box::new(BufReader::new(file)))
    }
}

// Limit before allocation, including decompressed bytes. Reject incomplete conversion instead of silently losing history.
pub fn read_lines(p: &Path, max_lines: usize, max_bytes: u64) -> Result<Vec<Value>> {
    let mut input = reader(p)?;
    let mut out = Vec::new();
    let mut total = 0u64;
    for _ in 0..max_lines {
        let mut line = String::new();
        let count = input
            .by_ref()
            .take(MAX_LINE + 1)
            .read_line(&mut line)
            .map_err(|e| e.to_string())?;
        if count == 0 {
            break;
        }
        total += count as u64;
        if count as u64 > MAX_LINE || total > max_bytes {
            return Err("会话超过安全读取上限，未生成不完整副本".into());
        }
        if let Ok(v) = serde_json::from_str(&line) {
            out.push(v);
        }
    }
    Ok(out)
}

/// A bounded JSONL reader. Oversized rows are drained without retaining their contents.
pub struct Records {
    reader: Box<dyn BufRead>,
    line: Vec<u8>,
    number: usize,
    read: u64,
    strict: bool,
    skipped: usize,
    exhausted: bool,
}
impl Records {
    pub fn open(path: &Path, strict: bool) -> Result<Self> {
        Ok(Self {
            reader: reader(path)?,
            line: Vec::new(),
            number: 0,
            read: 0,
            strict,
            skipped: 0,
            exhausted: false,
        })
    }
    pub fn warning(&self) -> Option<String> {
        if self.exhausted {
            Some(format!(
                "已达到 64 MiB 读取上限，可能缺少最新消息。另跳过 {} 条记录",
                self.skipped
            ))
        } else if self.skipped > 0 {
            Some(format!(
                "已跳过 {} 条损坏或超过 8 MiB 的记录，内容可能不完整",
                self.skipped
            ))
        } else {
            None
        }
    }
    pub fn next_record(&mut self) -> Result<Option<Value>> {
        while !self.exhausted {
            self.number += 1;
            self.line.clear();
            let mut count = self
                .reader
                .by_ref()
                .take((MAX_HISTORY - self.read + 1).min(MAX_LINE + 1))
                .read_until(b'\n', &mut self.line)
                .map_err(|e| e.to_string())? as u64;
            if count == 0 {
                return Ok(None);
            }
            if count > MAX_LINE && !self.line.ends_with(b"\n") {
                count += self
                    .reader
                    .by_ref()
                    .take(MAX_HISTORY - self.read - count + 1)
                    .skip_until(b'\n')
                    .map_err(|e| e.to_string())? as u64;
            }
            self.read += count;
            if self.read > MAX_HISTORY {
                self.exhausted = true;
                if self.strict {
                    return Err("会话超过安全读取上限，未生成不完整副本".into());
                }
                break;
            }
            if count <= MAX_LINE {
                if self.line.iter().all(u8::is_ascii_whitespace) {
                    continue;
                }
                if let Ok(v @ Value::Object(_)) = serde_json::from_slice(&self.line) {
                    return Ok(Some(v));
                }
            }
            if self.strict {
                return Err(format!(
                    "第 {} 行记录无效或超过 8 MiB，已取消转换",
                    self.number
                ));
            }
            self.skipped += 1;
        }
        Ok(None)
    }
}

pub fn strict_history(path: &Path) -> Result<Vec<Value>> {
    let mut records = Records::open(path, true)?;
    let mut out = Vec::new();
    while let Some(row) = records.next_record()? {
        out.push(row);
    }
    Ok(out)
}

pub fn head(p: &Path, count: usize) -> Result<Vec<Value>> {
    read_lines(p, count, MAX_HISTORY)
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

/// Like [`head`], but lines starting with `skip_prefix` neither count toward `count` nor get
/// parsed (Claude forks can open with dozens of large `file-history-snapshot` records before
/// the first `cwd`). Only skipped bytes are capped by `max_skipped_bytes`, so ordinary
/// sessions read exactly like [`head`].
pub fn head_skipping(
    p: &Path,
    count: usize,
    skip_prefix: &str,
    max_skipped_bytes: u64,
) -> Result<Vec<Value>> {
    let mut input = reader(p)?;
    let mut out = Vec::new();
    let mut total = 0u64;
    let mut skipped = 0u64;
    let mut line = String::new();
    while out.len() < count {
        line.clear();
        let n = input
            .by_ref()
            .take(MAX_LINE + 1)
            .read_line(&mut line)
            .map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        total += n as u64;
        if n as u64 > MAX_LINE || total > MAX_HISTORY {
            return Err("会话超过安全读取上限".into());
        }
        if line.starts_with(skip_prefix) {
            skipped += n as u64;
            if skipped > max_skipped_bytes {
                break;
            }
            continue;
        }
        if let Ok(v) = serde_json::from_str(&line) {
            out.push(v);
        }
    }
    Ok(out)
}

pub fn history(p: &Path) -> Result<Vec<Value>> {
    read_lines(p, usize::MAX, MAX_HISTORY)
}

pub fn tail(p: &Path) -> Result<Vec<Value>> {
    let mut f = File::open(p).map_err(|e| e.to_string())?;
    let len = f.metadata().map_err(|e| e.to_string())?.len();
    let offset = len.saturating_sub(TAIL_BYTES);
    f.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
    let mut bytes = Vec::new();
    f.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&bytes);
    let parsed: Vec<Value> = text
        .lines()
        .skip(usize::from(offset > 0))
        .filter_map(|s| serde_json::from_str(s).ok())
        .collect();
    if !parsed.is_empty() || offset == 0 {
        return Ok(parsed);
    }
    // Fallback when a giant trailing tool-output line exceeds TAIL_BYTES.
    let mut input = BufReader::new(File::open(p).map_err(|e| e.to_string())?);
    let mut ring: VecDeque<Value> = VecDeque::with_capacity(16);
    let mut total = 0u64;
    loop {
        let mut line = String::new();
        let count = input
            .by_ref()
            .take(MAX_LINE + 1)
            .read_line(&mut line)
            .map_err(|e| e.to_string())?;
        if count == 0 {
            break;
        }
        total += count as u64;
        if count as u64 <= MAX_LINE {
            if let Ok(v) = serde_json::from_str(&line) {
                if ring.len() >= 16 {
                    ring.pop_front();
                }
                ring.push_back(v);
            }
        }
        if total > MAX_HISTORY {
            break;
        }
    }
    Ok(ring.into())
}

/// Fast substring-filtered scan for Claude title/relocation records buried before the tail window.
/// Only scans bytes preceding `TAIL_BYTES` since `tail()` already inspects the trailing 256 KiB.
pub fn claude_markers(p: &Path) -> Result<Vec<Value>> {
    let f = File::open(p).map_err(|e| e.to_string())?;
    let len = f.metadata().map_err(|e| e.to_string())?.len();
    if len <= TAIL_BYTES {
        return Ok(Vec::new());
    }
    let scan_limit = len.saturating_sub(TAIL_BYTES).min(MAX_HISTORY);
    let mut input = BufReader::new(f);
    let mut markers = Vec::new();
    let mut total = 0u64;
    let mut line = String::with_capacity(4096);
    loop {
        line.clear();
        if line.capacity() > 64 * 1024 {
            line.shrink_to(4096);
        }
        let count = input
            .by_ref()
            .take(MAX_LINE + 1)
            .read_line(&mut line)
            .map_err(|e| e.to_string())?;
        if count == 0 {
            break;
        }
        if count as u64 <= MAX_LINE
            && (line.contains("\"custom-title\"")
                || line.contains("\"ai-title\"")
                || line.contains("\"relocated\"")
                || line.contains("\"type\":\"summary\""))
        {
            if let Ok(v) = serde_json::from_str::<Value>(&line) {
                markers.push(v);
            }
        }
        total += count as u64;
        if total >= scan_limit {
            break;
        }
    }
    Ok(markers)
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
