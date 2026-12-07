use crate::config::WorkspaceConfig;
use crate::AppState;
use std::sync::atomic::Ordering;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};

pub const TRAY_ID: &str = "devdeck-main-tray";

const MENU_OPEN: &str = "tray_open";
const MENU_STOP_ALL: &str = "tray_stop_all";
const MENU_QUIT: &str = "tray_quit";
const PREFIX_START_GROUP: &str = "tray_start_group::";
const PREFIX_STOP_GROUP: &str = "tray_stop_group::";

pub fn setup_system_tray(app: &AppHandle, config: &WorkspaceConfig) -> tauri::Result<()> {
    let menu = build_tray_menu(app, config)?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip("DevDeck · 本地全栈开发工作台")
        .on_menu_event(|app, event| {
            let id = event.id().as_ref().to_string();
            let app_clone = app.clone();
            tauri::async_runtime::spawn(async move {
                handle_tray_menu_action(&app_clone, &id).await;
            });
        })
        .on_tray_icon_event(|tray, event| {
            // Iron Law #1: Strictly filter Left-button UP release (right-click opens context menu)
            // and dispatch WebView2 creation asynchronously to avoid Win32 STA COM deadlocks.
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app_clone = tray.app_handle().clone();
                tauri::async_runtime::spawn(async move {
                    crate::show_or_rebuild_main_window(&app_clone).await;
                });
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder.build(app)?;
    app.state::<AppState>().pm.sync_tray_tooltip(app);
    Ok(())
}

pub fn build_tray_menu(app: &AppHandle, config: &WorkspaceConfig) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::new(app)?;

    let open_item = MenuItem::with_id(app, MENU_OPEN, "打开 DevDeck 主窗口", true, None::<&str>)?;
    menu.append(&open_item)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;

    if !config.groups.is_empty() {
        for grp in &config.groups {
            let start_id = format!("{}{}", PREFIX_START_GROUP, grp.id);
            let stop_id = format!("{}{}", PREFIX_STOP_GROUP, grp.id);
            let sub = Submenu::with_items(
                app,
                format!("分组: {}", grp.name),
                true,
                &[
                    &MenuItem::with_id(app, start_id, "▶ 一键全启分组", true, None::<&str>)?,
                    &MenuItem::with_id(app, stop_id, "■ 一键全停分组", true, None::<&str>)?,
                ],
            )?;
            menu.append(&sub)?;
        }
        menu.append(&PredefinedMenuItem::separator(app)?)?;
    }

    let stop_all_item = MenuItem::with_id(
        app,
        MENU_STOP_ALL,
        "■ 优雅停止全部运行中服务",
        true,
        None::<&str>,
    )?;
    menu.append(&stop_all_item)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;

    let quit_item = MenuItem::with_id(app, MENU_QUIT, "退出 DevDeck", true, None::<&str>)?;
    menu.append(&quit_item)?;

    Ok(menu)
}

pub fn refresh_tray_menu(app: &AppHandle, config: &WorkspaceConfig) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        if let Ok(menu) = build_tray_menu(app, config) {
            let _ = tray.set_menu(Some(menu));
        }
    }
    app.state::<AppState>().pm.sync_tray_tooltip(app);
}

async fn handle_tray_menu_action(app: &AppHandle, id: &str) {
    let state = app.state::<AppState>();

    if id == MENU_OPEN {
        crate::show_or_rebuild_main_window(app).await;
        return;
    }

    if id == MENU_STOP_ALL {
        state.pm.stop_all_projects_gracefully().await;
        return;
    }

    if id == MENU_QUIT {
        request_graceful_app_quit(app).await;
        return;
    }

    if let Some(group_id) = id.strip_prefix(PREFIX_START_GROUP) {
        let _ = state.pm.start_group(group_id).await;
        return;
    }

    if let Some(group_id) = id.strip_prefix(PREFIX_STOP_GROUP) {
        let _ = state.pm.stop_group(group_id).await;
    }
}

/// Iron Law #3: Zero-WebView native Win32 confirmation dialog when services are running,
/// followed by parallel 3-tier graceful shutdown of ALL managed projects (including docker compose).
pub async fn request_graceful_app_quit(app: &AppHandle) {
    let state = app.state::<AppState>();
    if state
        .quit_in_progress
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return;
    }

    let (running, _) = state.pm.count_active_projects();
    if running > 0 {
        let app_for_dialog = app.clone();
        let confirmed = tokio::task::spawn_blocking(move || {
            use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
            app_for_dialog
                .dialog()
                .message(format!(
                    "当前仍有 {} 个受管服务正在运行（含容器与后台服务）。\n\n退出 DevDeck 将对所有受管项目执行完整优雅停机并回收整棵进程树，确定退出吗？",
                    running
                ))
                .title("退出 DevDeck")
                .kind(MessageDialogKind::Warning)
                .buttons(MessageDialogButtons::OkCancelCustom(
                    "优雅关停并退出".into(),
                    "取消".into(),
                ))
                .blocking_show()
        })
        .await
        .unwrap_or(false);

        if !confirmed {
            state.quit_in_progress.store(false, Ordering::Release);
            return;
        }
    }

    // Persist logical window geometry if main window is currently open
    if let Some(win) = app.get_webview_window("main") {
        if let Some(geo) = crate::capture_logical_geometry(&win) {
            state.pm.update_window_geometry(geo).await;
        }
    }

    // Parallel graceful shutdown of every running project (including docker compose stopCommand)
    state.pm.stop_all_projects_gracefully().await;
    // Shut down all elevated interactive terminals & release the elevated PTY helper host
    state.terminals.shutdown_all();

    state.is_quitting.store(true, Ordering::Release);
    app.exit(0);
}
