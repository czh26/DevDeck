use crate::config::StopCommand;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptOption {
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    pub preview: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScannedProject {
    pub name: String,
    pub cwd: String,
    pub project_type: String,
    pub detected_manager: Option<String>,
    pub command: String,
    pub args: Vec<String>,
    pub stop_command: Option<StopCommand>,
    pub expected_port: Option<u16>,
    pub available_scripts: Vec<ScriptOption>,
}

const MAX_MONOREPO_UPWARD_DEPTH: usize = 4;

/// Inspect a project directory and detect stack, package manager (with Monorepo upward lockfile search),
/// default launch/stop commands, available scripts, and inferred expected port.
pub fn scan_project_dir(path: &Path) -> Result<ScannedProject, String> {
    if !path.exists() {
        return Err(format!("目录不存在: {}", path.display()));
    }
    if !path.is_dir() {
        return Err(format!("路径不是文件夹: {}", path.display()));
    }

    let canonical = fs::canonicalize(path)
        .map(|p| strip_win_verbatim_prefix(&p))
        .unwrap_or_else(|_| path.to_path_buf());
    let cwd = canonical.to_string_lossy().to_string();
    let fallback_name = canonical
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("project")
        .to_string();

    let has_compose = find_compose_file(&canonical).is_some();

    // 1. Node.js / Frontend / Full-stack (package.json)
    if canonical.join("package.json").is_file() {
        let mut scanned = scan_node_project(&canonical, &cwd, &fallback_name);
        if has_compose {
            scanned.available_scripts.push(ScriptOption {
                name: "docker:up".into(),
                command: "docker".into(),
                args: vec!["compose".into(), "up".into()],
                preview: "docker compose up".into(),
            });
        }
        return Ok(scanned);
    }

    // 2. Rust (Cargo.toml)
    if canonical.join("Cargo.toml").is_file() {
        return Ok(scan_rust_project(&canonical, &cwd, &fallback_name));
    }

    // 3. Go (go.mod)
    if canonical.join("go.mod").is_file() {
        return Ok(scan_go_project(&canonical, &cwd, &fallback_name));
    }

    // 4. Java Maven (pom.xml)
    if canonical.join("pom.xml").is_file() {
        return Ok(scan_maven_project(&canonical, &cwd, &fallback_name));
    }

    // 5. Java/Kotlin Gradle (build.gradle / build.gradle.kts)
    if canonical.join("build.gradle").is_file() || canonical.join("build.gradle.kts").is_file() {
        return Ok(scan_gradle_project(&canonical, &cwd, &fallback_name));
    }

    // 6. Python (uv.lock / pyproject.toml / requirements.txt / manage.py)
    if canonical.join("uv.lock").is_file()
        || canonical.join("pyproject.toml").is_file()
        || canonical.join("requirements.txt").is_file()
        || canonical.join("manage.py").is_file()
    {
        return Ok(scan_python_project(&canonical, &cwd, &fallback_name));
    }

    // 7. Docker Compose (compose.yaml / docker-compose.yml)
    if has_compose {
        return Ok(scan_docker_compose(&cwd, &fallback_name));
    }

    // Unknown generic project fallback
    Ok(ScannedProject {
        name: fallback_name,
        cwd,
        project_type: "unknown".into(),
        detected_manager: None,
        command: String::new(),
        args: Vec::new(),
        stop_command: None,
        expected_port: None,
        available_scripts: Vec::new(),
    })
}

fn strip_win_verbatim_prefix(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(stripped) = s.strip_prefix("\\\\?\\UNC\\") {
        PathBuf::from(format!("\\\\{}", stripped))
    } else if let Some(stripped) = s.strip_prefix("\\\\?\\") {
        PathBuf::from(stripped)
    } else {
        p.to_path_buf()
    }
}

fn find_compose_file(dir: &Path) -> Option<PathBuf> {
    for name in [
        "compose.yaml",
        "compose.yml",
        "docker-compose.yml",
        "docker-compose.yaml",
    ] {
        let p = dir.join(name);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

/// Detect Node package manager with Monorepo upward lockfile traversal:
/// Checks local lockfiles -> `packageManager` field -> walks up parent directories (max 4 levels,
/// stopping at and including any directory containing `.git`).
pub fn detect_node_package_manager(dir: &Path, pkg_manager_field: Option<&str>) -> String {
    // Step 1: check current directory lockfiles first
    if let Some(pm) = detect_lockfile_in_dir(dir) {
        return pm.to_string();
    }

    // Step 2: check `packageManager` field in package.json (e.g., "pnpm@9.1.0")
    if let Some(pm_field) = pkg_manager_field {
        let lower = pm_field.trim().to_ascii_lowercase();
        if lower.starts_with("pnpm") {
            return "pnpm".into();
        }
        if lower.starts_with("yarn") {
            return "yarn".into();
        }
        if lower.starts_with("bun") {
            return "bun".into();
        }
        if lower.starts_with("npm") {
            return "npm".into();
        }
    }

    // Step 3: if current directory itself is a `.git` root, do not escape above it
    if dir.join(".git").exists() {
        return "npm".into();
    }

    // Step 4: walk upward up to MAX_MONOREPO_UPWARD_DEPTH (4) levels, stopping upon encountering `.git`
    let mut current = dir.to_path_buf();
    for _depth in 1..=MAX_MONOREPO_UPWARD_DEPTH {
        let Some(parent) = current.parent() else {
            break;
        };
        if let Some(pm) = detect_lockfile_in_dir(parent) {
            return pm.to_string();
        }
        if parent.join(".git").exists() {
            break;
        }
        current = parent.to_path_buf();
    }

    "npm".into()
}

fn detect_lockfile_in_dir(dir: &Path) -> Option<&'static str> {
    if dir.join("pnpm-lock.yaml").is_file() {
        return Some("pnpm");
    }
    if dir.join("yarn.lock").is_file() {
        return Some("yarn");
    }
    if dir.join("bun.lock").is_file() || dir.join("bun.lockb").is_file() {
        return Some("bun");
    }
    if dir.join("package-lock.json").is_file() {
        return Some("npm");
    }
    None
}

fn scan_node_project(dir: &Path, cwd: &str, fallback_name: &str) -> ScannedProject {
    let raw = fs::read_to_string(dir.join("package.json")).unwrap_or_default();
    let json: serde_json::Value = serde_json::from_str(&raw).unwrap_or(serde_json::Value::Null);

    let name = json
        .get("name")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| fallback_name.to_string());

    let pkg_manager_field = json.get("packageManager").and_then(|v| v.as_str());
    let pm = detect_node_package_manager(dir, pkg_manager_field);

    let mut scripts: Vec<(String, String)> = Vec::new();
    if let Some(obj) = json.get("scripts").and_then(|v| v.as_object()) {
        for (k, v) in obj {
            if let Some(cmd_str) = v.as_str() {
                scripts.push((k.clone(), cmd_str.to_string()));
            }
        }
    }

    let available_scripts: Vec<ScriptOption> = scripts
        .iter()
        .map(|(script_name, body)| ScriptOption {
            name: script_name.clone(),
            command: pm.clone(),
            args: vec!["run".into(), script_name.clone()],
            preview: format!("{} run {}  ({})", pm, script_name, body),
        })
        .collect();

    // Pick best default dev script
    let preferred_order = ["dev", "start:dev", "serve", "start", "watch"];
    let chosen = preferred_order
        .iter()
        .find_map(|p| scripts.iter().find(|(k, _)| k == p))
        .or_else(|| scripts.first());

    let (args, chosen_body) = match chosen {
        Some((script_name, body)) => (vec!["run".into(), script_name.clone()], body.as_str()),
        None => (vec!["run".into(), "dev".into()], ""),
    };

    let expected_port = infer_node_port(chosen_body, &json);

    ScannedProject {
        name,
        cwd: cwd.to_string(),
        project_type: "node".into(),
        detected_manager: Some(pm.clone()),
        command: pm,
        args,
        stop_command: None,
        expected_port,
        available_scripts,
    }
}

fn infer_node_port(script_body: &str, pkg_json: &serde_json::Value) -> Option<u16> {
    if let Some(p) = extract_port_flag(script_body) {
        return Some(p);
    }

    let lower = script_body.to_ascii_lowercase();
    if lower.contains("tauri") {
        return Some(1420);
    }
    if lower.contains("vite") {
        return Some(5173);
    }
    if lower.contains("next") || lower.contains("nuxt") || lower.contains("react-scripts") {
        return Some(3000);
    }
    if lower.contains("astro") {
        return Some(4321);
    }
    if lower.contains("ng serve") {
        return Some(4200);
    }
    if lower.contains("webpack") || lower.contains("vue-cli-service") {
        return Some(8080);
    }

    // Check dependencies as secondary hint
    let has_dep = |dep: &str| {
        pkg_json
            .get("dependencies")
            .and_then(|d| d.get(dep))
            .is_some()
            || pkg_json
                .get("devDependencies")
                .and_then(|d| d.get(dep))
                .is_some()
    };

    if has_dep("vite") {
        return Some(5173);
    }
    if has_dep("next") || has_dep("nuxt") {
        return Some(3000);
    }
    if has_dep("astro") {
        return Some(4321);
    }
    None
}

fn extract_port_flag(script: &str) -> Option<u16> {
    static PORT_RE: OnceLock<Regex> = OnceLock::new();
    let re = PORT_RE.get_or_init(|| {
        Regex::new(r"(?i)(?:--port(?:\s+|=)|-p\s+|PORT=)(\d{2,5})").unwrap()
    });
    re.captures(script)
        .and_then(|cap| cap.get(1))
        .and_then(|m| m.as_str().parse::<u16>().ok())
}

fn scan_rust_project(dir: &Path, cwd: &str, fallback_name: &str) -> ScannedProject {
    let raw = fs::read_to_string(dir.join("Cargo.toml")).unwrap_or_default();
    let name = extract_toml_package_name(&raw).unwrap_or_else(|| fallback_name.to_string());

    let available_scripts = vec![
        ScriptOption {
            name: "cargo run".into(),
            command: "cargo".into(),
            args: vec!["run".into()],
            preview: "cargo run".into(),
        },
        ScriptOption {
            name: "cargo run --release".into(),
            command: "cargo".into(),
            args: vec!["run".into(), "--release".into()],
            preview: "cargo run --release".into(),
        },
        ScriptOption {
            name: "cargo watch".into(),
            command: "cargo".into(),
            args: vec!["watch".into(), "-x".into(), "run".into()],
            preview: "cargo watch -x run".into(),
        },
    ];

    ScannedProject {
        name,
        cwd: cwd.to_string(),
        project_type: "rust".into(),
        detected_manager: Some("cargo".into()),
        command: "cargo".into(),
        args: vec!["run".into()],
        stop_command: None,
        expected_port: None,
        available_scripts,
    }
}

fn extract_toml_package_name(raw: &str) -> Option<String> {
    let mut in_package = false;
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') {
            in_package = trimmed == "[package]";
            continue;
        }
        if in_package {
            if let Some(rest) = trimmed.strip_prefix("name") {
                let rest = rest.trim();
                if let Some(val) = rest.strip_prefix('=') {
                    let v = val.trim().trim_matches('"').trim_matches('\'');
                    if !v.is_empty() {
                        return Some(v.to_string());
                    }
                }
            }
        }
    }
    None
}

