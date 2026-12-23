use std::collections::HashSet;

use super::common::create_config;

fn write(root: &std::path::Path, rel: &str, contents: &str) {
    let path = root.join(rel);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, contents).unwrap();
}

fn analyze(root: &std::path::Path) -> fallow_types::results::AnalysisResults {
    let config = create_config(root.to_path_buf());
    fallow_core::analyze(&config).expect("analysis should succeed")
}

fn unused_files(root: &std::path::Path, results: &fallow_types::results::AnalysisResults) -> HashSet<String> {
    results
        .unused_files
        .iter()
        .filter_map(|f| f.file.path.strip_prefix(root).ok().map(|p| p.to_string_lossy().replace('\\', "/")))
        .collect()
}

const ISSUE_VERCEL_TS: &str = "import type { VercelConfig } from '@vercel/config/v1';\n\nexport const config = {\n  regions: ['dub1'],\n  fluid: true,\n  installCommand: 'pnpm install --filter @example/web...',\n  devCommand: 'next dev --port 3000',\n  crons: [\n    {\n      path: '/api/jobs/run',\n      schedule: '*/5 * * * *',\n    },\n  ],\n} satisfies VercelConfig;\n";

const ISSUE_WEB_PACKAGE_JSON: &str = r#"{
  "name": "@example/web",
  "private": true,
  "type": "module",
  "main": "src/index.ts",
  "scripts": {
    "build": "next build",
    "env-pull": "vercel env pull"
  },
  "devDependencies": {
    "@vercel/config": "latest",
    "vercel": "latest"
  }
}"#;

#[test]
fn q475_issue_repro_monorepo_app_vercel_ts_is_used() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    write(root, "package.json", r#"{"name":"ws-root","private":true,"workspaces":["apps/*"]}"#);
    write(root, "apps/web/package.json", ISSUE_WEB_PACKAGE_JSON);
    write(root, "apps/web/src/index.ts", "export const x = 1;\n");
    write(root, "apps/web/vercel.ts", ISSUE_VERCEL_TS);
    write(root, "apps/web/src/orphan.ts", "export const orphan = 0;\n");

    let results = analyze(root);
    let unused = unused_files(root, &results);
    assert!(!unused.contains("apps/web/vercel.ts"), "{unused:?}");
    assert!(unused.contains("apps/web/src/orphan.ts"), "{unused:?}");
}

#[test]
fn q475_single_project_each_extension_alone_is_used() {
    for name in ["vercel.js", "vercel.mjs", "vercel.cjs", "vercel.mts", "vercel.ts"] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(
            root,
            "package.json",
            r#"{"name":"single","type":"module","main":"src/index.ts","devDependencies":{"vercel":"latest","@vercel/config":"latest"}}"#,
        );
        write(root, "src/index.ts", "export const x = 1;\n");
        write(root, name, "export const config = { regions: ['iad1'] };\n");
        let results = analyze(root);
        let unused = unused_files(root, &results);
        assert!(!unused.contains(name), "{name}: {unused:?}");
    }
}

#[test]
fn q475_vercel_in_dependencies_activates() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    write(
        root,
        "package.json",
        r#"{"name":"deps","type":"module","main":"src/index.ts","dependencies":{"vercel":"latest"}}"#,
    );
    write(root, "src/index.ts", "export const x = 1;\n");
    write(root, "vercel.ts", ISSUE_VERCEL_TS);
    let results = analyze(root);
    let unused = unused_files(root, &results);
    assert!(!unused.contains("vercel.ts"), "{unused:?}");
}

#[test]
fn q475_helper_used_by_vercel_mjs_is_credited() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    write(
        root,
        "package.json",
        r#"{"name":"helper","type":"module","main":"src/index.ts","devDependencies":{"@vercel/config":"latest"}}"#,
    );
    write(root, "src/index.ts", "export const x = 1;\n");
    write(root, "config/regions.mjs", "export const regions = ['iad1'];\n");
    write(root, "vercel.mjs", "import { regions } from './config/regions.mjs';\nexport const config = { regions };\n");
    let results = analyze(root);
    let unused = unused_files(root, &results);
    assert!(!unused.contains("vercel.mjs"), "{unused:?}");
    assert!(!unused.contains("config/regions.mjs"), "{unused:?}");
}

#[test]
fn q475_without_vercel_dependency_vercel_ts_is_unused() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    write(root, "package.json", r#"{"name":"plain","type":"module","main":"src/index.ts"}"#);
    write(root, "src/index.ts", "export const x = 1;\n");
    write(root, "vercel.ts", "export const config = { regions: ['iad1'] };\n");
    let results = analyze(root);
    let unused = unused_files(root, &results);
    assert!(unused.contains("vercel.ts"), "{unused:?}");
}
