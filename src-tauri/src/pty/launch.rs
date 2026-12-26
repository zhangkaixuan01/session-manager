use super::PtyLaunchKind;
use crate::model::Result;
use portable_pty::CommandBuilder;
use std::env;
use std::path::{Path, PathBuf};
use uuid::Uuid;

fn validate_resume_id(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    let parsed = Uuid::parse_str(trimmed).map_err(|_| "无效的会话恢复 ID")?;
    Ok(parsed.to_string())
}

fn validate_worktree_name(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 64 || trimmed.starts_with('-') {
        return Err("Worktree 名称应为 1–64 个字符，且不能以连字符开头".into());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err("Worktree 名称仅允许字母、数字、点、下划线或连字符".into());
    }
    Ok(trimmed.to_owned())
}

fn validate_gemini_resume_id(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || trimmed.starts_with('-')
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        return Err("无效的 Gemini 会话恢复 ID".into());
    }
    Ok(trimmed.to_owned())
}

pub(super) fn build_agent_command(
    kind: PtyLaunchKind,
    resume_id: Option<&str>,
    worktree_name: Option<&str>,
) -> Result<Option<String>> {
    match kind {
        PtyLaunchKind::Shell => Ok(None),
        PtyLaunchKind::Claude => {
            if let Some(id) = resume_id.filter(|s| !s.trim().is_empty()) {
                let valid = validate_resume_id(id)?;
                Ok(Some(format!("claude --resume {valid}")))
            } else {
                Ok(Some("claude".into()))
            }
        }
        PtyLaunchKind::ClaudeWorktree => {
            if let Some(name) = worktree_name.filter(|s| !s.trim().is_empty()) {
                let valid = validate_worktree_name(name)?;
                Ok(Some(format!("claude -w {valid}")))
            } else {
                Ok(Some("claude -w".into()))
            }
        }
        PtyLaunchKind::Codex => {
            if let Some(id) = resume_id.filter(|s| !s.trim().is_empty()) {
                let valid = validate_resume_id(id)?;
                Ok(Some(format!("codex resume {valid}")))
            } else {
                Ok(Some("codex".into()))
            }
        }
        PtyLaunchKind::Gemini => {
            if let Some(id) = resume_id.filter(|s| !s.trim().is_empty()) {
                let valid = validate_gemini_resume_id(id)?;
                Ok(Some(format!("gemini --resume {valid}")))
            } else {
                Ok(Some("gemini".into()))
            }
        }
    }
}

pub(super) fn resolve_cwd(requested: Option<&str>) -> Result<(PathBuf, bool)> {
    if let Some(raw) = requested.map(str::trim).filter(|s| !s.is_empty()) {
        let candidate = PathBuf::from(raw);
        if candidate.is_dir() {
            return Ok((candidate, false));
        }
        let home = dirs::home_dir().ok_or("找不到用户主目录")?;
        return Ok((home, true));
    }
    let home = dirs::home_dir().ok_or("找不到用户主目录")?;
    Ok((home, false))
}

