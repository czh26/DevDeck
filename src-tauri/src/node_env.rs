//! Per-project Node.js version discovery, semver resolution, and PATH isolation.
//!
//! Design:
//! - Never calls `nvm use` (no UAC prompts, no global symlink mutation, concurrent multi-version projects).
//! - Reads live HKLM/HKCU `NVM_HOME` / `NVM_SYMLINK` via `env_win::build_fresh_project_env`.
//! - Prepends the resolved `%NVM_HOME%\vX.Y.Z` directory ahead of `extra_paths` and system PATH.
//! - Provides a `NodeProvider` trait so `fnm` / `volta` can be added later cleanly.

use crate::config::ProjectConfig;
use crate::env_win::{build_fresh_project_env, resolve_command, WinEnvMap};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

const MAX_MONOREPO_UPWARD_DEPTH: usize = 4;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeInstall {
    pub version: String,
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    pub dir: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DetectedNodeSpec {
    pub spec: String,
    /// "nvmrc" | "node-version" | "volta" | "engines"
    pub source: String,
    pub file: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeVersionsInfo {
    pub provider: String,
    pub nvm_home: Option<String>,
    /// Installed versions sorted descending (e.g. ["22.11.0", "20.18.0", "18.20.4"]).
    pub installed: Vec<String>,
    pub global: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectNodeResolution {
    pub is_node_project: bool,
    pub nvm_available: bool,
    /// "system" | "auto" | "fixed"
    pub mode: String,
    pub spec: Option<String>,
    /// "nvmrc" | "node-version" | "volta" | "engines"
    pub source: Option<String>,
    pub source_file: Option<String>,
    pub detected: Option<DetectedNodeSpec>,
    pub resolved: Option<String>,
    pub resolved_dir: Option<String>,
    pub installed: bool,
    pub global_version: Option<String>,
    pub install_target: Option<String>,
    pub error: Option<String>,
    pub missing_manager: Option<String>,
}

#[derive(Debug, Clone)]
pub struct EffectiveNodePaths {
    pub extra_paths: Vec<String>,
    pub active_node_version: Option<String>,
    pub injected_node_dir: Option<PathBuf>,
    pub warning: Option<String>,
}

pub trait NodeProvider: Send + Sync {
    fn name(&self) -> &'static str;
    fn home_dir(&self, env: &WinEnvMap) -> Option<PathBuf>;
    fn list_installed(&self, env: &WinEnvMap) -> Vec<NodeInstall>;
    fn current_global(&self, env: &WinEnvMap) -> Option<String>;
}

pub struct NvmWindowsProvider;

impl NvmWindowsProvider {
    fn symlink_dir(env: &WinEnvMap) -> Option<PathBuf> {
        let raw = env.get("NVM_SYMLINK")?;
        let trimmed = raw.trim().trim_matches('"');
        if trimmed.is_empty() {
            return None;
        }
        Some(PathBuf::from(trimmed))
    }
}

impl NodeProvider for NvmWindowsProvider {
    fn name(&self) -> &'static str {
        "nvm-windows"
    }

    fn home_dir(&self, env: &WinEnvMap) -> Option<PathBuf> {
        if let Some(raw) = env.get("NVM_HOME") {
            let trimmed = raw.trim().trim_matches('"');
            if !trimmed.is_empty() {
                let p = PathBuf::from(trimmed);
                if p.is_dir() {
                    return Some(p);
                }
            }
        }

        // Fallback: locate nvm.exe on PATH and inspect its parent directory
        if let Ok(resolved) = resolve_command("nvm", &[], Path::new("."), env) {
            if let Some(parent) = resolved.application.parent() {
                if parent.join("settings.txt").is_file() || dir_contains_node_version_folder(parent)
                {
                    return Some(parent.to_path_buf());
                }
            }
        }

        None
    }

    fn list_installed(&self, env: &WinEnvMap) -> Vec<NodeInstall> {
        let Some(home) = self.home_dir(env) else {
            return Vec::new();
        };
        list_installed_in_dir(&home)
    }

    fn current_global(&self, env: &WinEnvMap) -> Option<String> {
        let symlink = Self::symlink_dir(env)?;
        let target = fs::read_link(&symlink)
            .or_else(|_| fs::canonicalize(&symlink))
            .ok()?;
        let cleaned = strip_win_prefixes(&target);
        let name = cleaned.file_name()?.to_str()?;
        let (maj, min, pat) = parse_exact_semver(name)?;
        Some(format!("{}.{}.{}", maj, min, pat))
    }
}

fn dir_contains_node_version_folder(dir: &Path) -> bool {
    let Ok(entries) = fs::read_dir(dir) else {
        return false;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_dir() {
            continue;
        }
        if let Some(name) = p.file_name().and_then(|s| s.to_str()) {
            if parse_exact_semver(name).is_some() {
                return true;
            }
        }
    }
    false
}

fn strip_win_prefixes(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(stripped) = s.strip_prefix("\\\\?\\UNC\\") {
        PathBuf::from(format!("\\\\{}", stripped))
    } else if let Some(stripped) = s.strip_prefix("\\\\?\\") {
        PathBuf::from(stripped)
    } else if let Some(stripped) = s.strip_prefix("\\??\\") {
        PathBuf::from(stripped)
    } else {
        p.to_path_buf()
    }
}

fn normalize_path_cmp(p: &Path) -> String {
    strip_win_prefixes(p)
        .to_string_lossy()
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_ascii_lowercase()
}

fn parse_exact_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let s = raw
        .trim()
        .trim_matches('"')
        .trim_matches('\'')
        .trim_start_matches(['v', 'V']);
    let mut parts = s.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch_part = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let patch = patch_part.parse::<u64>().ok()?;
    Some((major, minor, patch))
}

/// Scan `home` for valid `v?M.m.p` directories containing `node.exe`, deduplicated and sorted descending.
pub fn list_installed_in_dir(home: &Path) -> Vec<NodeInstall> {
    let Ok(entries) = fs::read_dir(home) else {
        return Vec::new();
    };
    let mut installs: Vec<NodeInstall> = Vec::new();
    let mut seen = std::collections::HashSet::new();

    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let Some(name) = dir.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        let Some((major, minor, patch)) = parse_exact_semver(name) else {
            continue;
        };
        if !dir.join("node.exe").is_file() {
            continue;
        }
        if seen.insert((major, minor, patch)) {
            installs.push(NodeInstall {
                version: format!("{}.{}.{}", major, minor, patch),
                major,
                minor,
                patch,
                dir,
            });
        }
    }

    installs.sort_by(|a, b| (b.major, b.minor, b.patch).cmp(&(a.major, a.minor, a.patch)));
    installs
}

