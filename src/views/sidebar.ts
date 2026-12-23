import { api, type ProjectConfig, type ProjectGroup, type ProjectRuntimeState } from "../api/tauri";
import { store } from "../store";
import { byId, createEl, showToast, syncStatusGlyph } from "../utils/dom";
import type { ProjectContainer } from "../utils/sidebarReorder";
import { SidebarDragController } from "./sidebarDrag";

const SVG_NS = "http://www.w3.org/2000/svg";

function createGroupChevronSvg(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "group-caret-svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");

  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "M4.25 6L8 9.75L11.75 6");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.8");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  svg.appendChild(path);

  return svg;
}

export interface SidebarCallbacks {
  onEditGroup: (group: ProjectGroup) => void;
}

export class SidebarView {
  private listEl: HTMLElement;
  private filterInput: HTMLInputElement;
  private callbacks: SidebarCallbacks;
  private pendingQuickOps = new Set<string>();
  private dragController: SidebarDragController;

  constructor(callbacks: SidebarCallbacks) {
    this.callbacks = callbacks;
    this.listEl = byId("sidebar-list");
    this.filterInput = byId<HTMLInputElement>("sidebar-filter");
    this.dragController = new SidebarDragController(this.listEl);

    this.filterInput.addEventListener("input", () => {
      store.setSidebarQuery(this.filterInput.value);
    });

    // Event Delegation on sidebar container (no per-card listener leaks)
    this.listEl.addEventListener("click", (ev) => {
      void this.handleClick(ev);
    });

    store.onConfig(() => this.render());
    store.onSelection(() => this.syncSelectionHighlight());
    store.onStateChange((state) => this.syncProjectCards(state));
  }

