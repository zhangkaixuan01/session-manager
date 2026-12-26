use crate::model::{ConvertArgs, FileArgs, Provider, RenameArgs, Result, Session};
use crate::{convert, db, gemini, sessions, storage};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub struct Backend {
    pub roots: storage::Roots,
    claude_cache: Mutex<sessions::Cache>,
    codex_cache: Mutex<sessions::Cache>,
    gemini_cache: Mutex<sessions::Cache>,
    overrides: Mutex<HashMap<String, db::PendingRename>>,
}

impl Backend {
    pub fn new(roots: storage::Roots) -> Self {
        Self {
            roots,
            claude_cache: Mutex::new(Default::default()),
            codex_cache: Mutex::new(Default::default()),
            gemini_cache: Mutex::new(Default::default()),
            overrides: Mutex::new(HashMap::new()),
        }
    }

    pub fn with_cache_dir(roots: storage::Roots, cache_dir: &Path) -> Self {
        Self {
            roots,
            claude_cache: Mutex::new(sessions::Cache::with_disk_path(
                cache_dir.join("claude-scan-cache-v1.json"),
            )),
            codex_cache: Mutex::new(sessions::Cache::with_disk_path(
                cache_dir.join("codex-scan-cache-v1.json"),
            )),
            gemini_cache: Mutex::new(sessions::Cache::with_disk_path(
                cache_dir.join("gemini-scan-cache-v1.json"),
            )),
            overrides: Mutex::new(HashMap::new()),
        }
    }

    fn cache_for(&self, provider: Provider) -> &Mutex<sessions::Cache> {
        match provider {
            Provider::Claude => &self.claude_cache,
            Provider::Codex => &self.codex_cache,
            Provider::Gemini => &self.gemini_cache,
        }
    }

    fn known_other_project_dirs(&self) -> Vec<String> {
        let mut dirs = Vec::new();
        if let Ok(c) = self.claude_cache.lock() {
            dirs.extend(c.cached_project_dirs());
        }
        if let Ok(c) = self.codex_cache.lock() {
            dirs.extend(c.cached_project_dirs());
        }
        dirs
    }

    pub fn list(&self, provider: Provider) -> Vec<Session> {
        self.list_checked(provider, &mut storage::ScanIssues::default())
    }

    pub fn list_checked(
        &self,
        provider: Provider,
        issues: &mut storage::ScanIssues,
    ) -> Vec<Session> {
        if provider == Provider::Codex {
            if let Ok(mut pending) = self.overrides.lock() {
                if !pending.is_empty() {
                    let latest = db::titles(&self.roots);
                    pending.retain(|id, request| {
                        if latest.get(id).is_some_and(|title| title != &request.title) {
                            return false;
                        }
                        request.apply(id, true);
                        !request.paths.is_empty()
                    });
                    if let Ok(mut cache) = self.codex_cache.lock() {
                        cache.invalidate_codex_titles();
                    }
                }
            }
        }
        let known_dirs = if provider == Provider::Gemini {
            self.known_other_project_dirs()
        } else {
            Vec::new()
        };

        let Ok(mut cache) = self.cache_for(provider).lock() else {
            issues.record(
                &self.roots.session_roots(provider)[0],
                "扫描状态异常，请重试",
            );
            return Vec::new();
        };
        sessions::scan_checked(
            &self.roots,
            provider,
            &mut cache,
            &HashMap::new(),
            &known_dirs,
            issues,
        )
    }

