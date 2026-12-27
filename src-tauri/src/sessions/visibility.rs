//! The conversation shown to a user and the one handed to another CLI must
//! select the same records, including abandoned branches and rolled-back tools.
use super::{candidate, text, REMINDER_RE};
use crate::model::{Provider, Result};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::ops::Range;

#[derive(Default)]
pub(super) struct ClaudeLineage {
    parents: HashMap<String, (Option<String>, usize)>,
    records: usize,
    tip: Option<String>,
    incomplete: HashSet<String>,
}

#[derive(Default)]
pub(super) struct Branch {
    ids: Option<HashSet<String>>,
    pub warning: Option<String>,
}

impl ClaudeLineage {
    pub fn observe(&mut self, v: &Value) {
        self.records += 1;
        let Some(id) = v["uuid"].as_str().filter(|s| !s.is_empty()) else {
            return;
        };
        let main_message = matches!(v["type"].as_str(), Some("assistant" | "user"))
            && v["isMeta"] != true
            && v["isSidechain"] != true;
        let parent = v["parentUuid"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        // A first message with no parent field is common. Explicit null also
        // denotes a valid new branch root. An unexplained later gap is not.
        if self.tip.is_some() && parent.is_none() && v.get("parentUuid") != Some(&Value::Null) {
            self.incomplete.insert(id.to_owned());
        }
        self.parents.insert(id.to_owned(), (parent, self.records));
        if main_message {
            self.tip = Some(id.to_owned());
        }
    }

    pub fn finish(mut self) -> Branch {
        if self.tip.is_none() {
            // Older transcripts have no UUIDs at all and are sequential.
            return Branch::default();
        }
        let mut active = HashSet::new();
        let mut warning = None;
        let mut child = 0;
        while let Some(id) = self.tip.take() {
            let Some((parent, record)) = self.parents.remove(&id) else {
                warning = Some(format!(
                    "Claude 第 {child} 条记录的父节点缺失或引用成环，仅显示可追溯的分支，内容可能不完整"
                ));
                break;
            };
            if self.incomplete.contains(&id) {
                warning = Some(format!(
                    "Claude 第 {record} 条记录缺少父节点信息，仅显示可追溯的分支，内容可能不完整"
                ));
            }
            active.insert(id);
            child = record;
            self.tip = parent;
        }
        Branch {
            ids: Some(active),
            warning,
        }
    }
}

impl Branch {
    pub fn contains(&self, v: &Value) -> bool {
        match (&self.ids, v["uuid"].as_str()) {
            (Some(ids), Some(id)) if !id.is_empty() => ids.contains(id),
            _ => true,
        }
    }
}

#[derive(Default)]
pub(super) struct CodexTimeline {
    turns: Vec<usize>,
    removed: Vec<Range<usize>>,
    pub warning: Option<String>,
}

impl CodexTimeline {
    pub fn observe(&mut self, index: usize, v: &Value) {
        let p = &v["payload"];
        if v["type"] == "response_item" && p["type"] == "message" && p["role"] == "user" {
            let content = &p["content"];
            let image = content.as_array().is_some_and(|parts| {
                parts
                    .iter()
                    .any(|b| matches!(b["type"].as_str(), Some("input_image" | "image")))
            });
            // Don't count the event_msg duplicate, workspace setup, internal
            // context, or tool outputs as a second user turn.
            if image
                || candidate(
                    Provider::Codex,
                    &REMINDER_RE.replace_all(&text(content), ""),
                )
                .is_some()
            {
                self.turns.push(index);
            }
        } else if v["type"] == "event_msg" && p["type"] == "thread_rolled_back" {
            let n = p["num_turns"]
                .as_u64()
                .and_then(|n| usize::try_from(n).ok());
            if n == Some(0) {
                return;
            }
            let start = match n.and_then(|n| self.turns.len().checked_sub(n)) {
                Some(keep) => {
                    let start = self.turns[keep];
                    self.turns.truncate(keep);
                    start
                }
                None => {
                    self.warning =
                        Some("Codex 回退记录与可见轮次不一致，已隐藏无法核对的早期内容".into());
                    self.turns.clear();
                    0
                }
            };
            // A second rollback can span an earlier one. Keep disjoint ranges,
            // including all reasoning and tool records within the old turns.
            while self.removed.last().is_some_and(|r| r.start >= start) {
                self.removed.pop();
            }
            self.removed.push(start..index + 1);
        }
    }

    pub fn rolled_back(&self) -> bool {
        !self.removed.is_empty()
    }

    pub fn contains(&self, index: usize) -> bool {
        let next = self.removed.partition_point(|r| r.end <= index);
        self.removed.get(next).is_none_or(|r| index < r.start)
    }
}

pub(crate) fn conversion_records(records: &[Value], provider: Provider) -> Result<Vec<&Value>> {
    if provider == Provider::Claude {
        let mut lineage = ClaudeLineage::default();
        for v in records {
            lineage.observe(v);
        }
        let branch = lineage.finish();
        if let Some(reason) = branch.warning {
            return Err(format!("无法完整转换，{reason}"));
        }
        Ok(records.iter().filter(|v| branch.contains(v)).collect())
    } else {
        let mut timeline = CodexTimeline::default();
        for (index, v) in records.iter().enumerate() {
            timeline.observe(index, v);
        }
        if let Some(reason) = timeline.warning {
            return Err(format!("无法完整转换，{reason}"));
        }
        Ok(records
            .iter()
            .enumerate()
            .filter_map(|(index, v)| timeline.contains(index).then_some(v))
            .collect())
    }
}