  render(): void {
    this.dragController.cancel();
    const prevScrollTop = this.listEl.scrollTop;
    const { projects, groups } = store.config;
    const query = store.sidebarQuery;
    const canDrag = query.length === 0;
    const canDragGroups = canDrag && groups.length > 1;
    const frag = document.createDocumentFragment();

    const projectMap = new Map<string, ProjectConfig>();
    for (const p of projects) projectMap.set(p.id, p);

    const groupedProjectIds = new Set<string>();

    // Render defined workspace groups
    for (const grp of groups) {
      const memberProjects: ProjectConfig[] = [];
      for (const pid of grp.projectIds) {
        const p = projectMap.get(pid);
        if (p) {
          groupedProjectIds.add(pid);
          if (!query || matchesQuery(p, grp.name, query)) {
            memberProjects.push(p);
          }
        }
      }

      if (query && memberProjects.length === 0 && !grp.name.toLowerCase().includes(query)) {
        continue;
      }

      const isCollapsed = store.isGroupCollapsed(grp.id) && !query;
      const block = createEl("div", {
        className: `group-block${isCollapsed ? " is-collapsed" : ""}`,
        attrs: {
          "data-group-id": grp.id,
          "data-container-kind": "group",
        },
      });

      const headerAttrs: Record<string, string> = { "data-group-id": grp.id };
      if (canDragGroups) {
        headerAttrs["data-draggable-group"] = "true";
      }
      const header = createEl("div", {
        className: "group-header",
        attrs: headerAttrs,
      });
      const toggleBtn = createEl("button", {
        className: "group-toggle",
        attrs: {
          type: "button",
          title: isCollapsed ? `展开分组「${grp.name}」` : `收起分组「${grp.name}」`,
          "aria-expanded": String(!isCollapsed),
          "data-action": "toggle-group",
          "data-group-id": grp.id,
        },
      });
      const caretEl = createEl("span", { className: "group-caret" });
      caretEl.appendChild(createGroupChevronSvg());
      toggleBtn.appendChild(caretEl);
      toggleBtn.appendChild(createEl("span", { className: "group-name", text: grp.name }));
      toggleBtn.appendChild(
        createEl("span", { className: "group-count", text: `(${grp.projectIds.length})` })
      );

      const actions = createEl("div", { className: "group-actions" });
      actions.appendChild(
        createEl("button", {
          className: "btn btn-ghost btn-icon",
          text: "▶",
          attrs: {
            type: "button",
            title: `一键全启「${grp.name}」`,
            "data-action": "start-group",
            "data-group-id": grp.id,
          },
        })
      );
      actions.appendChild(
        createEl("button", {
          className: "btn btn-ghost btn-icon",
          text: "■",
          attrs: {
            type: "button",
            title: `逆序优雅全停「${grp.name}」`,
            "data-action": "stop-group",
            "data-group-id": grp.id,
          },
        })
      );
      actions.appendChild(
        createEl("button", {
          className: "btn btn-ghost btn-icon",
          text: "✎",
          attrs: {
            type: "button",
            title: `编辑分组「${grp.name}」`,
            "data-action": "edit-group",
            "data-group-id": grp.id,
          },
        })
      );

      header.appendChild(toggleBtn);
      header.appendChild(actions);
      block.appendChild(header);

      const items = createEl("div", {
        className: "group-items",
        attrs: { "data-group-id": grp.id },
      });
      const groupSource: ProjectContainer = { kind: "group", groupId: grp.id };
      for (const proj of memberProjects) {
        items.appendChild(this.buildProjectCard(proj, groupSource, canDrag));
      }
      if (memberProjects.length === 0) {
        items.appendChild(
          createEl("div", {
            className: "field-hint group-empty-hint",
            text: "暂无项目，可拖入项目或点击 ✎ 添加",
            attrs: { style: "padding: 4px 8px;" },
          })
        );
      }
      block.appendChild(items);
      frag.appendChild(block);
    }

    // Render ungrouped projects
    const ungrouped = projects.filter(
      (p) => !groupedProjectIds.has(p.id) && (!query || matchesQuery(p, "", query))
    );

    if (ungrouped.length > 0 || groups.length === 0) {
      const block = createEl("div", {
        className: "group-block",
        attrs: { "data-container-kind": "ungrouped" },
      });
      const header = createEl("div", { className: "group-header" });
      header.appendChild(
        createEl("span", {
          className: "group-name",
          text: groups.length > 0 ? "未分组项目" : "全部项目",
        })
      );
      header.appendChild(
        createEl("span", { className: "group-count", text: `(${ungrouped.length})` })
      );
      block.appendChild(header);

      const items = createEl("div", { className: "group-items" });
      const ungroupedSource: ProjectContainer = { kind: "ungrouped" };
      for (const proj of ungrouped) {
        items.appendChild(this.buildProjectCard(proj, ungroupedSource, canDrag));
      }
      if (ungrouped.length === 0) {
        items.appendChild(
          createEl("div", {
            className: "field-hint",
            text: query ? "没有匹配的项目" : "尚未添加任何项目",
            attrs: { style: "padding: 6px 8px;" },
          })
        );
      }
      block.appendChild(items);
      frag.appendChild(block);
    }

    this.listEl.replaceChildren(frag);
    this.listEl.scrollTop = prevScrollTop;
  }

  private buildProjectCard(
    project: ProjectConfig,
    source: ProjectContainer,
    canDrag: boolean
  ): HTMLElement {
    const state = store.getState(project.id);
    const selected = store.uiState.activeProjectId === project.id;

    const attrs: Record<string, string> = {
      "data-project-id": project.id,
      "data-status": state.status,
      "data-source-kind": source.kind,
    };
    if (source.kind === "group") {
      attrs["data-source-group-id"] = source.groupId;
    }
    if (canDrag) {
      attrs["data-draggable"] = "true";
    }

    const card = createEl("div", {
      className: `project-card${selected ? " is-selected" : ""}`,
      attrs,
    });

    const left = createEl("div", { className: "project-card-left" });
    const statusGlyph = createEl("span", { className: "status-glyph" });
    syncStatusGlyph(statusGlyph, state.status);
    left.appendChild(statusGlyph);

    const meta = createEl("div", { className: "project-card-meta" });
    meta.appendChild(createEl("span", { className: "project-card-name", text: project.name }));
    meta.appendChild(
      createEl("span", {
        className: "project-card-sub",
        text: formatCardSubtitle(project, state),
      })
    );
    left.appendChild(meta);

    const right = createEl("div", { className: "project-card-right" });
    const conflictDot = createEl("span", {
      className: `card-conflict-dot${state.pendingConflict ? "" : " is-hidden"}`,
      text: "!",
      attrs: { title: state.pendingConflict?.message ?? "" },
    });

    const portEl = createEl("span", { className: "card-port" });
    updatePortBadge(portEl, project, state);

    const isActive = state.status === "running" || state.status === "starting";
    const quickBtn = createEl("button", {
      className: "btn btn-ghost btn-icon card-quick-btn",
      text: isActive ? "■" : "▶",
      attrs: {
        type: "button",
        title: isActive ? "优雅停止" : "启动服务",
        "data-action": "quick-toggle-project",
        "data-project-id": project.id,
      },
    });

    right.appendChild(conflictDot);
    right.appendChild(portEl);
    right.appendChild(quickBtn);

    card.appendChild(left);
    card.appendChild(right);
    return card;
  }

