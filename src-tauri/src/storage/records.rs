use crate::model::Result;
use serde_json::Value;
use std::collections::VecDeque;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::Path;

pub const MAX_HISTORY: u64 = 64 * 1024 * 1024;
const MAX_LINE: u64 = 8 * 1024 * 1024;
const TAIL_BYTES: u64 = 256 * 1024;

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
                    .take((MAX_HISTORY + 1).saturating_sub(self.read + count))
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn oversized_row_at_total_byte_limit_is_drained_without_underflow() {
        for strict in [true, false] {
            let mut input = Records {
                reader: Box::new(std::io::Cursor::new(vec![b'x'; MAX_LINE as usize + 1])),
                line: vec![],
                number: 0,
                read: MAX_HISTORY - MAX_LINE,
                strict,
                skipped: 0,
                exhausted: false,
            };
            if strict {
                assert!(input.next_record().unwrap_err().contains("上限"));
            } else {
                assert!(input.next_record().unwrap().is_none());
                assert!(input.warning().unwrap().contains("64 MiB"));
            }
        }
    }
}
