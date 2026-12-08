import type { ITheme } from "@xterm/xterm";
import { api } from "../api/tauri";

export type ThemeId =
  | "frost-crimson"
  | "mist-blue"
  | "muted-sage"
  | "cloud-blue"
  | "dusty-rose"
  | "pale-sage"
  | "warm-oat";

export type ThemeAppearance = "dark" | "light";

export interface ThemeSwatchPreview {
  sidebarBg: string;
  toolbarBg: string;
  canvasBg: string;
  accent: string;
  accentBar: string;
  accentSoft: string;
  textPrimary: string;
  textMuted: string;
  border: string;
  mistGlow?: string;
}

export interface ThemeMeta {
  id: ThemeId;
  code: string;
  name: string;
  appearance: ThemeAppearance;
  mirrorId: ThemeId | null;
  tagline: string;
  isDefault?: boolean;
  preview: ThemeSwatchPreview;
}

export const DEFAULT_THEME_ID: ThemeId = "mist-blue";

export const THEME_CATALOG: readonly ThemeMeta[] = [
  {
    id: "frost-crimson",
    code: "A-V6",
    name: "极夜绯红",
    appearance: "dark",
    mirrorId: "dusty-rose",
    tagline: "极夜霜黑 · 锐利红黑",
    preview: {
      sidebarBg: "#17181d",
      toolbarBg: "#141419",
      canvasBg: "#0e0e11",
      accent: "#9c4a5c",
      accentBar: "#c47d8c",
      accentSoft: "#4e2731",
      textPrimary: "#f7f7f9",
      textMuted: "#848490",
      border: "rgba(255, 255, 255, 0.12)",
      mistGlow: "#98616e",
    },
  },
  {
    id: "mist-blue",
    code: "V6-1",
    name: "霜雾灰蓝",
    appearance: "dark",
    mirrorId: "cloud-blue",
    tagline: "北欧雾蓝 · 冷静耐看",
    isDefault: true,
    preview: {
      sidebarBg: "#17181d",
      toolbarBg: "#141419",
      canvasBg: "#0e0e11",
      accent: "#4d74a8",
      accentBar: "#82a2c9",
      accentSoft: "#3a4656",
      textPrimary: "#f7f7f9",
      textMuted: "#848490",
      border: "rgba(255, 255, 255, 0.12)",
      mistGlow: "#65829a",
    },
  },
  {
    id: "muted-sage",
    code: "V6-2",
    name: "鼠尾草灰绿",
    appearance: "dark",
    mirrorId: "pale-sage",
    tagline: "莫兰迪灰绿 · 久看护眼",
    preview: {
      sidebarBg: "#17181d",
      toolbarBg: "#141419",
      canvasBg: "#0e0e11",
      accent: "#427562",
      accentBar: "#74a998",
      accentSoft: "#41544e",
      textPrimary: "#f7f7f9",
      textMuted: "#848490",
      border: "rgba(255, 255, 255, 0.12)",
      mistGlow: "#799b8b",
    },
  },
  {
    id: "cloud-blue",
    code: "V7-1",
    name: "云雾灰蓝",
    appearance: "light",
    mirrorId: "mist-blue",
    tagline: "日间清透冷灰蓝",
    preview: {
      sidebarBg: "#edf1f5",
      toolbarBg: "#ffffff",
      canvasBg: "#f7f9fb",
      accent: "#456b9e",
      accentBar: "#4b72a6",
      accentSoft: "#dde8f3",
      textPrimary: "#182026",
      textMuted: "#5c6973",
      border: "rgba(24, 32, 38, 0.14)",
    },
  },
  {
    id: "dusty-rose",
    code: "V7-2",
    name: "柔雾干枯玫瑰",
    appearance: "light",
    mirrorId: "frost-crimson",
    tagline: "克制雅致干枯玫瑰",
    preview: {
      sidebarBg: "#f2eeef",
      toolbarBg: "#ffffff",
      canvasBg: "#f8f8f9",
      accent: "#a6445a",
      accentBar: "#b0556a",
      accentSoft: "#f1e1e5",
      textPrimary: "#182026",
      textMuted: "#5c6973",
      border: "rgba(24, 32, 38, 0.14)",
    },
  },
  {
    id: "pale-sage",
    code: "V7-3",
    name: "浅灰鼠尾草",
    appearance: "light",
    mirrorId: "muted-sage",
    tagline: "清雅植物灰绿浅色",
    preview: {
      sidebarBg: "#edf2ef",
      toolbarBg: "#ffffff",
      canvasBg: "#f6f9f7",
      accent: "#3f7360",
      accentBar: "#497d6a",
      accentSoft: "#dcece4",
      textPrimary: "#182026",
      textMuted: "#5c6973",
      border: "rgba(24, 32, 38, 0.14)",
    },
  },
  {
    id: "warm-oat",
    code: "V7-4",
    name: "温润燕麦石膏",
    appearance: "light",
    mirrorId: null,
    tagline: "低蓝光暖纸护眼",
    preview: {
      sidebarBg: "#f0eee9",
      toolbarBg: "#fcfbf9",
      canvasBg: "#f7f6f2",
      accent: "#7a6347",
      accentBar: "#8b7355",
      accentSoft: "#e9e2d7",
      textPrimary: "#1c1b19",
      textMuted: "#69635b",
      border: "rgba(24, 32, 38, 0.14)",
    },
  },
];

