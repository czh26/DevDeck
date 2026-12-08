//! Native Windows ConPTY + UAC Elevation primitives for DevDeck's Administrator Terminal.
//!
//! Security & Reliability invariants:
//! - Uses only official Windows UAC (`ShellExecuteExW` with `"runas"`). Never bypasses UAC.
//! - ConPTY child shells are placed into a `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Win32 Job Object
//!   while suspended (`CREATE_SUSPENDED`), guaranteeing zero orphaned elevated processes.
//! - Passes `HPCON` value directly (not `&HPCON`) to `PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE`.
//! - Closes child-side pipe handles immediately after `CreatePseudoConsole` and tears down
//!   Job -> stdin -> `ClosePseudoConsole` while the reader thread drains stdout (zero hang).

use crate::env_win::{build_fresh_project_env, resolve_command, WinEnvMap};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellInfo {
    pub id: String,
    pub label: String,
    pub available: bool,
}

/// Pure zero-dependency UTF-16LE Base64 encoder for PowerShell `-EncodedCommand`.
pub fn encode_powershell_command(script: &str) -> String {
    let mut bytes = Vec::with_capacity(script.len() * 2);
    for unit in script.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    base64_encode(&bytes)
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

/// Interactive PowerShell bootstrap script:
/// - Forces UTF-8 console I/O so Chinese output and git paths render crisply.
/// - Displays `[管理员] <path> (<git-branch>*)` directly in the shell prompt using
///   `--no-optional-locks` (zero `.git/index.lock` contention) while preserving `$LASTEXITCODE`.
/// - Emits OSC 633 (`\x1b]633;DevDeckGit=<branch>|<dirty>|<cwd>\x07`) so the DevDeck terminal
///   header bar reflects `git checkout` / `cd` changes instantaneously.
const POWERSHELL_PROMPT_INIT: &str = r#"
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$global:__DevDeckGitExe = $null
try {
  $cmd = Get-Command git -ErrorAction SilentlyContinue
  if ($cmd) { $global:__DevDeckGitExe = $cmd.Source }
} catch {}
function global:prompt {
  $savedOk = $?
  $savedExit = $global:LASTEXITCODE
  $loc = $executionContext.SessionState.Path.CurrentLocation.Path
  $e = [char]27
  $bel = [char]7
  $branch = ''
  $dirty = ''
  if ($global:__DevDeckGitExe) {
    try {
      $head = & $global:__DevDeckGitExe --no-optional-locks symbolic-ref --short HEAD 2>$null
      if ($LASTEXITCODE -ne 0 -or -not $head) {
        $sha = & $global:__DevDeckGitExe --no-optional-locks rev-parse --short HEAD 2>$null
        if ($LASTEXITCODE -eq 0 -and $sha) { $head = "@$sha" } else { $head = '' }
      }
      if ($head) {
        $branch = ($head | Out-String).Trim()
        $st = & $global:__DevDeckGitExe --no-optional-locks status --porcelain --untracked-files=normal 2>$null
        if ($st) { $dirty = '*' }
      }
    } catch {}
  }
  $osc = "$e]633;DevDeckGit=$branch|$dirty|$loc$bel"
  $branchPart = if ($branch) { " $e[38;2;52;230;168m($branch$dirty)$e[0m" } else { '' }
  $global:LASTEXITCODE = $savedExit
  $null = $savedOk
  return "$osc$e[38;2;251;191;36m[管理员]$e[0m $e[38;2;124;164;255m$loc$e[0m$branchPart`r`n$e[38;2;103;216;255m❯$e[0m "
}
"#;

fn find_git_bash(cwd: &Path, env: &WinEnvMap) -> Option<PathBuf> {
    if let Ok(git_res) = resolve_command("git", &[], cwd, env) {
        let mut cur = git_res.resolved_path.parent();
        for _ in 0..3 {
            let Some(dir) = cur else { break };
            for rel in ["bin\\bash.exe", "usr\\bin\\bash.exe"] {
                let candidate = dir.join(rel);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
            cur = dir.parent();
        }
    }
    for fixed in [
        r"C:\Program Files\Git\bin\bash.exe",
        r"C:\Program Files\Git\usr\bin\bash.exe",
        r"C:\Program Files (x86)\Git\bin\bash.exe",
    ] {
        let p = PathBuf::from(fixed);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

pub fn list_available_shells(cwd: &Path) -> Vec<ShellInfo> {
    let env = build_fresh_project_env(&[], &BTreeMap::new(), false);
    let has_pwsh = resolve_command("pwsh", &[], cwd, &env).is_ok();
    let has_git_bash = find_git_bash(cwd, &env).is_some();

    let mut shells = vec![
        ShellInfo {
            id: "powershell".into(),
            label: if has_pwsh {
                "PowerShell 7".into()
            } else {
                "PowerShell".into()
            },
            available: true,
        },
        ShellInfo {
            id: "cmd".into(),
            label: "CMD".into(),
            available: true,
        },
    ];
    if has_git_bash {
        shells.push(ShellInfo {
            id: "gitbash".into(),
            label: "Git Bash".into(),
            available: true,
        });
    }
    shells
}

pub fn build_shell_command(
    shell: &str,
    cwd: &Path,
    extra_paths: &[String],
    project_env: &BTreeMap<String, String>,
) -> Result<(PathBuf, String, WinEnvMap), String> {
    let mut env = build_fresh_project_env(extra_paths, project_env, true);
    env.insert("TERM".into(), "xterm-256color".into());
    env.insert("COLORTERM".into(), "truecolor".into());
    env.insert("DEVDECK_ADMIN_TERMINAL".into(), "1".into());
    env.remove("ELECTRON_RUN_AS_NODE");
    env.remove("VSCODE_DEV");

    match shell.trim().to_ascii_lowercase().as_str() {
        "cmd" => {
            let prompt_init = "chcp 65001>nul & prompt $E[38;2;251;191;36m[管理员]$E[0m $E[38;2;124;164;255m$P$E[0m$G ";
            let resolved = resolve_command("cmd.exe", &[], cwd, &env)?;
            let cmd_line = format!(
                "\"{}\" /D /K \"{}\"",
                resolved.application.display(),
                prompt_init
            );
            Ok((resolved.application, cmd_line, env))
        }
        "gitbash" => {
            let bash = find_git_bash(cwd, &env)
                .ok_or_else(|| "未检测到本机 Git Bash (bash.exe)，请改选 PowerShell 或 CMD".to_string())?;
            env.insert("CHERE_INVOKING".into(), "1".into());
            env.insert("MSYSTEM".into(), "MINGW64".into());
            let cmd_line = format!("\"{}\" --login -i", bash.display());
            Ok((bash, cmd_line, env))
        }
        _ => {
            let encoded = encode_powershell_command(POWERSHELL_PROMPT_INIT);
            let args = vec![
                "-NoLogo".to_string(),
                "-NoExit".to_string(),
                "-EncodedCommand".to_string(),
                encoded,
            ];
            let resolved = resolve_command("pwsh.exe", &args, cwd, &env)
                .or_else(|_| resolve_command("powershell.exe", &args, cwd, &env))?;
            Ok((resolved.application, resolved.command_line, env))
        }
    }
}

#[cfg(windows)]
mod win_impl {
    use super::*;
    use std::ffi::{c_void, OsStr};
    use std::os::windows::ffi::OsStrExt;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex;
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{
        CloseHandle, ERROR_CANCELLED, ERROR_IO_PENDING, ERROR_PIPE_CONNECTED, HANDLE,
        INVALID_HANDLE_VALUE, WAIT_OBJECT_0,
    };
    use windows::Win32::Security::{
        GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY,
    };
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, ReadFile, WriteFile, FILE_ATTRIBUTE_NORMAL, FILE_FLAG_FIRST_PIPE_INSTANCE,
        FILE_FLAG_OVERLAPPED, FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_SHARE_NONE,
        OPEN_EXISTING, PIPE_ACCESS_INBOUND, PIPE_ACCESS_OUTBOUND,
    };
    use windows::Win32::System::Com::{
        CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
    };
    use windows::Win32::System::Console::{
        ClosePseudoConsole, CreatePseudoConsole, ResizePseudoConsole, COORD, HPCON,
    };
    use windows::Win32::System::IO::{GetOverlappedResult, OVERLAPPED};
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows::Win32::System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, CreatePipe, GetNamedPipeClientProcessId,
        GetNamedPipeServerProcessId, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
    };
    use windows::Win32::System::Threading::{
        CreateEventW, CreateProcessW, DeleteProcThreadAttributeList, GetCurrentProcess,
        GetExitCodeProcess, GetProcessId, InitializeProcThreadAttributeList, OpenProcess,
        OpenProcessToken, ResumeThread, UpdateProcThreadAttribute, WaitForMultipleObjects,
        WaitForSingleObject, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT,
        EXTENDED_STARTUPINFO_PRESENT, INFINITE, LPPROC_THREAD_ATTRIBUTE_LIST,
        PROCESS_INFORMATION, PROCESS_SYNCHRONIZE, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
        STARTF_USESTDHANDLES, STARTUPINFOEXW,
    };
    use windows::Win32::UI::Shell::{
        ShellExecuteExW, SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS,
        SHELLEXECUTEINFOW,
    };
    use windows::Win32::UI::WindowsAndMessaging::SW_HIDE;

    fn to_wide_null(s: &str) -> Vec<u16> {
        OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    pub struct OwnedHandle(pub HANDLE);
    unsafe impl Send for OwnedHandle {}
    unsafe impl Sync for OwnedHandle {}

    impl OwnedHandle {
        pub fn new(h: HANDLE) -> Self {
            Self(h)
        }
        pub fn raw(&self) -> HANDLE {
            self.0
        }
    }

    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            if !self.0.is_invalid() && !self.0 .0.is_null() {
                unsafe {
                    let _ = CloseHandle(self.0);
                }
            }
        }
    }

    /// Check whether the current process token is genuinely elevated (Windows Administrator).
    pub fn is_current_process_elevated() -> bool {
        unsafe {
            let mut token = HANDLE::default();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
                return false;
            }
            let _token_guard = OwnedHandle::new(token);

            let mut elevation = TOKEN_ELEVATION::default();
            let mut ret_len: u32 = 0;
            let ok = GetTokenInformation(
                token,
                TokenElevation,
                Some(&mut elevation as *mut TOKEN_ELEVATION as *mut c_void),
                std::mem::size_of::<TOKEN_ELEVATION>() as u32,
                &mut ret_len,
            );
            ok.is_ok() && elevation.TokenIsElevated != 0
        }
    }

    /// Spawn our own executable elevated via standard Windows UAC (`runas`, hidden window)
    /// and return `(helper_process_handle, helper_pid)`.
    pub fn spawn_elevated_pty_helper(
        exe_path: &Path,
        pipe_base: &str,
        parent_pid: u32,
        auth_token: &str,
    ) -> Result<(OwnedHandle, u32), String> {
        struct ComGuard(bool);
        impl Drop for ComGuard {
            fn drop(&mut self) {
                if self.0 {
                    unsafe { CoUninitialize() };
                }
            }
        }
        let com_ok = unsafe {
            CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE).is_ok()
        };
        let _com_guard = ComGuard(com_ok);

        let params = format!(
            "--internal-admin-pty \"{}\" {} {}",
            pipe_base, parent_pid, auth_token
        );

        let verb_w = to_wide_null("runas");
        let file_w = to_wide_null(&exe_path.to_string_lossy());
        let params_w = to_wide_null(&params);

        let mut sei = SHELLEXECUTEINFOW {
            cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
            fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI,
            lpVerb: PCWSTR(verb_w.as_ptr()),
            lpFile: PCWSTR(file_w.as_ptr()),
            lpParameters: PCWSTR(params_w.as_ptr()),
            nShow: SW_HIDE.0,
            ..Default::default()
        };

        unsafe { ShellExecuteExW(&mut sei) }.map_err(|err| {
            if err.code() == ERROR_CANCELLED.to_hresult() {
                "已取消系统管理员权限授权（UAC）".to_string()
            } else {
                format!("申请管理员权限启动终端宿主失败: {}", err)
            }
        })?;

        if sei.hProcess.is_invalid() || sei.hProcess.0.is_null() {
            return Err("无法获取管理员终端宿主进程句柄".into());
        }
        let helper_pid = unsafe { GetProcessId(sei.hProcess) };
        if helper_pid == 0 {
            unsafe {
                let _ = CloseHandle(sei.hProcess);
            }
            return Err("无法读取管理员终端宿主 PID".into());
        }

        Ok((OwnedHandle::new(sei.hProcess), helper_pid))
    }

    /// Create an overlapped, local-only, single-instance Named Pipe server endpoint.
    pub fn create_secure_pipe_server(name: &str, outbound: bool) -> Result<OwnedHandle, String> {
        let name_w = to_wide_null(name);
        let open_mode = if outbound {
            PIPE_ACCESS_OUTBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED
        } else {
            PIPE_ACCESS_INBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED
        };
        let pipe_mode = PIPE_TYPE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS;

        let handle = unsafe {
            CreateNamedPipeW(
                PCWSTR(name_w.as_ptr()),
                open_mode,
                pipe_mode,
                1,
                65536,
                65536,
                0,
                None,
            )
        };
        if handle == INVALID_HANDLE_VALUE || handle.is_invalid() {
            return Err(format!("创建本机命名管道 {} 失败", name));
        }
        Ok(OwnedHandle::new(handle))
    }

    /// Wait for the elevated helper process to connect to a pipe, aborting immediately if
    /// the helper exits early or `timeout_ms` elapses, then verify `client_pid == expected_pid`.
    pub fn wait_and_verify_pipe_client(
        pipe: &OwnedHandle,
        helper_proc: &OwnedHandle,
        expected_pid: u32,
        timeout_ms: u32,
    ) -> Result<(), String> {
        let ev = unsafe { CreateEventW(None, true, false, PCWSTR::null()) }
            .map_err(|e| format!("创建管道事件对象失败: {}", e))?;
        let ev_guard = OwnedHandle::new(ev);

        let mut ov = OVERLAPPED {
            hEvent: ev_guard.raw(),
            ..Default::default()
        };

        let connect_res = unsafe { ConnectNamedPipe(pipe.raw(), Some(&mut ov)) };
        match connect_res {
            Ok(()) => {}
            Err(e) if e.code() == ERROR_PIPE_CONNECTED.to_hresult() => {}
            Err(e) if e.code() == ERROR_IO_PENDING.to_hresult() => {
                let handles = [ev_guard.raw(), helper_proc.raw()];
                let wait = unsafe { WaitForMultipleObjects(&handles, false, timeout_ms) };
                if wait == WAIT_OBJECT_0 {
                    let mut transferred: u32 = 0;
                    unsafe { GetOverlappedResult(pipe.raw(), &ov, &mut transferred, false) }
                        .map_err(|err| format!("完成命名管道连接失败: {}", err))?;
                } else if wait.0 == WAIT_OBJECT_0.0 + 1 {
                    return Err("管理员终端宿主在建立连接前意外退出".into());
                } else {
                    return Err("等待管理员终端宿主连接超时".into());
                }
            }
            Err(e) => return Err(format!("监听管理员终端管道失败: {}", e)),
        }

        let mut actual_pid: u32 = 0;
        unsafe { GetNamedPipeClientProcessId(pipe.raw(), &mut actual_pid) }
            .map_err(|e| format!("校验命名管道客户端 PID 失败: {}", e))?;

        if actual_pid != expected_pid {
            return Err(format!(
                "命名管道客户端 PID 校验失败（期望 {}，实际 {}）",
                expected_pid, actual_pid
            ));
        }

        Ok(())
    }

    /// Open a local Named Pipe from the elevated helper and verify `server_pid == expected_parent_pid`.
    pub fn open_and_verify_pipe_client(
        name: &str,
        write_mode: bool,
        expected_parent_pid: u32,
    ) -> Result<OwnedHandle, String> {
        let name_w = to_wide_null(name);
        let access = if write_mode {
            FILE_GENERIC_WRITE.0
        } else {
            FILE_GENERIC_READ.0
        };

        let mut last_err = String::new();
        let mut handle = INVALID_HANDLE_VALUE;
        for _ in 0..40 {
            match unsafe {
                CreateFileW(
                    PCWSTR(name_w.as_ptr()),
                    access,
                    FILE_SHARE_NONE,
                    None,
                    OPEN_EXISTING,
                    FILE_ATTRIBUTE_NORMAL,
                    None,
                )
            } {
                Ok(h) => {
                    handle = h;
                    break;
                }
                Err(e) => {
                    last_err = e.to_string();
                    std::thread::sleep(std::time::Duration::from_millis(50));
                }
            }
        }

        if handle == INVALID_HANDLE_VALUE || handle.is_invalid() {
            return Err(format!("连接主进程管道失败: {}", last_err));
        }
        let guard = OwnedHandle::new(handle);

        let mut server_pid: u32 = 0;
        unsafe { GetNamedPipeServerProcessId(guard.raw(), &mut server_pid) }
            .map_err(|e| format!("校验主进程管道 PID 失败: {}", e))?;
        if server_pid != expected_parent_pid {
            return Err(format!(
                "主进程管道 PID 不匹配（期望 {}，实际 {}）",
                expected_parent_pid, server_pid
            ));
        }

        Ok(guard)
    }

    pub fn overlapped_write_all(pipe: &OwnedHandle, mut data: &[u8]) -> Result<(), String> {
        let ev = unsafe { CreateEventW(None, true, false, PCWSTR::null()) }
            .map_err(|e| format!("CreateEventW 失败: {}", e))?;
        let ev_guard = OwnedHandle::new(ev);

        while !data.is_empty() {
            let mut ov = OVERLAPPED {
                hEvent: ev_guard.raw(),
                ..Default::default()
            };
            let mut written: u32 = 0;
            let res = unsafe { WriteFile(pipe.raw(), Some(data), Some(&mut written), Some(&mut ov)) };
            match res {
                Ok(()) => {}
                Err(e) if e.code() == ERROR_IO_PENDING.to_hresult() => {
                    unsafe { GetOverlappedResult(pipe.raw(), &ov, &mut written, true) }
                        .map_err(|err| format!("管道写入失败: {}", err))?;
                }
                Err(e) => return Err(format!("管道写入失败: {}", e)),
            }
            if written == 0 {
                return Err("管道写入返回 0 字节".into());
            }
            data = &data[written as usize..];
        }
        Ok(())
    }

    pub fn overlapped_read_exact(pipe: &OwnedHandle, mut buf: &mut [u8]) -> Result<(), String> {
        let ev = unsafe { CreateEventW(None, true, false, PCWSTR::null()) }
            .map_err(|e| format!("CreateEventW 失败: {}", e))?;
        let ev_guard = OwnedHandle::new(ev);

        while !buf.is_empty() {
            let mut ov = OVERLAPPED {
                hEvent: ev_guard.raw(),
                ..Default::default()
            };
            let mut n: u32 = 0;
            let res = unsafe { ReadFile(pipe.raw(), Some(buf), Some(&mut n), Some(&mut ov)) };
            match res {
                Ok(()) => {}
                Err(e) if e.code() == ERROR_IO_PENDING.to_hresult() => {
                    unsafe { GetOverlappedResult(pipe.raw(), &ov, &mut n, true) }
                        .map_err(|err| format!("管道读取失败: {}", err))?;
                }
                Err(e) => return Err(format!("管道读取失败: {}", e)),
            }
            if n == 0 {
                return Err("管道已关闭 (EOF)".into());
            }
            buf = &mut buf[n as usize..];
        }
        Ok(())
    }

    pub fn sync_write_all(handle: HANDLE, mut data: &[u8]) -> Result<(), String> {
        while !data.is_empty() {
            let mut written: u32 = 0;
            unsafe { WriteFile(handle, Some(data), Some(&mut written), None) }
                .map_err(|e| format!("写入失败: {}", e))?;
            if written == 0 {
                return Err("写入返回 0 字节".into());
            }
            data = &data[written as usize..];
        }
        Ok(())
    }

    pub fn sync_read_exact(handle: HANDLE, mut buf: &mut [u8]) -> Result<(), String> {
        while !buf.is_empty() {
            let mut n: u32 = 0;
            unsafe { ReadFile(handle, Some(buf), Some(&mut n), None) }
                .map_err(|e| format!("读取失败: {}", e))?;
            if n == 0 {
                return Err("管道 EOF".into());
            }
            buf = &mut buf[n as usize..];
        }
        Ok(())
    }

    /// Watch `parent_pid` on a background thread; when the parent exits, invoke `on_parent_exit`.
    pub fn spawn_parent_watchdog<F>(parent_pid: u32, on_parent_exit: F)
    where
        F: FnOnce() + Send + 'static,
    {
        std::thread::spawn(move || {
            let open_res = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, parent_pid) };
            let Ok(proc_h) = open_res else {
                on_parent_exit();
                return;
            };
            let guard = OwnedHandle::new(proc_h);
            unsafe {
                let _ = WaitForSingleObject(guard.raw(), INFINITE);
            }
            on_parent_exit();
        });
    }

    /// Spawn parameters for a new Windows ConPTY session.
    pub struct ConPtySpawnOptions<'a> {
        pub cwd: &'a Path,
        pub shell: &'a str,
        pub cols: u16,
        pub rows: u16,
        pub extra_paths: &'a [String],
        pub project_env: &'a BTreeMap<String, String>,
    }

    /// A live Windows ConPTY session backed by a Job Object.
    pub struct ConPtySession {
        hpc: Mutex<Option<HPCON>>,
        stdin_write: Mutex<Option<OwnedHandle>>,
        job: Mutex<Option<OwnedHandle>>,
        closed: AtomicBool,
    }

    unsafe impl Send for ConPtySession {}
    unsafe impl Sync for ConPtySession {}

    impl ConPtySession {
        pub fn spawn<FOut, FExit>(
            opts: ConPtySpawnOptions<'_>,
            on_output: FOut,
            on_exit: FExit,
        ) -> Result<Arc<Self>, String>
        where
            FOut: Fn(&[u8]) + Send + 'static,
            FExit: FnOnce(Option<i32>) + Send + 'static,
        {
            let ConPtySpawnOptions {
                cwd,
                shell,
                cols,
                rows,
                extra_paths,
                project_env,
            } = opts;
            if !cwd.is_dir() {
                return Err(format!("项目目录不存在: {}", cwd.display()));
            }

            let (application, command_line, env) =
                build_shell_command(shell, cwd, extra_paths, project_env)?;

            let mut pty_in_read = HANDLE::default();
            let mut pty_in_write = HANDLE::default();
            let mut pty_out_read = HANDLE::default();
            let mut pty_out_write = HANDLE::default();

            unsafe {
                CreatePipe(&mut pty_in_read, &mut pty_in_write, None, 0)
                    .map_err(|e| format!("创建 ConPTY 输入管道失败: {}", e))?;
                if let Err(e) = CreatePipe(&mut pty_out_read, &mut pty_out_write, None, 0) {
                    let _ = CloseHandle(pty_in_read);
                    let _ = CloseHandle(pty_in_write);
                    return Err(format!("创建 ConPTY 输出管道失败: {}", e));
                }
            }

            let in_read_guard = OwnedHandle::new(pty_in_read);
            let in_write_guard = OwnedHandle::new(pty_in_write);
            let out_read_guard = OwnedHandle::new(pty_out_read);
            let out_write_guard = OwnedHandle::new(pty_out_write);

            let coord = COORD {
                X: cols.clamp(20, 400) as i16,
                Y: rows.clamp(5, 200) as i16,
            };

            let hpc = unsafe {
                CreatePseudoConsole(coord, in_read_guard.raw(), out_write_guard.raw(), 0)
            }
            .map_err(|e| format!("创建 Windows ConPTY 失败: {}", e))?;

            // Close child-facing ends immediately; conhost holds duplicated handles.
            drop(in_read_guard);
            drop(out_write_guard);

            // Create Job Object with KILL_ON_JOB_CLOSE so child trees never leak
            let job_h = unsafe { CreateJobObjectW(None, PCWSTR::null()) }
                .map_err(|e| format!("创建终端 Job Object 失败: {}", e))?;
            let job_guard = OwnedHandle::new(job_h);

            let mut job_info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            job_info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            unsafe {
                SetInformationJobObject(
                    job_guard.raw(),
                    JobObjectExtendedLimitInformation,
                    &job_info as *const _ as *const c_void,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
            }
            .map_err(|e| format!("配置终端 Job Object 失败: {}", e))?;

            // Prepare PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE
            let mut attr_size: usize = 0;
            unsafe {
                let _ = InitializeProcThreadAttributeList(
                    LPPROC_THREAD_ATTRIBUTE_LIST::default(),
                    1,
                    0,
                    &mut attr_size,
                );
            }
            let mut attr_buf = vec![0u8; attr_size.max(64)];
            let attr_list = LPPROC_THREAD_ATTRIBUTE_LIST(attr_buf.as_mut_ptr() as *mut c_void);

            struct AttrListGuard(LPPROC_THREAD_ATTRIBUTE_LIST);
            impl Drop for AttrListGuard {
                fn drop(&mut self) {
                    unsafe { DeleteProcThreadAttributeList(self.0) };
                }
            }

            unsafe { InitializeProcThreadAttributeList(attr_list, 1, 0, &mut attr_size) }
                .map_err(|e| format!("初始化终端属性表失败: {}", e))?;
            let _attr_guard = AttrListGuard(attr_list);

            // CRITICAL Win32 ConPTY rule: pass `hpc.0` handle VALUE directly, NOT `&hpc`!
            unsafe {
                UpdateProcThreadAttribute(
                    attr_list,
                    0,
                    PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
                    Some(hpc.0 as *const c_void),
                    std::mem::size_of::<HPCON>(),
                    None,
                    None,
                )
            }
            .map_err(|e| format!("绑定 ConPTY 启动属性失败: {}", e))?;

            let mut si_ex = STARTUPINFOEXW::default();
            si_ex.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
            // Explicitly set STARTF_USESTDHANDLES with NULL handles so Windows never leaks
            // redirected parent stdout/stderr pipes (e.g. under `cargo test` or `tauri dev`)
            // and forces the child shell to attach exclusively to our ConPTY handles.
            si_ex.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            si_ex.StartupInfo.hStdInput = HANDLE::default();
            si_ex.StartupInfo.hStdOutput = HANDLE::default();
            si_ex.StartupInfo.hStdError = HANDLE::default();
            si_ex.lpAttributeList = attr_list;

            let app_w = to_wide_null(&application.to_string_lossy());
            let mut cmd_w = to_wide_null(&command_line);
            let cwd_w = to_wide_null(&cwd.to_string_lossy());
            let env_block = env.to_utf16_env_block();

            let mut pi = PROCESS_INFORMATION::default();
            let create_res = unsafe {
                CreateProcessW(
                    PCWSTR(app_w.as_ptr()),
                    PWSTR(cmd_w.as_mut_ptr()),
                    None,
                    None,
                    false,
                    EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED,
                    Some(env_block.as_ptr() as *const c_void),
                    PCWSTR(cwd_w.as_ptr()),
                    &si_ex.StartupInfo,
                    &mut pi,
                )
            };

            if let Err(e) = create_res {
                unsafe { ClosePseudoConsole(hpc) };
                return Err(format!("启动终端进程 {} 失败: {}", application.display(), e));
            }

            let proc_guard = OwnedHandle::new(pi.hProcess);
            let thread_guard = OwnedHandle::new(pi.hThread);

            if let Err(e) = unsafe { AssignProcessToJobObject(job_guard.raw(), proc_guard.raw()) } {
                unsafe {
                    let _ = TerminateJobObject(job_guard.raw(), 1);
                    ClosePseudoConsole(hpc);
                }
                return Err(format!("将终端进程加入 Job Object 失败: {}", e));
            }

            unsafe {
                let _ = ResumeThread(thread_guard.raw());
            }
            drop(thread_guard);

            let session = Arc::new(Self {
                hpc: Mutex::new(Some(hpc)),
                stdin_write: Mutex::new(Some(in_write_guard)),
                job: Mutex::new(Some(job_guard)),
                closed: AtomicBool::new(false),
            });

            // Watch the root shell process: on Windows ConPTY, `conhost.exe` keeps the output pipe
            // open even after the shell exits until `ClosePseudoConsole` is called. Closing `hpc`
            // shortly after root shell exit lets the reader drain final bytes and report exit cleanly.
            let exit_code_slot = Arc::new(Mutex::new(None::<i32>));
            let exit_code_for_waiter = Arc::clone(&exit_code_slot);
            let session_for_waiter = Arc::clone(&session);
            std::thread::spawn(move || {
                unsafe {
                    let _ = WaitForSingleObject(proc_guard.raw(), INFINITE);
                }
                let mut exit_code: u32 = 0;
                if unsafe { GetExitCodeProcess(proc_guard.raw(), &mut exit_code) }.is_ok() {
                    *exit_code_for_waiter.lock().unwrap() = Some(exit_code as i32);
                }
                std::thread::sleep(std::time::Duration::from_millis(40));
                session_for_waiter.terminate();
            });

            // Dedicated reader thread drains ConPTY output and fires `on_exit` at pipe EOF
            let session_for_reader = Arc::clone(&session);
            std::thread::spawn(move || {
                let mut buf = [0u8; 4096];
                loop {
                    let mut n: u32 = 0;
                    let ok = unsafe {
                        ReadFile(out_read_guard.raw(), Some(&mut buf), Some(&mut n), None)
                    };
                    if ok.is_err() || n == 0 {
                        break;
                    }
                    on_output(&buf[..n as usize]);
                }

                let code = *exit_code_slot.lock().unwrap();
                session_for_reader.terminate();
                on_exit(code);
            });

            Ok(session)
        }

        pub fn write(&self, data: &[u8]) -> Result<(), String> {
            if self.closed.load(Ordering::Acquire) || data.is_empty() {
                return Ok(());
            }
            let guard = self.stdin_write.lock().unwrap();
            let Some(ref handle) = *guard else {
                return Err("终端会话已关闭".into());
            };
            sync_write_all(handle.raw(), data)
        }

        pub fn resize(&self, cols: u16, rows: u16) -> Result<(), String> {
            if self.closed.load(Ordering::Acquire) {
                return Ok(());
            }
            let guard = self.hpc.lock().unwrap();
            let Some(hpc) = *guard else {
                return Ok(());
            };
            let coord = COORD {
                X: cols.clamp(20, 400) as i16,
                Y: rows.clamp(5, 200) as i16,
            };
            unsafe { ResizePseudoConsole(hpc, coord) }
                .map_err(|e| format!("调整终端尺寸失败: {}", e))
        }

        pub fn terminate(&self) {
            if self.closed.swap(true, Ordering::AcqRel) {
                return;
            }
            if let Some(job) = self.job.lock().unwrap().take() {
                unsafe {
                    let _ = TerminateJobObject(job.raw(), 0);
                }
                drop(job);
            }
            let _ = self.stdin_write.lock().unwrap().take();
            if let Some(hpc) = self.hpc.lock().unwrap().take() {
                unsafe {
                    ClosePseudoConsole(hpc);
                }
            }
        }
    }

    impl Drop for ConPtySession {
        fn drop(&mut self) {
            self.terminate();
        }
    }
}

#[cfg(windows)]
pub use win_impl::{
    create_secure_pipe_server, is_current_process_elevated, open_and_verify_pipe_client,
    overlapped_read_exact, overlapped_write_all, spawn_elevated_pty_helper, spawn_parent_watchdog,
    sync_read_exact, sync_write_all, wait_and_verify_pipe_client, ConPtySession,
    ConPtySpawnOptions, OwnedHandle,
};
