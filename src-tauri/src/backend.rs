use crate::model::{ConvertArgs, FileArgs, Provider, RenameArgs, Result, Session};
use crate::{convert, db, gemini, sessions, storage};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

impl FileArgs {
    // Live previews may follow an active log. Destructive or durable operations
    // must refer to the exact version the user selected.
    pub(crate) fn check_version(&self, path: &Path) -> Result<()> {
        let meta = fs::metadata(path).map_err(|e| e.to_string())?;
        if self.content_revision.as_deref() != Some(&sessions::content_revision(&meta)) {
            return Err("会话文件已变化，请刷新列表并重新选择".into());
        }
        Ok(())
    }

    fn verify_deletion(&self, roots: &storage::Roots) -> Result<(PathBuf, bool)> {
        let path = roots.verify(self.provider_id, &self.source_path, None)?;
        self.check_version(&path)?;
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default();
        let standard = storage::standard_history_name(self.provider_id, name, &self.session_id);
        if standard || self.provider_id == Provider::Gemini {
            if roots.verify(self.provider_id, &self.source_path, Some(&self.session_id))? != path {
                return Err("会话路径已变化，请刷新后重试".into());
            }
        } else if uuid::Uuid::parse_str(&self.session_id).is_err()
            || sessions::session_file_id(&path).is_some_and(|id| id != self.session_id)
            || storage::history_header(self.provider_id, &path)?.as_deref()
                != Some(&self.session_id)
        {
            return Err("无法核对导入会话的标识，请手动核对文件".into());
        }
        Ok((path, standard))
    }

    pub(crate) fn read_dialog(
        &self,
        roots: &storage::Roots,
        full: bool,
    ) -> Result<crate::model::Preview> {
        self.read_verified(roots, full, |path| {
            sessions::dialog(path, self.provider_id, full)
        })
    }

    #[cfg(test)]
    pub(crate) fn read_page(
        &self,
        roots: &storage::Roots,
        request: &sessions::PageRequest,
    ) -> Result<crate::model::Preview> {
        self.read_page_checked(roots, request, &|| Ok(()))
    }

    pub(crate) fn read_page_checked(
        &self,
        roots: &storage::Roots,
        request: &sessions::PageRequest,
        check: &dyn Fn() -> Result<()>,
    ) -> Result<crate::model::Preview> {
        check()?;
        self.read_verified(roots, false, |path| {
            sessions::preview_page(path, self.provider_id, request, check)
        })
    }

    pub(crate) fn read_latest_turn(&self, roots: &storage::Roots) -> Result<crate::model::Preview> {
        self.read_verified(roots, false, |path| {
            sessions::latest_turn(path, self.provider_id)
        })
    }

