#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Iron Law #4: MUST intercept internal CLI helpers on line 1
    // BEFORE initializing tauri-plugin-single-instance or Tauri Builder!
    if let Some(exit_code) = devdeck_lib::process::job_win::run_internal_ctrl_c_if_requested() {
        std::process::exit(exit_code);
    }
    if let Some(exit_code) = devdeck_lib::terminal::run_internal_admin_pty_if_requested() {
        std::process::exit(exit_code);
    }

    devdeck_lib::run();
}
