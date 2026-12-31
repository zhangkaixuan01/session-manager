//! Shared visibility rules for native operations and read-only history.
//! Only the latter follows the verified pre-compaction history of the current branch.
use super::{candidate, text, REMINDER_RE};
use crate::model::{Provider, Result};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::ops::Range;

// Conversion replays native context. Read-only history may additionally cross
// a verified compaction boundary, but must never revive an abandoned branch.
#[derive(Default)]
pub(super) struct ClaudeLineage {
    parents: HashMap<String, Link>,
    records: usize,
    tip: Option<String>,
    session: Option<String>,
    pub weight: usize,
}

struct Link {
    parent: Option<String>,
    record: usize,
    incomplete: bool,
    local: bool,
    summary: bool,
    bridge: Option<Box<Preserved>>,
}

// In some Claude versions the preserved tail is re-emitted AFTER the
// boundary, parented to its summary. Following logicalParentUuid then cycles.
struct Preserved {
    anchor: String,
    tail: String,
    earlier: String,
    replay_head: Option<String>,
}

#[derive(Default)]
pub(super) struct Branch {
    records: Option<HashSet<usize>>,
    pub warning: Option<String>,
}

impl ClaudeLineage {
    pub fn observe(&mut self, v: &Value) {
        self.push(v, false);
    }

    pub fn history(&mut self, v: &Value) {
        self.push(v, true);
    }

    fn preserved(&self, segment: &Value, tail: &str) -> Option<Box<Preserved>> {
        let head = segment["headUuid"].as_str()?;
        let anchor = segment["anchorUuid"].as_str()?;
        if segment["tailUuid"] != tail || head.is_empty() || anchor.is_empty() {
            return None;
        }
        if !self.parents.contains_key(head) {
            // Fully replayed segment. Only bridge to the live tip at this
            // boundary if head, tail AND compact summary are subsequently
            // verified on the same active chain (see finish).
            let tip = self.tip.as_deref()?;
            let link = self.parents.get(tip)?;
            if !link.local || self.session.is_none() {
                return None;
            }
            return Some(Box::new(Preserved {
                anchor: anchor.into(),
                tail: tail.into(),
                earlier: tip.into(),
                replay_head: Some(head.into()),
            }));
        }
        if !self.parents.get(head)?.local {
            return None;
        }
        // Include the rest of a contiguous retained segment only if the
        // previous tip actually descends from this exact preserved head.
        let mut earlier = head;
        if let Some(tip) = self.tip.as_deref() {
            let mut cur = tip;
            let mut last = self.records;
            while let Some(link) = self.parents.get(cur) {
                if !link.local || link.record >= last {
                    break;
                }
                if cur == head {
                    earlier = tip;
                    break;
                }
                let Some(next) = link.parent.as_deref() else {
                    break;
                };
                cur = next;
                last = link.record;
            }
        }
        Some(Box::new(Preserved {
            anchor: anchor.into(),
            tail: tail.into(),
            earlier: earlier.into(),
            replay_head: None,
        }))
    }

    fn push(&mut self, v: &Value, history: bool) {
        let record = self.records;
        self.records += 1;
        let sid = v["sessionId"].as_str().filter(|s| !s.is_empty());
        if self.session.is_none() {
            self.session = sid.map(str::to_owned);
        }
        let Some(id) = v["uuid"].as_str().filter(|s| !s.is_empty()) else {
            return;
        };
        let local =
            v["isSidechain"] != true && sid.is_none_or(|s| Some(s) == self.session.as_deref());
        let mut parent = v["parentUuid"].as_str().filter(|s| !s.is_empty());
        let mut incomplete =
            self.tip.is_some() && parent.is_none() && v.get("parentUuid") != Some(&Value::Null);
        let mut bridge = None;
        if history
            && local
            && v["type"] == "system"
            && v["subtype"] == "compact_boundary"
            && v.get("parentUuid") == Some(&Value::Null)
        {
            if let Some(logical) = v["logicalParentUuid"].as_str().filter(|s| !s.is_empty()) {
                let segment = &v["compactMetadata"]["preservedSegment"];
                match self.parents.get(logical) {
                    Some(link) if link.local => parent = Some(logical),
                    None if segment["tailUuid"] == logical => {
                        bridge = self.preserved(segment, logical);
                        // A retained segment wholly after the first boundary
                        // is already represented by the ordinary parent chain.
                        incomplete = bridge.is_none() && self.tip.is_some();
                    }
                    _ => incomplete = true,
                }
            }
        }
        if matches!(v["type"].as_str(), Some("assistant" | "user"))
            && v["isMeta"] != true
            && v["isSidechain"] != true
        {
            self.tip = Some(id.to_owned());
        }
        self.weight += 144
            + id.len()
            + parent.map_or(0, str::len)
            + bridge.as_ref().map_or(0, |b| {
                112 + b.earlier.len()
                    + b.tail.len()
                    + b.anchor.len()
                    + b.replay_head.as_ref().map_or(0, String::len)
            });
        self.parents.insert(
            id.into(),
            Link {
                parent: parent.map(str::to_owned),
                record,
                incomplete,
                local,
                summary: v["isCompactSummary"] == true,
                bridge,
            },
        );
    }

    pub fn finish(&self) -> Branch {
        let Some(mut id) = self.tip.as_deref() else {
            return Branch::default();
        };
        let mut records = HashSet::new();
        let mut child = 0;
        let mut warning = None;
        loop {
            let Some(link) = self
                .parents
                .get(id)
                .filter(|link| records.insert(link.record))
            else {
                warning=Some(format!("Claude 第 {child} 条记录的父节点缺失或引用成环，仅显示可追溯的分支，内容可能不完整"));
                break;
            };
            child = link.record + 1;
            if link.incomplete {
                warning = Some(format!(
                    "Claude 第 {child} 条记录缺少父节点信息，仅显示可追溯的分支，内容可能不完整"
                ));
            }
            if let Some(b) = &link.bridge {
                let active = |key: &str| {
                    self.parents.get(key).is_some_and(|n| {
                        n.local && n.record > link.record && records.contains(&n.record)
                    })
                };
                let valid_replay = b.replay_head.as_ref().is_none_or(|head| {
                    active(head)
                        && self.parents.get(&b.anchor).is_some_and(|a| a.summary)
                        && self
                            .parents
                            .get(head)
                            .is_some_and(|h| h.parent.as_ref() == Some(&b.anchor))
                });
                if active(&b.anchor) && active(&b.tail) && valid_replay {
                    id = &b.earlier;
                    continue;
                }
                warning = Some("Claude 压缩节点无法完整核对，仅显示已确认的分支".into());
            }
            let Some(next) = link.parent.as_deref() else {
                break;
            };
            id = next;
        }
        Branch {
            records: Some(records),
            warning,
        }
    }
}

impl Branch {
    pub fn contains(&self, index: usize, identified: bool) -> bool {
        !identified || self.records.as_ref().is_none_or(|ids| ids.contains(&index))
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
        Ok(records
            .iter()
            .enumerate()
            .filter_map(|(i, v)| {
                branch
                    .contains(i, v["uuid"].as_str().is_some_and(|id| !id.is_empty()))
                    .then_some(v)
            })
            .collect())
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
