import {
  api,
  type ProjectConfig,
  type VaultEntryMeta,
  type VaultEntryUpsert,
  type VaultExportFormat,
} from "../api/tauri";
import { store } from "../store";
import { byId, copyToClipboard, createEl, showToast } from "../utils/dom";
import { normalizeExternalUrl } from "../utils/url";

const SVG_NS = "http://www.w3.org/2000/svg";
const CLIPBOARD_CLEAR_DELAY_MS = 30_000;
const ENV_OPTIONS = ["", "dev", "test", "staging", "prod"] as const;

export interface VaultDrawerCallbacks {
  onWillOpen?: () => void;
}

interface ParsedQuickPaste {
  role: string;
  username: string;
  password: string;
}

function createSvgIcon(
  viewBox: string,
  size: number,
  paths: Array<{ tag: "path" | "circle" | "rect"; attrs: Record<string, string> }>
): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");
  for (const item of paths) {
    const node = document.createElementNS(SVG_NS, item.tag);
    for (const [k, v] of Object.entries(item.attrs)) {
      node.setAttribute(k, v);
    }
    svg.appendChild(node);
  }
  return svg;
}

function createCopyGlyph(): SVGSVGElement {
  return createSvgIcon("0 0 16 16", 12, [
    {
      tag: "rect",
      attrs: {
        x: "5.5",
        y: "4.5",
        width: "7.5",
        height: "9",
        rx: "1.4",
        stroke: "currentColor",
        "stroke-width": "1.3",
      },
    },
    {
      tag: "path",
      attrs: {
        d: "M3.5 11V3.8c0-.7.6-1.3 1.3-1.3h5.7",
        stroke: "currentColor",
        "stroke-width": "1.3",
        "stroke-linecap": "round",
      },
    },
  ]);
}

function createEyeGlyph(revealed: boolean): SVGSVGElement {
  const shapes: Array<{ tag: "path" | "circle" | "rect"; attrs: Record<string, string> }> = [
    {
      tag: "path",
      attrs: {
        d: "M1.8 8s2.2-4 6.2-4 6.2 4 6.2 4-2.2 4-6.2 4-6.2-4-6.2-4Z",
        stroke: "currentColor",
        "stroke-width": "1.35",
      },
    },
    {
      tag: "circle",
      attrs: {
        cx: "8",
        cy: "8",
        r: "1.7",
        stroke: "currentColor",
        "stroke-width": "1.35",
      },
    },
  ];
  if (revealed) {
    shapes.push({
      tag: "path",
      attrs: {
        d: "M2.5 2.5l11 11",
        stroke: "currentColor",
        "stroke-width": "1.35",
        "stroke-linecap": "round",
      },
    });
  }
  return createSvgIcon("0 0 16 16", 13, shapes);
}