fn scan_go_project(dir: &Path, cwd: &str, fallback_name: &str) -> ScannedProject {
    let raw = fs::read_to_string(dir.join("go.mod")).unwrap_or_default();
    let name = raw
        .lines()
        .find_map(|line| {
            let trimmed = line.trim();
            trimmed
                .strip_prefix("module ")
                .map(|m| m.trim().rsplit('/').next().unwrap_or(fallback_name).to_string())
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| fallback_name.to_string());

    let available_scripts = vec![
        ScriptOption {
            name: "go run .".into(),
            command: "go".into(),
            args: vec!["run".into(), ".".into()],
            preview: "go run .".into(),
        },
        ScriptOption {
            name: "air (hot reload)".into(),
            command: "air".into(),
            args: vec![],
            preview: "air".into(),
        },
    ];

    ScannedProject {
        name,
        cwd: cwd.to_string(),
        project_type: "go".into(),
        detected_manager: Some("go".into()),
        command: "go".into(),
        args: vec!["run".into(), ".".into()],
        stop_command: None,
        expected_port: None,
        available_scripts,
    }
}

fn scan_maven_project(dir: &Path, cwd: &str, fallback_name: &str) -> ScannedProject {
    let raw = fs::read_to_string(dir.join("pom.xml")).unwrap_or_default();
    let is_spring = raw.contains("spring-boot");
    let wrapper = find_wrapper_upward(dir, "mvnw.cmd");
    let command = wrapper
        .as_ref()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|| "mvn".into());
    let manager = if wrapper.is_some() { "mvnw" } else { "mvn" };

    let args = if is_spring {
        vec!["spring-boot:run".into()]
    } else {
        vec!["exec:java".into()]
    };

    let available_scripts = vec![
        ScriptOption {
            name: "spring-boot:run".into(),
            command: command.clone(),
            args: vec!["spring-boot:run".into()],
            preview: format!("{} spring-boot:run", command),
        },
        ScriptOption {
            name: "exec:java".into(),
            command: command.clone(),
            args: vec!["exec:java".into()],
            preview: format!("{} exec:java", command),
        },
    ];

    ScannedProject {
        name: fallback_name.to_string(),
        cwd: cwd.to_string(),
        project_type: "maven".into(),
        detected_manager: Some(manager.into()),
        command,
        args,
        stop_command: None,
        expected_port: if is_spring { Some(8080) } else { None },
        available_scripts,
    }
}

