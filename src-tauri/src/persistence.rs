//! 同目录暂存，提交前复核读取时的内容。调用方负责串行化应用内的读改写。
use crate::model::Result;
use std::{
    fs,
    io::{ErrorKind, Read, Write},
    path::Path,
};

pub fn read_optional(path: &Path) -> Result<Option<Vec<u8>>> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("读取 {} 失败：{e}", path.display())),
    }
}

pub fn checked_write(path: &Path, bytes: &[u8], expected: Option<&[u8]>) -> Result<()> {
    let error = |e: std::io::Error| format!("保存 {} 失败：{e}", path.display());
    // 更新链接指向的文件，保留符号链接自身。
    let target = if expected.is_some() {
        fs::canonicalize(path).map_err(error)?
    } else {
        path.to_path_buf()
    };
    let parent = target.parent().ok_or("无效保存目录")?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent).map_err(error)?;
    tmp.write_all(bytes).map_err(error)?;
    if expected.is_some() {
        let permissions = fs::metadata(&target).map_err(error)?.permissions();
        if permissions.readonly() {
            return Err(format!("文件为只读：{}", path.display()));
        }
        tmp.as_file().set_permissions(permissions).map_err(error)?;
    }
    tmp.as_file().sync_all().map_err(error)?;
    if let Some(original) = expected {
        let mut current = Vec::new();
        fs::File::open(path)
            .map_err(error)?
            .take(original.len() as u64 + 1)
            .read_to_end(&mut current)
            .map_err(error)?;
        if current != original || fs::canonicalize(path).map_err(error)? != target {
            return Err(format!("文件已被外部修改，请重新读取：{}", path.display()));
        }
        tmp.persist(target).map_err(|e| error(e.error))?;
    } else {
        // 首次创建时即使其他程序刚好先创建了文件，也不会覆盖它。
        tmp.persist_noclobber(target).map_err(|e| error(e.error))?;
    }
    Ok(())
}