  /**
   * Architectural Rule #2: Batch-update ALL shared cards across multiple groups via
   * `document.querySelectorAll('[data-project-id="..."]')` without full list rebuild.
   */
  syncProjectCards(state: ProjectRuntimeState): void {
    const project = store.getProject(state.id);
    if (!project) return;

    const cards = document.querySelectorAll<HTMLElement>(
      `.project-card[data-project-id="${CSS.escape(state.id)}"]`
    );

    const isActive = state.status === "running" || state.status === "starting";

    cards.forEach((card) => {
      card.setAttribute("data-status", state.status);

      const glyph = card.querySelector<HTMLElement>(".status-glyph");
      if (glyph) syncStatusGlyph(glyph, state.status);

      const sub = card.querySelector<HTMLElement>(".project-card-sub");
      if (sub) sub.textContent = formatCardSubtitle(project, state);

      const conflict = card.querySelector<HTMLElement>(".card-conflict-dot");
      if (conflict) {
        conflict.classList.toggle("is-hidden", !state.pendingConflict);
        conflict.title = state.pendingConflict?.message ?? "";
      }

      const portEl = card.querySelector<HTMLElement>(".card-port");
      if (portEl) updatePortBadge(portEl, project, state);

      const quickBtn = card.querySelector<HTMLButtonElement>(".card-quick-btn");
      if (quickBtn) {
        quickBtn.textContent = isActive ? "■" : "▶";
        quickBtn.title = isActive ? "优雅停止" : "启动服务";
        quickBtn.disabled = state.status === "stopping";
      }
    });
  }

  syncSelectionHighlight(): void {
    const activeId = store.uiState.activeProjectId;
    const cards = this.listEl.querySelectorAll<HTMLElement>(".project-card");
    cards.forEach((card) => {
      card.classList.toggle("is-selected", card.dataset.projectId === activeId);
    });
  }

