import {
  api,
  type NodeVersionsInfo,
  type ProjectConfig,
  type ProjectNodeResolution,
  type ProjectRuntimeState,
} from "../api/tauri";
import { store } from "../store";
import { byId, createEl, showToast } from "../utils/dom";

const SVG_NS = "http://www.w3.org/2000/svg";

function createHexGlyphSvg(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "12.5");
  svg.setAttribute("height", "12.5");
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");

  const hex = document.createElementNS(SVG_NS, "path");
  hex.setAttribute("d", "M8 1.6L13.5 4.8v6.4L8 14.4L2.5 11.2V4.8L8 1.6Z");
  hex.setAttribute("stroke", "currentColor");
  hex.setAttribute("stroke-width", "1.4");
  hex.setAttribute("stroke-linejoin", "round");
  svg.appendChild(hex);

  const dot = document.createElementNS(SVG_NS, "circle");
  dot.setAttribute("cx", "8");
  dot.setAttribute("cy", "8");
  dot.setAttribute("r", "1.6");
  dot.setAttribute("fill", "currentColor");
  svg.appendChild(dot);

  return svg;
}

function createCaretSvg(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 12 12");
  svg.setAttribute("width", "10");
  svg.setAttribute("height", "10");
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");

  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "M3 4.5L6 7.5L9 4.5");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.4");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  svg.appendChild(path);

  return svg;
}

function cloneProjectConfig(cfg: typeof store.config): typeof store.config {
  return JSON.parse(JSON.stringify(cfg));
}

function extractNodeMajorLabel(versionLabel: string): string | null {
  const m = versionLabel.trim().match(/^v?(\d+)\.\d+/i);
  return m ? `v${m[1]}` : null;
}

export interface NodeVersionPillCallbacks {
  onEditProject: (project: ProjectConfig) => void;
  onRestartProject: (projectId: string) => Promise<void>;
  onStartProject: (projectId: string) => Promise<void>;
}

export class NodeVersionPillView {
  private anchorEl = byId("detail-node-anchor");
  private pillEl = byId<HTMLButtonElement>("detail-node-pill");
  private menuEl = byId("detail-node-menu");
  private callbacks: NodeVersionPillCallbacks;

  private currentResolution: ProjectNodeResolution | null = null;
  private cachedVersions: NodeVersionsInfo | null = null;
  private lastContextKey = "";
  private reqSeq = 0;
  private menuOpen = false;
  private installingMap = new Map<string, string>();
  private corepackRunning = new Set<string>();
  private saving = false;

