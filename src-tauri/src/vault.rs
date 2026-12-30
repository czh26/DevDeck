use crate::config::atomic_write;
use chrono::{Local, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use uuid::Uuid;

const VAULT_FILE_VERSION: u32 = 1;
const DPAPI_PREFIX: &str = "dpapi:";
const FALLBACK_PREFIX: &str = "plain:";
#[cfg(windows)]
const DPAPI_ENTROPY: &[u8] = b"DevDeck.Vault.DPAPI.v1";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultFile {
    #[serde(default = "default_vault_version")]
    pub version: u32,
    #[serde(default)]
    pub projects: BTreeMap<String, Vec<StoredVaultEntry>>,
}

fn default_vault_version() -> u32 {
    VAULT_FILE_VERSION
}

impl Default for VaultFile {
    fn default() -> Self {
        Self {
            version: VAULT_FILE_VERSION,
            projects: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredVaultEntry {
    pub id: String,
    #[serde(default)]
    pub role: String,
    pub username: String,
    #[serde(default)]
    pub password_enc: String,
    #[serde(default)]
    pub env: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub created_at_ms: i64,
    #[serde(default)]
    pub updated_at_ms: i64,
}

/// Credential metadata returned to the frontend list view.
/// Passwords remain encrypted via Windows DPAPI in `vault.json` at rest
/// and are decrypted on demand for local display in the vault drawer.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VaultEntryMeta {
    pub id: String,
    pub project_id: String,
    pub role: String,
    pub username: String,
    pub password: String,
    pub has_password: bool,
    pub env: String,
    pub url: String,
    pub note: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

impl StoredVaultEntry {
    fn to_meta(&self, project_id: &str) -> VaultEntryMeta {
        let password = if self.password_enc.is_empty() {
            String::new()
        } else {
            decrypt_secret(&self.password_enc).unwrap_or_default()
        };
        VaultEntryMeta {
            id: self.id.clone(),
            project_id: project_id.to_string(),
            role: self.role.clone(),
            username: self.username.clone(),
            password,
            has_password: !self.password_enc.is_empty(),
            env: self.env.clone(),
            url: self.url.clone(),
            note: self.note.clone(),
            created_at_ms: self.created_at_ms,
            updated_at_ms: self.updated_at_ms,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultEntryUpsert {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub role: String,
    pub username: String,
    /// When updating an existing entry, `None` keeps the existing encrypted password untouched.
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub env: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub note: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VaultExportFormat {
    Json,
    Csv,
    Txt,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VaultExportEntry {
    pub role: String,
    pub username: String,
    pub password: String,
    pub env: String,
    pub url: String,
    pub note: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VaultExportProject {
    pub project_id: String,
    pub project_name: String,
    pub entries: Vec<VaultExportEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VaultExportDocument {
    pub format: String,
    pub version: u32,
    pub scope: String,
    pub exported_at: String,
    pub project_count: usize,
    pub entry_count: usize,
    pub projects: Vec<VaultExportProject>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VaultExportResult {
    pub path: String,
    pub format: VaultExportFormat,
    pub project_count: usize,
    pub entry_count: usize,
}

/// Thread-safe per-project credential vault stored in a dedicated `vault.json`
/// alongside `config.json`, with passwords encrypted via Windows DPAPI.
pub struct VaultManager {
    path: PathBuf,
    data: Mutex<VaultFile>,
}

impl VaultManager {
    pub fn new(base_dir: &Path) -> Arc<Self> {
        let path = base_dir.join("vault.json");
        let initial = load_vault_file(&path);
        Arc::new(Self {
            path,
            data: Mutex::new(initial),
        })
    }

    pub fn vault_path(&self) -> &Path {
        &self.path
    }

    /// Return entry counts per project id (used for header badge indicators).
    pub fn get_counts(&self) -> BTreeMap<String, usize> {
        let guard = self.data.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .projects
            .iter()
            .filter_map(|(pid, list)| {
                if list.is_empty() {
                    None
                } else {
                    Some((pid.clone(), list.len()))
                }
            })
            .collect()
    }

    /// List credential entries for a single project (decrypted on demand from DPAPI storage).
    pub fn list_entries(&self, project_id: &str) -> Vec<VaultEntryMeta> {
        let entries = {
            let guard = self.data.lock().unwrap_or_else(|e| e.into_inner());
            guard.projects.get(project_id).cloned().unwrap_or_default()
        };
        entries.iter().map(|e| e.to_meta(project_id)).collect()
    }

    /// On-demand decrypt a single credential's password via DPAPI.
    pub fn reveal_password(&self, project_id: &str, entry_id: &str) -> Result<String, String> {
        let enc = {
            let guard = self.data.lock().unwrap_or_else(|e| e.into_inner());
            let entry = guard
                .projects
                .get(project_id)
                .and_then(|list| list.iter().find(|e| e.id == entry_id))
                .ok_or_else(|| "未找到对应的测试账号记录".to_string())?;
            entry.password_enc.clone()
        };
        decrypt_secret(&enc)
    }

    /// Create or update a credential entry for a project and atomically persist `vault.json`.
    pub fn upsert_entry(
        &self,
        project_id: &str,
        input: VaultEntryUpsert,
    ) -> Result<VaultEntryMeta, String> {
        let project_id = project_id.trim();
        if project_id.is_empty() {
            return Err("项目 ID 不能为空".to_string());
        }

        let username = input.username.trim().to_string();
        if username.is_empty() {
            return Err("用户名不能为空".to_string());
        }

        let role = {
            let r = input.role.trim();
            if r.is_empty() {
                "测试账号".to_string()
            } else {
                r.to_string()
            }
        };
        let env = normalize_env(&input.env);
        let url = input.url.trim().to_string();
        let note = input.note.trim().to_string();
        let now = Utc::now().timestamp_millis();

        let mut guard = self.data.lock().unwrap_or_else(|e| e.into_inner());
        let mut next_data = guard.clone();
        let list = next_data.projects.entry(project_id.to_string()).or_default();

        let meta = if let Some(ref edit_id) = input.id {
            let existing = list
                .iter_mut()
                .find(|e| e.id == *edit_id)
                .ok_or_else(|| "要编辑的测试账号不存在".to_string())?;
            existing.role = role;
            existing.username = username;
            if let Some(pwd) = input.password {
                existing.password_enc = encrypt_secret(&pwd)?;
            }
            existing.env = env;
            existing.url = url;
            existing.note = note;
            existing.updated_at_ms = now;
            existing.to_meta(project_id)
        } else {
            let raw_pwd = input.password.unwrap_or_default();
            let password_enc = encrypt_secret(&raw_pwd)?;
            let entry = StoredVaultEntry {
                id: format!("vlt_{}", Uuid::new_v4().simple()),
                role,
                username,
                password_enc,
                env,
                url,
                note,
                created_at_ms: now,
                updated_at_ms: now,
            };
            let meta = entry.to_meta(project_id);
            list.insert(0, entry);
            meta
        };

        persist_vault_file(&self.path, &next_data)?;
        *guard = next_data;
        Ok(meta)
    }

    /// Delete a single credential entry from a project.
    pub fn delete_entry(&self, project_id: &str, entry_id: &str) -> Result<(), String> {
        let mut guard = self.data.lock().unwrap_or_else(|e| e.into_inner());
        let mut next_data = guard.clone();

        let mut removed = false;
        if let Some(list) = next_data.projects.get_mut(project_id) {
            let before = list.len();
            list.retain(|e| e.id != entry_id);
            removed = list.len() != before;
            if list.is_empty() {
                next_data.projects.remove(project_id);
            }
        }

        if !removed {
            return Ok(());
        }

        persist_vault_file(&self.path, &next_data)?;
        *guard = next_data;
        Ok(())
    }

    /// Reorder credential entries within a project (preserving any ids not in `ordered_ids` at the tail).
    pub fn reorder_entries(
        &self,
        project_id: &str,
        ordered_ids: &[String],
    ) -> Result<Vec<VaultEntryMeta>, String> {
        let mut guard = self.data.lock().unwrap_or_else(|e| e.into_inner());
        let mut next_data = guard.clone();

        let Some(list) = next_data.projects.get_mut(project_id) else {
            return Ok(Vec::new());
        };

        let mut by_id: HashMap<String, StoredVaultEntry> =
            list.drain(..).map(|e| (e.id.clone(), e)).collect();
        let mut reordered = Vec::with_capacity(by_id.len());

        for id in ordered_ids {
            if let Some(entry) = by_id.remove(id) {
                reordered.push(entry);
            }
        }
        // Preserve deterministic order for any remaining items not listed
        let mut leftovers: Vec<StoredVaultEntry> = by_id.into_values().collect();
        leftovers.sort_by_key(|e| std::cmp::Reverse(e.created_at_ms));
        reordered.extend(leftovers);

        let metas: Vec<VaultEntryMeta> = reordered.iter().map(|e| e.to_meta(project_id)).collect();
        *list = reordered;

        persist_vault_file(&self.path, &next_data)?;
        *guard = next_data;
        Ok(metas)
    }

    /// Delete all credential entries belonging to a removed project.
    pub fn delete_project(&self, project_id: &str) -> Result<usize, String> {
        let mut guard = self.data.lock().unwrap_or_else(|e| e.into_inner());
        let mut next_data = guard.clone();

        let removed_count = next_data
            .projects
            .remove(project_id)
            .map(|v| v.len())
            .unwrap_or(0);
        if removed_count == 0 {
            return Ok(0);
        }

        persist_vault_file(&self.path, &next_data)?;
        *guard = next_data;
        Ok(removed_count)
    }

    /// Export plaintext credentials for a single project or the entire vault in JSON, CSV, or TXT.
    /// Does not modify `vault.json` and releases the internal lock before decrypting or writing disk.
    pub fn export_plaintext(
        &self,
        target_path: &Path,
        format: VaultExportFormat,
        project_id: Option<&str>,
        known_projects: &[(String, String)],
    ) -> Result<VaultExportResult, String> {
        if target_path.as_os_str().is_empty() {
            return Err("导出文件路径不能为空".to_string());
        }

        let snapshot: Vec<(String, String, Vec<StoredVaultEntry>)> = {
            let guard = self.data.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(raw_pid) = project_id {
                let pid = raw_pid.trim();
                if pid.is_empty() {
                    return Err("项目 ID 不能为空".to_string());
                }
                let list = guard
                    .projects
                    .get(pid)
                    .filter(|v| !v.is_empty())
                    .cloned()
                    .ok_or_else(|| "当前项目没有可导出的测试账号".to_string())?;
                let project_name = known_projects
                    .iter()
                    .find(|(id, _)| id == pid)
                    .map(|(_, name)| name.trim())
                    .filter(|name| !name.is_empty())
                    .unwrap_or(pid)
                    .to_string();
                vec![(pid.to_string(), project_name, list)]
            } else {
                let mut groups = Vec::new();
                let mut visited = HashSet::new();

                for (pid, name) in known_projects {
                    if let Some(list) = guard.projects.get(pid) {
                        if !list.is_empty() && visited.insert(pid.clone()) {
                            let resolved_name = if name.trim().is_empty() {
                                pid.clone()
                            } else {
                                name.clone()
                            };
                            groups.push((pid.clone(), resolved_name, list.clone()));
                        }
                    }
                }

                for (pid, list) in &guard.projects {
                    if !list.is_empty() && !visited.contains(pid) {
                        groups.push((pid.clone(), format!("已移除项目 ({})", pid), list.clone()));
                    }
                }

                if groups.is_empty() {
                    return Err("账号库为空，没有可导出的测试账号".to_string());
                }
                groups
            }
        };

        let mut projects = Vec::with_capacity(snapshot.len());
        let mut entry_count = 0usize;

        for (pid, project_name, raw_entries) in snapshot {
            let mut entries = Vec::with_capacity(raw_entries.len());
            for entry in raw_entries {
                let password = if entry.password_enc.is_empty() {
                    String::new()
                } else {
                    decrypt_secret(&entry.password_enc).map_err(|e| {
                        format!(
                            "解密项目「{}」账号「{}」的密码失败: {}",
                            project_name, entry.username, e
                        )
                    })?
                };
                entries.push(VaultExportEntry {
                    role: entry.role,
                    username: entry.username,
                    password,
                    env: entry.env,
                    url: entry.url,
                    note: entry.note,
                    created_at_ms: entry.created_at_ms,
                    updated_at_ms: entry.updated_at_ms,
                });
            }
            entry_count += entries.len();
            projects.push(VaultExportProject {
                project_id: pid,
                project_name,
                entries,
            });
        }

        let now = Local::now();
        let display_time = now.format("%Y-%m-%d %H:%M:%S").to_string();
        let doc = VaultExportDocument {
            format: "devdeck-vault-plaintext".to_string(),
            version: VAULT_FILE_VERSION,
            scope: if project_id.is_some() { "project" } else { "all" }.to_string(),
            exported_at: now.to_rfc3339_opts(SecondsFormat::Secs, false),
            project_count: projects.len(),
            entry_count,
            projects,
        };

        let bytes = render_export_bytes(&doc, format, &display_time)?;
        atomic_write(target_path, &bytes)?;

        Ok(VaultExportResult {
            path: target_path.to_string_lossy().to_string(),
            format,
            project_count: doc.project_count,
            entry_count: doc.entry_count,
        })
    }
}

fn render_export_bytes(
    doc: &VaultExportDocument,
    format: VaultExportFormat,
    display_time: &str,
) -> Result<Vec<u8>, String> {
    match format {
        VaultExportFormat::Json => {
            let json = serde_json::to_string_pretty(doc)
                .map_err(|e| format!("序列化导出 JSON 失败: {}", e))?;
            Ok(json.into_bytes())
        }
        VaultExportFormat::Csv => Ok(render_export_csv(doc).into_bytes()),
        VaultExportFormat::Txt => Ok(render_export_txt(doc, display_time).into_bytes()),
    }
}

fn escape_csv_field(field: &str) -> String {
    if field.contains([',', '"', '\r', '\n']) {
        let mut out = String::with_capacity(field.len() + 2);
        out.push('"');
        for ch in field.chars() {
            if ch == '"' {
                out.push('"');
            }
            out.push(ch);
        }
        out.push('"');
        out
    } else {
        field.to_string()
    }
}

fn render_export_csv(doc: &VaultExportDocument) -> String {
    let mut out = String::new();
    // UTF-8 BOM so Microsoft Excel on Windows opens Chinese text without mojibake
    out.push('\u{FEFF}');
    out.push_str("项目,角色,环境,用户名,密码,登录地址,备注\r\n");

    for project in &doc.projects {
        for entry in &project.entries {
            let fields = [
                project.project_name.as_str(),
                entry.role.as_str(),
                entry.env.as_str(),
                entry.username.as_str(),
                entry.password.as_str(),
                entry.url.as_str(),
                entry.note.as_str(),
            ];
            for (idx, field) in fields.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                out.push_str(&escape_csv_field(field));
            }
            out.push_str("\r\n");
        }
    }

    out
}

fn render_export_txt(doc: &VaultExportDocument, display_time: &str) -> String {
    let mut lines: Vec<String> = Vec::new();
    let scope_label = if doc.scope == "all" {
        "全部项目"
    } else {
        "当前项目"
    };

    lines.push("# DevDeck 测试账号明文导出".to_string());
    lines.push(format!("导出时间: {}", display_time));
    lines.push(format!(
        "导出范围: {} ({} 个项目 / 共 {} 条账号)",
        scope_label, doc.project_count, doc.entry_count
    ));
    lines.push("安全提示: 本文件包含明文密码，请妥善保管，切勿提交到版本库。".to_string());
    lines.push(String::new());

    for project in &doc.projects {
        lines.push("========================================".to_string());
        lines.push(format!(
            "项目: {} ({} 条)",
            project.project_name,
            project.entries.len()
        ));
        lines.push("========================================".to_string());

        for (idx, entry) in project.entries.iter().enumerate() {
            if entry.env.is_empty() {
                lines.push(format!("[{}] {}", idx + 1, entry.role));
            } else {
                lines.push(format!("[{}] {} ({})", idx + 1, entry.role, entry.env));
            }
            lines.push(format!("用户名: {}", entry.username));
            lines.push(format!(
                "密码:   {}",
                if entry.password.is_empty() {
                    "(未设置)"
                } else {
                    entry.password.as_str()
                }
            ));
            if !entry.url.is_empty() {
                lines.push(format!("地址:   {}", entry.url));
            }
            if !entry.note.is_empty() {
                lines.push(format!("备注:   {}", entry.note));
            }
            lines.push(String::new());
        }
    }

    lines.join("\r\n")
}

fn normalize_env(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "dev" | "local" => "dev".to_string(),
        "test" | "qa" => "test".to_string(),
        "staging" | "stage" | "uat" | "pre" => "staging".to_string(),
        "prod" | "production" => "prod".to_string(),
        _ => String::new(),
    }
}

fn load_vault_file(path: &Path) -> VaultFile {
    match fs::read_to_string(path) {
        Ok(raw) => match serde_json::from_str::<VaultFile>(&raw) {
            Ok(mut vf) => {
                vf.version = VAULT_FILE_VERSION;
                vf
            }
            Err(err) => {
                eprintln!("[DevDeck] Failed to parse {}: {}", path.display(), err);
                VaultFile::default()
            }
        },
        Err(_) => VaultFile::default(),
    }
}

fn persist_vault_file(path: &Path, vault: &VaultFile) -> Result<(), String> {
    let json =
        serde_json::to_string_pretty(vault).map_err(|e| format!("序列化密码库失败: {}", e))?;
    atomic_write(path, json.as_bytes())
}

// ============================================================================
// Secret Encryption / Decryption (Windows DPAPI Current-User Protection)
// ============================================================================

#[cfg(windows)]
pub fn encrypt_secret(plaintext: &str) -> Result<String, String> {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    if plaintext.is_empty() {
        return Ok(String::new());
    }

    let mut plain_bytes = plaintext.as_bytes().to_vec();
    let in_blob = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(plain_bytes.len()).map_err(|_| "密码内容过长".to_string())?,
        pbData: plain_bytes.as_mut_ptr(),
    };
    let mut entropy_bytes = DPAPI_ENTROPY.to_vec();
    let entropy_blob = CRYPT_INTEGER_BLOB {
        cbData: entropy_bytes.len() as u32,
        pbData: entropy_bytes.as_mut_ptr(),
    };
    let mut out_blob = CRYPT_INTEGER_BLOB::default();

    let res = unsafe {
        CryptProtectData(
            &in_blob,
            PCWSTR::null(),
            Some(&entropy_blob),
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
    };

    // Best-effort zeroize temporary plaintext copy
    for b in &mut plain_bytes {
        *b = 0;
    }

    res.map_err(|e| format!("DPAPI 加密密码失败: {}", e))?;

    let cipher = unsafe {
        let slice = std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize);
        let encoded = base64_encode(slice);
        let _ = LocalFree(HLOCAL(out_blob.pbData as *mut core::ffi::c_void));
        encoded
    };

    Ok(format!("{}{}", DPAPI_PREFIX, cipher))
}

#[cfg(windows)]
pub fn decrypt_secret(encoded: &str) -> Result<String, String> {
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    if encoded.is_empty() {
        return Ok(String::new());
    }

    if let Some(plain_b64) = encoded.strip_prefix(FALLBACK_PREFIX) {
        let bytes = base64_decode(plain_b64)?;
        return String::from_utf8(bytes).map_err(|e| format!("解码密码文本失败: {}", e));
    }

    let b64 = encoded
        .strip_prefix(DPAPI_PREFIX)
        .ok_or_else(|| "无法识别的加密格式".to_string())?;
    let mut cipher_bytes = base64_decode(b64)?;

    let in_blob = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(cipher_bytes.len()).map_err(|_| "密文长度异常".to_string())?,
        pbData: cipher_bytes.as_mut_ptr(),
    };
    let mut entropy_bytes = DPAPI_ENTROPY.to_vec();
    let entropy_blob = CRYPT_INTEGER_BLOB {
        cbData: entropy_bytes.len() as u32,
        pbData: entropy_bytes.as_mut_ptr(),
    };
    let mut out_blob = CRYPT_INTEGER_BLOB::default();

    unsafe {
        CryptUnprotectData(
            &in_blob,
            None,
            Some(&entropy_blob),
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
    }
    .map_err(|e| format!("DPAPI 解密密码失败（可能由其他 Windows 账户加密）: {}", e))?;

    let plain_bytes = unsafe {
        let slice = std::slice::from_raw_parts_mut(out_blob.pbData, out_blob.cbData as usize);
        let owned = slice.to_vec();
        for b in slice.iter_mut() {
            *b = 0;
        }
        let _ = LocalFree(HLOCAL(out_blob.pbData as *mut core::ffi::c_void));
        owned
    };

    String::from_utf8(plain_bytes).map_err(|e| format!("解密后的密码不是有效 UTF-8: {}", e))
}

#[cfg(not(windows))]
pub fn encrypt_secret(plaintext: &str) -> Result<String, String> {
    if plaintext.is_empty() {
        return Ok(String::new());
    }
    Ok(format!(
        "{}{}",
        FALLBACK_PREFIX,
        base64_encode(plaintext.as_bytes())
    ))
}

#[cfg(not(windows))]
pub fn decrypt_secret(encoded: &str) -> Result<String, String> {
    if encoded.is_empty() {
        return Ok(String::new());
    }
    if let Some(b64) = encoded.strip_prefix(FALLBACK_PREFIX) {
        let bytes = base64_decode(b64)?;
        return String::from_utf8(bytes).map_err(|e| format!("解码密码文本失败: {}", e));
    }
    Err("当前非 Windows 平台无法解密 DPAPI 密文".to_string())
}

// ============================================================================
// Lightweight Zero-Dependency Standard Base64 (RFC 4648)
// ============================================================================

const B64_TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn base64_encode(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;

        out.push(B64_TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(B64_TABLE[((n >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(B64_TABLE[((n >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(B64_TABLE[(n & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn base64_decode(input: &str) -> Result<Vec<u8>, String> {
    let bytes: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if bytes.len() % 4 != 0 {
        return Err("无效的 Base64 密文长度".to_string());
    }
    let mut out = Vec::with_capacity((bytes.len() / 4) * 3);
    for chunk in bytes.chunks_exact(4) {
        let mut vals = [0u8; 4];
        let mut pad = 0usize;
        for (i, &ch) in chunk.iter().enumerate() {
            if ch == b'=' {
                if i < 2 {
                    return Err("无效的 Base64 填充位置".to_string());
                }
                pad += 1;
                vals[i] = 0;
            } else {
                if pad > 0 {
                    return Err("无效的 Base64 填充序列".to_string());
                }
                vals[i] = decode_b64_char(ch)?;
            }
        }
        let n = ((vals[0] as u32) << 18)
            | ((vals[1] as u32) << 12)
            | ((vals[2] as u32) << 6)
            | (vals[3] as u32);
        out.push(((n >> 16) & 0xFF) as u8);
        if pad < 2 {
            out.push(((n >> 8) & 0xFF) as u8);
        }
        if pad < 1 {
            out.push((n & 0xFF) as u8);
        }
    }
    Ok(out)
}

fn decode_b64_char(ch: u8) -> Result<u8, String> {
    match ch {
        b'A'..=b'Z' => Ok(ch - b'A'),
        b'a'..=b'z' => Ok(ch - b'a' + 26),
        b'0'..=b'9' => Ok(ch - b'0' + 52),
        b'+' => Ok(62),
        b'/' => Ok(63),
        _ => Err(format!("无效的 Base64 字符: {}", ch as char)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn base64_round_trip_various_lengths() {
        let samples: &[&[u8]] = &[
            b"",
            b"a",
            b"ab",
            b"abc",
            b"DevDeck@2026#Vault!",
            "中文测试密码🔐123".as_bytes(),
        ];
        for s in samples {
            let enc = base64_encode(s);
            let dec = base64_decode(&enc).unwrap();
            assert_eq!(dec.as_slice(), *s);
        }
    }

    #[test]
    fn dpapi_secret_round_trip_and_non_plaintext() {
        let secret = "Admin@2026#中文密码!";
        let enc = encrypt_secret(secret).unwrap();
        assert!(!enc.is_empty());
        assert!(!enc.contains(secret));
        #[cfg(windows)]
        assert!(enc.starts_with(DPAPI_PREFIX));

        let dec = decrypt_secret(&enc).unwrap();
        assert_eq!(dec, secret);

        // Empty password stays empty
        assert_eq!(encrypt_secret("").unwrap(), "");
        assert_eq!(decrypt_secret("").unwrap(), "");
    }

    #[test]
    fn vault_crud_reorder_and_reload_persistence() {
        let dir = tempdir().unwrap();
        let vm = VaultManager::new(dir.path());

        let e1 = vm
            .upsert_entry(
                "proj_1",
                VaultEntryUpsert {
                    id: None,
                    role: "超级管理员".into(),
                    username: "admin".into(),
                    password: Some("Secret#1".into()),
                    env: "dev".into(),
                    url: "http://localhost:5174".into(),
                    note: "万能验证码 888888".into(),
                },
            )
            .unwrap();
        let e2 = vm
            .upsert_entry(
                "proj_1",
                VaultEntryUpsert {
                    id: None,
                    role: "普通用户".into(),
                    username: "user01".into(),
                    password: Some("Pass#2".into()),
                    env: "TEST".into(),
                    url: "".into(),
                    note: "".into(),
                },
            )
            .unwrap();

        assert_eq!(e1.has_password, true);
        assert_eq!(e1.password, "Secret#1");
        assert_eq!(e2.password, "Pass#2");
        assert_eq!(e2.env, "test");
        assert_eq!(vm.get_counts().get("proj_1"), Some(&2));

        // New entries prepend at index 0
        let listed = vm.list_entries("proj_1");
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].id, e2.id);
        assert_eq!(listed[0].password, "Pass#2");
        assert_eq!(listed[1].id, e1.id);
        assert_eq!(listed[1].password, "Secret#1");

        // Edit without password keeps existing secret intact
        let edited = vm
            .upsert_entry(
                "proj_1",
                VaultEntryUpsert {
                    id: Some(e1.id.clone()),
                    role: "总管理员".into(),
                    username: "admin".into(),
                    password: None,
                    env: "staging".into(),
                    url: "http://localhost:5174/admin".into(),
                    note: "updated".into(),
                },
            )
            .unwrap();
        assert_eq!(edited.role, "总管理员");
        assert_eq!(edited.env, "staging");
        assert_eq!(edited.password, "Secret#1");
        assert_eq!(vm.reveal_password("proj_1", &e1.id).unwrap(), "Secret#1");

        // Reorder entries
        let reordered = vm
            .reorder_entries("proj_1", &[e1.id.clone(), e2.id.clone()])
            .unwrap();
        assert_eq!(reordered[0].id, e1.id);
        assert_eq!(reordered[1].id, e2.id);

        // Verify disk file does NOT contain plaintext password and reloads cleanly
        let raw_disk = fs::read_to_string(vm.vault_path()).unwrap();
        assert!(!raw_disk.contains("Secret#1"));
        assert!(!raw_disk.contains("Pass#2"));

        let vm_reloaded = VaultManager::new(dir.path());
        assert_eq!(vm_reloaded.list_entries("proj_1")[0].id, e1.id);
        assert_eq!(
            vm_reloaded.reveal_password("proj_1", &e2.id).unwrap(),
            "Pass#2"
        );

        // Delete single entry then project
        vm_reloaded.delete_entry("proj_1", &e2.id).unwrap();
        assert_eq!(vm_reloaded.list_entries("proj_1").len(), 1);
        let removed = vm_reloaded.delete_project("proj_1").unwrap();
        assert_eq!(removed, 1);
        assert!(vm_reloaded.get_counts().is_empty());
    }

    #[test]
    fn export_single_project_json_csv_and_txt() {
        let dir = tempdir().unwrap();
        let vm = VaultManager::new(dir.path());

        // Insert order: e2 first, then e1 (so stored order is [e1, e2])
        vm.upsert_entry(
            "proj_a",
            VaultEntryUpsert {
                id: None,
                role: "普通用户".into(),
                username: "guest".into(),
                password: Some("".into()),
                env: "".into(),
                url: "".into(),
                note: "".into(),
            },
        )
        .unwrap();
        vm.upsert_entry(
            "proj_a",
            VaultEntryUpsert {
                id: None,
                role: "超级管理员".into(),
                username: "admin".into(),
                password: Some("=+@-\"p,1".into()),
                env: "dev".into(),
                url: "http://localhost:5174".into(),
                note: "第一行,含\"引号\"\n第二行".into(),
            },
        )
        .unwrap();

        let known = vec![("proj_a".to_string(), "管理后台".to_string())];

        // 1) JSON
        let json_path = dir.path().join("out.json");
        let res_json = vm
            .export_plaintext(&json_path, VaultExportFormat::Json, Some("proj_a"), &known)
            .unwrap();
        assert_eq!(res_json.project_count, 1);
        assert_eq!(res_json.entry_count, 2);
        assert_eq!(res_json.format, VaultExportFormat::Json);

        let raw_json = fs::read_to_string(&json_path).unwrap();
        assert!(!raw_json.starts_with('\u{FEFF}'));
        let doc: VaultExportDocument = serde_json::from_str(&raw_json).unwrap();
        assert_eq!(doc.format, "devdeck-vault-plaintext");
        assert_eq!(doc.version, VAULT_FILE_VERSION);
        assert_eq!(doc.scope, "project");
        assert_eq!(doc.project_count, 1);
        assert_eq!(doc.entry_count, 2);
        assert_eq!(doc.projects[0].project_name, "管理后台");
        assert_eq!(doc.projects[0].entries[0].username, "admin");
        assert_eq!(doc.projects[0].entries[0].password, "=+@-\"p,1");
        assert_eq!(doc.projects[0].entries[1].username, "guest");
        assert_eq!(doc.projects[0].entries[1].password, "");

        // 2) CSV (UTF-8 BOM, CRLF, RFC 4180 quoting, lossless password)
        let csv_path = dir.path().join("out.csv");
        vm.export_plaintext(&csv_path, VaultExportFormat::Csv, Some("proj_a"), &known)
            .unwrap();
        let raw_csv = fs::read_to_string(&csv_path).unwrap();
        assert!(raw_csv.starts_with('\u{FEFF}'));
        let csv_body = raw_csv.strip_prefix('\u{FEFF}').unwrap();
        assert!(csv_body.starts_with("项目,角色,环境,用户名,密码,登录地址,备注\r\n"));
        assert!(csv_body.contains("\"=+@-\"\"p,1\""));
        assert!(csv_body.contains("\"第一行,含\"\"引号\"\"\n第二行\"\r\n"));
        assert!(csv_body.contains("管理后台,普通用户,,guest,,,\r\n"));

        // 3) TXT (CRLF, readable sections, empty password marked, empty optional lines omitted)
        let txt_path = dir.path().join("out.txt");
        vm.export_plaintext(&txt_path, VaultExportFormat::Txt, Some("proj_a"), &known)
            .unwrap();
        let raw_txt = fs::read_to_string(&txt_path).unwrap();
        assert!(raw_txt.contains("\r\n"));
        assert!(raw_txt.contains("# DevDeck 测试账号明文导出\r\n"));
        assert!(raw_txt.contains("导出范围: 当前项目 (1 个项目 / 共 2 条账号)\r\n"));
        assert!(raw_txt.contains("项目: 管理后台 (2 条)\r\n"));
        assert!(raw_txt.contains("[1] 超级管理员 (dev)\r\n用户名: admin\r\n密码:   =+@-\"p,1\r\n地址:   http://localhost:5174\r\n备注:   第一行,含\"引号\"\n第二行\r\n"));
        assert!(raw_txt.contains("[2] 普通用户\r\n用户名: guest\r\n密码:   (未设置)\r\n"));
        // Verify entry 2 does not emit empty 地址/备注 lines
        let entry2_section = raw_txt.split("[2] 普通用户").nth(1).unwrap();
        assert!(!entry2_section.contains("地址:"));
        assert!(!entry2_section.contains("备注:"));
    }

    #[test]
    fn export_all_projects_order_and_orphans() {
        let dir = tempdir().unwrap();
        let vm = VaultManager::new(dir.path());

        vm.upsert_entry(
            "proj_z",
            VaultEntryUpsert {
                id: None,
                role: "Z角色".into(),
                username: "z_user".into(),
                password: Some("z_pwd".into()),
                env: "dev".into(),
                url: "".into(),
                note: "".into(),
            },
        )
        .unwrap();
        vm.upsert_entry(
            "proj_a",
            VaultEntryUpsert {
                id: None,
                role: "A角色".into(),
                username: "a_user".into(),
                password: Some("a_pwd".into()),
                env: "test".into(),
                url: "".into(),
                note: "".into(),
            },
        )
        .unwrap();
        vm.upsert_entry(
            "orphan_99",
            VaultEntryUpsert {
                id: None,
                role: "孤立角色".into(),
                username: "orphan_user".into(),
                password: Some("o_pwd".into()),
                env: "staging".into(),
                url: "".into(),
                note: "".into(),
            },
        )
        .unwrap();

        let known = vec![
            ("proj_z".to_string(), "置顶项目".to_string()),
            ("proj_empty".to_string(), "空项目".to_string()),
            ("proj_a".to_string(), "次席项目".to_string()),
        ];

        let json_path = dir.path().join("all.json");
        let res = vm
            .export_plaintext(&json_path, VaultExportFormat::Json, None, &known)
            .unwrap();
        assert_eq!(res.project_count, 3);
        assert_eq!(res.entry_count, 3);

        let doc: VaultExportDocument =
            serde_json::from_str(&fs::read_to_string(&json_path).unwrap()).unwrap();
        assert_eq!(doc.scope, "all");
        let names: Vec<&str> = doc
            .projects
            .iter()
            .map(|p| p.project_name.as_str())
            .collect();
        assert_eq!(names, vec!["置顶项目", "次席项目", "已移除项目 (orphan_99)"]);
    }

    #[test]
    fn export_empty_returns_error_without_creating_file() {
        let dir = tempdir().unwrap();
        let vm = VaultManager::new(dir.path());
        let known = vec![("proj_empty".to_string(), "空项目".to_string())];

        let single_path = dir.path().join("single.json");
        let single_err = vm
            .export_plaintext(
                &single_path,
                VaultExportFormat::Json,
                Some("proj_empty"),
                &known,
            )
            .unwrap_err();
        assert!(single_err.contains("当前项目没有可导出的测试账号"));
        assert!(!single_path.exists());

        let all_path = dir.path().join("all.csv");
        let all_err = vm
            .export_plaintext(&all_path, VaultExportFormat::Csv, None, &known)
            .unwrap_err();
        assert!(all_err.contains("账号库为空"));
        assert!(!all_path.exists());
    }
}