/// Collect ancestor directories from `cwd` upward (max `MAX_MONOREPO_UPWARD_DEPTH`),
/// stopping AFTER including any directory containing `.git`.
fn collect_project_ancestors(cwd: &Path) -> Vec<PathBuf> {
    let mut dirs = vec![cwd.to_path_buf()];
    if cwd.join(".git").exists() {
        return dirs;
    }
    let mut current = cwd.to_path_buf();
    for _ in 1..=MAX_MONOREPO_UPWARD_DEPTH {
        let Some(parent) = current.parent() else {
            break;
        };
        dirs.push(parent.to_path_buf());
        if parent.join(".git").exists() {
            break;
        }
        current = parent.to_path_buf();
    }
    dirs
}

fn read_version_file(path: &Path) -> Option<String> {
    let raw = fs::read_to_string(path).ok()?;
    let content = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        return Some(trimmed.to_string());
    }
    None
}

fn read_package_json_field(dir: &Path, section: &str, key: &str) -> Option<(String, PathBuf)> {
    let path = dir.join("package.json");
    if !path.is_file() {
        return None;
    }
    let raw = fs::read_to_string(&path).ok()?;
    let content = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
    let val: serde_json::Value = serde_json::from_str(content).ok()?;
    let spec = val
        .get(section)
        .and_then(|s| s.get(key))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())?;
    Some((spec, path))
}

/// Detect project Node version spec upward within the `.git` Monorepo boundary.
/// Pass 1 (closest to farthest): `.nvmrc` -> `.node-version` -> `package.json` `volta.node`.
/// Pass 2 (closest to farthest): `package.json` `engines.node`.
pub fn detect_spec(cwd: &Path) -> Option<DetectedNodeSpec> {
    let ancestors = collect_project_ancestors(cwd);

    // Pass 1: explicit pin files take precedence across the whole repo
    for dir in &ancestors {
        let nvmrc = dir.join(".nvmrc");
        if nvmrc.is_file() {
            if let Some(spec) = read_version_file(&nvmrc) {
                return Some(DetectedNodeSpec {
                    spec,
                    source: "nvmrc".into(),
                    file: nvmrc.to_string_lossy().to_string(),
                });
            }
        }

        let node_version = dir.join(".node-version");
        if node_version.is_file() {
            if let Some(spec) = read_version_file(&node_version) {
                return Some(DetectedNodeSpec {
                    spec,
                    source: "node-version".into(),
                    file: node_version.to_string_lossy().to_string(),
                });
            }
        }

        if let Some((spec, path)) = read_package_json_field(dir, "volta", "node") {
            return Some(DetectedNodeSpec {
                spec,
                source: "volta".into(),
                file: path.to_string_lossy().to_string(),
            });
        }
    }

    // Pass 2: engines.node range fallback
    for dir in &ancestors {
        if let Some((spec, path)) = read_package_json_field(dir, "engines", "node") {
            return Some(DetectedNodeSpec {
                spec,
                source: "engines".into(),
                file: path.to_string_lossy().to_string(),
            });
        }
    }

    None
}

