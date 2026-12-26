// Only linked into the explicitly built local macOS trial. The service owns
// the Keychain item name. No secrets travel via arguments, files or logs.
use keyring::{credential::CredentialApi, Error, Result};

pub(super) struct ProfileStore;

const LIMIT: usize = 64 * 1024;
const LOAD: i32 = 1;
const SAVE: i32 = 2;
const FORGET: i32 = 3;

extern "C" {
    fn sm_profile(action: i32, buffer: *mut u8, size: *mut usize) -> i32;
}

fn exchange(action: i32, bytes: &mut [u8]) -> Result<usize> {
    let mut size = bytes.len();
    // SAFETY: sm_profile is synchronous and never retains either pointer.
    // Only LOAD writes into the slice, checking capacity before copying.
    let status = unsafe { sm_profile(action, bytes.as_mut_ptr(), &mut size) };
    match status {
        0 => Ok(size),
        -25300 => Err(Error::NoEntry),
        _ => Err(Error::PlatformFailure(
            format!("Trial Keychain error {status}").into(),
        )),
    }
}

impl CredentialApi for ProfileStore {
    fn get_secret(&self) -> Result<Vec<u8>> {
        let mut bytes = vec![0; LIMIT];
        let len = exchange(LOAD, &mut bytes)?;
        bytes.truncate(len);
        Ok(bytes)
    }

    fn set_secret(&self, secret: &[u8]) -> Result<()> {
        if secret.len() > LIMIT {
            return Err(Error::TooLong("profile".into(), LIMIT as u32));
        }
        exchange(SAVE, &mut secret.to_vec()).map(|_| ())
    }

    fn delete_credential(&self) -> Result<()> {
        exchange(FORGET, &mut []).map(|_| ())
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}
