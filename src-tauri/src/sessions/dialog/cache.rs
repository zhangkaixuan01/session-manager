//! Per-file synchronization: a search, hover and click can share one scan.
//! Entries never outlive the process. Avoid holding the LRU lock during I/O.
use super::index::Index;
use crate::model::{Provider, Result};
use crate::storage::TranscriptRows;
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, LazyLock, Mutex};
use std::time::Duration;

const CACHE_BYTES: usize = 64 * 1024 * 1024;
const CACHE_ITEMS: usize = 96;
// Fast keyboard navigation should not launch N simultaneous decoders.
// Waiters for the same file share a slot and consume no extra permit.
static SCANS: (Mutex<u8>, Condvar) = (Mutex::new(0), Condvar::new());
struct ScanPermit;
impl ScanPermit {
    fn acquire(check: &dyn Fn() -> Result<()>) -> Result<Self> {
        let mut count = SCANS.0.lock().unwrap_or_else(|e| e.into_inner());
        while *count >= 2 {
            check()?;
            count = SCANS
                .1
                .wait_timeout(count, Duration::from_millis(40))
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
        *count += 1;
        Ok(Self)
    }
}
impl Drop for ScanPermit {
    fn drop(&mut self) {
        *SCANS.0.lock().unwrap_or_else(|e| e.into_inner()) -= 1;
        SCANS.1.notify_one();
    }
}

type Slot = Arc<Mutex<Option<Index>>>;
struct Item {
    provider: Provider,
    path: PathBuf,
    slot: Slot,
    weight: usize,
}
static CACHE: LazyLock<Mutex<VecDeque<Item>>> = LazyLock::new(Default::default);
fn slot(provider: Provider, path: &Path) -> Slot {
    let mut items = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let hit = items
        .iter()
        .position(|i| i.provider == provider && i.path == path);
    let item = hit.and_then(|n| items.remove(n)).unwrap_or_else(|| Item {
        path: path.to_owned(),
        provider,
        slot: Slot::default(),
        weight: 0,
    });
    let result = item.slot.clone();
    items.push_back(item);
    result
}
fn shrink(slot: Slot, weight: usize) {
    let mut items = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(item) = items.iter_mut().find(|i| Arc::ptr_eq(&i.slot, &slot)) {
        item.weight = weight;
    }
    drop(slot);
    items.retain(|i| i.weight <= CACHE_BYTES || Arc::strong_count(&i.slot) > 1);
    let mut bytes = items.iter().map(|i| i.weight).sum::<usize>();
    let mut count = items.len();
    items.retain(|i| {
        if (i.weight == 0 || bytes > CACHE_BYTES || count > CACHE_ITEMS)
            && Arc::strong_count(&i.slot) == 1
        {
            bytes -= i.weight;
            count -= 1;
            return false;
        }
        true
    });
}

pub(in crate::sessions) fn with_index<T>(
    path: &Path,
    provider: Provider,
    check: &dyn Fn() -> Result<()>,
    apply: impl FnOnce(&Index) -> Result<T>,
) -> Result<T> {
    check()?;
    let slot = slot(provider, path);
    let mut weight = 0;
    let result = (|| {
        let mut entry = loop {
            match slot.try_lock() {
                Ok(lock) => break lock,
                Err(std::sync::TryLockError::Poisoned(e)) => break e.into_inner(),
                Err(_) => {
                    check()?;
                    std::thread::sleep(Duration::from_millis(8));
                }
            }
        };
        check()?;
        let stamp = || {
            std::fs::metadata(path)
                .map(|m| crate::sessions::content_revision(&m))
                .map_err(|e| e.to_string())
        };
        let revision = stamp()?;
        if entry.as_ref().is_none_or(|idx| idx.revision != revision) {
            let _permit = ScanPermit::acquire(check)?;
            let mut index = load(path, provider, entry.take(), check)?;
            index.revision = revision;
            let current = stamp()?;
            if current != index.revision && index.checkpoint.is_some() {
                // A busy CLI may have appended a final answer during a cold
                // scan. Catch up once. Do not spin on a continuously moving log.
                index = load(path, provider, Some(index), check)?;
                index.revision = current;
            }
            if stamp()? != index.revision {
                let warning = index.warning.take();
                index.warning = Some("会话正在写入，当前内容可能不完整，请刷新后重试".into());
                let value = apply(&index);
                // Only reuse this snapshot after the ENTIRE old prefix checks out.
                index.warning = warning;
                if index.checkpoint.is_some() {
                    weight = index.weight();
                    *entry = Some(index);
                }
                return value;
            }
            *entry = Some(index);
        }
        let index = entry.as_ref().expect("loaded index");
        weight = index.weight();
        apply(index)
    })();
    shrink(slot, weight);
    result
}

fn load(
    path: &Path,
    provider: Provider,
    previous: Option<Index>,
    check: &dyn Fn() -> Result<()>,
) -> Result<Index> {
    let legacy = provider == Provider::Gemini && path.extension().is_some_and(|e| e == "json");
    let mut index = Index::default();
    if legacy {
        let mut acc = crate::gemini::Accumulator::display();
        acc.load_legacy(path, check)?;
        index.gemini = Some(Box::new(acc));
    } else {
        let mut rows = TranscriptRows::open(
            path,
            previous.as_ref().and_then(|i| i.checkpoint.as_ref()),
            check,
        )?;
        if rows.resumed {
            index = previous.expect("verified prefix");
        } else if provider == Provider::Gemini {
            index.gemini = Some(Box::new(crate::gemini::Accumulator::display()));
        }
        let mut any = rows.resumed;
        while let Some(row) = rows.next(check)? {
            any = true;
            index.push(provider, &row)?;
        }
        index.warning = rows.warning();
        index.checkpoint = rows.checkpoint();
        // Some older clients stored a pretty-printed object with a .jsonl suffix.
        if !any && provider == Provider::Gemini && index.warning.is_some() {
            let mut fallback = crate::gemini::Accumulator::display();
            if fallback.load_legacy(path, check).is_ok() && fallback.session_id.is_some() {
                index.gemini = Some(Box::new(fallback));
                index.warning = None;
                index.checkpoint = None;
            }
        }
    }
    index.finish(check)?;
    Ok(index)
}