fn lts_codename_to_major(codename: &str) -> Option<u64> {
    match codename.trim().to_ascii_lowercase().as_str() {
        "argon" => Some(4),
        "boron" => Some(6),
        "carbon" => Some(8),
        "dubnium" => Some(10),
        "erbium" => Some(12),
        "fermium" => Some(14),
        "gallium" => Some(16),
        "hydrogen" => Some(18),
        "iron" => Some(20),
        "jod" => Some(22),
        "krypton" => Some(24),
        _ => None,
    }
}

#[derive(Debug, Clone, Copy)]
struct PartialVersion {
    major: Option<u64>,
    minor: Option<u64>,
    patch: Option<u64>,
}

impl PartialVersion {
    fn to_floor(self) -> (u64, u64, u64) {
        (
            self.major.unwrap_or(0),
            self.minor.unwrap_or(0),
            self.patch.unwrap_or(0),
        )
    }

    fn matches_exact(self, v: (u64, u64, u64)) -> bool {
        if let Some(m) = self.major {
            if v.0 != m {
                return false;
            }
        }
        if let Some(mi) = self.minor {
            if v.1 != mi {
                return false;
            }
        }
        if let Some(p) = self.patch {
            if v.2 != p {
                return false;
            }
        }
        true
    }
}

fn parse_partial_version(raw: &str) -> Option<PartialVersion> {
    let cleaned = raw
        .trim()
        .trim_start_matches(['v', 'V'])
        // Strip prerelease/build metadata for simple matching
        .split(['-', '+'])
        .next()
        .unwrap_or("")
        .trim();
    if cleaned.is_empty() {
        return None;
    }

    let is_wild = |s: &str| matches!(s.to_ascii_lowercase().as_str(), "x" | "*");
    let parts: Vec<&str> = cleaned.split('.').collect();
    if parts.is_empty() || parts.len() > 3 {
        return None;
    }

    let parse_part = |s: &str| -> Result<Option<u64>, ()> {
        let t = s.trim();
        if t.is_empty() {
            return Err(());
        }
        if is_wild(t) {
            return Ok(None);
        }
        t.parse::<u64>().map(Some).map_err(|_| ())
    };

    let major = parse_part(parts[0]).ok()?;
    let minor = if parts.len() >= 2 {
        parse_part(parts[1]).ok()?
    } else {
        None
    };
    let patch = if parts.len() == 3 {
        parse_part(parts[2]).ok()?
    } else {
        None
    };

    if major.is_none() && (minor.is_some() || patch.is_some()) {
        return None;
    }
    if minor.is_none() && patch.is_some() {
        return None;
    }

    Some(PartialVersion {
        major,
        minor,
        patch,
    })
}

fn normalize_operator_spacing(clause: &str) -> String {
    let mut s = clause.trim().to_string();
    for op in [">=", "<=", ">", "<", "=", "^", "~"] {
        let spaced = format!("{} ", op);
        while s.contains(&spaced) {
            s = s.replace(&spaced, op);
        }
    }
    s
}

fn upper_bound_exclusive(pv: PartialVersion) -> Option<(u64, u64, u64)> {
    match (pv.major, pv.minor, pv.patch) {
        (Some(m), None, None) => Some((m + 1, 0, 0)),
        (Some(m), Some(mi), None) => Some((m, mi + 1, 0)),
        (Some(m), Some(mi), Some(p)) => Some((m, mi, p + 1)),
        _ => None,
    }
}

fn matches_comparator(v: (u64, u64, u64), token: &str) -> bool {
    let t = token.trim();
    if t.is_empty() || t == "*" || t.eq_ignore_ascii_case("x") {
        return true;
    }

    if let Some(rest) = t.strip_prefix(">=") {
        return parse_partial_version(rest).is_some_and(|pv| v >= pv.to_floor());
    }
    if let Some(rest) = t.strip_prefix("<=") {
        return parse_partial_version(rest).is_some_and(|pv| {
            if pv.minor.is_some() && pv.patch.is_some() {
                v <= pv.to_floor()
            } else if let Some(hi) = upper_bound_exclusive(pv) {
                v < hi
            } else {
                true
            }
        });
    }
    if let Some(rest) = t.strip_prefix('>') {
        return parse_partial_version(rest).is_some_and(|pv| {
            if pv.minor.is_some() && pv.patch.is_some() {
                v > pv.to_floor()
            } else if let Some(hi) = upper_bound_exclusive(pv) {
                v >= hi
            } else {
                false
            }
        });
    }
    if let Some(rest) = t.strip_prefix('<') {
        return parse_partial_version(rest).is_some_and(|pv| v < pv.to_floor());
    }
    if let Some(rest) = t.strip_prefix('^') {
        return parse_partial_version(rest).is_some_and(|pv| {
            let Some(m) = pv.major else {
                return true;
            };
            let lo = pv.to_floor();
            let hi = if m > 0 {
                (m + 1, 0, 0)
            } else if let Some(mi) = pv.minor {
                if mi > 0 {
                    (0, mi + 1, 0)
                } else if let Some(p) = pv.patch {
                    (0, 0, p + 1)
                } else {
                    (0, 1, 0)
                }
            } else {
                (1, 0, 0)
            };
            v >= lo && v < hi
        });
    }
    if let Some(rest) = t.strip_prefix('~') {
        return parse_partial_version(rest).is_some_and(|pv| {
            let Some(m) = pv.major else {
                return true;
            };
            let lo = pv.to_floor();
            let hi = match pv.minor {
                Some(mi) => (m, mi + 1, 0),
                None => (m + 1, 0, 0),
            };
            v >= lo && v < hi
        });
    }
    if let Some(rest) = t.strip_prefix('=') {
        return parse_partial_version(rest).is_some_and(|pv| pv.matches_exact(v));
    }

    parse_partial_version(t).is_some_and(|pv| pv.matches_exact(v))
}