function createExternalGlyph(): SVGSVGElement {
  return createSvgIcon("0 0 16 16", 13, [
    {
      tag: "path",
      attrs: {
        d: "M6.5 3.5H4a1.5 1.5 0 0 0-1.5 1.5v7A1.5 1.5 0 0 0 4 13.5h7a1.5 1.5 0 0 0 1.5-1.5V9.5M9.5 2.5h4v4M13.3 2.7L7.5 8.5",
        stroke: "currentColor",
        "stroke-width": "1.35",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
    },
  ]);
}

function createEditGlyph(): SVGSVGElement {
  return createSvgIcon("0 0 16 16", 12.5, [
    {
      tag: "path",
      attrs: {
        d: "M11.2 2.6l2.2 2.2-7.4 7.4-2.8.6.6-2.8 7.4-7.4Z",
        stroke: "currentColor",
        "stroke-width": "1.3",
        "stroke-linejoin": "round",
      },
    },
  ]);
}

function createTrashGlyph(): SVGSVGElement {
  return createSvgIcon("0 0 16 16", 12.5, [
    {
      tag: "path",
      attrs: {
        d: "M3.5 4.5h9M6.2 4.5V3.4c0-.5.4-.9.9-.9h1.8c.5 0 .9.4.9.9v1.1M5 4.5l.6 8.2c0 .5.4.8.9.8h3c.5 0 .9-.3.9-.8l.6-8.2",
        stroke: "currentColor",
        "stroke-width": "1.3",
        "stroke-linecap": "round",
      },
    },
  ]);
}

function createDragGlyph(): SVGSVGElement {
  return createSvgIcon("0 0 12 16", 11, [
    { tag: "circle", attrs: { cx: "3.8", cy: "4.5", r: "1", fill: "currentColor" } },
    { tag: "circle", attrs: { cx: "8.2", cy: "4.5", r: "1", fill: "currentColor" } },
    { tag: "circle", attrs: { cx: "3.8", cy: "8", r: "1", fill: "currentColor" } },
    { tag: "circle", attrs: { cx: "8.2", cy: "8", r: "1", fill: "currentColor" } },
    { tag: "circle", attrs: { cx: "3.8", cy: "11.5", r: "1", fill: "currentColor" } },
    { tag: "circle", attrs: { cx: "8.2", cy: "11.5", r: "1", fill: "currentColor" } },
  ]);
}

export function parseQuickPaste(raw: string): ParsedQuickPaste | null {
  const text = raw.trim();
  if (!text) return null;

  // 1) Labeled pattern: "账号:admin 密码:123456" / "user:a pass:b" / multi-line
  const labeled = text.match(
    /(?:账号|用户名|账户|user(?:name)?|account)\s*[:：=]\s*(\S+)[\s,;，；\r\n]+(?:密码|口令|pass(?:word)?|pwd)\s*[:：=]\s*(\S+)/i
  );
  if (labeled) {
    return { role: "快速添加", username: labeled[1], password: labeled[2] };
  }

  // 2) Slash-separated: "admin / 123456" or "管理员 admin / 123456"
  if (text.includes("/")) {
    const parts = text
      .split("/")
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length >= 2) {
      const leftTokens = parts[0].split(/\s+/).filter(Boolean);
      if (leftTokens.length >= 2) {
        return {
          role: leftTokens.slice(0, -1).join(" "),
          username: leftTokens[leftTokens.length - 1],
          password: parts[1],
        };
      }
      if (leftTokens.length === 1) {
        return { role: "快速添加", username: leftTokens[0], password: parts[1] };
      }
    }
  }

  // 3) Single-token colon-separated: "admin:123456" (skip URLs)
  if (!/\s/.test(text) && !/^https?:\/\//i.test(text) && text.includes(":")) {
    const idx = text.indexOf(":");
    const u = text.slice(0, idx).trim();
    const p = text.slice(idx + 1).trim();
    if (u && p) {
      return { role: "快速添加", username: u, password: p };
    }
  }

  // 4) Whitespace-separated: "admin 123456" or "管理员 admin 123456"
  const tokens = text.split(/\s+/).filter(Boolean);
  if (tokens.length === 2) {
    return { role: "快速添加", username: tokens[0], password: tokens[1] };
  }
  if (tokens.length >= 3) {
    return { role: tokens[0], username: tokens[1], password: tokens[2] };
  }

  return null;
}

export function sanitizeExportFileName(raw: string): string {
  const cleaned = raw
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.\-\s]+|[.\-\s]+$/g, "")
    .slice(0, 64);
  return cleaned || "project";
}

