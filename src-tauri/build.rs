fn main() {
    println!("cargo:rustc-check-cfg=cfg(sm_trial_keychain)");
    #[cfg(all(target_os = "macos", feature = "trial-keychain"))]
    trial_keychain();
    tauri_build::build()
}

#[cfg(all(target_os = "macos", feature = "trial-keychain"))]
fn trial_keychain() {
    println!("cargo:rerun-if-env-changed=SM_TRIAL_SERVICE_HASH");
    let Ok(hash) = std::env::var("SM_TRIAL_SERVICE_HASH") else {
        return;
    };
    assert!(hash.len() == 40 && hash.bytes().all(|b| b.is_ascii_hexdigit()));
    println!("cargo:rerun-if-changed=trial/bridge.h");
    println!("cargo:rerun-if-changed=trial/client.c");
    cc::Build::new()
        .file("trial/client.c")
        .flag("-fblocks")
        .define("SM_SERVICE_HASH", format!("\"{hash}\"").as_str())
        .compile("trial_client");
    println!("cargo:rustc-cfg=sm_trial_keychain");
}