fn scan_gradle_project(dir: &Path, cwd: &str, fallback_name: &str) -> ScannedProject {
    let gradle_file = if dir.join("build.gradle.kts").is_file() {
        dir.join("build.gradle.kts")
    } else {
        dir.join("build.gradle")
    };
    let raw = fs::read_to_string(gradle_file).unwrap_or_default();
    let is_spring = raw.contains("spring-boot") || raw.contains("org.springframework.boot");

    let wrapper = find_wrapper_upward(dir, "gradlew.bat");
    let command = wrapper
        .as_ref()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|| "gradle".into());
    let manager = if wrapper.is_some() {
        "gradlew"
    } else {
        "gradle"
    };

    // Always append --no-daemon so JVM stays inside DevDeck's Job Object!
    let primary_task = if is_spring { "bootRun" } else { "run" };
    let args = vec![primary_task.into(), "--no-daemon".into()];

    let available_scripts = vec![
        ScriptOption {
            name: "bootRun --no-daemon".into(),
            command: command.clone(),
            args: vec!["bootRun".into(), "--no-daemon".into()],
            preview: format!("{} bootRun --no-daemon", command),
        },
        ScriptOption {
            name: "run --no-daemon".into(),
            command: command.clone(),
            args: vec!["run".into(), "--no-daemon".into()],
            preview: format!("{} run --no-daemon", command),
        },
    ];

    ScannedProject {
        name: fallback_name.to_string(),
        cwd: cwd.to_string(),
        project_type: "gradle".into(),
        detected_manager: Some(manager.into()),
        command,
        args,
        stop_command: None,
        expected_port: if is_spring { Some(8080) } else { None },
        available_scripts,
    }
}