export function formatLocalDateStamp(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

export class VaultDrawerView {
  private triggerBtn = byId<HTMLButtonElement>("btn-proj-vault");
  private badgeEl = byId("vault-btn-count");
  private scrimEl = byId("vault-drawer-scrim");
  private drawerEl = byId("vault-drawer");
  private projNameEl = byId("vault-drawer-proj");
  private exportWrapEl = byId("vault-export-wrap");
  private exportBtn = byId<HTMLButtonElement>("btn-vault-export");
  private exportMenuEl = byId("vault-export-menu");
  private exportProjLabelEl = byId("vault-export-proj-label");
  private exportAllLabelEl = byId("vault-export-all-label");
  private addBtn = byId<HTMLButtonElement>("btn-vault-add");
  private closeBtn = byId<HTMLButtonElement>("btn-vault-close");
  private searchInput = byId<HTMLInputElement>("vault-search-input");
  private envPillsEl = byId("vault-env-pills");
  private listEl = byId("vault-drawer-list");
  private quickAddForm = byId<HTMLFormElement>("vault-quick-add-form");
  private quickAddInput = byId<HTMLInputElement>("vault-quick-add-input");

  private callbacks: VaultDrawerCallbacks;
  private open = false;
  private exportMenuOpen = false;
  private countsByProject = new Map<string, number>();
  private entries: VaultEntryMeta[] = [];
  private loadedProjectId: string | null = null;
  private reqSeq = 0;

  private filterEnv = "all";
  private query = "";
  private hiddenPasswordIds = new Set<string>();
  private editingId: string | null = null;
  private busy = false;
  private draggedId: string | null = null;

  private clipboardClearTimerId: number | null = null;
  private lastCopiedSecret: string | null = null;

  constructor(callbacks: VaultDrawerCallbacks = {}) {
    this.callbacks = callbacks;
    this.bindEvents();

    store.onSelection(() => {
      this.closeExportMenu();
      this.hiddenPasswordIds.clear();
      this.editingId = null;
      this.syncHeaderBadge();
      if (this.open) {
        const p = store.getActiveProject();
        if (!p) {
          this.close();
        } else {
          void this.loadActiveEntries(true);
        }
      }
    });

    store.onConfig(() => {
      this.syncHeaderBadge();
      if (this.open) {
        const p = store.getActiveProject();
        if (!p) {
          this.close();
        } else {
          this.projNameEl.textContent = p.name;
        }
      }
      void this.refreshCounts();
    });

    store.onTab(() => {
      if (store.uiState.activeTab !== "workspace" && this.open) {
        this.close();
      }
    });

    store.onStateChange((st) => {
      if (this.open && st.id === store.uiState.activeProjectId && !this.editingId) {
        this.renderList();
      }
    });
  }

  private bindEvents(): void {
    this.triggerBtn.addEventListener("click", () => {
      this.toggle();
    });

    this.closeBtn.addEventListener("click", () => {
      this.close();
    });

    this.scrimEl.addEventListener("click", () => {
      this.close();
    });

    this.exportBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (!this.exportMenuOpen) {
        this.syncExportMenuState();
      }
      this.setExportMenuOpen(!this.exportMenuOpen);
    });

    this.exportMenuEl.addEventListener("click", (ev) => {
      const item = (ev.target as HTMLElement | null)?.closest<HTMLButtonElement>(
        "[data-vault-export]"
      );
      if (!item || item.disabled) return;
      const spec = item.dataset.vaultExport ?? "";
      const [scopeRaw, formatRaw] = spec.split(":");
      this.closeExportMenu();
      if (
        (scopeRaw === "project" || scopeRaw === "all") &&
        (formatRaw === "json" || formatRaw === "csv" || formatRaw === "txt")
      ) {
        void this.handleExport(scopeRaw, formatRaw);
      }
    });

    document.addEventListener("mousedown", (ev) => {
      if (!this.exportMenuOpen) return;
      const target = ev.target as Node | null;
      if (target && !this.exportWrapEl.contains(target)) {
        this.closeExportMenu();
      }
    });

    this.addBtn.addEventListener("click", () => {
      if (!store.getActiveProject()) return;
      this.closeExportMenu();
      this.editingId = "__new__";
      this.renderList();
      const firstInput = this.listEl.querySelector<HTMLInputElement>("input[name='role']");
      firstInput?.focus();
    });

    this.searchInput.addEventListener("input", () => {
      this.query = this.searchInput.value;
      this.renderList();
    });

    this.envPillsEl.addEventListener("click", (ev) => {
      const btn = (ev.target as HTMLElement | null)?.closest<HTMLButtonElement>("[data-vault-env]");
      if (!btn) return;
      this.filterEnv = btn.dataset.vaultEnv || "all";
      this.envPillsEl.querySelectorAll<HTMLButtonElement>("[data-vault-env]").forEach((el) => {
        el.classList.toggle("is-active", el === btn);
      });
      this.renderList();
    });

    this.quickAddForm.addEventListener("submit", (ev) => {
      ev.preventDefault();
      void this.handleQuickAddSubmit();
    });
  }

  isOpen(): boolean {
    return this.open;
  }

  isExportMenuOpen(): boolean {
    return this.exportMenuOpen;
  }

  closeExportMenu(): void {
    this.setExportMenuOpen(false);
  }

  private setExportMenuOpen(open: boolean): void {
    if (this.exportMenuOpen === open) return;
    this.exportMenuOpen = open;
    this.exportMenuEl.classList.toggle("is-hidden", !open);
    this.exportBtn.classList.toggle("is-active", open);
    this.exportBtn.setAttribute("aria-expanded", String(open));
  }

  private syncExportMenuState(): void {
    const currentCount = this.entries.length;
    let totalCount = 0;
    for (const c of this.countsByProject.values()) {
      totalCount += c;
    }

    this.exportProjLabelEl.textContent = `导出当前项目 (${currentCount} 条)`;
    this.exportAllLabelEl.textContent = `导出全部项目 (共 ${totalCount} 条)`;

    this.exportMenuEl
      .querySelectorAll<HTMLButtonElement>('[data-vault-export^="project:"]')
      .forEach((btn) => {
        btn.disabled = currentCount === 0;
      });
    this.exportMenuEl
      .querySelectorAll<HTMLButtonElement>('[data-vault-export^="all:"]')
      .forEach((btn) => {
        btn.disabled = totalCount === 0;
      });
  }

  private async handleExport(
    scope: "project" | "all",
    format: VaultExportFormat
  ): Promise<void> {
    if (this.busy) return;
    const project = store.getActiveProject();
    if (scope === "project" && !project) return;

    const dateStamp = formatLocalDateStamp();
    const defaultFileName =
      scope === "project"
        ? `${sanitizeExportFileName(project!.name)}-accounts-${dateStamp}.${format}`
        : `devdeck-all-accounts-${dateStamp}.${format}`;

    this.busy = true;
    try {
      const targetPath = await api.pickVaultExportPath(defaultFileName, format);
      if (!targetPath) return;

      const res = await api.vaultExportPlaintext(
        targetPath,
        format,
        scope === "project" ? project!.id : null
      );
      showToast(
        {
          kind: "success",
          title:
            scope === "all"
              ? `已明文导出 ${res.projectCount} 个项目共 ${res.entryCount} 条账号`
              : `已明文导出 ${res.entryCount} 条测试账号`,
          message: `${res.path} · 含明文密码请妥善保管`,
        },
        3200
      );
    } catch (err) {
      showToast({ kind: "error", title: "导出测试账号失败", message: String(err) });
    } finally {
      this.busy = false;
    }
  }

  toggle(): void {
    if (this.open) {
      this.close();
    } else {
      this.openDrawer();
    }
  }

  openDrawer(): void {
    const project = store.getActiveProject();
    if (!project) return;
    this.callbacks.onWillOpen?.();
    this.open = true;
    this.projNameEl.textContent = project.name;
    this.scrimEl.classList.remove("is-hidden");
    this.drawerEl.classList.add("is-open");
    this.drawerEl.setAttribute("aria-hidden", "false");
    this.triggerBtn.classList.add("is-active");
    this.triggerBtn.setAttribute("aria-expanded", "true");
    void this.loadActiveEntries(true);
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    this.closeExportMenu();
    this.editingId = null;
    this.hiddenPasswordIds.clear();
    this.scrimEl.classList.add("is-hidden");
    this.drawerEl.classList.remove("is-open");
    this.drawerEl.setAttribute("aria-hidden", "true");
    this.triggerBtn.classList.remove("is-active");
    this.triggerBtn.setAttribute("aria-expanded", "false");
  }

  focusSearch(): void {
    if (!this.open) return;
    this.searchInput.focus();
    this.searchInput.select();
  }

  async refreshCounts(): Promise<void> {
    try {
      const counts = await api.vaultGetCounts();
      this.countsByProject.clear();
      for (const [pid, count] of Object.entries(counts)) {
        if (count > 0) {
          this.countsByProject.set(pid, count);
        }
      }
      this.syncHeaderBadge();
    } catch {
      // ignore transient query errors
    }
  }

  async refreshOnWake(): Promise<void> {
    await this.refreshCounts();
    if (this.open) {
      await this.loadActiveEntries(true);
    }
  }

  private syncHeaderBadge(): void {
    const project = store.getActiveProject();
    const count = project ? this.countsByProject.get(project.id) ?? 0 : 0;
    this.badgeEl.textContent = String(count);
    this.badgeEl.classList.toggle("is-hidden", count === 0);
    this.triggerBtn.title =
      count > 0
        ? `项目测试账号库 · ${count} 条记录 (Alt+P)`
        : "项目测试账号库 (Alt+P)";
  }

  private async loadActiveEntries(force = false): Promise<void> {
    const project = store.getActiveProject();
    if (!project) return;
    this.projNameEl.textContent = project.name;
    if (!force && this.loadedProjectId === project.id) {
      this.renderList();
      return;
    }

    const seq = ++this.reqSeq;
    try {
      const list = await api.vaultListEntries(project.id);
      if (seq !== this.reqSeq) return;
      this.loadedProjectId = project.id;
      this.entries = list;
      if (list.length > 0) {
        this.countsByProject.set(project.id, list.length);
      } else {
        this.countsByProject.delete(project.id);
      }
      this.syncHeaderBadge();
      this.renderList();
    } catch (err) {
      if (seq !== this.reqSeq) return;
      showToast({ kind: "error", title: "读取项目账号库失败", message: String(err) });
    }
  }

  private resolveTargetUrl(entry: VaultEntryMeta, project: ProjectConfig): string | null {
    const custom = entry.url.trim();
    if (custom) {
      return normalizeExternalUrl(custom);
    }
    const state = store.getState(project.id);
    if (state.accessUrl) {
      return normalizeExternalUrl(state.accessUrl);
    }
    if (project.expectedPort) {
      return `http://localhost:${project.expectedPort}`;
    }
    return null;
  }

  private scheduleClipboardAutoClear(secret: string): void {
    if (this.clipboardClearTimerId !== null) {
      window.clearTimeout(this.clipboardClearTimerId);
      this.clipboardClearTimerId = null;
    }
    this.lastCopiedSecret = secret;
    this.clipboardClearTimerId = window.setTimeout(async () => {
      this.clipboardClearTimerId = null;
      const expected = this.lastCopiedSecret;
      this.lastCopiedSecret = null;
      if (!expected) return;
      try {
        if (navigator.clipboard?.readText && navigator.clipboard?.writeText) {
          const current = await navigator.clipboard.readText();
          if (current === expected) {
            await navigator.clipboard.writeText("");
          }
        }
      } catch {
        // Ignore when WebView is unfocused or clipboard read isn't permitted
      }
    }, CLIPBOARD_CLEAR_DELAY_MS);
  }

  private async copyPasswordForEntry(
    project: ProjectConfig,
    entry: VaultEntryMeta,
    openUrlAfter = false
  ): Promise<void> {
    try {
      const secret = entry.hasPassword
        ? entry.password || (await api.vaultRevealPassword(project.id, entry.id))
        : "";
      if (!secret) {
        showToast({ kind: "warn", title: "该账号未设置密码", message: entry.role }, 1800);
      } else {
        const ok = await copyToClipboard(secret);
        if (ok) {
          this.scheduleClipboardAutoClear(secret);
        }
      }

      if (openUrlAfter) {
        const url = this.resolveTargetUrl(entry, project);
        if (url) {
          await api.openExternalUrl(url);
          showToast(
            {
              kind: "success",
              title: secret ? "已打开登录页并复制密码" : "已打开登录页",
              message: secret ? `${url} · 30 秒后自动清空剪贴板` : url,
            },
            2400
          );
          return;
        }
      }

      if (secret) {
        showToast(
          {
            kind: "success",
            title: `已复制「${entry.role}」密码`,
            message: "30 秒后自动清空剪贴板",
          },
          2200
        );
      }
    } catch (err) {
      showToast({ kind: "error", title: "读取或复制密码失败", message: String(err) });
    }
  }

  private async toggleHidePassword(project: ProjectConfig, entry: VaultEntryMeta): Promise<void> {
    if (this.hiddenPasswordIds.has(entry.id)) {
      this.hiddenPasswordIds.delete(entry.id);
      if (entry.hasPassword && !entry.password) {
        try {
          const secret = await api.vaultRevealPassword(project.id, entry.id);
          this.entries = this.entries.map((e) =>
            e.id === entry.id ? { ...e, password: secret } : e
          );
        } catch (err) {
          showToast({ kind: "error", title: "解密密码失败", message: String(err) });
        }
      }
      this.renderList();
      return;
    }
    this.hiddenPasswordIds.add(entry.id);
    this.renderList();
  }

  private async handleQuickAddSubmit(): Promise<void> {
    const project = store.getActiveProject();
    if (!project || this.busy) return;

    const parsed = parseQuickPaste(this.quickAddInput.value);
    if (!parsed) {
      showToast(
        {
          kind: "warn",
          title: "无法识别账号密码格式",
          message: "支持 admin / 123456、admin 123456、账号:admin 密码:123456",
        },
        3000
      );
      return;
    }

    this.busy = true;
    try {
      const created = await api.vaultUpsertEntry(project.id, {
        role: parsed.role,
        username: parsed.username,
        password: parsed.password,
        env: this.filterEnv === "all" ? "dev" : this.filterEnv,
        url: "",
        note: "",
      });
      this.quickAddInput.value = "";
      this.entries = [created, ...this.entries];
      this.countsByProject.set(project.id, this.entries.length);
      this.syncHeaderBadge();
      this.renderList();
      showToast(
        { kind: "success", title: `已添加「${created.username}」`, message: "已通过 DPAPI 加密保存" },
        1800
      );
    } catch (err) {
      showToast({ kind: "error", title: "快速添加失败", message: String(err) });
    } finally {
      this.busy = false;
    }
  }

  private async handleUpsertSubmit(
    project: ProjectConfig,
    editId: string | null,
    payload: VaultEntryUpsert
  ): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const saved = await api.vaultUpsertEntry(project.id, {
        ...payload,
        id: editId,
      });
      if (editId) {
        this.entries = this.entries.map((e) => (e.id === saved.id ? saved : e));
        this.hiddenPasswordIds.delete(saved.id);
      } else {
        this.entries = [saved, ...this.entries];
      }
      this.countsByProject.set(project.id, this.entries.length);
      this.syncHeaderBadge();
      this.editingId = null;
      this.renderList();
      showToast(
        {
          kind: "success",
          title: editId ? `已更新「${saved.role}」` : `已新增「${saved.role}」`,
          message: "",
        },
        1600
      );
    } catch (err) {
      showToast({ kind: "error", title: "保存测试账号失败", message: String(err) });
    } finally {
      this.busy = false;
    }
  }

  private async handleDeleteEntry(project: ProjectConfig, entry: VaultEntryMeta): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await api.vaultDeleteEntry(project.id, entry.id);
      this.entries = this.entries.filter((e) => e.id !== entry.id);
      this.hiddenPasswordIds.delete(entry.id);
      if (this.entries.length > 0) {
        this.countsByProject.set(project.id, this.entries.length);
      } else {
        this.countsByProject.delete(project.id);
      }
      this.syncHeaderBadge();
      this.renderList();
      showToast({ kind: "info", title: `已删除「${entry.role}」`, message: "" }, 1600);
    } catch (err) {
      showToast({ kind: "error", title: "删除测试账号失败", message: String(err) });
    } finally {
      this.busy = false;
    }
  }

  private async handleReorder(
    project: ProjectConfig,
    sourceId: string,
    targetId: string
  ): Promise<void> {
    if (sourceId === targetId) return;
    const fromIdx = this.entries.findIndex((e) => e.id === sourceId);
    const toIdx = this.entries.findIndex((e) => e.id === targetId);
    if (fromIdx < 0 || toIdx < 0) return;

    const next = [...this.entries];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved);
    this.entries = next;
    this.renderList();

    try {
      this.entries = await api.vaultReorderEntries(
        project.id,
        next.map((e) => e.id)
      );
    } catch (err) {
      showToast({ kind: "error", title: "保存排序失败", message: String(err) });
      void this.loadActiveEntries(true);
    }
  }

  private renderList(): void {
    const project = store.getActiveProject();
    if (!project) {
      this.listEl.replaceChildren();
      return;
    }

    const q = this.query.trim().toLowerCase();
    const canDrag = this.filterEnv === "all" && q === "" && this.editingId === null;
    const filtered = this.entries.filter((e) => {
      if (this.filterEnv !== "all" && e.env !== this.filterEnv) return false;
      if (
        q &&
        !`${e.role} ${e.username} ${e.note} ${e.url} ${e.env}`.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });

    const frag = document.createDocumentFragment();

    if (this.editingId === "__new__") {
      frag.appendChild(this.buildEditForm(project, null));
    }

    if (filtered.length === 0 && this.editingId !== "__new__") {
      const empty = createEl("div", { className: "vault-empty-state" });
      empty.appendChild(
        createEl("div", {
          className: "vault-empty-title",
          text:
            this.entries.length === 0
              ? `「${project.name}」还没有测试账号`
              : "没有匹配的测试账号",
        })
      );
      empty.appendChild(
        createEl("div", {
          className: "vault-empty-desc",
          text:
            this.entries.length === 0
              ? "点右上角「+ 新增」，或在底部直接粘贴 admin / 123456 回车速添"
              : "尝试清空搜索词或切换环境标签",
        })
      );
      frag.appendChild(empty);
    } else {
      for (const entry of filtered) {
        if (this.editingId === entry.id) {
          frag.appendChild(this.buildEditForm(project, entry));
        } else {
          frag.appendChild(this.buildEntryCard(project, entry, canDrag));
        }
      }
    }

    this.listEl.replaceChildren(frag);
  }

  private buildEntryCard(
    project: ProjectConfig,
    entry: VaultEntryMeta,
    canDrag: boolean
  ): HTMLElement {
    const card = createEl("div", {
      className: `vault-card${canDrag ? " is-draggable" : ""}`,
      attrs: { "data-vault-id": entry.id },
    });

    if (canDrag) {
      card.draggable = true;
      card.addEventListener("dragstart", (ev) => {
        this.draggedId = entry.id;
        card.classList.add("is-dragging");
        ev.dataTransfer?.setData("text/plain", entry.id);
        if (ev.dataTransfer) ev.dataTransfer.effectAllowed = "move";
      });
      card.addEventListener("dragend", () => {
        this.draggedId = null;
        card.classList.remove("is-dragging");
        this.listEl.querySelectorAll(".is-drag-over").forEach((el) => {
          el.classList.remove("is-drag-over");
        });
      });
      card.addEventListener("dragover", (ev) => {
        if (!this.draggedId || this.draggedId === entry.id) return;
        ev.preventDefault();
        if (ev.dataTransfer) ev.dataTransfer.dropEffect = "move";
        card.classList.add("is-drag-over");
      });
      card.addEventListener("dragleave", () => {
        card.classList.remove("is-drag-over");
      });
      card.addEventListener("drop", (ev) => {
        ev.preventDefault();
        card.classList.remove("is-drag-over");
        const src = this.draggedId;
        this.draggedId = null;
        if (src && src !== entry.id) {
          void this.handleReorder(project, src, entry.id);
        }
      });
    }

    card.addEventListener("dblclick", (ev) => {
      if ((ev.target as HTMLElement | null)?.closest("button, input, select, form")) {
        return;
      }
      this.editingId = entry.id;
      this.renderList();
    });

    // Header Row: Drag grip + Role + Env tag + Quick Ops
    const top = createEl("div", { className: "vault-card-top" });
    const titleWrap = createEl("div", { className: "vault-card-role" });
    if (canDrag) {
      const grip = createEl("span", {
        className: "vault-drag-grip",
        attrs: { title: "拖动调整排序" },
      });
      grip.appendChild(createDragGlyph());
      titleWrap.appendChild(grip);
    }
    titleWrap.appendChild(
      createEl("span", { className: "vault-card-role-text", text: entry.role || "测试账号" })
    );
    if (entry.env) {
      titleWrap.appendChild(
        createEl("span", {
          className: `vault-env-tag is-${entry.env}`,
          text: entry.env,
        })
      );
    }

    const ops = createEl("div", { className: "vault-card-ops" });
    const targetUrl = this.resolveTargetUrl(entry, project);
    if (targetUrl) {
      const openBtn = createEl("button", {
        className: "vault-mini-btn",
        attrs: {
          type: "button",
          title: `打开 ${targetUrl} 并复制密码`,
          "aria-label": "打开登录地址并复制密码",
        },
      });
      openBtn.appendChild(createExternalGlyph());
      openBtn.addEventListener("click", () => {
        void this.copyPasswordForEntry(project, entry, true);
      });
      ops.appendChild(openBtn);
    }

    const isHidden = this.hiddenPasswordIds.has(entry.id);
    if (entry.hasPassword) {
      const eyeBtn = createEl("button", {
        className: "vault-mini-btn",
        attrs: {
          type: "button",
          title: isHidden ? "显示明文密码" : "隐藏明文密码",
          "aria-label": isHidden ? "显示明文密码" : "隐藏明文密码",
        },
      });
      eyeBtn.appendChild(createEyeGlyph(!isHidden));
      eyeBtn.addEventListener("click", () => {
        void this.toggleHidePassword(project, entry);
      });
      ops.appendChild(eyeBtn);
    }

    const editBtn = createEl("button", {
      className: "vault-mini-btn",
      attrs: { type: "button", title: "原地编辑", "aria-label": "编辑账号" },
    });
    editBtn.appendChild(createEditGlyph());
    editBtn.addEventListener("click", () => {
      this.editingId = entry.id;
      this.renderList();
    });
    ops.appendChild(editBtn);

    const delBtn = createEl("button", {
      className: "vault-mini-btn is-danger",
      attrs: { type: "button", title: "删除账号", "aria-label": "删除账号" },
    });
    delBtn.appendChild(createTrashGlyph());
    delBtn.addEventListener("click", () => {
      void this.handleDeleteEntry(project, entry);
    });
    ops.appendChild(delBtn);

    top.append(titleWrap, ops);
    card.appendChild(top);

    // Credential Chips Row: Username + Password
    const credGrid = createEl("div", { className: "vault-cred-grid" });

    const userBtn = createEl("button", {
      className: "vault-cred-chip",
      attrs: { type: "button", title: `点击复制用户名：${entry.username}` },
    });
    userBtn.append(
      createEl("span", { className: "vault-cred-val", text: entry.username }),
      createCopyGlyph()
    );
    userBtn.addEventListener("click", async () => {
      const ok = await copyToClipboard(entry.username);
      if (ok) {
        showToast({ kind: "success", title: "已复制用户名", message: entry.username }, 1500);
      }
    });

    const pwdText = !entry.hasPassword
      ? "（无密码）"
      : isHidden
        ? "••••••••"
        : entry.password || "••••••••";
    const passBtn = createEl("button", {
      className: `vault-cred-chip${!entry.hasPassword ? " is-muted" : ""}`,
      attrs: {
        type: "button",
        title: entry.hasPassword ? "点击复制密码（30 秒后自动清空剪贴板）" : "未设置密码",
      },
    });
    passBtn.append(
      createEl("span", { className: "vault-cred-val", text: pwdText }),
      createCopyGlyph()
    );
    passBtn.addEventListener("click", () => {
      void this.copyPasswordForEntry(project, entry, false);
    });

    credGrid.append(userBtn, passBtn);
    card.appendChild(credGrid);

    if (entry.note || entry.url) {
      const foot = createEl("div", {
        className: "vault-card-note",
        text: entry.note || entry.url,
        attrs: { title: entry.note ? `${entry.note}${entry.url ? `\n${entry.url}` : ""}` : entry.url },
      });
      card.appendChild(foot);
    }

    return card;
  }

  private buildEditForm(project: ProjectConfig, existing: VaultEntryMeta | null): HTMLElement {
    const form = createEl("form", { className: "vault-edit-form" });

    const head = createEl("div", { className: "vault-edit-head" });
    head.appendChild(
      createEl("span", {
        className: "vault-edit-title",
        text: existing ? "编辑测试账号" : "新增测试账号",
      })
    );

    const envSelect = createEl("select", {
      className: "input input-sm vault-env-select",
      attrs: { name: "env", "aria-label": "环境标签" },
    });
    const currentEnv = existing
      ? existing.env
      : this.filterEnv === "all"
        ? "dev"
        : this.filterEnv;
    for (const optVal of ENV_OPTIONS) {
      const opt = createEl("option", {
        text: optVal ? optVal : "无环境标签",
        attrs: { value: optVal },
      });
      if (optVal === currentEnv) opt.selected = true;
      envSelect.appendChild(opt);
    }
    head.appendChild(envSelect);
    form.appendChild(head);

    const roleInput = createEl("input", {
      className: "input input-sm",
      attrs: {
        type: "text",
        name: "role",
        placeholder: "角色名称（如：超级管理员 / 普通测试员）",
        value: existing?.role ?? "",
        autocomplete: "off",
      },
    });
    form.appendChild(roleInput);

    const credRow = createEl("div", { className: "vault-edit-cred-row" });
    const userInput = createEl("input", {
      className: "input input-sm vault-mono-input",
      attrs: {
        type: "text",
        name: "username",
        placeholder: "用户名 *",
        value: existing?.username ?? "",
        required: "true",
        autocomplete: "off",
        spellcheck: "false",
      },
    });
    const passInput = createEl("input", {
      className: "input input-sm vault-mono-input",
      attrs: {
        type: "text",
        name: "password",
        placeholder: "密码",
        value: existing?.password ?? "",
        autocomplete: "off",
        spellcheck: "false",
      },
    });
    credRow.append(userInput, passInput);
    form.appendChild(credRow);

    const actions = createEl("div", { className: "vault-edit-actions" });
    const cancelBtn = createEl("button", {
      className: "btn btn-secondary btn-sm",
      text: "取消",
      attrs: { type: "button" },
    });
    cancelBtn.addEventListener("click", () => {
      this.editingId = null;
      this.renderList();
    });

    const saveBtn = createEl("button", {
      className: "btn btn-primary btn-sm",
      text: "保存",
      attrs: { type: "submit" },
    });
    actions.append(cancelBtn, saveBtn);
    form.appendChild(actions);

    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const username = userInput.value.trim();
      if (!username) {
        userInput.focus();
        return;
      }
      const rawPwd = passInput.value;
      const passwordParam: string | null =
        existing && existing.hasPassword && !existing.password && rawPwd.length === 0
          ? null
          : rawPwd;

      void this.handleUpsertSubmit(project, existing?.id ?? null, {
        role: roleInput.value.trim() || "测试账号",
        username,
        password: passwordParam,
        env: envSelect.value,
        url: existing?.url ?? "",
        note: existing?.note ?? "",
      });
    });

    return form;
  }
}