    pub fn rename(&self, args: RenameArgs) -> Result<Value> {
        let title = args.new_title.trim();
        if title.is_empty() || title.len() > 512 || title.chars().any(char::is_control) {
            return Err("标题应为 1–512 字节，不能包含换行或控制字符".into());
        }
        let path =
            self.roots
                .verify(args.provider_id, &args.source_path, Some(&args.session_id))?;
        let mut warnings = vec![];
        let mut updated = false;
        if args.provider_id == Provider::Claude {
            storage::append(
                &path,
                &json!({"type":"custom-title","customTitle":title,"sessionId":args.session_id}),
            )?;
            if sessions::live(&self.roots).contains(&args.session_id) {
                warnings.push(
                    "会话正在运行，CLI 后续保存可能覆盖标题；如被覆盖，可结束后再次重命名"
                        .to_owned(),
                );
            }
            if let Ok(mut c) = self.claude_cache.lock() {
                c.invalidate_path(&path);
                c.flush_to_disk();
            }
        } else if args.provider_id == Provider::Gemini {
            gemini::rename_file(&path, title)?;
            if sessions::live_gemini(&self.roots).contains(&args.session_id.to_lowercase()) {
                warnings.push(
                    "会话正在运行，CLI 后续保存可能覆盖标题；如被覆盖，可结束后再次重命名"
                        .to_owned(),
                );
            }
            if let Ok(mut c) = self.gemini_cache.lock() {
                c.invalidate_path(&path);
                c.flush_to_disk();
            }
            updated = true;
        } else {
            let mut pending = self.overrides.lock().map_err(|_| "标题同步状态异常")?;
            let timestamp = chrono::Utc::now().timestamp_millis();
            storage::append(
                &self.roots.codex.join("session_index.jsonl"),
                &json!({"id":args.session_id,"thread_name":title,"updated_at":storage::iso(Some(timestamp))}),
            )?;
            let mut request = db::PendingRename {
                title: title.into(),
                timestamp,
                paths: self
                    .roots
                    .db_paths()
                    .into_iter()
                    .filter(|p| p.exists())
                    .collect(),
            };
            updated = request.apply(&args.session_id, false);
            pending.remove(&args.session_id);
            if !request.paths.is_empty() {
                for p in &request.paths {
                    warnings.push(format!(
                        "标题索引已保存，数据库暂未同步，刷新时重试（{}）",
                        p.display()
                    ));
                }
                pending.insert(args.session_id, request);
            } else if !updated {
                warnings.push("已保存标题索引，数据库中尚无该会话".into());
            }
            if let Ok(mut c) = self.codex_cache.lock() {
                c.invalidate_codex_titles();
            }
        }
        Ok(json!({"ok":true,"warnings":warnings,"dbUpdated":updated}))
    }

