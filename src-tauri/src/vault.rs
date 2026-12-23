use crate::config::atomic_write;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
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
}
