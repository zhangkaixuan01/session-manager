use crate::{db, model::Session};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Instant, UNIX_EPOCH};

const DISK_CACHE_VERSION: u32 = 2;

/// Opaque to JavaScript so sub-millisecond file changes are preserved.
pub fn content_revision(st: &fs::Metadata) -> String {
    let nanos = st
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // Replacements and edits can intentionally preserve mtime.
        format!(
            "{}-{nanos}-{}-{}-{}",
            st.len(),
            st.ino(),
            st.ctime(),
            st.ctime_nsec()
        )
    }
    #[cfg(not(unix))]
    {
        let created = st
            .created()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_nanos());
        format!("{}-{nanos}-{created}", st.len())
    }
}

#[derive(Serialize, Deserialize)]
struct DiskCachePayload<T> {
    version: u32,
    entries: T,
}

#[derive(Serialize, Deserialize)]
pub(super) struct CachedFile {
    pub revision: String,
    pub session: Option<Session>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub location: Option<crate::gemini::ProjectLocation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

type Entries = HashMap<PathBuf, CachedFile>;

#[derive(Default)]
pub struct Cache {
    pub(super) entries: Entries,
    pub(super) codex_titles: db::TitleCache,
    disk_path: Option<PathBuf>,
    pub(super) dirty: bool,
    pub(super) last_flush: Option<Instant>,
}

impl Cache {
    pub fn with_disk_path(path: PathBuf) -> Self {
        let entries = fs::read(&path)
            .ok()
            .and_then(|raw| serde_json::from_slice::<DiskCachePayload<Entries>>(&raw).ok())
            .filter(|payload| payload.version == DISK_CACHE_VERSION)
            .map(|payload| payload.entries)
            .unwrap_or_default();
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
            entries: &self.entries,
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
        for entry in self.entries.values() {
            if let Some(dir) = entry
                .session
                .as_ref()
                .and_then(|s| s.project_dir.as_deref())
            {
                if !dir.trim().is_empty() {
                    set.insert(dir.to_owned());
                }
            }
        }
        set.into_iter().collect()
    }
}
