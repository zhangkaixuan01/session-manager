use super::messages::{
    apply_message_patch, extract_workspace_from_context, parse_message_record, rebuild_index,
};
use super::{GeminiMessage, LoadedGeminiConversation};
use crate::model::Result;
use crate::storage;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::BufReader;
use std::path::Path;

pub fn read_legacy_json(path: &Path) -> Result<Value> {
    let meta = fs::metadata(path).map_err(|e| e.to_string())?;
    if meta.len() > storage::MAX_HISTORY {
        return Err("会话超过安全读取上限".into());
    }
    let file = File::open(path).map_err(|e| e.to_string())?;
    serde_json::from_reader(BufReader::new(file)).map_err(|e| e.to_string())
}

pub(crate) struct Accumulator {
    display: bool,
    pub(crate) weight: usize,
    retain_native: bool,
    pub(crate) session_id: Option<String>,
    pub(crate) project_hash: Option<String>,
    pub(crate) cwd: Option<String>,
    pub(crate) start_time: Option<i64>,
    pub(crate) last_updated: Option<i64>,
    pub(crate) custom_summary: Option<String>,
    pub(crate) kind: Option<String>,
    pub(crate) messages: Vec<GeminiMessage>,
    index_by_id: HashMap<String, usize>,
    record: usize,
    pub(crate) incomplete: Option<String>,
}

impl Accumulator {
    fn new(retain_native: bool) -> Self {
        Self {
            retain_native,
            display: false,
            weight: 0,
            session_id: None,
            project_hash: None,
            cwd: None,
            start_time: None,
            last_updated: None,
            custom_summary: None,
            kind: None,
            messages: Vec::new(),
            index_by_id: HashMap::new(),
            record: 0,
            incomplete: None,
        }
    }

    pub(crate) fn display() -> Self {
        Self {
            display: true,
            ..Self::new(false)
        }
    }

    pub(crate) fn observe(&mut self, v: &Value) -> Result<()> {
        self.process_record(v);
        if self.weight > 128 * 1024 * 1024 {
            return Err("Gemini 对话索引超过内存上限，未显示不完整的预览".into());
        }
        Ok(())
    }

    fn size(m: &GeminiMessage) -> usize {
        512 + m.id.len() * 2 + m.text.len() * 2
    }

