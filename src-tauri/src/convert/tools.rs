use super::{Output, Row};
use std::collections::{HashMap, HashSet};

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
        for c in &row.calls {
            results
                .outputs
                .push(outputs.remove(&c.id).unwrap_or_else(|| {
                    missing += 1;
                    Output {
                        id: c.id.clone(),
                        text: "源会话未记录工具结果（转换时补齐，未重新执行）".into(),
                        error: true,
                    }
                }));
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
