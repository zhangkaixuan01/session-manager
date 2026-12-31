use super::{
    content_revision,
    dialog::with_index,
    scan::{gemini_priority, session_files},
    session_file_id,
};
use crate::{
    model::{Provider, Result},
    storage::{self, Roots},
};
use regex::RegexBuilder;
use serde::Serialize;
use std::{
    collections::HashMap,
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, LazyLock, Mutex,
    },
    time::SystemTime,
};

#[derive(Default)]
pub(crate) struct SearchSlot(Mutex<Option<(String, Arc<AtomicBool>)>>);

impl SearchSlot {
    pub(crate) fn begin(&self, id: String) -> Arc<AtomicBool> {
        let token = Arc::new(AtomicBool::new(false));
        if let Ok(mut slot) = self.0.lock() {
            if let Some((_, previous)) = slot.replace((id, token.clone())) {
                previous.store(true, Ordering::Relaxed);
            }
        }
        token
    }

    pub(crate) fn cancel(&self, id: &str) {
        if let Ok(mut slot) = self.0.lock() {
            if slot.as_ref().is_some_and(|(active, _)| active == id) {
                if let Some((_, current)) = slot.take() {
                    current.store(true, Ordering::Relaxed);
                }
            }
        }
    }
}

fn slot(scope: &str) -> Option<&'static SearchSlot> {
    static SIDEBAR: LazyLock<SearchSlot> = LazyLock::new(SearchSlot::default);
    static PALETTE: LazyLock<SearchSlot> = LazyLock::new(SearchSlot::default);
    match scope {
        "sidebar" => Some(&SIDEBAR),
        "palette" => Some(&PALETTE),
        _ => None,
    }
}

pub(crate) fn cancel_search(scope: &str, id: &str) {
    if let Some(slot) = slot(scope) {
        slot.cancel(id);
    }
}

pub(crate) fn start_search(scope: &str, id: String) -> Arc<AtomicBool> {
    slot(scope).map(|s| s.begin(id)).unwrap_or_default()
}

#[test]
fn late_cancellation_cannot_stop_the_next_query() {
    let slot = SearchSlot::default();
    let a = slot.begin("a".into());
    let b = slot.begin("b".into());
    assert!(a.load(Ordering::Relaxed));
    slot.cancel("a");
    assert!(!b.load(Ordering::Relaxed));
    slot.cancel("b");
    assert!(b.load(Ordering::Relaxed));
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("history.jsonl"), "example").unwrap();
    let mut walk = storage::ScanIssues::cancellable(a);
    assert!(walk.files(dir.path()).is_empty());
    assert_eq!(walk.count, 0);
    assert_eq!(storage::files(dir.path()).len(), 1);
}

#[derive(Default, Serialize)]
pub struct SearchResults {
    pub hits: HashMap<String, String>,
    #[serde(rename = "bySource")]
    pub by_source: HashMap<String, String>,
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
    search_with_token(
        roots,
        query,
        selected,
        scope,
        start_search(scope, String::new()),
    )
}