    pub fn delete(&self, args: FileArgs) -> Result<Value> {
        self.delete_checked(args, None)
    }
    pub(crate) fn delete_checked(
        &self,
        args: FileArgs,
        confirmed: Option<String>,
    ) -> Result<Value> {
        // Deletion must see processes started within the shared snapshot's TTL.
        sessions::invalidate_process_snapshot();
        let path = self
            .roots
            .verify(args.provider_id, &args.source_path, None)?;
        let stem_name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let gemini_header_sid = if args.provider_id == Provider::Gemini {
            gemini::read_header_session_id(&path).ok().flatten()
        } else {
            None
        };
        let is_live = match args.provider_id {
            Provider::Claude => sessions::live(&self.roots)
                .into_iter()
                .any(|id| stem_name == format!("{id}.jsonl")),
            Provider::Codex => sessions::live_codex(&self.roots).into_iter().any(|id| {
                let lower = stem_name.to_lowercase();
                lower.ends_with(&format!("-{id}.jsonl"))
                    || lower.ends_with(&format!("-{id}.jsonl.zst"))
            }),
            Provider::Gemini => {
                let live_ids = sessions::live_gemini(&self.roots);
                gemini_header_sid
                    .as_deref()
                    .is_some_and(|sid| live_ids.contains(&sid.to_lowercase()))
                    || live_ids
                        .iter()
                        .any(|id| gemini::filename_matches_session_id(&stem_name, id))
            }
        };
        if is_live {
            return Err("该会话正在运行中，请先退出对应 CLI 或关闭终端窗格后再删除".into());
        }

        let mut extra_candidates = Vec::new();
        match args.provider_id {
            Provider::Claude => extra_candidates.push(path.with_extension("")),
            Provider::Codex => {
                if path.extension().is_some_and(|x| x == "zst") {
                    extra_candidates.push(path.with_extension(""));
                } else {
                    extra_candidates.push(PathBuf::from(format!("{}.zst", path.display())));
                }
            }
            Provider::Gemini => {
                if path.extension().is_some_and(|x| x == "jsonl") {
                    extra_candidates.push(path.with_extension("json"));
                } else {
                    extra_candidates.push(PathBuf::from(format!("{}l", path.display())));
                }
                // Also collect any differently-timestamped legacy `.json` / `.jsonl` siblings in `chats/` sharing the same `sessionId`
                if let (Some(ref target_sid), Some(chats_dir)) = (&gemini_header_sid, path.parent())
                {
                    if let Ok(entries) = fs::read_dir(chats_dir) {
                        for entry in entries.flatten() {
                            let Ok(ft) = entry.file_type() else {
                                continue;
                            };
                            if ft.is_symlink() || !ft.is_file() {
                                continue;
                            }
                            let sibling = entry.path();
                            if sibling == path || extra_candidates.contains(&sibling) {
                                continue;
                            }
                            let sib_name = entry.file_name();
                            let sib_name_str = sib_name.to_string_lossy();
                            if gemini::filename_matches_session_id(&sib_name_str, target_sid)
                                && gemini::read_header_session_id(&sibling)
                                    .ok()
                                    .flatten()
                                    .as_deref()
                                    == Some(target_sid.as_str())
                            {
                                extra_candidates.push(sibling);
                            }
                        }
                    }
                }
            }
        }

        let mut paths = vec![path.clone()];
        let gemini_tmp_canon = (args.provider_id == Provider::Gemini)
            .then(|| fs::canonicalize(self.roots.gemini.join("tmp")).ok())
            .flatten();
        for extra in extra_candidates {
            if !extra.exists() {
                continue;
            }
            if fs::symlink_metadata(&extra)
                .map_err(|e| e.to_string())?
                .is_symlink()
            {
                return Err("关联文件是符号链接，请手动核对".into());
            }
            if args.provider_id == Provider::Gemini
                && (gemini_header_sid.is_none()
                    || gemini::read_header_session_id(&extra)? != gemini_header_sid)
            {
                return Err("关联文件会话标识不一致，请手动核对".into());
            }
            let resolved = fs::canonicalize(&extra).map_err(|e| e.to_string())?;
            let in_allowed_root = self
                .roots
                .session_roots(args.provider_id)
                .iter()
                .any(|r| fs::canonicalize(r).is_ok_and(|r| resolved.starts_with(r)));
            if !in_allowed_root {
                return Err("关联文件路径超出允许范围".into());
            }
            if args.provider_id == Provider::Gemini
                && !gemini_tmp_canon
                    .as_deref()
                    .is_some_and(|gt| gemini::is_valid_chat_file_layout(gt, &resolved))
            {
                return Err("关联文件路径不是受支持的 Gemini 会话文件".into());
            }
            if !paths.contains(&resolved) {
                paths.push(resolved);
            }
        }
        paths.sort();
        if paths
            .iter()
            .filter(|p| p.is_file())
            .any(|p| sessions::ambiguous_use(&self.roots, args.provider_id, p))
        {
            let mut revision = String::new();
            for p in &paths {
                let meta = fs::metadata(p).map_err(|e| e.to_string())?;
                revision.push_str(&format!("{:?}:{}:{:?};", p, meta.len(), meta.modified()));
            }
            if confirmed.as_deref() != Some(revision.as_str()) {
                return Ok(json!({"ok":false,"confirmation":revision,"paths":paths}));
            }
        }
        // Never fall back to permanent deletion if recycle-bin operations fail.
        trash::delete_all(&paths)
            .map_err(|e| format!("移入回收站失败（部分文件可能已移动），请刷新列表：{e}"))?;
        if let Ok(mut c) = self.cache_for(args.provider_id).lock() {
            for p in &paths {
                c.invalidate_path(p);
            }
            c.flush_to_disk();
        }
        Ok(json!({"ok":true,"extraTrashed":paths.len()-1}))
    }

    pub(crate) fn convert(&self, args: &ConvertArgs) -> Result<Value> {
        let known_dirs = self.known_other_project_dirs();
        let result = convert::convert_with_known_dirs(&self.roots, args, &known_dirs)?;
        if let Ok(mut cache) = self.codex_cache.lock() {
            cache.invalidate_codex_titles();
        }
        Ok(result)
    }
}