fn find_wrapper_upward(dir: &Path, wrapper_name: &str) -> Option<PathBuf> {
    let local = dir.join(wrapper_name);
    if local.is_file() {
        return Some(local);
    }
    if dir.join(".git").exists() {
        return None;
    }
    let mut cur = dir.to_path_buf();
    for _ in 1..=MAX_MONOREPO_UPWARD_DEPTH {
        let Some(parent) = cur.parent() else {
            break;
        };
        let candidate = parent.join(wrapper_name);
        if candidate.is_file() {
            return Some(candidate);
        }
        if parent.join(".git").exists() {
            break;
        }
        cur = parent.to_path_buf();
    }
    None
}

fn scan_python_project(dir: &Path, cwd: &str, fallback_name: &str) -> ScannedProject {
    let pyproject = fs::read_to_string(dir.join("pyproject.toml")).unwrap_or_default();
    let reqs = fs::read_to_string(dir.join("requirements.txt")).unwrap_or_default();
    let combined = format!("{}\n{}", pyproject, reqs).to_ascii_lowercase();

    let use_uv = dir.join("uv.lock").is_file() || combined.contains("[tool.uv]");
    let venv_python = find_venv_python(dir);

    let (command, detected_manager, prefix_args): (String, String, Vec<String>) = if use_uv {
        ("uv".into(), "uv".into(), vec!["run".into()])
    } else if let Some(py) = venv_python {
        (py.to_string_lossy().to_string(), "venv".into(), vec![])
    } else {
        ("python".into(), "python".into(), vec![])
    };

    let mut args = prefix_args.clone();
    let mut expected_port = None;

    if dir.join("manage.py").is_file() {
        if use_uv {
            args.push("python".into());
        }
        args.push("manage.py".into());
        args.push("runserver".into());
        expected_port = Some(8000);
    } else if combined.contains("uvicorn") || combined.contains("fastapi") {
        if use_uv {
            args.push("uvicorn".into());
        } else {
            args.push("-m".into());
            args.push("uvicorn".into());
        }
        let target = if dir.join("app.py").is_file() {
            "app:app"
        } else {
            "main:app"
        };
        args.push(target.into());
        args.push("--reload".into());
        expected_port = Some(8000);
    } else if combined.contains("flask") {
        if use_uv {
            args.push("flask".into());
        } else {
            args.push("-m".into());
            args.push("flask".into());
        }
        args.push("run".into());
        expected_port = Some(5000);
    } else if dir.join("main.py").is_file() {
        if use_uv {
            args.push("python".into());
        }
        args.push("main.py".into());
    } else if dir.join("app.py").is_file() {
        if use_uv {
            args.push("python".into());
        }
        args.push("app.py".into());
    } else {
        if use_uv {
            args.push("python".into());
        }
        args.push("main.py".into());
    }

    let available_scripts = vec![ScriptOption {
        name: "default".into(),
        command: command.clone(),
        args: args.clone(),
        preview: format!("{} {}", command, args.join(" ")),
    }];

    ScannedProject {
        name: fallback_name.to_string(),
        cwd: cwd.to_string(),
        project_type: "python".into(),
        detected_manager: Some(detected_manager),
        command,
        args,
        stop_command: None,
        expected_port,
        available_scripts,
    }
}