    fn read_verified(
        &self,
        roots: &storage::Roots,
        full: bool,
        read: impl FnOnce(&Path) -> Result<crate::model::Preview>,
    ) -> Result<crate::model::Preview> {
        let path = roots.verify(self.provider_id, &self.source_path, None)?;
        if full {
            self.check_version(&path)?;
        }
        let preview = read(&path)?;
        self.verify_identity(roots, &path, preview.session_id.as_deref())?;
        if full {
            self.check_version(&path)?;
        }
        Ok(preview)
    }
    pub(crate) fn verify_identity(
        &self,
        roots: &storage::Roots,
        path: &Path,
        id: Option<&str>,
    ) -> Result<()> {
        // Some imported histories have a nonstandard filename. Prefer the
        // actual header, only falling back to a validated filename if absent.
        match id {
            Some(id) if !id.is_empty() && id == self.session_id => {}
            Some(_) => return Err("预览来源与所选会话不一致，请刷新列表".into()),
            None if self.provider_id != Provider::Gemini
                && sessions::session_file_id(path) == Some(&self.session_id) => {}
            None => {
                roots.verify(self.provider_id, &self.source_path, Some(&self.session_id))?;
            }
        }
        Ok(())
    }
}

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
        self.list_with_headers(provider, issues, None)
    }

    /// Give the picker verified identities immediately while large Codex
    /// transcripts are waiting to be checked. The flag requests a full pass.
    pub fn list_initial(
        &self,
        provider: Provider,
        issues: &mut storage::ScanIssues,
    ) -> (Vec<Session>, bool) {
        let mut pending = false;
        let list = self.list_with_headers(provider, issues, Some(&mut pending));
        (list, pending)
    }

    fn list_with_headers(
        &self,
        provider: Provider,
        issues: &mut storage::ScanIssues,
        deferred: Option<&mut bool>,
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
            deferred,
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
                    "Gemini 可能仍在使用这条会话。如果标题被覆盖，请在退出 CLI 后再次重命名。"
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
            storage::append_limited(
                &self.roots.codex.join("session_index.jsonl"),
                &json!({"id":args.session_id,"thread_name":title,"updated_at":storage::iso(Some(timestamp))}),
                storage::MAX_HISTORY,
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
        let (path, standard) = args.verify_deletion(&self.roots)?;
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
            Provider::Claude => sessions::live(&self.roots).into_iter().any(|id| {
                args.session_id.eq_ignore_ascii_case(&id) || stem_name == format!("{id}.jsonl")
            }),
            Provider::Codex => sessions::live_codex(&self.roots).into_iter().any(|id| {
                let lower = stem_name.to_lowercase();
                args.session_id.eq_ignore_ascii_case(&id)
                    || lower.ends_with(&format!("-{id}.jsonl"))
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
            return Err("该会话可能仍在运行。请先退出对应 CLI 或关闭终端窗格，稍后再删除。".into());
        }

        let mut extra_candidates = Vec::new();
        match args.provider_id {
            _ if !standard => {} // Imported names give no authority over similarly named siblings.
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
            if args.provider_id == Provider::Codex {
                self.roots.verify(
                    args.provider_id,
                    &extra.to_string_lossy(),
                    Some(&args.session_id),
                )?;
            }
            if args.provider_id == Provider::Claude && !resolved.is_dir() {
                return Err("Claude 关联目录类型已变化，请手动核对".into());
            }
            if !paths.contains(&resolved) {
                paths.push(resolved);
            }
        }
        paths.sort();
        let revision = || -> Result<String> {
            let mut parts = Vec::new();
            for p in &paths {
                let meta = fs::metadata(p).map_err(|e| e.to_string())?;
                parts.push((p, sessions::content_revision(&meta)));
            }
            serde_json::to_string(&parts).map_err(|e| e.to_string())
        };
        let selected = revision()?;
        let ambiguous = paths
            .iter()
            .filter(|p| p.is_file())
            .any(|p| sessions::ambiguous_use(&self.roots, args.provider_id, p));
        if (!standard || confirmed.is_some() || ambiguous)
            && confirmed.as_deref() != Some(selected.as_str())
        {
            let reason = if ambiguous {
                "可能有外部 CLI 正在使用该会话，继续可能中断记录。请核对以上路径。"
            } else if !standard {
                "导入记录的文件名不符合常规格式。只移动以上文件，不处理同名关联项。"
            } else {
                "关联记录发生变化，请重新核对以上路径。"
            };
            return Ok(json!({"ok":false,"confirmation":selected,"paths":paths,"reason":reason}));
        }
        // Recheck after scanning processes and collecting sidecars.
        for item in &paths {
            if fs::canonicalize(item).as_ref().ok() != Some(item) {
                return Err("会话路径已变化，请刷新后重试".into());
            }
            if item == &path {
                if args.verify_deletion(&self.roots)?.0 != path {
                    return Err("会话路径已变化，请刷新后重试".into());
                }
            } else if item.is_file() {
                if args.provider_id == Provider::Claude {
                    return Err("关联目录已变化，请刷新后重试".into());
                }
                self.roots.verify(
                    args.provider_id,
                    &item.to_string_lossy(),
                    Some(&args.session_id),
                )?;
            } else if args.provider_id != Provider::Claude || *item != path.with_extension("") {
                return Err("关联文件已变化，请刷新后重试".into());
            }
        }
        if revision()? != selected {
            return Err("会话或关联文件已变化，请刷新后重试".into());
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

#[cfg(test)]
mod identity_tests {
    use super::*;

    #[test]
    fn imported_history_does_not_authorize_a_sibling() {
        let temp = tempfile::tempdir().unwrap();
        let backend = Backend::new(storage::Roots {
            claude: temp.path().join("claude"),
            codex: temp.path().join("codex"),
            gemini: temp.path().join("gemini"),
            sqlite_home: None,
        });
        let dir = backend.roots.claude.join("projects").join("demo");
        fs::create_dir_all(dir.join("import")).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let path = dir.join("import.jsonl");
        let row =
            json!({"type":"user","sessionId":id,"message":{"role":"user","content":"example"}});
        storage::write_new(&path, &[row]).unwrap();
        let selected = |file: &Path| FileArgs {
            provider_id: Provider::Claude,
            source_path: file.to_string_lossy().into_owned(),
            session_id: id.clone(),
            content_revision: Some(sessions::content_revision(&fs::metadata(file).unwrap())),
        };
        assert!(selected(&path).read_dialog(&backend.roots, true).is_ok());
        let result = backend.delete(selected(&path)).unwrap();
        assert_eq!(result["paths"], json!([path.canonicalize().unwrap()]));
        assert!(result["confirmation"].is_string());
        assert!(path.is_file());
        let headerless = dir.join(format!("copy-{id}.jsonl"));
        storage::write_new(
            &headerless,
            &[json!({"type":"user","message":{"content":"import"}})],
        )
        .unwrap();
        assert!(selected(&headerless)
            .read_dialog(&backend.roots, true)
            .is_ok());
        assert!(backend.delete(selected(&headerless)).is_err());
    }

    #[test]
    fn selecting_a_history_does_not_authorize_a_replacement() {
        let temp = tempfile::tempdir().unwrap();
        let roots = storage::Roots {
            claude: temp.path().join("claude"),
            codex: temp.path().join("codex"),
            gemini: temp.path().join("gemini"),
            sqlite_home: None,
        };
        let backend = Backend::new(roots);
        let dir = backend.roots.claude.join("projects").join("demo");
        fs::create_dir_all(&dir).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let path = dir.join(format!("{id}.jsonl"));
        let replace = |sid: &str, text: &str| {
            let row = json!({"type":"user","sessionId":sid,"cwd":"/example","message":{"role":"user","content":text}});
            fs::write(&path, format!("{row}\n")).unwrap();
        };
        replace(&id, "first");
        let expected = sessions::content_revision(&fs::metadata(&path).unwrap());
        let selected = || FileArgs {
            provider_id: Provider::Claude,
            source_path: path.to_string_lossy().into_owned(),
            session_id: id.clone(),
            content_revision: Some(expected.clone()),
        };
        assert!(selected().read_dialog(&backend.roots, true).is_ok());
        replace(&id, "same session, newer message");
        assert!(selected().read_dialog(&backend.roots, true).is_err());
        assert!(selected().check_version(&path).is_err());
        assert!(selected().read_dialog(&backend.roots, false).is_ok());
        replace(&uuid::Uuid::new_v4().to_string(), "second");
        let mut forged = selected();
        forged.content_revision = Some(sessions::content_revision(&fs::metadata(&path).unwrap()));
        assert!(forged.read_dialog(&backend.roots, false).is_err());
        assert!(forged.read_dialog(&backend.roots, true).is_err());
        assert!(backend.delete(forged).is_err());
        assert!(path.is_file());
    }
}
