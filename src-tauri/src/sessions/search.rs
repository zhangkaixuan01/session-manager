use super::{dialog, mtime, UUID_RE};
use crate::{
    model::{Provider, Result},
    storage::{self, Roots},
};
use regex::RegexBuilder;
use serde::Serialize;
use std::{
    collections::HashMap,
    sync::atomic::{AtomicU64, Ordering},
};

static SIDEBAR: AtomicU64 = AtomicU64::new(0);
static PALETTE: AtomicU64 = AtomicU64::new(0);

#[derive(Default, Serialize)]
pub struct SearchResults {
    pub hits: HashMap<String, String>,
    pub incomplete: usize,
    pub limited: bool,
}

fn snippet(text: &str, pattern: &regex::Regex) -> Option<String> {
    let found = pattern.find(text)?;
    let start = text[..found.start()]
        .char_indices()
        .rev()
        .nth(27)
        .map_or(0, |(idx, _)| idx);
    let end = found.end()
        + text[found.end()..]
            .char_indices()
            .nth(44)
            .map_or(text.len() - found.end(), |(idx, _)| idx);
    let mut out = text[start..end]
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if start > 0 {
        out.insert(0, '…');
    }
    if end < text.len() {
        out.push('…');
    }
    Some(out)
}

pub fn search_contents(roots: &Roots, query: &str) -> HashMap<String, String> {
    search_filtered(roots, query, None, "local")
        .unwrap_or_default()
        .hits
        .into_iter()
        .map(|(k, v)| {
            (
                k.split_once(':')
                    .map_or(k.clone(), |(_, id)| id.to_string()),
                v,
            )
        })
        .collect()
}

pub fn search_filtered(
    roots: &Roots,
    query: &str,
    selected: Option<Provider>,
    scope: &str,
) -> Result<SearchResults> {
    let generation = match scope {
        "sidebar" => Some(&SIDEBAR),
        "palette" => Some(&PALETTE),
        _ => None,
    };
    let seq = generation.map(|g| g.fetch_add(1, Ordering::Relaxed) + 1);
    let check = || {
        if generation.map(|g| g.load(Ordering::Relaxed)) == seq {
            Ok(())
        } else {
            Err("本次搜索已取消".to_string())
        }
    };
    let mut result = SearchResults::default();
    let query = query.trim();
    if query.chars().count() < 2 {
        return Ok(result);
    }
    let pattern = RegexBuilder::new(&regex::escape(query))
        .case_insensitive(true)
        .build()
        .map_err(|e| e.to_string())?;
    // Cheap rejection for small plain JSONL files only. Any escaping, large or compressed
    // record uses the full decoder, as does text that could be joined by reminder removal.
    let mut probe = String::new();
    // Interleave providers in recency order so a single large archive cannot starve the others.
    let mut lists = Vec::new();
    let mut issues = storage::ScanIssues::default();
    for provider in [Provider::Claude, Provider::Codex, Provider::Gemini] {
        if selected.is_some_and(|s| s != provider) {
            continue;
        }
        check()?;
        let mut paths = if provider == Provider::Gemini {
            crate::gemini::chat_files_checked(&roots.gemini.join("tmp"), &mut issues)
        } else {
            roots
                .session_roots(provider)
                .iter()
                .flat_map(|r| issues.files(r))
                .filter(|p| {
                    let name = p.file_name().unwrap_or_default().to_string_lossy();
                    if provider == Provider::Claude {
                        name.ends_with(".jsonl")
                            && !name.starts_with("agent-")
                            && name != "journal.jsonl"
                    } else {
                        name.ends_with(".jsonl")
                            || (name.ends_with(".jsonl.zst") && !p.with_extension("").exists())
                    }
                })
                .collect()
        };
        paths.sort_by_cached_key(|p| mtime(p).unwrap_or_default());
        lists.push((provider, paths));
    }
    result.incomplete += issues.count;
    while lists.iter().any(|(_, v)| !v.is_empty()) {
        for (provider, paths) in &mut lists {
            let Some(path) = paths.pop() else { continue };
            check()?;
            if result.hits.len() >= 120 {
                result.limited = true;
                return Ok(result);
            }
            if *provider != Provider::Gemini
                && path.extension().is_some_and(|v| v == "jsonl")
                && !query.contains('[')
            {
                use std::io::Read;
                probe.clear();
                let cap = 128 * 1024;
                if std::fs::File::open(&path)
                    .and_then(|f| f.take(cap + 1).read_to_string(&mut probe))
                    .is_ok_and(|n| n as u64 <= cap)
                    && !probe.contains('\\')
                    // Text arrays are joined for display and can synthesize matches
                    // across block boundaries or from image placeholders.
                    && !probe.contains('[')
                    && !probe.contains("<system-reminder>")
                    && !pattern.is_match(&probe)
                {
                    continue;
                }
            }
            let Ok(preview) = dialog(&path, *provider, true) else {
                result.incomplete += 1;
                continue;
            };
            if preview.warning.is_some() {
                result.incomplete += 1;
            }
            if let Some(text) = preview
                .messages
                .iter()
                .rev()
                .find_map(|m| snippet(&m.text, &pattern))
            {
                let Some(id) = preview.session_id.or_else(|| {
                    UUID_RE
                        .find(&path.to_string_lossy())
                        .map(|m| m.as_str().to_string())
                }) else {
                    continue;
                };
                let key = format!("{provider:?}:{id}").to_lowercase();
                result.hits.entry(key).or_insert(text);
            }
        }
    }
    check()?;
    Ok(result)
}
