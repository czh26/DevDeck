import type { ProjectStatus, ToastNoticeEvent } from "../api/tauri";

export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) {
    throw new Error(`Missing DOM element #${id}`);
  }
  return node as T;
}

export function createEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  opts?: {
    className?: string;
    text?: string;
    attrs?: Record<string, string>;
  }
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (opts?.className) el.className = opts.className;
  if (opts?.text !== undefined) el.textContent = opts.text;
  if (opts?.attrs) {
    for (const [k, v] of Object.entries(opts.attrs)) {
      el.setAttribute(k, v);
    }
  }
  return el;
}

export function formatDuration(startedAtMs: number | null): string {
  if (!startedAtMs) return "";
  const elapsedSec = Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000));
  const h = Math.floor(elapsedSec / 3600);
  const m = Math.floor((elapsedSec % 3600) / 60);
  const s = elapsedSec % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function statusLabel(status: ProjectStatus): string {
  switch (status) {
    case "running":
      return "运行中";
    case "starting":
      return "启动中…";
    case "stopping":
      return "停止中…";
    case "crashed":
      return "异常退出";
    case "stopped":
    default:
      return "已停止";
  }
}

const SVG_NS = "http://www.w3.org/2000/svg";

export function syncStatusGlyph(el: HTMLElement, status: ProjectStatus): void {
  el.classList.add("status-glyph");
  el.dataset.status = status;
  el.setAttribute("aria-label", statusLabel(status));

  if (status === "crashed") {
    if (!el.firstElementChild) {
      const svg = document.createElementNS(SVG_NS, "svg");
      svg.setAttribute("viewBox", "0 0 10 10");
      svg.setAttribute("width", "10");
      svg.setAttribute("height", "10");
      svg.setAttribute("fill", "none");
      svg.setAttribute("aria-hidden", "true");

      const path = document.createElementNS(SVG_NS, "path");
      path.setAttribute("d", "M5 1.1L9.3 8.7H0.7L5 1.1Z");
      path.setAttribute("fill", "currentColor");
      svg.appendChild(path);

      el.replaceChildren(svg);
    }
  } else if (el.firstChild) {
    el.replaceChildren();
  }
}

export interface ToastAction {
  label: string;
  onClick: () => void | Promise<void>;
}

export function showToast(
  notice: ToastNoticeEvent,
  durationMs = 4600,
  action?: ToastAction
): void {
  const stack = document.getElementById("toast-stack");
  if (!stack) return;

  const toast = createEl("div", {
    className: "toast",
    attrs: { "data-kind": notice.kind },
  });
  toast.appendChild(createEl("div", { className: "toast-title", text: notice.title }));
  if (notice.message) {
    toast.appendChild(createEl("div", { className: "toast-msg", text: notice.message }));
  }
  if (action) {
    const footer = createEl("div", { className: "toast-footer" });
    const actionBtn = createEl("button", {
      className: "btn btn-secondary btn-xs toast-action-btn",
      text: action.label,
      attrs: { type: "button" },
    });
    actionBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      toast.remove();
      void action.onClick();
    });
    footer.appendChild(actionBtn);
    toast.appendChild(footer);
  }
  toast.addEventListener("click", () => toast.remove());
  stack.appendChild(toast);

  window.setTimeout(() => {
    toast.remove();
  }, durationMs);
}

/**
 * Parse space-separated CLI argument string respecting double/single quotes.
 */
export function parseArgsString(raw: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === " " || ch === "\t") {
      if (current.length > 0) {
        out.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) {
    out.push(current);
  }
  return out;
}

export function formatArgsString(args: string[]): string {
  return args
    .map((a) => (/\s/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a))
    .join(" ");
}

export function genId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export interface CssHighlightLike {
  add(range: AbstractRange): void;
  clear(): void;
}

export interface CssHighlightRegistryLike {
  set(name: string, highlight: CssHighlightLike): void;
  delete(name: string): boolean;
}

export function getCssHighlightRegistry(): CssHighlightRegistryLike | null {
  const cssObj = (window as unknown as { CSS?: { highlights?: CssHighlightRegistryLike } }).CSS;
  const HighlightCtor = (window as unknown as { Highlight?: unknown }).Highlight;
  if (cssObj?.highlights && typeof HighlightCtor === "function") {
    return cssObj.highlights;
  }
  return null;
}

export function createCssHighlight(ranges: Range[]): CssHighlightLike | null {
  const HighlightCtor = (
    window as unknown as { Highlight?: new (...ranges: AbstractRange[]) => CssHighlightLike }
  ).Highlight;
  if (!HighlightCtor) return null;
  return new HighlightCtor(...ranges);
}