fn find_venv_python(dir: &Path) -> Option<PathBuf> {
    for candidate in [
        dir.join(".venv").join("Scripts").join("python.exe"),
        dir.join("venv").join("Scripts").join("python.exe"),
    ] {
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn scan_docker_compose(cwd: &str, fallback_name: &str) -> ScannedProject {
    ScannedProject {
        name: fallback_name.to_string(),
        cwd: cwd.to_string(),
        project_type: "docker".into(),
        detected_manager: Some("docker-compose".into()),
        command: "docker".into(),
        args: vec!["compose".into(), "up".into()],
        stop_command: Some(StopCommand {
            program: "docker".into(),
            args: vec!["compose".into(), "stop".into()],
            timeout_ms: 15_000,
        }),
        expected_port: None,
        available_scripts: vec![ScriptOption {
            name: "docker compose up".into(),
            command: "docker".into(),
            args: vec!["compose".into(), "up".into()],
            preview: "docker compose up".into(),
        }],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_monorepo_upward_lockfile_search_and_git_boundary() {
        let root = tempfile::tempdir().unwrap();
        // Create repo root with .git and pnpm-lock.yaml
        let repo = root.path().join("monorepo");
        let subpkg = repo.join("packages").join("apps").join("admin-web");
        fs::create_dir_all(repo.join(".git")).unwrap();
        fs::create_dir_all(&subpkg).unwrap();
        fs::write(repo.join("pnpm-lock.yaml"), "lockfileVersion: '9.0'\n").unwrap();
        fs::write(
            subpkg.join("package.json"),
            r#"{"name":"admin-web","scripts":{"dev":"vite --port 5175"}}"#,
        )
        .unwrap();

        let scanned = scan_project_dir(&subpkg).unwrap();
        assert_eq!(scanned.name, "admin-web");
        assert_eq!(scanned.detected_manager.as_deref(), Some("pnpm"));
        assert_eq!(scanned.command, "pnpm");
        assert_eq!(scanned.args, vec!["run", "dev"]);
        assert_eq!(scanned.expected_port, Some(5175));

        // Now place a yarn.lock ABOVE .git and verify scanner stops at .git boundary!
        let outer = tempfile::tempdir().unwrap();
        fs::write(outer.path().join("yarn.lock"), "").unwrap();
        let inner_repo = outer.path().join("inner-repo");
        let inner_pkg = inner_repo.join("packages").join("web");
        fs::create_dir_all(inner_repo.join(".git")).unwrap();
        fs::create_dir_all(&inner_pkg).unwrap();
        fs::write(inner_pkg.join("package.json"), r#"{"name":"web"}"#).unwrap();

        let scanned_inner = scan_project_dir(&inner_pkg).unwrap();
        // Must NOT pick up outer yarn.lock above .git!
        assert_eq!(scanned_inner.detected_manager.as_deref(), Some("npm"));
    }

    #[test]
    fn test_monorepo_max_4_levels_cap() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("pnpm-lock.yaml"), "").unwrap();
        // Depth 5 (a/b/c/d/e) exceeds max 4 levels
        let deep = root.path().join("a").join("b").join("c").join("d").join("e");
        fs::create_dir_all(&deep).unwrap();
        fs::write(deep.join("package.json"), r#"{"name":"too-deep"}"#).unwrap();

        let scanned = scan_project_dir(&deep).unwrap();
        assert_eq!(scanned.detected_manager.as_deref(), Some("npm"));

        // Depth 4 (a/b/c/d) must succeed
        let ok_depth = root.path().join("a").join("b").join("c").join("d");
        fs::write(ok_depth.join("package.json"), r#"{"name":"ok-depth"}"#).unwrap();
        let scanned_ok = scan_project_dir(&ok_depth).unwrap();
        assert_eq!(scanned_ok.detected_manager.as_deref(), Some("pnpm"));
    }

    #[test]
    fn test_gradle_no_daemon_and_docker_stop_command_and_python_venv() {
        // Gradle
        let gdir = tempfile::tempdir().unwrap();
        fs::write(gdir.path().join("build.gradle.kts"), "plugins { id(\"org.springframework.boot\") }").unwrap();
        fs::write(gdir.path().join("gradlew.bat"), "@echo off\r\n").unwrap();
        let g = scan_project_dir(gdir.path()).unwrap();
        assert_eq!(g.project_type, "gradle");
        assert!(g.args.contains(&"--no-daemon".to_string()));
        assert!(g.args.contains(&"bootRun".to_string()));
        assert_eq!(g.expected_port, Some(8080));

        // Docker Compose
        let ddir = tempfile::tempdir().unwrap();
        fs::write(ddir.path().join("compose.yaml"), "services:\n  db:\n    image: postgres\n").unwrap();
        let d = scan_project_dir(ddir.path()).unwrap();
        assert_eq!(d.project_type, "docker");
        assert_eq!(
            d.stop_command,
            Some(StopCommand {
                program: "docker".into(),
                args: vec!["compose".into(), "stop".into()],
                timeout_ms: 15_000
            })
        );

        // Python venv
        let pdir = tempfile::tempdir().unwrap();
        let venv_py = pdir.path().join(".venv").join("Scripts").join("python.exe");
        fs::create_dir_all(venv_py.parent().unwrap()).unwrap();
        fs::write(&venv_py, "").unwrap();
        fs::write(pdir.path().join("requirements.txt"), "fastapi\nuvicorn\n").unwrap();
        let p = scan_project_dir(pdir.path()).unwrap();
        assert_eq!(p.project_type, "python");
        assert_eq!(p.detected_manager.as_deref(), Some("venv"));
        assert!(p.command.ends_with("python.exe"));
        assert_eq!(p.expected_port, Some(8000));
    }
}