  constructor(callbacks: NodeVersionPillCallbacks) {
    this.callbacks = callbacks;

    this.pillEl.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (this.menuOpen) {
        this.closeMenu();
      } else {
        void this.openMenu();
      }
    });

    document.addEventListener("mousedown", (ev) => {
      if (!this.menuOpen) return;
      const target = ev.target as Node | null;
      if (target && !this.anchorEl.contains(target)) {
        this.closeMenu();
      }
    });

    store.onSelection(() => {
      this.closeMenu();
      this.lastContextKey = "";
      void this.refresh(false);
    });

    store.onConfig(() => {
      const proj = store.getActiveProject();
      const nextKey = getNodeContextKey(proj);
      if (nextKey !== this.lastContextKey) {
        this.lastContextKey = nextKey;
        void this.refresh(false);
      } else {
        this.renderPill();
      }
    });

    store.onStateChange((st) => {
      if (st.id === store.uiState.activeProjectId) {
        this.renderPill();
      }
    });
  }

  isMenuOpen(): boolean {
    return this.menuOpen;
  }

  closeMenu(): void {
    if (!this.menuOpen) return;
    this.menuOpen = false;
    this.menuEl.classList.add("is-hidden");
    this.pillEl.setAttribute("aria-expanded", "false");
  }

  async refresh(refreshVersions: boolean): Promise<void> {
    const project = store.getActiveProject();
    if (!project) {
      this.currentResolution = null;
      this.anchorEl.classList.add("is-hidden");
      this.closeMenu();
      return;
    }

    this.lastContextKey = getNodeContextKey(project);
    const seq = ++this.reqSeq;

    try {
      const [res, versions] = await Promise.all([
        api.nodeResolveForProject(project.id),
        refreshVersions || !this.cachedVersions
          ? api.nodeListVersions()
          : Promise.resolve(this.cachedVersions),
      ]);
      if (seq !== this.reqSeq) return;
      this.currentResolution = res;
      this.cachedVersions = versions;
      this.renderPill();
      if (this.menuOpen) {
        this.renderMenu();
      }
    } catch {
      if (seq !== this.reqSeq) return;
      this.currentResolution = null;
      this.anchorEl.classList.add("is-hidden");
    }
  }

  private renderPill(): void {
    const project = store.getActiveProject();
    const res = this.currentResolution;
    if (!project || !res || (!res.isNodeProject && !project.nodeVersion)) {
      this.anchorEl.classList.add("is-hidden");
      this.closeMenu();
      return;
    }

    this.anchorEl.classList.remove("is-hidden");

    const state: ProjectRuntimeState = store.getState(project.id);
    const isActive = state.status === "running" || state.status === "starting";
    const installingVer = this.installingMap.get(project.id);

    const frag = document.createDocumentFragment();
    const glyphWrap = createEl("span", { className: "node-pill-glyph" });
    glyphWrap.appendChild(createHexGlyphSvg());
    frag.appendChild(glyphWrap);

    let pillClass = "node-pill";
    let label = "";
    let sourceLabel = "";
    let showWarnDot = false;
    let tooltip = "切换当前项目的 Node.js 版本";

    if (installingVer) {
      pillClass += " is-installing";
      label = `安装 ${installingVer}…`;
      tooltip = `正在后台执行 nvm install ${installingVer}`;
    } else if (!res.installed) {
      pillClass += " is-warn";
      label = `${res.spec ?? "?"} 未安装`;
      tooltip = res.error ?? `Node ${res.spec ?? ""} 未安装，点击安装或切换版本`;
    } else {
      const runningVer = state.nodeVersion;
      const targetVer = res.resolved ?? res.globalVersion;
      const hasMismatch =
        isActive &&
        Boolean(targetVer) &&
        runningVer !== targetVer &&
        (Boolean(runningVer) || res.mode !== "system");

      if (hasMismatch) {
        pillClass += " is-pending-restart";
        label = `${runningVer ?? "系统"} → ${targetVer} · 重启生效`;
        tooltip = `运行中版本：${runningVer ?? "系统"}；目标版本：${targetVer}。重启服务后生效`;
      } else if (res.mode === "system" || (res.mode === "auto" && !res.spec)) {
        pillClass += " is-system";
        label = res.globalVersion ?? "系统 Node";
        tooltip = res.globalVersion
          ? `跟随系统全局 Node (v${res.globalVersion})，点击切换`
          : "跟随系统全局 Node，点击切换";
      } else {
        label = res.resolved ?? res.spec ?? "Node";
        if (res.mode === "auto" && res.source) {
          sourceLabel = `· ${res.source}`;
        }
        tooltip =
          res.mode === "auto" && res.source
            ? `Node v${label}（自动识别自 ${res.source}${res.sourceFile ? `: ${res.sourceFile}` : ""}），点击切换`
            : `项目固定使用 Node v${label}（按项目隔离），点击切换`;
        if (res.missingManager) {
          showWarnDot = true;
          tooltip += `\n⚠ 当前 Node 版本中缺失或可能误用全局 ${res.missingManager}`;
        }
      }
    }

    this.pillEl.className = pillClass;
    this.pillEl.title = tooltip;
    const majorLabel = extractNodeMajorLabel(label);
    if (majorLabel) {
      frag.appendChild(createEl("span", { className: "node-pill-label node-pill-full", text: label }));
      frag.appendChild(createEl("span", { className: "node-pill-label node-pill-major", text: majorLabel }));
    } else {
      frag.appendChild(createEl("span", { className: "node-pill-label", text: label }));
    }
    if (sourceLabel) {
      frag.appendChild(createEl("span", { className: "node-pill-source", text: sourceLabel }));
    }
    if (showWarnDot) {
      frag.appendChild(createEl("span", { className: "node-pill-warn-dot", text: "!" }));
    }
    const caretWrap = createEl("span", { className: "node-pill-caret" });
    caretWrap.appendChild(createCaretSvg());
    frag.appendChild(caretWrap);

    this.pillEl.replaceChildren(frag);
  }

  private async openMenu(): Promise<void> {
    const project = store.getActiveProject();
    if (!project) return;
    this.menuOpen = true;
    this.pillEl.setAttribute("aria-expanded", "true");
    this.menuEl.classList.remove("is-hidden");
    this.renderMenu();
    await this.refresh(true);
  }

  private renderMenu(): void {
    const project = store.getActiveProject();
    const res = this.currentResolution;
    const info = this.cachedVersions;
    if (!project || !res) {
      this.menuEl.replaceChildren();
      return;
    }

    const frag = document.createDocumentFragment();
    const installingVer = this.installingMap.get(project.id);
    const corepackBusy = this.corepackRunning.has(project.id);
    const globalVer = info?.global ?? res.globalVersion;
    const installed = info?.installed ?? [];

    // Action: install missing version
    if (!res.installed && res.installTarget && res.nvmAvailable) {
      const target = res.installTarget;
      const btn = buildMenuItem({
        check: "⬇",
        label: installingVer ? `正在安装 v${installingVer}…` : `安装 Node v${target}`,
        meta: "nvm",
        actionStyle: true,
        disabled: Boolean(installingVer),
        onClick: () => void this.handleInstall(project.id, target),
      });
      frag.appendChild(btn);
      frag.appendChild(createEl("div", { className: "node-menu-sep" }));
    }

    // Action: enable corepack for missing pnpm / yarn
    if (res.missingManager && res.installed && res.missingManager !== "bun") {
      const mgr = res.missingManager;
      const btn = buildMenuItem({
        check: "⚡",
        label: corepackBusy ? "正在启用 Corepack…" : `启用 Corepack（缺失 ${mgr}）`,
        actionStyle: true,
        disabled: corepackBusy,
        onClick: () => void this.handleEnableCorepack(project.id),
      });
      frag.appendChild(btn);
      frag.appendChild(createEl("div", { className: "node-menu-sep" }));
    }

    // Mode: follow system global
    frag.appendChild(
      buildMenuItem({
        check: res.mode === "system" ? "✓" : "",
        label: "跟随系统",
        meta: globalVer ? `v${globalVer}` : "",
        active: res.mode === "system",
        disabled: this.saving,
        onClick: () => void this.applyNodeVersion(project, null),
      })
    );

    // Mode: auto-detect from .nvmrc / .node-version / volta / engines
    const autoMeta = res.detected ? `${res.detected.source} → ${res.detected.spec}` : "无版本文件";
    frag.appendChild(
      buildMenuItem({
        check: res.mode === "auto" ? "✓" : "",
        label: "自动识别",
        meta: autoMeta,
        active: res.mode === "auto",
        disabled: this.saving,
        onClick: () => void this.applyNodeVersion(project, "auto"),
      })
    );

    frag.appendChild(createEl("div", { className: "node-menu-sep" }));
    frag.appendChild(
      createEl("div", {
        className: "node-menu-header",
        text: info?.nvmHome ? "已安装版本（nvm）" : "未检测到 nvm-windows",
      })
    );

    const listWrap = createEl("div", { className: "node-menu-versions" });
    if (!info?.nvmHome) {
      listWrap.appendChild(
        createEl("div", {
          className: "node-menu-empty",
          text: "请安装 nvm-windows 并确保 NVM_HOME 已配置",
        })
      );
    } else if (installed.length === 0) {
      listWrap.appendChild(
        createEl("div", {
          className: "node-menu-empty",
          text: "NVM_HOME 下暂无已安装的 Node 版本",
        })
      );
    } else {
      for (const ver of installed) {
        const isCurrentFixed =
          res.mode === "fixed" &&
          (project.nodeVersion?.trim().replace(/^v/i, "") === ver || res.resolved === ver);
        listWrap.appendChild(
          buildMenuItem({
            check: isCurrentFixed ? "✓" : "",
            label: `v${ver}`,
            meta: globalVer === ver ? "全局" : "",
            mono: true,
            active: isCurrentFixed,
            disabled: this.saving,
            onClick: () => void this.applyNodeVersion(project, ver),
          })
        );
      }
    }
    frag.appendChild(listWrap);

    frag.appendChild(createEl("div", { className: "node-menu-sep" }));
    frag.appendChild(
      buildMenuItem({
        check: "⚙",
        label: "打开项目配置…",
        onClick: () => {
          this.closeMenu();
          this.callbacks.onEditProject(project);
        },
      })
    );

    this.menuEl.replaceChildren(frag);
  }

  private async applyNodeVersion(
    project: ProjectConfig,
    nextValue: string | null
  ): Promise<void> {
    if (this.saving) return;
    this.saving = true;
    this.closeMenu();

    try {
      const nextCfg = cloneProjectConfig(store.config);
      const target = nextCfg.projects.find((p) => p.id === project.id);
      if (!target) return;
      target.nodeVersion = nextValue;
      await store.saveConfig(nextCfg);
      await this.refresh(false);

      const st = store.getState(project.id);
      const label =
        nextValue === null
          ? "跟随系统"
          : nextValue === "auto"
          ? "自动识别"
          : `v${nextValue}`;
      if (st.status === "running" || st.status === "starting") {
        showToast(
          {
            kind: "info",
            title: `Node 版本已切换为 ${label}`,
            message: "重启服务后生效",
          },
          6000,
          {
            label: "立即重启",
            onClick: () => this.callbacks.onRestartProject(project.id),
          }
        );
      } else {
        showToast(
          {
            kind: "success",
            title: `Node 版本已切换为 ${label}`,
            message: project.name,
          },
          2200
        );
      }
    } catch (err) {
      showToast({ kind: "error", title: "切换 Node 版本失败", message: String(err) });
    } finally {
      this.saving = false;
    }
  }

  private async handleInstall(projectId: string, version: string): Promise<void> {
    this.closeMenu();
    this.installingMap.set(projectId, version);
    store.setConsoleSubTab("logs");
    this.renderPill();

    try {
      const installed = await api.nodeInstall(version, projectId);
      this.installingMap.delete(projectId);
      await this.refresh(true);

      const st = store.getState(projectId);
      const canStart = st.status === "stopped" || st.status === "crashed";
      showToast(
        {
          kind: "success",
          title: `Node ${installed} 安装完成`,
          message: canStart ? "现在可以启动服务" : "重启服务后可使用新版本",
        },
        6500,
        canStart
          ? {
              label: "立即启动",
              onClick: () => this.callbacks.onStartProject(projectId),
            }
          : undefined
      );
    } catch (err) {
      this.installingMap.delete(projectId);
      this.renderPill();
      showToast({ kind: "error", title: `安装 Node ${version} 失败`, message: String(err) });
    }
  }

  private async handleEnableCorepack(projectId: string): Promise<void> {
    this.closeMenu();
    this.corepackRunning.add(projectId);
    store.setConsoleSubTab("logs");
    try {
      const msg = await api.nodeEnableCorepack(projectId);
      await this.refresh(false);
      showToast({ kind: "success", title: msg, message: "" }, 3200);
    } catch (err) {
      showToast({ kind: "error", title: "启用 Corepack 失败", message: String(err) });
    } finally {
      this.corepackRunning.delete(projectId);
    }
  }
}

function buildMenuItem(opts: {
  check: string;
  label: string;
  meta?: string;
  mono?: boolean;
  active?: boolean;
  actionStyle?: boolean;
  disabled?: boolean;
  onClick: () => void;
}): HTMLButtonElement {
  let cls = "node-menu-item";
  if (opts.mono) cls += " is-mono";
  if (opts.active) cls += " is-active";
  if (opts.actionStyle) cls += " is-action";

  const btn = createEl("button", {
    className: cls,
    attrs: { type: "button", role: "menuitem" },
  });
  if (opts.disabled) btn.disabled = true;
  btn.append(
    createEl("span", { className: "node-menu-check", text: opts.check }),
    createEl("span", { className: "node-menu-label", text: opts.label })
  );
  if (opts.meta) {
    btn.appendChild(createEl("span", { className: "node-menu-meta", text: opts.meta }));
  }
  btn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    opts.onClick();
  });
  return btn;
}

function getNodeContextKey(proj: ProjectConfig | undefined): string {
  if (!proj) return "";
  return `${proj.id}\0${proj.cwd}\0${proj.command}\0${proj.nodeVersion ?? ""}\0${proj.extraPaths.join(";")}`;
}
