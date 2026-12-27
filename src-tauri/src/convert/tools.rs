use super::{Output, Row};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

/// Anthropic requires `tool_use.id` to match `^[a-zA-Z0-9_-]+$`.
fn sanitize_tool_id(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return format!("call_{}", Uuid::new_v4().simple());
    }
    trimmed
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

// Claude requires one result for every call immediately after its assistant message.
// Move results next to calls, retain unpaired outputs as plain text, and explicitly mark missing results.
pub(super) fn pair_tools(rows: Vec<Row>, warnings: &mut Vec<String>) -> Vec<Row> {
    let mut outputs: HashMap<String, Output> = HashMap::new();
    for row in &rows {
        for o in &row.outputs {
            outputs.entry(o.id.clone()).or_insert_with(|| o.clone());
        }
    }
    let all_calls: HashSet<_> = rows
        .iter()
        .flat_map(|r| r.calls.iter().map(|c| c.id.clone()))
        .collect();
    let mut seen = HashSet::new();
    let mut assigned = HashSet::new();
    let mut suffixes = HashMap::new();
    let mut missing = 0;
    let mut orphan = 0;
    let mut out = vec![];
    for mut row in rows {
        for o in &row.outputs {
            if !all_calls.contains(&o.id) {
                row.text
                    .push_str(&format!("\n[历史工具结果 {}]\n{}", o.id, o.text));
                orphan += 1;
            }
        }
        row.outputs.clear();
        row.calls.retain(|c| seen.insert(c.id.clone()));
        if !row.meaningful() {
            continue;
        }
        let mut results = Row::new("user", row.ts);
        for c in &mut row.calls {
            // Match on the original ID before encoding it for the destination.
            // Distinct IDs like abc:a and abc.a both encode to abc_a.
            let mut output = outputs.remove(&c.id).unwrap_or_else(|| {
                missing += 1;
                Output {
                    id: String::new(),
                    text: "源会话未记录工具结果（转换时补齐，未重新执行）".into(),
                    error: true,
                }
            });
            let base = sanitize_tool_id(&c.id);
            c.id.clone_from(&base);
            while !assigned.insert(c.id.clone()) {
                let suffix = suffixes.entry(base.clone()).or_insert(1);
                *suffix += 1;
                c.id = format!("{base}_{suffix}");
            }
            output.id.clone_from(&c.id);
            results.outputs.push(output);
        }
        out.push(row);
        if results.meaningful() {
            out.push(results);
        }
    }
    if missing > 0 {
        warnings.push(format!(
            "已为 {missing} 个未完成工具调用补齐错误结果，未重新执行工具"
        ));
    }
    if orphan > 0 {
        warnings.push(format!("已将 {orphan} 条无对应调用的工具结果保留为文本"));
    }
    out
}
