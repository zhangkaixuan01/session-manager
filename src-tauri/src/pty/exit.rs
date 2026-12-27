//! A close/update decision is only valid for the activity the user saw.
//! Never hold this lock while inspecting or stopping processes.
use super::PtyManager;
use crate::model::Result;

#[derive(Default)]
pub(super) struct ExitGate {
    revision: u64,
    sealed: bool,
}

#[derive(serde::Serialize)]
pub(crate) struct ExitStatus {
    revision: u64,
    busy: bool,
    uncertain: bool,
}

impl PtyManager {
    pub(super) fn note_input(&self) -> Result<()> {
        self.record_activity(true)
    }

    pub(super) fn note_terminal_write(&self, data: &str) -> Result<()> {
        // Opening or dismissing a dialog can itself produce xterm focus
        // reports. Still reject them once the exit gate is sealed.
        self.record_activity(!matches!(data, "\x1b[I" | "\x1b[O"))
    }

    fn record_activity(&self, user_input: bool) -> Result<()> {
        let mut gate = self.exit_gate.lock().map_err(|_| "退出状态异常")?;
        if gate.sealed {
            return Err("工作区正在退出，未接收操作".into());
        }
        if user_input {
            gate.revision = gate.revision.wrapping_add(1);
        }
        Ok(())
    }

    pub(crate) fn exit_status(&self) -> Result<ExitStatus> {
        let revision = self.exit_gate.lock().map_err(|_| "退出状态异常")?.revision;
        let busy = self.has_any_busy();
        Ok(ExitStatus {
            revision,
            uncertain: busy.is_err(),
            busy: busy.unwrap_or(true),
        })
    }

    pub(crate) fn begin_exit(&self, revision: u64, confirmed: bool) -> Result<bool> {
        // Recheck even for idle shells. An externally started child may have
        // appeared without a corresponding write in the renderer.
        let busy = self.has_any_busy().unwrap_or(true);
        let mut gate = self.exit_gate.lock().map_err(|_| "退出状态异常")?;
        if gate.sealed {
            return Err("工作区已在退出".into());
        }
        if gate.revision != revision || (busy && !confirmed) {
            return Ok(false);
        }
        gate.sealed = true;
        Ok(true)
    }

    pub(crate) fn exit_sealed(&self) -> bool {
        self.exit_gate.lock().is_ok_and(|g| g.sealed)
    }

    pub(crate) fn cancel_exit(&self) -> Result<u64> {
        let mut gate = self.exit_gate.lock().map_err(|_| "退出状态异常")?;
        gate.sealed = false;
        gate.revision = gate.revision.wrapping_add(1);
        Ok(gate.revision)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn terminal_focus_changes_do_not_revoke_exit_confirmation() {
        let p = PtyManager::default();
        let before = p.exit_status().unwrap();
        p.note_terminal_write("\x1b[O").unwrap();
        p.note_terminal_write("\x1b[I").unwrap();
        assert!(p.begin_exit(before.revision, true).unwrap());
        assert!(p.note_terminal_write("\x1b[I").is_err());
        let next = p.cancel_exit().unwrap();
        p.note_terminal_write("\x1b[Irun").unwrap();
        assert!(!p.begin_exit(next, true).unwrap());
    }

    #[test]
    fn stale_confirmation_does_not_cover_new_input() {
        let p = PtyManager::default();
        let before = p.exit_status().unwrap();
        p.note_input().unwrap();
        assert!(!p.begin_exit(before.revision, true).unwrap());
        let now = p.exit_status().unwrap();
        assert!(p.begin_exit(now.revision, false).unwrap());
        assert!(p.reserve("new").is_err());
        assert!(p.note_input().is_err());
        let after_release = p.cancel_exit().unwrap();
        assert_eq!(after_release, p.exit_status().unwrap().revision);
        assert!(!p.begin_exit(now.revision, true).unwrap());
        assert!(p.reserve("new").is_ok());
        let pending = p.exit_status().unwrap();
        assert!(pending.busy);
        assert!(!p.begin_exit(pending.revision, false).unwrap());
    }
}