    fn apply_meta_fields(&mut self, obj: &Value) {
        if let Some(sid) = obj
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            self.session_id = Some(sid.to_owned());
        }
        if let Some(ph) = obj
            .get("projectHash")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            self.project_hash = Some(ph.to_owned());
        }
        if let Some(ts) = storage::timestamp(&obj["startTime"]) {
            self.start_time = Some(ts);
        }
        if let Some(ts) = storage::timestamp(&obj["lastUpdated"]) {
            self.last_updated = Some(ts);
        }
        if let Some(k) = obj
            .get("kind")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            self.kind = Some(k.to_owned());
        }
        if let Some(sum) = obj.get("summary") {
            self.custom_summary = sum
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
        }
        if self.cwd.is_none() {
            if let Some(dir) = obj
                .get("directories")
                .and_then(Value::as_array)
                .and_then(|a| a.first())
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
            {
                self.cwd = Some(dir.to_owned());
            }
        }
    }

    fn push_or_replace_message(&mut self, msg: GeminiMessage) {
        if self.cwd.is_none() && msg.role == "user" {
            if let Some(dir) = extract_workspace_from_context(&msg.text) {
                self.cwd = Some(dir);
            }
        }
        if let Some(ts) = msg.timestamp {
            self.start_time = Some(self.start_time.map_or(ts, |prev| prev.min(ts)));
            self.last_updated = Some(self.last_updated.map_or(ts, |prev| prev.max(ts)));
        }
        if self.display {
            self.weight += Self::size(&msg);
        }
        if let Some(&idx) = self.index_by_id.get(&msg.id) {
            if self.display {
                self.weight -= Self::size(&self.messages[idx]);
            }
            self.messages[idx] = msg;
        } else {
            let idx = self.messages.len();
            self.index_by_id.insert(msg.id.clone(), idx);
            self.messages.push(msg);
        }
    }

    fn ingest_message(&mut self, v: &Value, item: Option<usize>) -> bool {
        if let Some(mut msg) =
            parse_message_record(v, self.display).filter(|m| !m.id.trim().is_empty())
        {
            if self.retain_native {
                msg.native = Some(Box::new(v.clone()));
            }
            self.push_or_replace_message(msg);
            return true;
        }
        if matches!(v["type"].as_str(), Some("user" | "gemini")) && self.incomplete.is_none() {
            let position = item
                .map(|i| format!("的第 {} 条消息", i + 1))
                .unwrap_or_default();
            self.incomplete = Some(format!(
                "Gemini 第 {} 条记录{position}缺少有效消息 ID 或格式异常，内容可能不完整",
                self.record
            ));
        }
        false
    }

    fn patch(&mut self, patch: &Value) {
        let Some(idx) = patch["id"]
            .as_str()
            .and_then(|id| self.index_by_id.get(id))
            .copied()
        else {
            return;
        };
        let before = Self::size(&self.messages[idx]);
        apply_message_patch(&mut self.messages, &self.index_by_id, patch);
        if self.display {
            self.weight = self.weight - before + Self::size(&self.messages[idx]);
        }
    }

    fn process_record(&mut self, v: &Value) {
        self.record += 1;
        // 1. `$rewindTo`
        if let Some(rewind_id) = v.get("$rewindTo").and_then(Value::as_str) {
            if let Some(&idx) = self.index_by_id.get(rewind_id) {
                self.messages.truncate(idx);
                if self.display {
                    self.weight = self.messages.iter().map(Self::size).sum();
                }
                self.index_by_id = rebuild_index(&self.messages);
            } else {
                self.messages.clear();
                self.weight = 0;
                self.index_by_id.clear();
            }
            return;
        }

        // 2. `$patch`
        if let Some(patch_obj) = v.get("$patch") {
            if patch_obj.get("id").and_then(Value::as_str).is_some() {
                self.patch(patch_obj);
            }
            if let Some(updates) = patch_obj.get("updates").and_then(Value::as_array) {
                for upd in updates {
                    self.patch(upd);
                }
            }
            if let Some(rem_ids) = patch_obj.get("removeIds").and_then(Value::as_array) {
                let to_remove: HashSet<&str> = rem_ids.iter().filter_map(Value::as_str).collect();
                if !to_remove.is_empty() {
                    self.messages.retain(|m| !to_remove.contains(m.id.as_str()));
                    self.index_by_id = rebuild_index(&self.messages);
                    if self.display {
                        self.weight = self.messages.iter().map(Self::size).sum();
                    }
                }
            }
            if let Some(order_ids) = patch_obj.get("orderIds").and_then(Value::as_array) {
                let requested: Vec<&str> = order_ids.iter().filter_map(Value::as_str).collect();
                if !requested.is_empty() {
                    let order_set: HashSet<&str> = requested.iter().copied().collect();
                    let mut prefix = Vec::with_capacity(self.messages.len());
                    let mut ordered_map = HashMap::new();
                    for m in self.messages.drain(..) {
                        if order_set.contains(m.id.as_str()) {
                            ordered_map.insert(m.id.clone(), m);
                        } else {
                            prefix.push(m);
                        }
                    }
                    for id in requested {
                        if let Some(m) = ordered_map.remove(id) {
                            prefix.push(m);
                        }
                    }
                    self.messages = prefix;
                    self.index_by_id = rebuild_index(&self.messages);
                }
            }
            return;
        }

        // 3. `$set`
        if let Some(set_obj) = v.get("$set") {
            self.apply_meta_fields(set_obj);
            if let Some(msgs) = set_obj.get("messages").and_then(Value::as_array) {
                self.messages.clear();
                self.weight = 0;
                self.index_by_id.clear();
                for (i, m) in msgs.iter().enumerate() {
                    self.ingest_message(m, Some(i));
                }
            }
            return;
        }

        // 4. `MessageRecord`
        if self.ingest_message(v, None) {
            return;
        }

        // 5. `PartialMetadataRecord` / full `ConversationRecord`
        if v.get("sessionId").is_some() {
            self.apply_meta_fields(v);
            if let Some(msgs) = v.get("messages").and_then(Value::as_array) {
                for (i, m) in msgs.iter().enumerate() {
                    self.ingest_message(m, Some(i));
                }
            }
        }
    }

    fn checked(
        mut self,
        strict: bool,
        warning: &mut Option<String>,
    ) -> Result<Option<LoadedGeminiConversation>> {
        if let Some(reason) = self.incomplete.take() {
            if strict {
                return Err(format!("无法完整转换，{reason}"));
            }
            warning.get_or_insert(reason);
        }
        Ok(self.finalize())
    }

    fn finalize(self) -> Option<LoadedGeminiConversation> {
        let session_id = self.session_id?;
        if self.kind.as_deref() == Some("subagent") {
            return None;
        }
        Some(LoadedGeminiConversation {
            session_id,
            project_hash: self.project_hash,
            cwd: self.cwd,
            start_time: self.start_time,
            last_updated: self.last_updated,
            custom_summary: self.custom_summary,
            kind: self.kind,
            messages: self.messages,
        })
    }
}

