// Informational timings against synthetic data. Does not use real user session roots.
use serde_json::json;
use session_manager::{model::Provider, sessions, storage::Roots, Backend};
use std::{fs, io::Write, time::Instant};

fn measure<F: FnMut()>(mut task: F, runs: usize) -> (f64, f64) {
    let mut vals = Vec::new();
    for _ in 0..runs {
        let now = Instant::now();
        task();
        vals.push(now.elapsed().as_secs_f64() * 1000.0);
    }
    vals.sort_by(f64::total_cmp);
    (vals[runs / 2], vals[(runs * 95).div_ceil(100) - 1])
}

#[test]
#[ignore = "manual synthetic benchmark"]
fn synthetic_scan() {
    for n in [100, 1000, 5000] {
        let dir = tempfile::tempdir().unwrap();
        let roots = Roots {
            claude: dir.path().join("claude"),
            codex: dir.path().join("codex"),
            gemini: dir.path().join("gemini"),
            sqlite_home: None,
        };
        let cache = dir.path().join("cache");
        let project = roots.claude.join("projects/demo");
        fs::create_dir_all(&project).unwrap();
        let id = |i: usize| format!("00000000-1234-4321-8000-{i:012}");
        let file = |i: usize| project.join(format!("{}.jsonl", id(i)));
        let line = |i: usize| {
            format!(
                "{}\n",
                json!({"type":"user","sessionId":id(i),"cwd":"/demo","timestamp":"2026-11-09T00:00:00Z","message":{"role":"user","content":"hello ".repeat(150)}})
            )
        };
        for i in 0..n {
            fs::write(file(i), line(i)).unwrap();
        }
        let b = Backend::with_cache_dir(roots.clone(), &cache);
        let list = || assert_eq!(b.list(Provider::Claude).len(), n);
        let (first, _) = measure(list, 1);
        let warm = measure(list, 21);
        let search = measure(
            || assert!(sessions::search_contents(&roots, "not-in-data").is_empty()),
            21,
        );
        let mut growing = fs::OpenOptions::new().append(true).open(file(0)).unwrap();
        let extra = line(0);
        let changed = measure(
            || {
                growing.write_all(extra.as_bytes()).unwrap();
                list();
            },
            21,
        );
        let bytes = fs::metadata(cache.join("claude-scan-cache-v1.json"))
            .unwrap()
            .len();
        println!("count={n} bytes_per_file={} first_ms={first:.1} warm_p50_p95_ms={warm:.1?} no_hit_p50_p95_ms={search:.1?} append_and_list_p50_p95_ms={changed:.1?} cache_bytes={bytes}",extra.len());
    }
}