pub(crate) fn search_with_token(
    roots: &Roots,
    query: &str,
    selected: Option<Provider>,
    scope: &str,
    cancelled: Arc<AtomicBool>,
) -> Result<SearchResults> {
    let check = || {
        if !cancelled.load(Ordering::Relaxed) {
            Ok(())
        } else {
            Err("本次搜索已取消".to_string())
        }
    };
    let query = query.trim();
    if query.chars().count() < 2 {
        return Ok(SearchResults::default());
    }
    let literal = |s: &str| {
        RegexBuilder::new(&regex::escape(s))
            .case_insensitive(true)
            .build()
            .map_err(|e| e.to_string())
    };
    let pattern = literal(query)?;
    // Joining adjacent text blocks can synthesize a phrase, but never a
    // missing letter except those introduced in an image attachment label.
    let required = query
        .chars()
        .find(|c| c.is_alphabetic() && !"图片附件张".contains(*c))
        .map(|c| literal(&c.to_string()))
        .transpose()?;
    let slot = match scope {
        "sidebar" => 0,
        "palette" => 1,
        _ => 2,
    };
    let mut search = Search {
        pattern,
        required,
        check: &check,
        probe: String::new(),
        previous: MISSES[slot]
            .lock()
            .ok()
            .and_then(|index| index.as_ref().filter(|m| query.contains(&m.query)).cloned()),
        misses: Misses {
            query: query.into(),
            files: HashMap::new(),
        },
        issues: storage::ScanIssues::cancellable(cancelled.clone()),
    };
    let mut lists = Vec::new();
    for provider in [Provider::Claude, Provider::Codex, Provider::Gemini] {
        if selected.is_none_or(|s| s == provider) {
            check()?;
            lists.push((provider, search.provider(roots, provider)?.into_iter()));
        }
    }
    check()?;
    if let Ok(mut saved) = MISSES[slot].lock() {
        check()?;
        *saved = (query.len() <= 512).then(|| Arc::new(search.misses));
    }
    let mut result = SearchResults {
        incomplete: search.issues.count,
        ..Default::default()
    };
    // Interleave visible hits, not files. A run of hidden subagents or misses
    // cannot use another provider's share of the display limit.
    loop {
        let mut more = false;
        for (provider, items) in &mut lists {
            let Some(item) = items.next() else { continue };
            more = true;
            if result.by_source.len() == MAX_HITS {
                result.limited = true;
                return Ok(result);
            }
            if let Some(text) = item.snippet {
                let key = format!("{provider:?}:{}", item.id).to_lowercase();
                result
                    .by_source
                    .insert(format!("{key}:{}", item.path), text.clone());
                result.hits.entry(key).or_insert(text);
            }
        }
        if !more {
            break;
        }
    }
    Ok(result)
}

const MAX_HITS: usize = 120;

#[derive(Default)]
struct Inspection {
    identity: Option<(String, Option<i64>)>,
    snippet: Option<String>,
    warning: Option<String>,
}

struct Search<'a> {
    pattern: regex::Regex,
    required: Option<regex::Regex>,
    check: &'a dyn Fn() -> Result<()>,
    probe: String,
    previous: Option<Arc<Misses>>,
    misses: Misses,
    issues: storage::ScanIssues,
}