/// Session identity read from the first records only, for hot paths (live detection, pane
/// auto-binding) that poll active sessions which may grow to tens of MB.
#[derive(Debug, Clone)]
pub struct GeminiHeaderMeta {
    pub session_id: String,
    pub project_hash: Option<String>,
    pub cwd: Option<String>,
    pub start_time: Option<i64>,
}

pub fn read_header_meta(path: &Path) -> Result<Option<GeminiHeaderMeta>> {
    let conv = if path.extension().is_some_and(|e| e == "json") {
        load_conversation(path)?
    } else {
        let mut acc = Accumulator::new(false);
        for v in &storage::head(path, 16)? {
            acc.process_record(v);
        }
        acc.finalize()
    };
    Ok(conv.map(|c| GeminiHeaderMeta {
        session_id: c.session_id,
        project_hash: c.project_hash,
        cwd: c.cwd,
        start_time: c.start_time,
    }))
}

pub fn load_conversation(path: &Path) -> Result<Option<LoadedGeminiConversation>> {
    load_records(path, false, &mut None)
}

pub fn load_records(
    path: &Path,
    strict: bool,
    warning: &mut Option<String>,
) -> Result<Option<LoadedGeminiConversation>> {
    load_records_checked(path, strict, warning, &|| Ok(()))
}

pub(super) fn load_records_checked(
    path: &Path,
    strict: bool,
    warning: &mut Option<String>,
    check: &dyn Fn() -> Result<()>,
) -> Result<Option<LoadedGeminiConversation>> {
    load(path, strict, warning, check, false)
}

pub(crate) fn load_for_copy(path: &Path) -> Result<Option<LoadedGeminiConversation>> {
    load(path, true, &mut None, &|| Ok(()), true)
}

fn load(
    path: &Path,
    strict: bool,
    warning: &mut Option<String>,
    check: &dyn Fn() -> Result<()>,
    retain_native: bool,
) -> Result<Option<LoadedGeminiConversation>> {
    check()?;
    if path.extension().is_some_and(|e| e == "json") {
        let doc = read_legacy_json(path)?;
        let mut acc = Accumulator::new(retain_native);
        acc.process_record(&doc);
        check()?;
        return acc.checked(strict, warning);
    }

    let mut records = storage::Records::open(path, strict)?;
    let mut acc = Accumulator::new(retain_native);
    let mut parsed_any = false;
    while let Some(v) = records.next_record()? {
        check()?;
        parsed_any = true;
        acc.process_record(&v);
    }
    *warning = records.warning();
    if let Some(conv) = acc.checked(strict, warning)? {
        return Ok(Some(conv));
    }
    if !parsed_any {
        if let Ok(doc) = read_legacy_json(path) {
            let mut fallback = Accumulator::new(retain_native);
            fallback.process_record(&doc);
            return fallback.checked(strict, warning);
        }
    }
    Ok(None)
}
