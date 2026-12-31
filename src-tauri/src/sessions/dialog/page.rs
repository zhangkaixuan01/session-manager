use super::index::Index;
use crate::model::{Preview, PreviewMessage, PreviewRange, Result};
use regex::{Regex, RegexBuilder};
use serde::Deserialize;

// Bound both the DOM work per scroll and the IPC payload. Very long single
// messages have navigable UTF-8 parts, not a permanently truncated first MiB.
const PAGE_ROWS: usize = 80;
const PAGE_BYTES: usize = 256 * 1024;

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PageRequest {
    pub latest: Option<bool>,
    pub resume: Option<usize>,
    pub before: Option<usize>,
    pub after: Option<usize>,
    pub revision: Option<String>,
    pub keyword: Option<String>,
}

pub(super) struct Part {
    message: usize,
    start: usize,
    end: usize,
}

impl Index {
    pub(super) fn prepare_pages(&mut self) {
        self.parts = self.make_parts(None);
    }

    fn make_parts(&self, search: Option<&Regex>) -> Vec<Part> {
        let mut parts = Vec::with_capacity(self.visible.len());
        for (message, m) in self.visible.iter().enumerate() {
            let mut start = 0;
            while start < m.text.len() {
                let mut end = (start + PAGE_BYTES).min(m.text.len());
                while !m.text.is_char_boundary(end) {
                    end -= 1;
                }
                // Prefer complete lines. During search keep a literal match
                // together, even when it straddles a UTF-8 page boundary.
                if end < m.text.len() {
                    let lo = end.saturating_sub(8192).max(start);
                    if let Some(pos) = m.text.as_bytes()[lo..end].iter().rposition(|b| *b == b'\n')
                    {
                        end = lo + pos + 1;
                    }
                    if let Some(pattern) = search {
                        let width = pattern.as_str().len().saturating_mul(4).min(PAGE_BYTES);
                        let mut lo = end.saturating_sub(width).max(start);
                        while !m.text.is_char_boundary(lo) {
                            lo -= 1;
                        }
                        let mut hi = (end + width).min(m.text.len());
                        while !m.text.is_char_boundary(hi) {
                            hi -= 1;
                        }
                        if let Some(hit) = pattern.find_iter(&m.text[lo..hi]).find(|h| {
                            lo + h.start() > start && lo + h.start() < end && lo + h.end() > end
                        }) {
                            end = lo + hit.start();
                        }
                    }
                }
                parts.push(Part {
                    message,
                    start,
                    end,
                });
                start = end;
            }
        }
        parts
    }

    pub(super) fn page(&self, request: &PageRequest) -> Result<Preview> {
        if request
            .revision
            .as_ref()
            .is_some_and(|r| r != &self.revision)
        {
            return Err("对话已更新，请刷新后继续翻阅".into());
        }
        let pattern = request
            .keyword
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|term| {
                RegexBuilder::new(&regex::escape(term))
                    .case_insensitive(true)
                    .build()
                    .map_err(|e| e.to_string())
            })
            .transpose()?;
        let aligned = pattern
            .as_ref()
            .filter(|_| self.parts.len() != self.visible.len())
            .map(|p| self.make_parts(Some(p)));
        let parts = aligned.as_deref().unwrap_or(&self.parts);
        let total = parts.len();
        let mut result = self.empty();
        let mut end = request.before.unwrap_or(total);
        let resume = request.resume.filter(|start| *start < total);
        let mut start = request.after.or(resume).unwrap_or(0);
        if (request.before.is_some() && request.after.is_some()) || end > total || start > end {
            return Err("历史位置已变化，请刷新后重试".into());
        }
        let forward = request.after.is_some() || resume.is_some();
        let found = |n: &usize| {
            let p = &parts[*n];
            pattern
                .as_ref()
                .is_some_and(|re| re.is_match(&self.visible[p.message].text[p.start..p.end]))
        };
        // Seek only on opening a search result. Subsequent scrolls must be
        // contiguous, even if the adjacent page contains no matches.
        if pattern.is_some() && !forward && request.before.is_none() && request.latest != Some(true)
        {
            if let Some(n) = (0..end).rev().find(found) {
                end = (n + 1 + 12).min(end);
                let mut size = 0;
                for (pos, p) in parts.iter().enumerate().take(end).skip(n) {
                    size += p.end - p.start;
                    if size > PAGE_BYTES {
                        end = pos;
                        break;
                    }
                }
            }
        }
        let mut bytes = 0;
        let limit = end;
        let origin = start;
        if forward {
            end = start;
        } else {
            start = end;
        }
        while result.messages.len() < PAGE_ROWS
            && if forward { end < limit } else { start > origin }
        {
            let n = if forward { end } else { start - 1 };
            let part = &parts[n];
            bytes += part.end - part.start;
            if bytes > PAGE_BYTES {
                break;
            }
            let m = &self.visible[part.message];
            result.messages.push(PreviewMessage {
                role: m.role.clone(),
                ts: m.ts,
                text: m.text[part.start..part.end].into(),
            });
            if forward {
                end += 1;
            } else {
                start -= 1;
            }
        }
        if !forward {
            result.messages.reverse();
        }
        result.truncated = start > 0 || end < total;
        result.page = Some(PreviewRange {
            start,
            end,
            total,
            revision: self.revision.clone(),
            split: total != self.visible.len(),
            recovered: self.recovered,
            continues_after: parts.get(end).is_some_and(|next| next.start > 0),
            continuations: parts[start..end]
                .iter()
                .enumerate()
                .filter_map(|(i, part)| (part.start > 0).then_some(i))
                .collect(),
            previous_match: pattern.as_ref().and_then(|_| (0..start).rev().find(found)),
            next_match: pattern.as_ref().and_then(|_| (end..total).find(found)),
        });
        Ok(result)
    }
}