impl Search<'_> {
    fn inspect(&mut self, provider: Provider, path: &Path, revision: &str) -> Result<Inspection> {
        if let Some(miss) = self
            .previous
            .as_ref()
            .and_then(|index| index.files.get(path))
            .filter(|miss| miss.provider == provider && miss.revision == revision)
        {
            return Ok(Inspection {
                identity: miss.gemini.clone(),
                ..Default::default()
            });
        }
        if provider != Provider::Gemini
            && plain_miss(path, &self.pattern, self.required.as_ref(), &mut self.probe)
        {
            return Ok(Inspection::default());
        }
        with_index(path, provider, self.check, |idx| {
            if idx.subagent {
                return Ok(Inspection::default());
            }
            let id = idx.id.clone().or_else(|| {
                if provider == Provider::Gemini {
                    return None;
                }
                session_file_id(path).map(str::to_owned)
            });
            let mut found = Inspection {
                identity: id.map(|id| (id, idx.active.or_else(|| super::mtime(path)))),
                warning: idx.warning.clone(),
                ..Default::default()
            };
            for message in idx.visible.iter().rev() {
                (self.check)()?;
                found.snippet = snippet(&message.text, &self.pattern);
                if found.snippet.is_some() {
                    break;
                }
            }
            Ok(found)
        })
    }

    fn provider(&mut self, roots: &Roots, provider: Provider) -> Result<Vec<Candidate>> {
        let mut files = Vec::new();
        for path in session_files(roots, provider, &mut self.issues) {
            (self.check)()?;
            match fs::metadata(&path) {
                Ok(st) => files.push((st.modified().ok(), path, content_revision(&st))),
                Err(e) => self.issues.record(&path, e),
            }
        }
        files.sort_unstable();
        let mut matches = Vec::new();
        let mut gemini = HashMap::<String, Candidate>::new();
        for (modified, path, revision) in files.into_iter().rev() {
            (self.check)()?;
            let found = match self.inspect(provider, &path, &revision) {
                Ok(found) => found,
                Err(e) => {
                    (self.check)()?;
                    self.issues.record(&path, e);
                    continue;
                }
            };
            if let Some(warning) = found.warning {
                self.issues.record(&path, warning);
            } else if found.snippet.is_none() {
                self.misses
                    .remember(provider, &path, revision, &found.identity);
            }
            let Some((id, active)) = found.identity else {
                continue;
            };
            let item = Candidate {
                path: path.to_string_lossy().into_owned(),
                id,
                modified,
                active,
                snippet: found.snippet,
            };
            if provider == Provider::Gemini {
                // A non-matching authoritative JSONL must suppress a hit from an old JSON copy.
                if gemini.get(&item.id).is_none_or(|older| {
                    gemini_priority(&item.path, item.active)
                        > gemini_priority(&older.path, older.active)
                }) {
                    gemini.insert(item.id.clone(), item);
                }
            } else if item.snippet.is_some() {
                matches.push(item);
                if matches.len() > MAX_HITS {
                    break;
                }
            }
        }
        if provider == Provider::Gemini {
            matches.extend(gemini.into_values().filter(|hit| hit.snippet.is_some()));
            matches.sort_unstable_by(|a, b| {
                b.modified
                    .cmp(&a.modified)
                    .then_with(|| b.path.cmp(&a.path))
            });
            matches.truncate(MAX_HITS + 1);
        }
        Ok(matches)
    }
}

struct Candidate {
    id: String,
    path: String,
    modified: Option<SystemTime>,
    active: Option<i64>,
    snippet: Option<String>,
}

// Reuse definite misses only when narrowing a literal query. Keep no transcripts
// or snippets in the index, never persist it, and re-check the file revision.
struct Miss {
    revision: String,
    provider: Provider,
    gemini: Option<(String, Option<i64>)>,
}
struct Misses {
    query: String,
    files: HashMap<PathBuf, Miss>,
}
type MissSlot = Mutex<Option<Arc<Misses>>>;
static MISSES: LazyLock<[MissSlot; 3]> = LazyLock::new(Default::default);

impl Misses {
    fn remember(
        &mut self,
        provider: Provider,
        path: &Path,
        revision: String,
        identity: &Option<(String, Option<i64>)>,
    ) {
        if self.files.len() >= 16_384
            || path.as_os_str().len() > 1024
            || identity.as_ref().is_some_and(|(id, _)| id.len() > 256)
        {
            return;
        }
        self.files.insert(
            path.to_owned(),
            Miss {
                revision,
                provider,
                gemini: if provider == Provider::Gemini {
                    identity.clone()
                } else {
                    None
                },
            },
        );
    }
}

fn plain_miss(
    path: &Path,
    pattern: &regex::Regex,
    required: Option<&regex::Regex>,
    probe: &mut String,
) -> bool {
    if path.extension().is_none_or(|v| v != "jsonl") {
        return false;
    }
    probe.clear();
    let cap = 128 * 1024;
    if !fs::File::open(path)
        .and_then(|f| f.take(cap + 1).read_to_string(probe))
        .is_ok_and(|n| n as u64 <= cap)
    {
        return false;
    }
    if !probe.contains(['\\', '[']) && !probe.contains("<system-reminder>") {
        return !pattern.is_match(probe);
    }
    !probe.contains("\\u") && required.is_some_and(|letter| !letter.is_match(probe))
}