#[cfg(windows)]
pub(super) fn build_platform_command(
    cwd: &Path,
    agent_cmd: Option<&str>,
    agent_only: bool,
) -> (CommandBuilder, String, Option<String>) {
    let pwsh_in_path = env::var_os("PATH")
        .is_some_and(|paths| env::split_paths(&paths).any(|dir| dir.join("pwsh.exe").is_file()));
    let (program, label) = if pwsh_in_path {
        ("pwsh.exe", "pwsh")
    } else {
        ("powershell.exe", "powershell")
    };
    let utf8_init =
        "[Console]::InputEncoding=[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)";
    // Transparently wrap user's prompt (works in PowerShell 5.1, pwsh 7+, and Set-StrictMode -Version Latest) to emit Windows Terminal OSC 9;9 CWD updates and sync Win32 PEB CurrentDirectory on `cd`.
    let osc_cwd_hook = "$__smP=(Get-Item Function:\\prompt -ErrorAction SilentlyContinue).ScriptBlock;function global:prompt{try{if($PWD.Provider.Name -eq 'FileSystem'){[Environment]::CurrentDirectory=$PWD.ProviderPath;[Console]::Write(\"$([char]27)]9;9;$($PWD.ProviderPath)$([char]7)\")}}catch{};if($__smP){&$__smP}else{\"PS $($executionContext.SessionState.Path.CurrentLocation)$('>'*($nestedPromptLevel+1)) \"}}";
    let startup_script = match agent_cmd {
        Some(ac) => format!("{utf8_init}; {osc_cwd_hook}; {ac}"),
        None => format!("{utf8_init}; {osc_cwd_hook}"),
    };
    let mut cmd = CommandBuilder::new(program);
    cmd.cwd(cwd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    if agent_only {
        cmd.args(["-NoLogo", "-Command", &startup_script]);
    } else {
        cmd.args(["-NoLogo", "-NoExit", "-Command", &startup_script]);
    }
    (cmd, label.to_owned(), None)
}

#[cfg(not(windows))]
pub(super) fn build_platform_command(
    cwd: &Path,
    agent_cmd: Option<&str>,
    agent_only: bool,
) -> (CommandBuilder, String, Option<String>) {
    // A GUI launch may not include npm, nvm or bundled CLI bins. Preserve
    // the user's login shell preference, supplement PATH only if missing.
    let fallback = agent_cmd
        .and_then(|cmd| cmd.split_whitespace().next())
        .filter(|name| matches!(*name, "codex" | "gemini"))
        .and_then(|name| crate::cli::find(name).map(|path| (name, path)));
    let configure = |cmd: &mut CommandBuilder, line: String| {
        if let Some((name, path)) = &fallback {
            if let Some(dir) = path.parent() {
                cmd.env("SM_CLI_BIN", dir);
                return format!(
                    r#"command -v {name} >/dev/null 2>&1 || export PATH="$SM_CLI_BIN:$PATH"; unset SM_CLI_BIN; {line}"#
                );
            }
        }
        line
    };
    let candidates = [
        env::var("SHELL").ok(),
        Some("/bin/zsh".to_owned()),
        Some("/bin/bash".to_owned()),
        Some("/bin/sh".to_owned()),
    ];
    let program = candidates
        .into_iter()
        .flatten()
        .find(|p| Path::new(p).is_file())
        .unwrap_or_else(|| "/bin/sh".to_owned());
    // A remotely writable CLI must never fall back to a shell on failure or exit.
    if agent_only {
        let login = if program.ends_with("/zsh") || program.ends_with("/bash") {
            program.as_str()
        } else {
            "/bin/bash"
        };
        let mut cmd = CommandBuilder::new(login);
        cmd.cwd(cwd);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        let line = configure(
            &mut cmd,
            format!("{}; exit $?", agent_cmd.unwrap_or_default()),
        );
        cmd.args([
            "-l", "-i", "-c",
            // Keep the CLI as a child for PID-based session binding and busy checks.
            &line,
        ]);
        return (cmd, "AI".into(), None);
    }
    let label = Path::new(&program)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("shell")
        .to_owned();

    let mut cmd = CommandBuilder::new(&program);
    cmd.cwd(cwd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    if env::var_os("LANG").is_none() {
        cmd.env("LANG", "en_US.UTF-8");
    }

    let mut deferred_stdin = None;
    match agent_cmd {
        None => {
            cmd.arg("-l");
        }
        Some(ac) => {
            if label == "zsh" || label == "bash" {
                let escaped_prog = program.replace('\'', "'\\''");
                let line = configure(&mut cmd, format!("{ac}; exec '{escaped_prog}' -l"));
                cmd.args(["-l", "-i", "-c", &line]);
            } else {
                cmd.arg("-l");
                deferred_stdin = Some(format!("{ac}\n"));
            }
        }
    }
    (cmd, label, deferred_stdin)
}