fn matches_and_clause(v: (u64, u64, u64), raw_clause: &str) -> bool {
    let clause = raw_clause.trim();
    if clause.is_empty() {
        return false;
    }

    // Handle hyphen range: "18.0.0 - 20.10.0" or "18 - 20"
    if let Some((left, right)) = clause.split_once(" - ") {
        let Some(lo_pv) = parse_partial_version(left) else {
            return false;
        };
        let Some(hi_pv) = parse_partial_version(right) else {
            return false;
        };
        let ge_ok = v >= lo_pv.to_floor();
        let le_ok = if hi_pv.minor.is_some() && hi_pv.patch.is_some() {
            v <= hi_pv.to_floor()
        } else if let Some(hi) = upper_bound_exclusive(hi_pv) {
            v < hi
        } else {
            true
        };
        return ge_ok && le_ok;
    }

    let normalized = normalize_operator_spacing(clause);
    let tokens: Vec<&str> = normalized.split_whitespace().collect();
    if tokens.is_empty() {
        return false;
    }
    tokens.iter().all(|tok| matches_comparator(v, tok))
}

/// Resolve a version/range spec against `installed` (expected sorted descending).
pub fn resolve_spec(spec: &str, installed: &[NodeInstall]) -> Result<NodeInstall, String> {
    let cleaned = spec.trim().trim_matches('"').trim_matches('\'').trim();
    if cleaned.is_empty() {
        return Err("Node 版本描述为空".into());
    }
    if installed.is_empty() {
        return Err("nvm-windows 中未检测到任何已安装的 Node 版本".into());
    }

    let lower = cleaned.to_ascii_lowercase();
    if matches!(lower.as_str(), "node" | "latest" | "current" | "*") {
        return Ok(installed[0].clone());
    }
    if matches!(lower.as_str(), "lts" | "lts/*") {
        return installed
            .iter()
            .find(|i| i.major >= 4 && i.major % 2 == 0)
            .cloned()
            .ok_or_else(|| "未找到已安装的偶数主版本 Node（LTS）".into());
    }
    if let Some(codename) = lower.strip_prefix("lts/") {
        let Some(target_major) = lts_codename_to_major(codename) else {
            return Err(format!("无法识别的 LTS 代号: {}", cleaned));
        };
        return installed
            .iter()
            .find(|i| i.major == target_major)
            .cloned()
            .ok_or_else(|| format!("未安装 {}（Node {}）", cleaned, target_major));
    }

    let clauses: Vec<&str> = cleaned.split("||").collect();
    if let Some(found) = installed.iter().find(|inst| {
        let ver = (inst.major, inst.minor, inst.patch);
        clauses.iter().any(|c| matches_and_clause(ver, c))
    }) {
        return Ok(found.clone());
    }

    Err(format!("未找到满足 `{}` 的已安装 Node 版本", cleaned))
}

/// Validate an argument passed to `nvm install <arg>` to prevent command injection or flag smuggling.
pub fn is_valid_nvm_install_arg(raw: &str) -> bool {
    let s = raw.trim();
    if s.is_empty() || s.len() > 32 || s.starts_with('-') {
        return false;
    }
    s.chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
}