const THEME_BY_ID = new Map<ThemeId, ThemeMeta>(THEME_CATALOG.map((item) => [item.id, item]));

const DARK_ANSI_16 = {
  black: "#757c8a",
  red: "#fb7185",
  green: "#4ade80",
  yellow: "#fbbf24",
  blue: "#81a9ff",
  magenta: "#c4b5fd",
  cyan: "#67e8f9",
  white: "#e4e4e7",
  brightBlack: "#8b8b96",
  brightRed: "#fda4af",
  brightGreen: "#86efac",
  brightYellow: "#fde68a",
  brightBlue: "#a5c4ff",
  brightMagenta: "#ddd6fe",
  brightCyan: "#a5f3fc",
  brightWhite: "#ffffff",
} as const;

const LIGHT_ANSI_16 = {
  black: "#1f2937",
  red: "#be123c",
  green: "#15803d",
  yellow: "#b45309",
  blue: "#1d4ed8",
  magenta: "#7e22ce",
  cyan: "#0e7490",
  white: "#e2e8f0",
  brightBlack: "#5c6470",
  brightRed: "#be123c",
  brightGreen: "#15803d",
  brightYellow: "#b45309",
  brightBlue: "#2563eb",
  brightMagenta: "#7e22ce",
  brightCyan: "#0e7490",
  brightWhite: "#f8fafc",
} as const;

const XTERM_SELECTION_BY_THEME: Record<
  ThemeId,
  { active: string; inactive: string }
> = {
  "frost-crimson": {
    active: "rgba(196, 125, 140, 0.32)",
    inactive: "rgba(196, 125, 140, 0.16)",
  },
  "mist-blue": {
    active: "rgba(127, 164, 212, 0.32)",
    inactive: "rgba(127, 164, 212, 0.16)",
  },
  "muted-sage": {
    active: "rgba(125, 176, 155, 0.30)",
    inactive: "rgba(125, 176, 155, 0.16)",
  },
  "cloud-blue": {
    active: "rgba(69, 107, 158, 0.24)",
    inactive: "rgba(69, 107, 158, 0.13)",
  },
  "dusty-rose": {
    active: "rgba(166, 68, 90, 0.22)",
    inactive: "rgba(166, 68, 90, 0.12)",
  },
  "pale-sage": {
    active: "rgba(63, 115, 96, 0.24)",
    inactive: "rgba(63, 115, 96, 0.13)",
  },
  "warm-oat": {
    active: "rgba(122, 99, 71, 0.24)",
    inactive: "rgba(122, 99, 71, 0.13)",
  },
};

type ThemeListener = (themeId: ThemeId) => void;
const themeListeners = new Set<ThemeListener>();

let activeThemeId: ThemeId = normalizeThemeId(
  typeof document !== "undefined" ? document.documentElement.dataset.theme : DEFAULT_THEME_ID
);

export function normalizeThemeId(raw: string | null | undefined): ThemeId {
  const trimmed = (raw ?? "").trim() as ThemeId;
  return THEME_BY_ID.has(trimmed) ? trimmed : DEFAULT_THEME_ID;
}

export function getThemeMeta(themeId: string | null | undefined): ThemeMeta {
  return THEME_BY_ID.get(normalizeThemeId(themeId))!;
}

export function isLightTheme(themeId: string | null | undefined): boolean {
  return getThemeMeta(themeId).appearance === "light";
}

export function getCurrentThemeId(): ThemeId {
  return activeThemeId;
}

export function onThemeChange(fn: ThemeListener): () => void {
  themeListeners.add(fn);
  return () => themeListeners.delete(fn);
}

export function applyThemeToDocument(
  rawThemeId: string | null | undefined,
  opts?: { syncNativeWindow?: boolean }
): ThemeId {
  const next = normalizeThemeId(rawThemeId);
  const changed = next !== activeThemeId;
  activeThemeId = next;

  if (document.documentElement.dataset.theme !== next) {
    document.documentElement.dataset.theme = next;
  }

  if (opts?.syncNativeWindow) {
    void api.setWindowTheme(next).catch(() => {});
  }

  if (changed) {
    for (const fn of themeListeners) {
      fn(next);
    }
  }

  return next;
}

export function buildXtermTheme(rawThemeId: string | null | undefined): ITheme {
  const meta = getThemeMeta(rawThemeId);
  const palette = meta.appearance === "light" ? LIGHT_ANSI_16 : DARK_ANSI_16;
  const sel = XTERM_SELECTION_BY_THEME[meta.id];

  return {
    background: meta.preview.canvasBg,
    foreground: meta.preview.textPrimary,
    cursor: meta.preview.accentBar,
    cursorAccent: meta.preview.canvasBg,
    selectionBackground: sel.active,
    selectionInactiveBackground: sel.inactive,
    ...palette,
  };
}
