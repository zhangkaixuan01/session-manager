use super::{validate, Settings};
use crate::model::Result;
use keyring::{Entry, Error};
use serde::{Deserialize, Serialize};

#[cfg(sm_trial_keychain)]
mod trial;

// Store the bot, its sole recipient and the grants as one item. Never mix a
// fresh app secret with an owner or permission set from an earlier pairing.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Profile {
    pub id: String,
    pub secret: String,
    pub owner: String,
    pub settings: Settings,
}

const INVALID: &str = "已保存的飞书配置无效，请清除后重新配对。";

fn entry() -> Result<Entry> {
    #[cfg(sm_trial_keychain)]
    if !cfg!(debug_assertions) {
        return Ok(Entry::new_with_credential(Box::new(trial::ProfileStore)));
    }
    // keyring defaults to an in-memory mock on unsupported platforms.
    if !cfg!(any(target_os = "macos", windows)) {
        return Err("当前系统不支持保存飞书配置。".into());
    }
    let service = if cfg!(debug_assertions) {
        "com.las.session-manager.tauri.feishu.dev"
    } else {
        "com.las.session-manager.tauri.feishu"
    };
    Entry::new(service, "paired-bot-v1").map_err(|_| "无法打开系统凭证库。".into())
}

impl Profile {
    fn check(&self) -> Result<()> {
        if self.owner.trim().is_empty() || self.owner.len() > 256 {
            return Err(INVALID.into());
        }
        validate(&self.id, &self.secret, &self.settings).map_err(|_| INVALID.into())
    }

    fn write(&self, store: &Entry) -> Result<()> {
        self.check()?;
        let bytes = serde_json::to_vec(self).map_err(|_| INVALID)?;
        store.set_secret(&bytes).map_err(|err| match err {
            Error::TooLong(_, _) => "配置过长，无法保存到系统凭证库。请减少授权目录。".into(),
            _ => "未能保存到系统凭证库，请检查访问权限。".into(),
        })
    }

    fn read(store: &Entry) -> Result<Self> {
        let bytes = store.get_secret().map_err(|err| match err {
            Error::NoEntry => "系统凭证库中未找到飞书配置，请清除后重新配对。",
            _ => "无法读取飞书配置，请解锁系统凭证库并允许访问后重试。",
        })?;
        let profile: Self = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
        profile.check()?;
        Ok(profile)
    }
}

fn delete(store: &Entry) -> Result<()> {
    match store.delete_credential() {
        Ok(()) | Err(Error::NoEntry) => Ok(()),
        Err(_) => Err("未能清除飞书配置，请允许访问系统凭证库后重试。".into()),
    }
}

// The OS may prompt for access. Never block the UI or the WebSocket heartbeat.
async fn with_store<T: Send + 'static>(
    action: impl FnOnce(&Entry) -> Result<T> + Send + 'static,
) -> Result<T> {
    tauri::async_runtime::spawn_blocking(move || action(&entry()?))
        .await
        .map_err(|_| "系统凭证库不可用。")?
}

pub(super) async fn save(profile: Profile) -> Result<()> {
    with_store(move |store| profile.write(store)).await
}

pub(super) async fn load() -> Result<Profile> {
    with_store(Profile::read).await
}

pub(super) async fn forget() -> Result<()> {
    with_store(delete).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use keyring::mock::MockCredential;

    fn example() -> Profile {
        Profile {
            id: "cli_fixture".into(),
            secret: "fixture-secret".into(),
            owner: "ou_fixture".into(),
            settings: Settings {
                projects: vec!["/项目/Test".into()],
                share_todos: false,
                preview: true,
                allow_prompts: None,
            },
        }
    }

    fn verify_and_remove(store: &Entry) {
        let profile = example();
        let loaded = Profile::read(store).unwrap();
        assert_eq!(loaded.owner, profile.owner);
        assert_eq!(loaded.id, profile.id);
        assert_eq!(loaded.secret, profile.secret);
        // Only these fields may cross the restore IPC boundary.
        assert_eq!(
            serde_json::to_value(loaded.settings).unwrap(),
            serde_json::json!({"projects":["/项目/Test"], "shareTodos":false, "preview":true})
        );
        delete(store).unwrap();
        assert!(matches!(store.get_secret(), Err(Error::NoEntry)));
        delete(store).unwrap();
    }

    #[test]
    fn prompt_grant_is_independent_and_legacy_profiles_keep_their_scope() {
        let store = Entry::new_with_credential(Box::<MockCredential>::default());
        for preview in [false, true] {
            for grant in [None, Some(false), Some(true)] {
                let mut profile = example();
                profile.settings.preview = preview;
                profile.settings.allow_prompts = grant;
                profile.write(&store).unwrap();
                let settings = Profile::read(&store).unwrap().settings;
                assert_eq!(settings.preview, preview);
                assert_eq!(settings.prompts_enabled(), grant.unwrap_or(preview));
            }
        }
    }

    #[test]
    fn empty_grants_stay_empty_on_restore() {
        let store = Entry::new_with_credential(Box::<MockCredential>::default());
        let mut profile = example();
        profile.settings.projects.clear();
        profile.settings.preview = false;
        profile.write(&store).unwrap();
        let loaded = Profile::read(&store).unwrap();
        assert_eq!(loaded.owner, profile.owner);
        assert!(loaded.settings.projects.is_empty());
        assert!(!loaded.settings.share_todos);
        assert!(!loaded.settings.prompts_enabled());
    }

    #[test]
    fn remembers_exact_grants_and_deletes_the_pairing() {
        let store = Entry::new_with_credential(Box::<MockCredential>::default());
        example().write(&store).unwrap();
        verify_and_remove(&store);
    }

    #[test]
    fn invalid_items_fail_closed_without_echoing_secrets() {
        let store = Entry::new_with_credential(Box::<MockCredential>::default());
        let mut profile = example();
        profile.owner.clear();
        assert!(profile.write(&store).is_err());
        store.set_secret(br#"{"secret":"fixture-secret"}"#).unwrap();
        assert_eq!(Profile::read(&store).err().unwrap(), INVALID);
        store
            .get_credential()
            .downcast_ref::<MockCredential>()
            .unwrap()
            .set_error(Error::Invalid("secret".into(), "fixture-secret".into()));
        assert!(!example()
            .write(&store)
            .unwrap_err()
            .contains("fixture-secret"));
    }

    #[cfg(any(target_os = "macos", windows))]
    #[test]
    #[ignore = "uses a disposable test-only OS credential"]
    fn native_disposable_pairing() {
        // Write in a short-lived process. The reader must work after it exits.
        const KEY: &str = "SM_DISPOSABLE_FEISHU_TEST_ID";
        let test_entry = |id| Entry::new(&format!("session-manager.test.{id}"), "test").unwrap();
        if let Ok(id) = std::env::var(KEY) {
            example()
                .write(&test_entry(uuid::Uuid::parse_str(&id).unwrap()))
                .unwrap();
            return;
        }
        let id = uuid::Uuid::new_v4();
        let writer = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--ignored",
                "--exact",
                "feishu::credentials::tests::native_disposable_pairing",
            ])
            .env(KEY, id.to_string())
            .status()
            .unwrap();
        assert!(writer.success());
        verify_and_remove(&test_entry(id));
    }
}