/// Suggest a safe argument for `nvm install <target>` from a version/range spec.
pub fn suggest_install_target(spec: &str) -> Option<String> {
    let cleaned = spec.trim().trim_matches('"').trim_matches('\'').trim();
    if cleaned.is_empty() {
        return None;
    }
    let lower = cleaned.to_ascii_lowercase();
    if matches!(lower.as_str(), "lts" | "lts/*") {
        return Some("lts".into());
    }
    if let Some(codename) = lower.strip_prefix("lts/") {
        return lts_codename_to_major(codename).map(|m| m.to_string());
    }
    if matches!(lower.as_str(), "node" | "latest" | "current") {
        return Some("latest".into());
    }

    // Take the first OR clause and extract its concrete version
    let first_clause = cleaned.split("||").next()?.trim();
    let normalized = normalize_operator_spacing(first_clause);
    for token in normalized.split_whitespace() {
        let stripped = token
            .trim_start_matches(">=")
            .trim_start_matches("<=")
            .trim_start_matches('>')
            .trim_start_matches('<')
            .trim_start_matches('^')
            .trim_start_matches('~')
            .trim_start_matches('=');
        if let Some(pv) = parse_partial_version(stripped) {
            let candidate = match (pv.major, pv.minor, pv.patch) {
                (Some(m), Some(mi), Some(p)) if !stripped.starts_with('<') => {
                    // For ranges like >=18.12.0 or ^18.12.0, exact M.m.p is valid and matches
                    format!("{}.{}.{}", m, mi, p)
                }
                (Some(m), _, _) => m.to_string(),
                _ => continue,
            };
            if is_valid_nvm_install_arg(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

fn command_basename_lower(command: &str) -> String {
    let raw = command.trim().trim_matches('"');
    let base = Path::new(raw)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(raw)
        .to_ascii_lowercase();
    for ext in [".exe", ".cmd", ".bat"] {
        if let Some(stripped) = base.strip_suffix(ext) {
            return stripped.to_string();
        }
    }
    base
}

/// Heuristic: returns true when the project uses Node.js tooling or has explicit `nodeVersion`.
pub fn is_node_project(cfg: &ProjectConfig) -> bool {
    if let Some(ref nv) = cfg.node_version {
        let t = nv.trim();
        if !t.is_empty() && !t.eq_ignore_ascii_case("system") {
            return true;
        }
    }
    if Path::new(&cfg.cwd).join("package.json").is_file() {
        return true;
    }
    matches!(
        command_basename_lower(&cfg.command).as_str(),
        "node"
            | "npm"
            | "npx"
            | "pnpm"
            | "pnpx"
            | "yarn"
            | "yarnpkg"
            | "bun"
            | "tsx"
            | "ts-node"
            | "vite"
            | "next"
            | "nuxt"
            | "vue-cli-service"
            | "umi"
            | "taro"
            | "uni"
            | "nest"
    )
}

/// Detect whether the project's package manager (`pnpm` / `yarn`) is missing from the isolated
/// Node version directory, including Windows `cmd-shim` traps where `NVM_SYMLINK\pnpm.cmd` would
/// silently invoke `NVM_SYMLINK\node.exe` instead of the project's isolated `node.exe`.
pub fn check_missing_node_manager(
    cfg: &ProjectConfig,
    node_dir: &Path,
    fresh_env: &WinEnvMap,
) -> Option<String> {
    let mgr = match command_basename_lower(&cfg.command).as_str() {
        "pnpm" | "pnpx" => "pnpm",
        "yarn" | "yarnpkg" => "yarn",
        "bun" => "bun",
        _ => return None,
    };

    if node_dir.join(format!("{}.cmd", mgr)).is_file()
        || node_dir.join(format!("{}.exe", mgr)).is_file()
    {
        return None;
    }

    match resolve_command(mgr, &[], Path::new(&cfg.cwd), fresh_env) {
        Err(_) => Some(mgr.to_string()),
        Ok(resolved) => {
            if mgr == "bun" {
                return None;
            }
            if let Some(symlink) = NvmWindowsProvider::symlink_dir(fresh_env) {
                let norm_node = normalize_path_cmp(node_dir);
                let norm_sym = normalize_path_cmp(&symlink);
                if norm_node != norm_sym && !norm_sym.is_empty() {
                    let norm_app = normalize_path_cmp(&resolved.application);
                    let sym_prefix = format!("{}\\", norm_sym);
                    if norm_app.starts_with(&sym_prefix) {
                        return Some(mgr.to_string());
                    }
                }
            }
            None
        }
    }
}

/// Build the base fresh environment from Windows HKLM/HKCU registry (plus process env).
pub fn fresh_base_env() -> WinEnvMap {
    build_fresh_project_env(&[], &BTreeMap::new(), false)
}

/// Query installed nvm-windows versions and current global symlink version.
pub fn get_versions_info() -> NodeVersionsInfo {
    let env = fresh_base_env();
    let provider = NvmWindowsProvider;
    let home = provider.home_dir(&env);
    let installed = home
        .as_deref()
        .map(list_installed_in_dir)
        .unwrap_or_default()
        .into_iter()
        .map(|i| i.version)
        .collect();
    let global = provider.current_global(&env);
    NodeVersionsInfo {
        provider: provider.name().into(),
        nvm_home: home.map(|p| p.to_string_lossy().to_string()),
        installed,
        global,
    }
}

/// Compute the full Node version resolution status for UI display (pill + popover menu).
pub fn resolve_project_node(cfg: &ProjectConfig) -> ProjectNodeResolution {
    let env = fresh_base_env();
    let provider = NvmWindowsProvider;
    let home = provider.home_dir(&env);
    let nvm_available = home.is_some();
    let installed_list = home
        .as_deref()
        .map(list_installed_in_dir)
        .unwrap_or_default();
    let global_version = provider.current_global(&env);
    let is_node = is_node_project(cfg);
    let cwd = Path::new(&cfg.cwd);
    let detected = if is_node && cwd.is_dir() {
        detect_spec(cwd)
    } else {
        None
    };

    let raw_mode = cfg
        .node_version
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let (mode, spec, source, source_file) = match raw_mode {
        None => ("system", None, None, None),
        Some(s) if s.eq_ignore_ascii_case("system") => ("system", None, None, None),
        Some(s) if s.eq_ignore_ascii_case("auto") => match &detected {
            Some(det) => (
                "auto",
                Some(det.spec.clone()),
                Some(det.source.clone()),
                Some(det.file.clone()),
            ),
            None => ("auto", None, None, None),
        },
        Some(s) => ("fixed", Some(s.to_string()), None, None),
    };

    // System mode, or auto mode with no version file found -> follow global Node
    if mode == "system" || (mode == "auto" && spec.is_none()) {
        return ProjectNodeResolution {
            is_node_project: is_node,
            nvm_available,
            mode: mode.into(),
            spec,
            source,
            source_file,
            detected,
            resolved: global_version.clone(),
            resolved_dir: None,
            installed: true,
            global_version,
            install_target: None,
            error: None,
            missing_manager: None,
        };
    }

    let target_spec = spec.clone().unwrap_or_default();
    if !nvm_available {
        return ProjectNodeResolution {
            is_node_project: is_node,
            nvm_available: false,
            mode: mode.into(),
            spec,
            source,
            source_file,
            detected,
            resolved: None,
            resolved_dir: None,
            installed: false,
            global_version,
            install_target: suggest_install_target(&target_spec),
            error: Some("未检测到 nvm-windows（请确认已安装且 NVM_HOME 已配置）".into()),
            missing_manager: None,
        };
    }

    match resolve_spec(&target_spec, &installed_list) {
        Ok(inst) => {
            let mut extra = vec![inst.dir.to_string_lossy().to_string()];
            extra.extend(cfg.extra_paths.iter().cloned());
            let proj_env = build_fresh_project_env(&extra, &cfg.env, false);
            let missing_manager = check_missing_node_manager(cfg, &inst.dir, &proj_env);
            ProjectNodeResolution {
                is_node_project: is_node,
                nvm_available: true,
                mode: mode.into(),
                spec,
                source,
                source_file,
                detected,
                resolved: Some(inst.version),
                resolved_dir: Some(inst.dir.to_string_lossy().to_string()),
                installed: true,
                global_version,
                install_target: None,
                error: None,
                missing_manager,
            }
        }
        Err(err) => {
            let msg = if let Some(ref src) = source {
                format!("{}（来自 {}）", err, src)
            } else {
                err
            };
            ProjectNodeResolution {
                is_node_project: is_node,
                nvm_available: true,
                mode: mode.into(),
                spec,
                source,
                source_file,
                detected,
                resolved: None,
                resolved_dir: None,
                installed: false,
                global_version,
                install_target: suggest_install_target(&target_spec),
                error: Some(msg),
                missing_manager: None,
            }
        }
    }
}

/// Strictly resolve effective `extra_paths` for starting a project service.
/// Returns `Err` when an explicit or auto-detected Node version is missing (never silently falls back).
pub fn resolve_effective_paths_strict(cfg: &ProjectConfig) -> Result<EffectiveNodePaths, String> {
    let base_env = fresh_base_env();
    let provider = NvmWindowsProvider;
    let raw_mode = cfg
        .node_version
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let (target_spec, source_label): (String, Option<String>) = match raw_mode {
        None => {
            return Ok(EffectiveNodePaths {
                extra_paths: cfg.extra_paths.clone(),
                active_node_version: if is_node_project(cfg) {
                    provider.current_global(&base_env)
                } else {
                    None
                },
                injected_node_dir: None,
                warning: None,
            });
        }
        Some(s) if s.eq_ignore_ascii_case("system") => {
            return Ok(EffectiveNodePaths {
                extra_paths: cfg.extra_paths.clone(),
                active_node_version: if is_node_project(cfg) {
                    provider.current_global(&base_env)
                } else {
                    None
                },
                injected_node_dir: None,
                warning: None,
            });
        }
        Some(s) if s.eq_ignore_ascii_case("auto") => {
            let cwd = Path::new(&cfg.cwd);
            match detect_spec(cwd) {
                Some(det) => (det.spec, Some(det.source)),
                None => {
                    return Ok(EffectiveNodePaths {
                        extra_paths: cfg.extra_paths.clone(),
                        active_node_version: if is_node_project(cfg) {
                            provider.current_global(&base_env)
                        } else {
                            None
                        },
                        injected_node_dir: None,
                        warning: None,
                    });
                }
            }
        }
        Some(s) => (s.to_string(), None),
    };

    let Some(home) = provider.home_dir(&base_env) else {
        return Err(match source_label {
            Some(src) => format!(
                "未检测到 nvm-windows，无法切换至 {} 要求的 Node `{}`",
                src, target_spec
            ),
            None => format!(
                "未检测到 nvm-windows，无法切换至项目指定的 Node `{}`",
                target_spec
            ),
        });
    };

    let installed = list_installed_in_dir(&home);
    let inst = resolve_spec(&target_spec, &installed).map_err(|_| match source_label {
        Some(src) => format!(
            "项目配置的 Node 版本（{} 中的 {}）未安装，请先安装该版本或切换 Node 版本",
            src, target_spec
        ),
        None => format!(
            "项目指定的 Node 版本（{}）未安装，请先安装该版本或切换 Node 版本",
            target_spec
        ),
    })?;

    let mut extra_paths = Vec::with_capacity(cfg.extra_paths.len() + 1);
    extra_paths.push(inst.dir.to_string_lossy().to_string());
    extra_paths.extend(cfg.extra_paths.iter().cloned());

    Ok(EffectiveNodePaths {
        extra_paths,
        active_node_version: Some(inst.version),
        injected_node_dir: Some(inst.dir),
        warning: None,
    })
}

/// Leniently resolve effective `extra_paths` for terminal / git / custom stop commands.
/// Falls back to original `extra_paths` with a `warning` string if the version is missing.
pub fn resolve_effective_paths_lenient(cfg: &ProjectConfig) -> EffectiveNodePaths {
    match resolve_effective_paths_strict(cfg) {
        Ok(res) => res,
        Err(msg) => EffectiveNodePaths {
            extra_paths: cfg.extra_paths.clone(),
            active_node_version: None,
            injected_node_dir: None,
            warning: Some(msg),
        },
    }
}

/// Locate the `nvm.exe` binary from `NVM_HOME` or `PATH`.
pub fn find_nvm_exe(env: &WinEnvMap) -> Option<PathBuf> {
    let provider = NvmWindowsProvider;
    if let Some(home) = provider.home_dir(env) {
        let candidate = home.join("nvm.exe");
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    resolve_command("nvm", &[], Path::new("."), env)
        .ok()
        .map(|r| r.application)
}

/// Decode a Windows CLI output line preferring UTF-8 with GBK fallback.
pub fn decode_console_line(bytes: &[u8]) -> String {
    let trimmed = bytes.strip_suffix(b"\n").unwrap_or(bytes);
    let trimmed = trimmed.strip_suffix(b"\r").unwrap_or(trimmed);
    if let Ok(s) = std::str::from_utf8(trimmed) {
        return s.to_string();
    }
    let (decoded, _, _) = encoding_rs::GBK.decode(trimmed);
    decoded.into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_install(ver: &str) -> NodeInstall {
        let (major, minor, patch) = parse_exact_semver(ver).unwrap();
        NodeInstall {
            version: format!("{}.{}.{}", major, minor, patch),
            major,
            minor,
            patch,
            dir: PathBuf::from(format!("C:\\nvm\\v{}.{}.{}", major, minor, patch)),
        }
    }

    #[test]
    fn test_list_installed_filters_missing_node_exe_and_sorts_desc() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();

        // Valid installs
        for name in ["v16.20.2", "v20.18.0", "v18.20.4", "18.19.0", "v22.11.0"] {
            let d = home.join(name);
            fs::create_dir_all(&d).unwrap();
            fs::write(d.join("node.exe"), b"stub").unwrap();
        }
        // Duplicate version (v20.18.0 vs 20.18.0) -> deduplicated
        let dup = home.join("20.18.0");
        fs::create_dir_all(&dup).unwrap();
        fs::write(dup.join("node.exe"), b"stub").unwrap();

        // Missing node.exe -> filtered out
        fs::create_dir_all(home.join("v21.0.0")).unwrap();
        // Non-version dir -> filtered out
        let other = home.join("temp");
        fs::create_dir_all(&other).unwrap();
        fs::write(other.join("node.exe"), b"stub").unwrap();
        // Regular file -> filtered out
        fs::write(home.join("v14.0.0"), b"not-a-dir").unwrap();

        let list = list_installed_in_dir(home);
        let versions: Vec<&str> = list.iter().map(|i| i.version.as_str()).collect();
        assert_eq!(
            versions,
            vec!["22.11.0", "20.18.0", "18.20.4", "18.19.0", "16.20.2"]
        );
    }

    #[test]
    fn test_parse_and_resolve_specs() {
        let installed = vec![
            mk_install("22.11.0"),
            mk_install("21.7.3"),
            mk_install("20.18.0"),
            mk_install("18.20.4"),
            mk_install("18.12.1"),
            mk_install("16.20.2"),
        ];

        assert_eq!(resolve_spec("18.20.4", &installed).unwrap().version, "18.20.4");
        assert_eq!(
            resolve_spec("  v18.20.4\r\n", &installed).unwrap().version,
            "18.20.4"
        );
        assert_eq!(resolve_spec("18", &installed).unwrap().version, "18.20.4");
        assert_eq!(resolve_spec("18.12", &installed).unwrap().version, "18.12.1");
        assert_eq!(resolve_spec("18.x", &installed).unwrap().version, "18.20.4");
        assert_eq!(resolve_spec("lts/*", &installed).unwrap().version, "22.11.0");
        assert_eq!(
            resolve_spec("lts/hydrogen", &installed).unwrap().version,
            "18.20.4"
        );
        assert_eq!(
            resolve_spec("lts/iron", &installed).unwrap().version,
            "20.18.0"
        );
        assert_eq!(resolve_spec("node", &installed).unwrap().version, "22.11.0");
        assert_eq!(
            resolve_spec(">=18 <21", &installed).unwrap().version,
            "20.18.0"
        );
        assert_eq!(
            resolve_spec(">= 18.0.0 <= 18.19.0", &installed)
                .unwrap()
                .version,
            "18.12.1"
        );
        assert_eq!(
            resolve_spec("^18.12.0", &installed).unwrap().version,
            "18.20.4"
        );
        assert_eq!(
            resolve_spec("~18.20.0", &installed).unwrap().version,
            "18.20.4"
        );
        assert_eq!(
            resolve_spec("14 || 16", &installed).unwrap().version,
            "16.20.2"
        );
        assert_eq!(
            resolve_spec("18.0.0 - 20.10.0", &installed)
                .unwrap()
                .version,
            "18.20.4"
        );

        assert!(resolve_spec("14", &installed).is_err());
        assert!(resolve_spec("lts/argon", &installed).is_err());
        assert!(resolve_spec("", &installed).is_err());
        assert!(resolve_spec("18", &[]).is_err());
    }

    #[test]
    fn test_detect_spec_priority_and_monorepo_git_boundary() {
        let tmp = tempfile::tempdir().unwrap();
        let outer = tmp.path().join("outer");
        let repo = outer.join("repo");
        let pkg = repo.join("packages").join("web");
        fs::create_dir_all(&pkg).unwrap();
        fs::create_dir_all(repo.join(".git")).unwrap();

        // Above .git boundary: must NEVER be picked up
        fs::write(outer.join(".nvmrc"), "14.0.0\n").unwrap();
        assert_eq!(detect_spec(&pkg), None);

        // engines.node fallback
        fs::write(
            pkg.join("package.json"),
            r#"{"name":"web","engines":{"node":">=18 <21"}}"#,
        )
        .unwrap();
        let d1 = detect_spec(&pkg).unwrap();
        assert_eq!(d1.source, "engines");
        assert_eq!(d1.spec, ">=18 <21");

        // Monorepo root .nvmrc overrides subpackage engines.node within .git boundary
        fs::write(repo.join(".nvmrc"), "\u{feff}# comment line\n\nv20.18.0\r\n").unwrap();
        let d2 = detect_spec(&pkg).unwrap();
        assert_eq!(d2.source, "nvmrc");
        assert_eq!(d2.spec, "v20.18.0");

        // In same dir: .nvmrc > .node-version > volta.node > engines.node
        fs::write(
            pkg.join("package.json"),
            r#"{"name":"web","volta":{"node":"18.12.1"},"engines":{"node":">=18"}}"#,
        )
        .unwrap();
        let d3 = detect_spec(&pkg).unwrap();
        assert_eq!(d3.source, "volta");
        assert_eq!(d3.spec, "18.12.1");

        fs::write(pkg.join(".node-version"), "16.20.2\n").unwrap();
        let d4 = detect_spec(&pkg).unwrap();
        assert_eq!(d4.source, "node-version");
        assert_eq!(d4.spec, "16.20.2");

        fs::write(pkg.join(".nvmrc"), "22.11.0\n").unwrap();
        let d5 = detect_spec(&pkg).unwrap();
        assert_eq!(d5.source, "nvmrc");
        assert_eq!(d5.spec, "22.11.0");
    }

    #[test]
    fn test_suggest_install_target_and_validation() {
        assert!(is_valid_nvm_install_arg("18.20.4"));
        assert!(is_valid_nvm_install_arg("20"));
        assert!(is_valid_nvm_install_arg("lts"));
        assert!(!is_valid_nvm_install_arg(""));
        assert!(!is_valid_nvm_install_arg("--help"));
        assert!(!is_valid_nvm_install_arg("18 && calc"));
        assert!(!is_valid_nvm_install_arg("18;whoami"));
        assert!(!is_valid_nvm_install_arg("18\n20"));

        assert_eq!(suggest_install_target("lts/*").as_deref(), Some("lts"));
        assert_eq!(
            suggest_install_target("lts/hydrogen").as_deref(),
            Some("18")
        );
        assert_eq!(suggest_install_target("node").as_deref(), Some("latest"));
        assert_eq!(
            suggest_install_target("v18.20.4").as_deref(),
            Some("18.20.4")
        );
        assert_eq!(suggest_install_target(">=18 <21").as_deref(), Some("18"));
        assert_eq!(suggest_install_target("18.x").as_deref(), Some("18"));
    }
}
