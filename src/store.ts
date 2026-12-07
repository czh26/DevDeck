import {
  api,
  type ConsoleSubTab,
  type GitViewMode,
  type ProjectConfig,
  type ProjectGroup,
  type ProjectRuntimeState,
  type UiState,
  type WorkspaceConfig,
  type WorkspaceSnapshot,
} from "./api/tauri";

type Listener = () => void;
type StateChangeListener = (state: ProjectRuntimeState) => void;

class AppStore {
  config: WorkspaceConfig = {
    version: 1,
    settings: {
      defaultEditor: "code",
      openEditorAsAdmin: true,
      minimizeToTray: true,
      releaseWebviewOnTray: true,
      maxLogLines: 3000,
      maxLogBytesPerProject: 1048576,
      injectFullstackEnv: true,
      autoStartOnBoot: false,
    },
    groups: [],
    projects: [],
  };

  uiState: UiState = {
    window: null,
    collapsedGroupIds: [],
    activeProjectId: null,
    activeTab: "workspace",
    onlyDevPorts: true,
    consoleSubTab: "logs",
    gitViewMode: "tree",
    gitAllBranches: true,
    terminalShell: "powershell",
  };

  states = new Map<string, ProjectRuntimeState>();
  sidebarQuery = "";

  private configListeners = new Set<Listener>();
  private selectionListeners = new Set<Listener>();
  private tabListeners = new Set<Listener>();
  private subTabListeners = new Set<Listener>();
  private stateListeners = new Set<StateChangeListener>();
  private uiSaveTimer: number | null = null;

  hydrate(snapshot: WorkspaceSnapshot): void {
    this.config = snapshot.config;
    this.uiState = {
      ...this.uiState,
      ...snapshot.uiState,
      activeTab: snapshot.uiState.activeTab === "ports" ? "ports" : "workspace",
      consoleSubTab:
        snapshot.uiState.consoleSubTab === "git"
          ? "git"
          : snapshot.uiState.consoleSubTab === "terminal"
          ? "terminal"
          : "logs",
      gitViewMode: snapshot.uiState.gitViewMode === "flat" ? "flat" : "tree",
      gitAllBranches: snapshot.uiState.gitAllBranches !== false,
      terminalShell: snapshot.uiState.terminalShell || "powershell",
    };

    this.states.clear();
    for (const [id, st] of Object.entries(snapshot.states)) {
      this.states.set(id, st);
    }

    // Ensure every configured project has a runtime state object
    for (const p of this.config.projects) {
      if (!this.states.has(p.id)) {
        this.states.set(p.id, defaultStoppedState(p.id));
      }
    }

    // Ensure activeProjectId points to an existing project if available
    if (
      this.uiState.activeProjectId &&
      !this.config.projects.some((p) => p.id === this.uiState.activeProjectId)
    ) {
      this.uiState.activeProjectId = this.config.projects[0]?.id ?? null;
    } else if (!this.uiState.activeProjectId && this.config.projects.length > 0) {
      this.uiState.activeProjectId = this.config.projects[0].id;
    }

    this.notifyConfig();
    this.notifyTab();
    this.notifySubTab();
    this.notifySelection();
  }

  getProject(id: string | null | undefined): ProjectConfig | undefined {
    if (!id) return undefined;
    return this.config.projects.find((p) => p.id === id);
  }

  getGroup(id: string): ProjectGroup | undefined {
    return this.config.groups.find((g) => g.id === id);
  }

  getState(id: string): ProjectRuntimeState {
    return this.states.get(id) ?? defaultStoppedState(id);
  }

  getActiveProject(): ProjectConfig | undefined {
    return this.getProject(this.uiState.activeProjectId);
  }

  updateProjectState(next: ProjectRuntimeState): void {
    this.states.set(next.id, next);
    for (const fn of this.stateListeners) {
      fn(next);
    }
  }

  setActiveProject(id: string | null): void {
    if (this.uiState.activeProjectId === id) return;
    this.uiState.activeProjectId = id;
    this.scheduleUiStateSave();
    this.notifySelection();
  }

  setActiveTab(tab: "workspace" | "ports"): void {
    if (this.uiState.activeTab === tab) return;
    this.uiState.activeTab = tab;
    this.scheduleUiStateSave();
    this.notifyTab();
  }

  setConsoleSubTab(subTab: ConsoleSubTab): void {
    if (this.uiState.consoleSubTab === subTab) return;
    this.uiState.consoleSubTab = subTab;
    this.scheduleUiStateSave();
    this.notifySubTab();
  }