  private async handleClick(ev: MouseEvent): Promise<void> {
    const target = ev.target as HTMLElement | null;
    if (!target) return;

    const actionEl = target.closest<HTMLElement>("[data-action]");
    if (actionEl) {
      const action = actionEl.dataset.action;
      const groupId = actionEl.dataset.groupId;
      const projectId = actionEl.dataset.projectId;

      if (action === "toggle-group" && groupId) {
        const collapsed = store.toggleGroupCollapsed(groupId);
        const block = actionEl.closest<HTMLElement>(".group-block");
        block?.classList.toggle("is-collapsed", collapsed);
        actionEl.setAttribute("aria-expanded", String(!collapsed));
        const grp = store.getGroup(groupId);
        if (grp) {
          actionEl.title = collapsed ? `展开分组「${grp.name}」` : `收起分组「${grp.name}」`;
        }
        return;
      }

      if (action === "edit-group" && groupId) {
        const grp = store.getGroup(groupId);
        if (grp) this.callbacks.onEditGroup(grp);
        return;
      }

      if (action === "start-group" && groupId) {
        ev.stopPropagation();
        try {
          await api.startGroup(groupId);
        } catch (err) {
          showToast({ kind: "error", title: "启动分组失败", message: String(err) });
        }
        return;
      }

      if (action === "stop-group" && groupId) {
        ev.stopPropagation();
        try {
          await api.stopGroup(groupId);
        } catch (err) {
          showToast({ kind: "error", title: "停止分组失败", message: String(err) });
        }
        return;
      }

      if (action === "quick-toggle-project" && projectId) {
        ev.stopPropagation();
        if (this.pendingQuickOps.has(projectId)) return;
        const st = store.getState(projectId);
        if (st.status === "stopping") return;
        this.pendingQuickOps.add(projectId);
        try {
          if (st.status === "running" || st.status === "starting") {
            await api.stopProject(projectId);
          } else {
            const res = await api.startProject(projectId, false);
            if (res.outcome === "conflict") {
              store.updateProjectState(res.state);
              store.setActiveProject(projectId);
              store.setActiveTab("workspace");
              showToast({
                kind: "warn",
                title: "端口冲突拦截",
                message: res.conflict.message,
              });
            }
          }
        } catch (err) {
          showToast({ kind: "error", title: "操作失败", message: String(err) });
        } finally {
          this.pendingQuickOps.delete(projectId);
        }
        return;
      }
    }

    const card = target.closest<HTMLElement>(".project-card");
    if (card?.dataset.projectId) {
      store.setActiveProject(card.dataset.projectId);
      store.setActiveTab("workspace");
    }
  }
}

function formatCardSubtitle(project: ProjectConfig, state: ProjectRuntimeState): string {
  const base = `${project.command} ${project.args.join(" ")}`.trim();
  const tag = formatNodeShortTag(project, state);
  return tag ? `${base} · ${tag}` : base;
}

function formatNodeShortTag(project: ProjectConfig, state: ProjectRuntimeState): string {
  if (state.nodeVersion) {
    const m = state.nodeVersion.match(/^v?(\d+)/i);
    if (m) return `node${m[1]}`;
  }
  const cfg = project.nodeVersion?.trim();
  if (!cfg || cfg.toLowerCase() === "system") return "";
  if (cfg.toLowerCase() === "auto") return "node auto";
  const m = cfg.match(/(\d+)/);
  if (m) return `node${m[1]}`;
  if (cfg.toLowerCase().startsWith("lts")) return "node lts";
  return `node ${cfg}`;
}

function updatePortBadge(
  portEl: HTMLElement,
  project: ProjectConfig,
  state: ProjectRuntimeState
): void {
  if (state.buildProgress?.phase === "building" && (state.status === "starting" || state.status === "running")) {
    const pct = state.buildProgress.percent;
    portEl.textContent = pct !== null ? `${pct}%` : "编译中";
    portEl.className = "card-port is-building";
    portEl.title = state.buildProgress.stage;
    portEl.classList.remove("is-hidden");
  } else if (state.primaryPort) {
    portEl.textContent = state.portShifted ? `⚠ :${state.primaryPort}` : `:${state.primaryPort}`;
    portEl.className = `card-port${state.portShifted ? " is-shifted" : ""}`;
    portEl.title = state.portShifted
      ? `端口偏移：期望 ${project.expectedPort} → 实测 ${state.primaryPort}`
      : `实测监听端口 ${state.primaryPort}`;
    portEl.classList.remove("is-hidden");
  } else if (project.expectedPort) {
    portEl.textContent = `:${project.expectedPort}`;
    portEl.className = "card-port is-expected";
    portEl.title = `期望端口 ${project.expectedPort}`;
    portEl.classList.remove("is-hidden");
  } else {
    portEl.textContent = "";
    portEl.classList.add("is-hidden");
  }
}

function matchesQuery(p: ProjectConfig, groupName: string, q: string): boolean {
  return (
    p.name.toLowerCase().includes(q) ||
    p.command.toLowerCase().includes(q) ||
    p.cwd.toLowerCase().includes(q) ||
    groupName.toLowerCase().includes(q) ||
    (p.expectedPort !== null && String(p.expectedPort).includes(q))
  );
}
