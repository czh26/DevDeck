import { api, type ProjectRuntimeState } from "./api/tauri";
import { store } from "./store";
import { byId, showToast } from "./utils/dom";
import { GitView } from "./views/gitView";
import { LogView } from "./views/logView";
import { PortTableView } from "./views/portTable";
import { ModalManager } from "./views/projectModal";
import { SidebarView } from "./views/sidebar";
import { TerminalView } from "./views/terminalView";

function nextAnimationFrame(): Promise<void> {
  return new Promise((resolve) => {
    window.requestAnimationFrame(() => resolve());
  });
}

async function bootstrap(): Promise<void> {
  const navTabs = byId("nav-tabs");
  const panelWorkspace = byId("panel-workspace");
  const panelPorts = byId("panel-ports");
  const summaryTextEl = byId("running-summary-text");
  const trayInfoEl = byId("statusbar-tray-info");
  const btnWinMinimize = byId<HTMLButtonElement>("btn-win-minimize");
  const btnWinMaximize = byId<HTMLButtonElement>("btn-win-maximize");
  const btnWinClose = byId<HTMLButtonElement>("btn-win-close");

  let maximizeSyncQueued = false;
  const syncMaximizeState = async (): Promise<void> => {
    try {
      const maximized = await api.isWindowMaximized();
      btnWinMaximize.dataset.maximized = String(maximized);
      const label = maximized ? "向下还原" : "最大化";
      btnWinMaximize.title = label;
      btnWinMaximize.setAttribute("aria-label", label);
      document.documentElement.classList.toggle("is-maximized", maximized);
    } catch (_) {
      // ignore transient window query errors
    }
  };

  const scheduleSyncMaximizeState = () => {
    if (maximizeSyncQueued) return;
    maximizeSyncQueued = true;
    window.requestAnimationFrame(() => {
      maximizeSyncQueued = false;
      void syncMaximizeState();
    });
  };

  const modals = new ModalManager();
  new SidebarView({
    onEditGroup: (grp) => modals.openGroupModal(grp),
  });
  const logView = new LogView({
    onEditProject: (proj) => modals.openProjectModal(proj),
  });
  const gitView = new GitView();
  const terminalView = new TerminalView({
    onBranchDetected: () => gitView.refreshHeaderSummary(),
  });
  const portTable = new PortTableView();

  // Top bar buttons
  byId("btn-add-project").addEventListener("click", () => modals.openProjectModal());
  byId("btn-empty-add-project").addEventListener("click", () => modals.openProjectModal());
  byId("btn-add-group").addEventListener("click", () => modals.openGroupModal());
  byId("btn-open-settings").addEventListener("click", () => modals.openSettingsModal());

  // Integrated custom window controls
  btnWinMinimize.addEventListener("click", () => {
    void api.minimizeWindow().catch((err) => {
      console.error("[DevDeck] minimizeWindow failed:", err);
    });
  });
  btnWinMaximize.addEventListener("click", () => {
    void api
      .toggleMaximizeWindow()
      .then(() => syncMaximizeState())
      .catch((err) => {
        console.error("[DevDeck] toggleMaximizeWindow failed:", err);
      });
  });
  btnWinClose.addEventListener("click", () => {
    void api.closeWindow().catch((err) => {
      console.error("[DevDeck] closeWindow failed:", err);
    });
  });

  // Tab navigation via event delegation
  navTabs.addEventListener("click", (ev) => {
    const btn = (ev.target as HTMLElement | null)?.closest<HTMLButtonElement>("[data-tab]");
    if (!btn) return;
    const tab = btn.dataset.tab === "ports" ? "ports" : "workspace";
    store.setActiveTab(tab);
  });

  const renderTab = () => {
    const active = store.uiState.activeTab;
    panelWorkspace.classList.toggle("is-hidden", active !== "workspace");
    panelPorts.classList.toggle("is-hidden", active !== "ports");
    navTabs.querySelectorAll<HTMLButtonElement>(".nav-tab").forEach((btn) => {
      const isMatch = btn.dataset.tab === active;
      btn.classList.toggle("is-active", isMatch);
      btn.setAttribute("aria-selected", String(isMatch));
    });
  };

  const renderTopSummary = () => {
    const { running, total } = store.countActive();
    summaryTextEl.textContent = `运行中 ${running} / ${total}`;

    const s = store.config.settings;
    if (s.minimizeToTray && s.releaseWebviewOnTray) {
      trayInfoEl.textContent = "托盘极轻驻留：关闭窗口释放 WebView2 (<10MB) · 左键单击托盘秒级唤醒";
      btnWinClose.title = "关闭到托盘（释放 WebView2）";
    } else if (s.minimizeToTray) {
      trayInfoEl.textContent = "托盘驻留：关闭窗口隐藏至托盘（WebView2 保持热驻留）";
      btnWinClose.title = "隐藏到托盘";
    } else {
      trayInfoEl.textContent = "直接退出模式：关闭窗口时将优雅关停全部受管服务";
      btnWinClose.title = "关闭并退出 DevDeck";
    }
  };

  store.onTab(renderTab);
  store.onConfig(renderTopSummary);
  store.onStateChange(renderTopSummary);

  // Global keyboard shortcuts
  window.addEventListener("keydown", (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "f") {
      if (store.uiState.activeTab === "workspace" && store.uiState.consoleSubTab !== "terminal") {
        ev.preventDefault();
        if (store.uiState.consoleSubTab === "git") {
          gitView.focusSearch();
        } else {
          logView.focusSearch();
        }
      }
    } else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "l") {
      if (store.uiState.activeTab === "workspace" && store.uiState.consoleSubTab === "logs") {
        ev.preventDefault();
        void logView.clearActiveLogs();
      }
    } else if (ev.key === "Escape") {
      logView.closeQrPopover();
      gitView.closeCommitDrawer();
    }
  });

  // Parallelize event subscriptions + initial workspace snapshot in a single IPC wave
  let hydrated = false;
  const bufferedStates: ProjectRuntimeState[] = [];

  const [, , , , , , snapshot] = await Promise.all([
    api.onProjectStateChanged((state) => {
      if (!hydrated) {
        bufferedStates.push(state);
        return;
      }
      store.updateProjectState(state);
    }),
    api.onWorkspaceConfigChanged(async () => {
      try {
        const snap = await api.getWorkspaceSnapshot();
        store.hydrate(snap);
      } catch (_) {
        // ignore transient reload errors
      }
    }),
    api.onToast((notice) => {
      showToast(notice);
    }),
    api.onMainWindowWoken(async () => {
      try {
        const snap = await api.getWorkspaceSnapshot();
        store.hydrate(snap);
        await logView.ensureSubscribedOnWake();
        gitView.refreshOnWakeOrFocus();
        terminalView.refreshOnWakeOrFocus();
        void syncMaximizeState();
        if (store.uiState.activeTab === "ports") {
          void portTable.refresh();
        }
      } catch (_) {
        // ignore transient wake reload errors
      }
    }),
    api.onWindowResized(scheduleSyncMaximizeState),
    api.onWindowFocusChanged((focused) => {
      document.documentElement.classList.toggle("is-window-unfocused", !focused);
      if (focused) {
        gitView.refreshOnWakeOrFocus();
        terminalView.refreshOnWakeOrFocus();
      }
    }),
    api.getWorkspaceSnapshot(),
  ]);

  // Hydrate initial workspace snapshot (triggers sidebar, header, tab, and top summary once)
  store.hydrate(snapshot);
  hydrated = true;
  for (const st of bufferedStates) {
    store.updateProjectState(st);
  }
  bufferedStates.length = 0;

  // Ensure visible panel content is mounted before revealing the native window
  if (store.uiState.activeTab === "ports") {
    await portTable.refresh();
  } else {
    await logView.waitForInitialPaintReady(90);
  }

  // Wait 2 rAF ticks so WebView2's GPU compositor commits the rendered swapchain frame
  // before Windows DWM begins its window-open animation (zero blank flash / frame drop)
  await nextAnimationFrame();
  await nextAnimationFrame();
  await api.revealMainWindow();
  void syncMaximizeState();

  portTable.syncInitialState();

  // Lightweight 1s uptime clock for currently visible project header
  window.setInterval(() => {
    if (store.uiState.activeTab === "workspace") {
      logView.tickUptime();
    }
  }, 1000);
}

void bootstrap().catch((err) => {
  console.error("[DevDeck] bootstrap failed:", err);
  void api.revealMainWindow().catch(() => {});
  showToast({ kind: "error", title: "初始化工作台失败", message: String(err) });
});