  setGitViewMode(mode: GitViewMode): void {
    if (this.uiState.gitViewMode === mode) return;
    this.uiState.gitViewMode = mode;
    this.scheduleUiStateSave();
  }

  setGitAllBranches(allBranches: boolean): void {
    if (this.uiState.gitAllBranches === allBranches) return;
    this.uiState.gitAllBranches = allBranches;
    this.scheduleUiStateSave();
  }

  setTerminalShell(shell: string): void {
    if (this.uiState.terminalShell === shell) return;
    this.uiState.terminalShell = shell;
    this.scheduleUiStateSave();
  }

  setOnlyDevPorts(onlyDev: boolean): void {
    this.uiState.onlyDevPorts = onlyDev;
    this.scheduleUiStateSave();
  }

  toggleGroupCollapsed(groupId: string): boolean {
    const idx = this.uiState.collapsedGroupIds.indexOf(groupId);
    let collapsed: boolean;
    if (idx >= 0) {
      this.uiState.collapsedGroupIds.splice(idx, 1);
      collapsed = false;
    } else {
      this.uiState.collapsedGroupIds.push(groupId);
      collapsed = true;
    }
    this.scheduleUiStateSave();
    return collapsed;
  }

  isGroupCollapsed(groupId: string): boolean {
    return this.uiState.collapsedGroupIds.includes(groupId);
  }

  setSidebarQuery(query: string): void {
    this.sidebarQuery = query.trim().toLowerCase();
    this.notifyConfig();
  }

  countActive(): { running: number; total: number } {
    let running = 0;
    for (const p of this.config.projects) {
      const st = this.states.get(p.id);
      if (st && (st.status === "running" || st.status === "starting")) {
        running += 1;
      }
    }
    return { running, total: this.config.projects.length };
  }

  async saveConfig(nextConfig: WorkspaceConfig): Promise<void> {
    await api.saveWorkspaceConfig(nextConfig);
    this.config = nextConfig;
    for (const p of nextConfig.projects) {
      if (!this.states.has(p.id)) {
        this.states.set(p.id, defaultStoppedState(p.id));
      }
    }
    if (
      this.uiState.activeProjectId &&
      !nextConfig.projects.some((p) => p.id === this.uiState.activeProjectId)
    ) {
      this.uiState.activeProjectId = nextConfig.projects[0]?.id ?? null;
      this.scheduleUiStateSave();
      this.notifySelection();
    } else if (!this.uiState.activeProjectId && nextConfig.projects.length > 0) {
      this.uiState.activeProjectId = nextConfig.projects[0].id;
      this.scheduleUiStateSave();
      this.notifySelection();
    }
    this.notifyConfig();
  }

  scheduleUiStateSave(): void {
    if (this.uiSaveTimer !== null) {
      window.clearTimeout(this.uiSaveTimer);
    }
    this.uiSaveTimer = window.setTimeout(() => {
      this.uiSaveTimer = null;
      api.saveUiState(this.uiState).catch(() => {});
    }, 260);
  }

  onConfig(fn: Listener): () => void {
    this.configListeners.add(fn);
    return () => this.configListeners.delete(fn);
  }

  onSelection(fn: Listener): () => void {
    this.selectionListeners.add(fn);
    return () => this.selectionListeners.delete(fn);
  }

  onTab(fn: Listener): () => void {
    this.tabListeners.add(fn);
    return () => this.tabListeners.delete(fn);
  }

  onSubTab(fn: Listener): () => void {
    this.subTabListeners.add(fn);
    return () => this.subTabListeners.delete(fn);
  }

  onStateChange(fn: StateChangeListener): () => void {
    this.stateListeners.add(fn);
    return () => this.stateListeners.delete(fn);
  }

  private notifyConfig(): void {
    for (const fn of this.configListeners) fn();
  }

  private notifySelection(): void {
    for (const fn of this.selectionListeners) fn();
  }

  private notifyTab(): void {
    for (const fn of this.tabListeners) fn();
  }

  private notifySubTab(): void {
    for (const fn of this.subTabListeners) fn();
  }
}

export function defaultStoppedState(id: string): ProjectRuntimeState {
  return {
    id,
    status: "stopped",
    pid: null,
    startedAtMs: null,
    lastExitCode: null,
    actualPorts: [],
    primaryPort: null,
    accessUrl: null,
    lanReachable: false,
    portShifted: false,
    pendingConflict: null,
    logLineCount: 0,
    buildProgress: null,
  };
}

export const store = new AppStore();
