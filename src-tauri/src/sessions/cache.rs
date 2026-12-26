use crate::{db, model::Session};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Instant, UNIX_EPOCH};

const DISK_CACHE_VERSION: u32 = 1;
type StampNanos = Option<(u64, u32)>;

pub(super) fn stamp_nanos(st: &fs::Metadata) -> StampNanos {
    st.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| (d.as_secs(), d.subsec_nanos()))
}

#[derive(Serialize, Deserialize)]
struct DiskCachePayload {
    version: u32,
    entries: Vec<DiskCacheEntry>,
}

#[derive(Serialize, Deserialize)]
struct DiskCacheEntry {
    path: String,
    len: u64,
    stamp: StampNanos,
    session: Option<Session>,
}

#[derive(Default)]
pub struct Cache {
    pub(super) entries: HashMap<PathBuf, (u64, StampNanos, Option<Session>)>,
    pub(super) codex_titles: db::TitleCache,
    disk_path: Option<PathBuf>,
    pub(super) dirty: bool,
    pub(super) last_flush: Option<Instant>,
}

impl Cache {
    pub fn with_disk_path(path: PathBuf) -> Self {
        let mut entries = HashMap::new();
        if let Ok(bytes) = fs::read(&path) {
            if let Ok(payload) = serde_json::from_slice::<DiskCachePayload>(&bytes) {
                if payload.version == DISK_CACHE_VERSION {
                    entries.reserve(payload.entries.len());
                    for item in payload.entries {
                        entries.insert(
                            PathBuf::from(item.path),
                            (item.len, item.stamp, item.session),
                        );
                    }
                }
            }
        }
        Self {
            entries,
            codex_titles: Default::default(),
            disk_path: Some(path),
            dirty: false,
            last_flush: None,
        }
    }

    pub fn flush_to_disk(&mut self) {
        if !self.dirty {
            return;
        }
        let Some(target) = &self.disk_path else {
            self.dirty = false;
            return;
        };
        if let Some(parent) = target.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let payload = DiskCachePayload {
            version: DISK_CACHE_VERSION,
            entries: self
                .entries
                .iter()
                .map(|(k, (len, stamp, session))| DiskCacheEntry {
                    path: k.to_string_lossy().into_owned(),
                    len: *len,
                    stamp: *stamp,
                    session: session.clone(),
                })
                .collect(),
        };
        // Cache writes can be retried on the next refresh. Keep the last usable cache on error.
        if let Some(parent) = target.parent() {
            if let Ok(mut tmp) = tempfile::NamedTempFile::new_in(parent) {
                use std::io::Write;
                let mut buf = std::io::BufWriter::new(tmp.as_file_mut());
                let ok = serde_json::to_writer(&mut buf, &payload).is_ok() && buf.flush().is_ok();
                drop(buf);
                if ok && tmp.persist(target).is_ok() {
                    self.dirty = false;
                    self.last_flush = Some(Instant::now());
                }
            }
        }
    }

    pub fn invalidate(&mut self) {
        if !self.entries.is_empty() {
            self.entries.clear();
            self.dirty = true;
        }
        self.codex_titles.invalidate();
    }

    pub fn invalidate_path(&mut self, path: &Path) {
        if self.entries.remove(path).is_some() {
            self.dirty = true;
        }
    }

    pub fn invalidate_codex_titles(&mut self) {
        self.codex_titles.invalidate();
    }

    pub fn cached_project_dirs(&self) -> Vec<String> {
        let mut set = HashSet::new();
        for (_, _, sess) in self.entries.values() {
            if let Some(dir) = sess.as_ref().and_then(|s| s.project_dir.as_deref()) {
                if !dir.trim().is_empty() {
                    set.insert(dir.to_owned());
                }
            }
        }
        set.into_iter().collect()
    }
}
