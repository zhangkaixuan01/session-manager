mod cache;
mod index;
mod page;

use crate::model::{Preview, Provider, Result};
use crate::remote_reply::{bounded_reply, REPLY_BYTES};
pub(super) use cache::with_index;
pub(super) use index::display_message;
use index::Index;
pub(crate) use page::PageRequest;
use std::path::Path;

pub fn preview(path: &Path, provider: Provider) -> Result<Preview> {
    dialog(path, provider, false)
}

pub fn dialog(path: &Path, provider: Provider, full: bool) -> Result<Preview> {
    with_index(path, provider, &|| Ok(()), |idx| {
        let mut result = idx.empty();
        let mut remaining = 1024 * 1024;
        for message in idx.visible.iter().rev() {
            if !full
                && (result.messages.len() >= 500
                    || (!result.messages.is_empty() && message.text.len() > remaining))
            {
                result.truncated = true;
                break;
            }
            let mut message = (**message).clone();
            if !full && message.text.len() > remaining {
                while !message.text.is_char_boundary(remaining) {
                    remaining -= 1;
                }
                message.text.truncate(remaining);
                result.truncated = true;
            }
            remaining = remaining.saturating_sub(message.text.len());
            result.messages.push(message);
        }
        result.messages.reverse();
        Ok(result)
    })
}

impl Index {
    fn empty(&self) -> Preview {
        Preview {
            session_id: self.id.clone(),
            warning: self.warning.clone(),
            messages: vec![],
            truncated: false,
            page: None,
        }
    }
}

pub(crate) fn with_gemini<T>(
    path: &Path,
    apply: impl FnOnce(&crate::gemini::Accumulator, Option<String>) -> Result<T>,
) -> Result<T> {
    with_index(path, Provider::Gemini, &|| Ok(()), |idx| {
        apply(
            idx.gemini.as_deref().expect("Gemini index"),
            idx.warning.clone(),
        )
    })
}

pub(crate) fn preview_page(
    path: &Path,
    provider: Provider,
    request: &PageRequest,
    check: &dyn Fn() -> Result<()>,
) -> Result<Preview> {
    with_index(path, provider, check, |idx| {
        check()?;
        idx.page(request)
    })
}

// The remote task reader needs the last question plus its final answer, even
// if hundreds of intermediate messages separate them. Never send tool progress.
pub(crate) fn latest_turn(path: &Path, provider: Provider) -> Result<Preview> {
    with_index(path, provider, &|| Ok(()), |idx| {
        let mut turn = idx.empty();
        for message in &idx.latest {
            let mut message = (**message).clone();
            if message.text.len() > REPLY_BYTES {
                message.text = bounded_reply(&message.text, REPLY_BYTES);
                turn.truncated = true;
            }
            turn.messages.push(message);
        }
        Ok(turn)
    })
}

#[cfg(test)]
mod tests;

pub(crate) fn write_transcript(
    roots: &crate::storage::Roots,
    args: &crate::model::FileArgs,
    output: &mut impl std::io::Write,
) -> Result<usize> {
    let path = roots.verify(args.provider_id, &args.source_path, None)?;
    args.check_version(&path)?;
    with_index(&path, args.provider_id, &|| Ok(()), |idx| {
        if args.provider_id == Provider::Gemini && idx.id.is_none() {
            return Err("无法核对 Gemini 会话或没有可导出的消息".into());
        }
        args.verify_identity(roots, &path, idx.id.as_deref())?;
        if let Some(reason) = &idx.warning {
            return Err(format!("无法完整导出，{reason}"));
        }
        for msg in &idx.visible {
            let role = if msg.role == "user" { "我" } else { "助手" };
            writeln!(output, "### {role}\n\n{}\n", msg.text).map_err(|e| e.to_string())?;
        }
        args.check_version(&path)?;
        Ok(idx.visible.len())
    })
}

#[cfg(test)]
mod history_tests;
