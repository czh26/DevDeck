# DevDeck · UI 设计系统与视觉规范（v2.0 Apple HIG 莫兰迪七色版）

> **适用项目**：DevDeck — 面向 Windows 全栈开发者的极致轻量级本地开发控制台（Tauri v2 + Rust + 原生 HTML / CSS / TypeScript，零前端框架）。  
> **设计依据**：Apple Human Interface Guidelines（`design-principles.md`、`layout.md`、`color.md`、`dark-mode.md`、`typography.md`、`accessibility.md`、`sidebars.md`、`toolbars.md`、`buttons.md`、`windows.md`、`branding.md` 及 Tauri 跨平台译注 `cross-platform.md`）。  
> **视觉定稿**：统一采用 **方案 A（Apple HIG 极简全高双栏一体化布局）** 骨架，搭配 **7 套低饱和莫兰迪矿物色系主题**（**3 套深色 + 4 套浅色**，其中 3 组形成精准昼夜镜像）。

---

## 1. 设计原则与核心铁律

| 原则 | DevDeck 落地标准 | HIG 依据 |
| :--- | :--- | :--- |
| **克制配色 · 一色一义** | 全屏有且仅有 **1 枚突出主按钮（`.btn-prominent`）**；状态绿严格只代表运行中，且永远与图形符号 + 文字并存，绝不单独依赖颜色传递信息。 | `buttons.md › Style`<br>`color.md › Best practices` |
| **淡淡不抢眼 · 莫兰迪矿物美学** | 深色以**中性极夜霜黑（`#16161A` / `#0F0F12`）**、浅色以**柔和陶瓷微灰（`#EDF1F5` / `#F7F9FB`）**为沉静画布；主题色仅轻点于**侧栏左上角 6% 微光（深色）/ 侧栏微冷暖色相（浅色） + 选中项目卡左竖条与柔雾底 + 唯一主按钮**三处，拒绝高饱和霓虹炫光。 | `branding.md › Best practices`<br>`dark-mode.md › Dark Mode colors` |
| **无障碍底线（硬性数值）** | 所有 17pt 以下正文、次级文本、辅助文本、按钮文字与 ANSI 彩色日志对比度严格 **≥ 4.5:1**（WCAG AA）；桌面正文默认 `13px`，最小字号 `10px`，小字禁用 `Light/Thin` 字重；交互热区默认 `28×28px`，最小 `20×20px`。 | `accessibility.md › Vision & Mobility`<br>`typography.md › Ensuring legibility` |
| **去冗余壳层 · 禁绝底栏反模式** | 废弃旧版“顶部壳栏 + 右侧双行头栏”的叠床架屋，合并为**全高侧栏 + 单行一体化主工具栏**；彻底移除底部静态宣传状态栏；日志搜索与过滤控件上移至日志画布正上方，避免窗口下移时被桌面底边遮挡。 | `windows.md › Desktop (macOS)`<br>`layout.md › Desktop (macOS)` |
| **零框架性能与平台原生感** | 坚持原生 CSS Custom Properties（零 CSS-in-JS），主题切换仅变更 `<html data-theme="...">` 属性，0ms 瞬时生效；无全窗半透明 DWM 糊底与高频区 `backdrop-filter`，保证 Win10 / Win11 视觉 100% 一致且拖动缩放零掉帧。 | `cross-platform.md`<br>`liquid-glass.md › Tauri and Electron` |

---

## 2. 整体信息架构与空间布局规范

### 2.1 页面结构线框图

#### 常规桌面宽度（`≥ 1100px`，默认 `1240×800`）

```text
┌──────────────────────────┬───────────────────────────────────────────────────────────┐
│ [◫] [>_] DevDeck  [⚙][+] │  litang-grass-web                               —   □   × │
│                          │  ● 运行中 01:24:10   ⎇ main        [↻重启][IDE][目录][配置] [■ 停止] │
│ [   工作台   |  端口 21 ] │  D:\AAAPorject\VSCodeProjects\web\litang-grass-web        │
│ ┌──────────────────────┐ ├───────────────────────────────────────────────────────────┤
│ │ 🔍 筛选项目或分组... │ │ [ 实时日志 | Git 状态 | 终端 ]  [🔍 搜索日志(Ctrl+F)] ⚪仅看报错 ⚪自动滚动 🗑 📋 │
│ └──────────────────────┘ ├───────────────────────────────────────────────────────────┤
│ ⌄ 吐鲁番政协 (3)         │  VITE v6.1.0  ready in 284 ms                             │
│   ● turpan-cppcc-service │                                                           │
│     mvn spring-boot :8080│  ➜  Local:   http://localhost:8080/                       │
│   ○ turpan-cppcc-web:5181│  ➜  Network: http://192.168.1.18:8080/                    │
│   ○ turpan-cppcc-uniapp  │                                                           │
│                          │  [16:54:08] [INFO]  Proxy /api -> http://127.0.0.1:8081   │
│ ⌄ 理塘 (2)               │  [16:54:12] [HMR]   update /src/views/Dashboard.vue (14ms)│
│ ┃ ● litang-grass-web     │  [16:54:19] [WARN]  Deprecated Sass @import syntax        │
│ ┃   npm run dev     :8080│  [16:54:24] [INFO]  GET /api/v1/grass/metrics 200 OK      │
│   ○ litang-garss-service │                                                           │
│     java-service    :8080│  (纯色安静日志画布直抵窗口底部圆角，无底部营销状态栏)      │
└──────────────────────────┴───────────────────────────────────────────────────────────┘
```

#### 紧凑窗口宽度（`920px – 1099px`）

- 侧边栏收窄至 `224px`（并允许用户按 `Ctrl+B` 或点击左上角 `[◫]` 折叠侧边栏，主视口自动占满 100% 宽度，满足 `sidebars.md › Best practices`）；
- 顶栏中 `IDE`、`目录`、`设置` 在宽度受限时自动隐藏下方文字标签、保留 `28×28px` 图标热区与原生 Tooltip；
- 日志搜索框自适应压缩最小宽度至 `160px`，功能完整不丢失。

### 2.2 精确尺寸、间距与圆角阶梯

| 区域 / 规范项 | 规格值 | 说明 |
| :--- | :--- | :--- |
| 窗口默认 / 最小尺寸 | `1240×800` / `920×600` | 逻辑像素持久化（`ui-state.json`） |
| 左侧边栏宽度 | `248px`（紧凑 `224px`，折叠 `0px`） | 全高直贯顶底，右侧 `1px solid var(--border-subtle)` 分隔 |
| 侧栏头部区高度 | `48px` | 左 `[◫]` 折叠按钮 + `[>_] DevDeck` 精简标识 + 右 `[+]` 添加菜单（新建项目 / 新建分组） |
| 主工作区顶栏高度 | `68px`（可拖拽区 `data-tauri-drag-region`） | 顶部紧贴 `— □ ×` 窗口控制，左侧项目标题 + 状态/分支/路径，右侧单色动作 + 唯一主按钮 |
| 内联子视图 & 日志控制条 | `42px` | `实时日志 | Git 状态 | 终端` 段控 + 日志搜索 + 开关 + 清屏/复制 |
| 底部状态栏 | **移除（`0px`）** | 托盘极轻驻留说明移入「设置」页与系统托盘 Tooltip |
| 间距节奏（Spacing Scale） | `4 / 8 / 12 / 16 / 20px` | 组件内边距 `8–12px`，区域内边距 `16px`，分组间距 `16px` |
| 同心圆角（Concentric Radii） | 窗口 `12px` · 弹窗 `12px` · 选中卡 `8px` · 按钮/段控/输入框 `8px` · 小徽标 `6px` · 胶囊 `999px` | 遵循 `toolbars.md` 同心圆角规则（外圆角 = 内圆角 + 内边距） |

---

## 3. 字体排版与数字规范

### 3.1 字体栈（System UI + 等宽技术字）

```css
--font-sans: "Segoe UI Variable", "PingFang SC", "Microsoft YaHei UI", system-ui, -apple-system, sans-serif;
--font-mono: "Cascadia Code", "JetBrains Mono", "SF Mono", Consolas, monospace;
```

### 3.2 字阶表（遵循 macOS / 桌面 13pt 默认、10pt 最小规范）

| 层级 | 字号 / 行高 | 字重 | 字体 | 适用场景 |
| :--- | :--- | :--- | :--- | :--- |
| **项目标题（Title 2）** | `17px / 22px` | `600 (Semibold)` | `--font-sans` | 右侧顶栏当前激活项目名称 |
| **品牌标识 / 弹窗标题（Title 3）** | `15px / 20px` | `600 (Semibold)` | `--font-sans` | 侧栏 `DevDeck` 标识、Modal 标题 |
| **正文 / 项目名（Body）** | `13px / 18px` | `500 (Medium)` / `400` | `--font-sans` | 侧栏项目名、正文、段控标签、主按钮 |
| **终端日志正文（Log Mono）** | `12.5px / 19px` | `400 (Regular)` | `--font-mono` | 实时彩色日志流、`xterm.js`、Git 路径 |
| **次级控件 / 工具标签（Callout）** | `12px / 16px` | `500 (Medium)` | `--font-sans` | 分组标题、路径副标题、输入框、开关文字 |
| **状态胶囊 / 端口微标（Subhead）** | `11px / 14px` | `500 (Medium)` | `--font-mono` | `:8080` 端口号、`01:24:10` 运行时长、`main` 分支 |
| **极小辅助标注（Caption）** | `10.5px / 14px` | `500 (Medium)` | `--font-sans` | 图标按钮下方极简文字（`重启 / 停止 / IDE / 目录 / 设置`） |

> **等宽数字铁律**：所有端口号（`:8080`）、计数徽标（`21`）、运行时长（`01:24:10`）、进程 PID 与日志时间戳（`[16:54:08]`）必须开启 `font-variant-numeric: tabular-nums;`，防止每秒跳动抖动。

---

## 4. 七套莫兰迪主题色彩系统（3 深 + 4 浅）

### 4.1 主题矩阵与昼夜镜像关系

| 主题 ID | 展示名称 | 编号 | 外观 | 镜像配对 | 视觉性格 | 参考效果图 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `frost-crimson` | **极夜绯红** | `A-V6` | 深色 | ↔ `dusty-rose` (`V7-2`) | 徕卡 / Raycast 锐利红黑，冷峻有气场 | [v6-0-frost-crimson.jpg](./design-refs/v6-0-frost-crimson.jpg) |
| `mist-blue` | **霜雾灰蓝** | `V6-1` | 深色 | ↔ `cloud-blue` (`V7-1`) | 北欧莫兰迪雾蓝，冷静耐看零眩光 | [v6-1-mist-blue.jpg](./design-refs/v6-1-mist-blue.jpg) |
| `muted-sage` | **鼠尾草灰绿** | `V6-2` | 深色 | ↔ `pale-sage` (`V7-3`) | 莫兰迪灰豆绿，久看最舒缓护眼 | [v6-2-muted-sage.jpg](./design-refs/v6-2-muted-sage.jpg) |
| `cloud-blue` | **云雾灰蓝** | `V7-1` | 浅色 | ↔ `mist-blue` (`V6-1`) | 日间清透云雾冷灰蓝 | [v7-1-cloud-blue.jpg](./design-refs/v7-1-cloud-blue.jpg) |
| `dusty-rose` | **柔雾干枯玫瑰** | `V7-2` | 浅色 | ↔ `frost-crimson` (`A-V6`) | 出版物级灰调干枯玫瑰，克制雅致 | [v7-2-dusty-rose.jpg](./design-refs/v7-2-dusty-rose.jpg) |
| `pale-sage` | **浅灰鼠尾草** | `V7-3` | 浅色 | ↔ `muted-sage` (`V6-2`) | 清雅植物灰绿，日间久看不累 | [v7-3-pale-sage.jpg](./design-refs/v7-3-pale-sage.jpg) |
| `warm-oat` | **温润燕麦石膏** | `V7-4` | 浅色 | 独立暖浅护眼主题 | 低蓝光暖纸白 + 哑光暖驼棕 | [v7-4-warm-oat.jpg](./design-refs/v7-4-warm-oat.jpg) |

---

### 4.2 七套主题高清设计图索引

#### 深色家族（共用中性极夜霜黑底盘 `#16161A` / `#0F0F12`）

| A-V6 · 极夜绯红 (`frost-crimson`) | V6-1 · 霜雾灰蓝 (`mist-blue`) | V6-2 · 鼠尾草灰绿 (`muted-sage`) |
| :---: | :---: | :---: |
| ![A-V6 极夜绯红](./design-refs/v6-0-frost-crimson.jpg) | ![V6-1 霜雾灰蓝](./design-refs/v6-1-mist-blue.jpg) | ![V6-2 鼠尾草灰绿](./design-refs/v6-2-muted-sage.jpg) |

#### 浅色家族（共用柔和白瓷顶栏 + 防眩珍珠日志画布）

| V7-1 · 云雾灰蓝 (`cloud-blue`) | V7-2 · 柔雾干枯玫瑰 (`dusty-rose`) |
| :---: | :---: |
| ![V7-1 云雾灰蓝](./design-refs/v7-1-cloud-blue.jpg) | ![V7-2 柔雾干枯玫瑰](./design-refs/v7-2-dusty-rose.jpg) |

| V7-3 · 浅灰鼠尾草 (`pale-sage`) | V7-4 · 温润燕麦石膏 (`warm-oat`) |
| :---: | :---: |
| ![V7-3 浅灰鼠尾草](./design-refs/v7-3-pale-sage.jpg) | ![V7-4 温润燕麦石膏](./design-refs/v7-4-warm-oat.jpg) |

---

### 4.3 生产级 CSS Variables 规范（可直接落入 `src/styles/tokens.css`）

```css
/* ==========================================================================
   Shared Layout Rhythm & Typography Tokens
   ========================================================================== */
:root {
  --font-sans: "Segoe UI Variable", "PingFang SC", "Microsoft YaHei UI", system-ui, -apple-system, sans-serif;
  --font-mono: "Cascadia Code", "JetBrains Mono", "SF Mono", Consolas, monospace;

  --sidebar-width: 248px;
  --header-height: 68px;
  --subbar-height: 42px;

  --radius-xs: 6px;
  --radius-sm: 8px;
  --radius-md: 12px;
  --radius-pill: 999px;
}

/* ==========================================================================
   DARK BASE — Shared Neutral Frost-Obsidian Chassis (A-V6 / V6-1 / V6-2)
   ========================================================================== */
:root,
:root[data-theme="frost-crimson"],
:root[data-theme="mist-blue"],
:root[data-theme="muted-sage"] {
  color-scheme: dark;

  /* Surfaces */
  --bg-shell: #0f0f12;
  --bg-sidebar: #16161a;
  --bg-toolbar: #151519;
  --bg-subbar: #131317;
  --bg-canvas: #0f0f12;
  --bg-elevated: #25252b;
  --bg-track: #101014;
  --bg-input: #101014;
  --bg-hover: rgba(255, 255, 255, 0.055);
  --bg-overlay: #1a1a20;

  /* Hairline Borders & Shadows */
  --border-subtle: rgba(255, 255, 255, 0.08);
  --border-strong: rgba(255, 255, 255, 0.15);
  --specular-top: inset 0 1px 0 rgba(255, 255, 255, 0.10);
  --shadow-elevated: 0 2px 8px rgba(0, 0, 0, 0.36);
  --shadow-overlay: 0 18px 48px rgba(0, 0, 0, 0.62);

  /* Ink Hierarchy (WCAG AA Verified on #0F0F12 & #16161A) */
  --text-primary: #f7f7f9;     /* 17.89:1 on #0F0F12 */
  --text-secondary: #a4a4ae;   /*  7.75:1 on #0F0F12 */
  --text-muted: #82828d;       /*  5.04:1 on #0F0F12 | 4.75:1 on #16161A */

  /* Semantic Status Signals (Strictly Independent of Theme Accent) */
  --signal-running: #34d399;
  --signal-running-text: #4ade80;
  --signal-running-bg: #142b20;   /* 8.63:1 */
  --signal-warn: #fbbf24;
  --signal-warn-bg: rgba(251, 191, 36, 0.14);
  --signal-error: #fb7185;
  --signal-error-bg: rgba(251, 113, 133, 0.15);
  --dot-stopped: #5c5c66;

  /* Calibrated Dark ANSI 16-Color Terminal Palette (All Signals >= 4.64:1, Primary >= 7:1) */
  --ansi-0: #757c8a;  /* 4.64:1 */
  --ansi-1: #fb7185;  /* 7.11:1 */
  --ansi-2: #4ade80;  /* 10.98:1 */
  --ansi-3: #fbbf24;  /* 11.46:1 */
  --ansi-4: #81a9ff;
  --ansi-5: #c4b5fd;
  --ansi-6: #67e8f9;  /* 13.20:1 */
  --ansi-7: #e4e4e7;
  --ansi-8: #8b8b96;
  --ansi-9: #fda4af;
  --ansi-10: #86efac;
  --ansi-11: #fde68a;
  --ansi-12: #a5c4ff;
  --ansi-13: #ddd6fe;
  --ansi-14: #a5f3fc;
  --ansi-15: #ffffff;
}

/* Theme 1: A-V6 · 极夜绯红 (Frost Crimson) */
:root,
:root[data-theme="frost-crimson"] {
  --accent-primary: #e11d48;              /* #FFFFFF text: 4.70:1 */
  --accent-primary-hover: #be123c;
  --accent-fg: #ffffff;
  --accent-bar: #fb7185;
  --accent-soft: rgba(244, 63, 94, 0.16);
  --accent-soft-text: #f7f7f9;
  --sidebar-mist: radial-gradient(75% 24% at 18% 0%, rgba(244, 63, 94, 0.12) 0%, transparent 100%);
  --focus-ring: rgba(251, 113, 133, 0.65);
}

/* Theme 2: V6-1 · 霜雾灰蓝 (Mist Blue) */
:root[data-theme="mist-blue"] {
  --accent-primary: #4d74a8;              /* #FFFFFF text: 4.80:1 */
  --accent-primary-hover: #416596;
  --accent-fg: #ffffff;
  --accent-bar: #7fa4d4;
  --accent-soft: rgba(104, 142, 192, 0.16);
  --accent-soft-text: #f7f7f9;
  --sidebar-mist: radial-gradient(75% 24% at 18% 0%, rgba(127, 164, 212, 0.12) 0%, transparent 100%);
  --focus-ring: rgba(127, 164, 212, 0.65);
}

/* Theme 3: V6-2 · 鼠尾草灰绿 (Muted Sage) */
:root[data-theme="muted-sage"] {
  --accent-primary: #427562;              /* #FFFFFF text: 5.31:1 */
  --accent-primary-hover: #376554;
  --accent-fg: #ffffff;
  --accent-bar: #7db09b;
  --accent-soft: rgba(107, 158, 138, 0.16);
  --accent-soft-text: #f7f7f9;
  --sidebar-mist: radial-gradient(75% 24% at 18% 0%, rgba(125, 176, 155, 0.12) 0%, transparent 100%);
  --focus-ring: rgba(125, 176, 155, 0.65);
}

/* ==========================================================================
   LIGHT BASE — Shared Porcelain & Mist Chassis (V7-1 / V7-2 / V7-3 / V7-4)
   ========================================================================== */
:root[data-theme="cloud-blue"],
:root[data-theme="dusty-rose"],
:root[data-theme="pale-sage"],
:root[data-theme="warm-oat"] {
  color-scheme: light;

  /* Common Light Surfaces & Shadows */
  --bg-shell: #ffffff;
  --bg-toolbar: #ffffff;
  --bg-subbar: #ffffff;
  --bg-elevated: #ffffff;
  --bg-input: #ffffff;
  --bg-hover: rgba(24, 32, 38, 0.045);
  --bg-overlay: #ffffff;

  --border-subtle: rgba(24, 32, 38, 0.10);
  --border-strong: rgba(24, 32, 38, 0.18);
  --specular-top: inset 0 1px 0 rgba(255, 255, 255, 0.85);
  --shadow-elevated: 0 1px 3px rgba(24, 32, 38, 0.10), 0 1px 2px rgba(24, 32, 38, 0.06);
  --shadow-overlay: 0 16px 40px rgba(24, 32, 38, 0.14);

  /* Ink Hierarchy (WCAG AA Verified on #F7F9FB & Light Sidebars) */
  --text-primary: #182026;     /* 15.63:1 */
  --text-secondary: #4b5862;   /*  6.93:1 */
  --text-muted: #5c6973;       /*  4.97:1 on #EDF1F5 */

  /* Semantic Status Signals */
  --signal-running: #16a34a;
  --signal-running-text: #15803d;
  --signal-running-bg: #dcfce7;   /* 4.57:1 */
  --signal-warn: #b45309;
  --signal-warn-bg: #fef3c7;
  --signal-error: #be123c;
  --signal-error-bg: #ffe4e6;
  --dot-stopped: #9ca3af;
  --sidebar-mist: none;

  /* Calibrated Light ANSI 16-Color Foreground Palette (All Signals >= 4.75:1) */
  --ansi-0: #374151;
  --ansi-1: #be123c;  /* 6.08:1 */
  --ansi-2: #15803d;  /* 4.85:1 */
  --ansi-3: #b45309;  /* 4.86:1 */
  --ansi-4: #1d4ed8;  /* 6.48:1 */
  --ansi-5: #7e22ce;  /* 6.76:1 */
  --ansi-6: #0e7490;  /* 5.19:1 */
  --ansi-7: #1f2937;
  --ansi-8: #5c6470;  /* 5.46:1 */
  --ansi-9: #be123c;  /* 6.08:1 */
  --ansi-10: #15803d; /* 4.85:1 */
  --ansi-11: #b45309; /* 4.86:1 */
  --ansi-12: #2563eb; /* 4.85:1 */
  --ansi-13: #7e22ce; /* 6.76:1 */
  --ansi-14: #0e7490; /* 5.19:1 */
  --ansi-15: #111827;
}

/* Theme 4: V7-1 · 云雾灰蓝 (Cloud Slate Blue) */
:root[data-theme="cloud-blue"] {
  --bg-sidebar: #edf1f5;
  --bg-canvas: #f7f9fb;
  --bg-track: #dfe6ee;
  --accent-primary: #456b9e;              /* #FFFFFF text: 5.45:1 */
  --accent-primary-hover: #395b88;
  --accent-fg: #ffffff;
  --accent-bar: #4b72a6;
  --accent-soft: #dde8f3;
  --accent-soft-text: #263b54;            /* 9.21:1 on #DDE8F3 */
  --focus-ring: rgba(69, 107, 158, 0.45);
}

/* Theme 5: V7-2 · 柔雾干枯玫瑰 (Dusty Rose Quartz) */
:root[data-theme="dusty-rose"] {
  --bg-sidebar: #f2eeef;
  --bg-canvas: #f8f8f9;
  --bg-track: #e6dfe1;
  --accent-primary: #a6445a;              /* #FFFFFF text: 5.84:1 */
  --accent-primary-hover: #8f384c;
  --accent-fg: #ffffff;
  --accent-bar: #b0556a;
  --accent-soft: #f1e1e5;
  --accent-soft-text: #422129;            /* 11.24:1 on #F1E1E5 */
  --focus-ring: rgba(166, 68, 90, 0.45);
}

/* Theme 6: V7-3 · 浅灰鼠尾草 (Pale Sage Linen) */
:root[data-theme="pale-sage"] {
  --bg-sidebar: #edf2ef;
  --bg-canvas: #f6f9f7;
  --bg-track: #dfe8e3;
  --accent-primary: #3f7360;              /* #FFFFFF text: 5.48:1 */
  --accent-primary-hover: #336150;
  --accent-fg: #ffffff;
  --accent-bar: #497d6a;
  --accent-soft: #dcece4;
  --accent-soft-text: #1f3c32;            /* 9.80:1 on #DCECE4 */
  --focus-ring: rgba(63, 115, 96, 0.45);
}

/* Theme 7: V7-4 · 温润燕麦石膏 (Warm Oat & Taupe) */
:root[data-theme="warm-oat"] {
  --bg-shell: #fcfbf9;
  --bg-toolbar: #fcfbf9;
  --bg-subbar: #fcfbf9;
  --bg-sidebar: #f0eee9;
  --bg-canvas: #f7f6f2;
  --bg-track: #e4e0d8;
  --text-primary: #1c1b19;                /* 15.92:1 on #F7F6F2 */
  --text-secondary: #544f48;
  --text-muted: #69635b;
  --accent-primary: #7a6347;              /* #FFFFFF text: 5.67:1 */
  --accent-primary-hover: #675239;
  --accent-fg: #ffffff;
  --accent-bar: #8b7355;
  --accent-soft: #e9e2d7;
  --accent-soft-text: #352c22;            /* 10.64:1 on #E9E2D7 */
  --focus-ring: rgba(122, 99, 71, 0.45);
}
```

---

## 5. 核心组件交互与状态规范

### 5.1 侧边栏（Sidebar）
- **顶部栏**：左侧 `[◫]` 折叠侧栏按钮（`28×28px`，`Ctrl+B`）+ 单色极简 `[>_] DevDeck` 标识 + 右侧 `[+]` 按钮（点击展开轻量弹出菜单：`添加项目` / `新建分组`，替代旧版顶栏双按钮）。
- **视图段控**：`工作台` | `端口 21`（标准 Segmented Control，选中态用 `--bg-elevated` + `--shadow-elevated`）。
- **分组与项目行**：
  - 分组标题行默认仅显示折叠箭头、组名与数量（如 `吐鲁番政协 (3)`）；**「一键全启 / 一键全停 / 编辑分组」操作仅在鼠标悬停分组行或右键菜单时渐进显现**，消除静息态视觉噪点；
  - 选中项目行统一使用 `--accent-soft` 柔雾底 + 左侧 `3px` 实心 `--accent-bar` 竖条（`border-radius: 8px`）；
  - 侧栏底部严禁放置关键操作或统计栏（遵守 `sidebars.md › Desktop`）。

### 5.2 项目五态状态编码（拒绝“仅靠颜色”）

| 运行态 | 侧栏图标 | 顶栏胶囊文案 | 语义色 |
| :--- | :--- | :--- | :--- |
| `Stopped` | 实心灰圆 `○` (`--dot-stopped`) | `已停止` | 中性灰 |
| `Starting` | 旋转微环 / 脉动点 | `启动中…` | 主题柔色 / 琥珀 |
| `Running` | 实心绿点 `●` (`--signal-running`) | `● 运行中 01:24:10` | 翡翠绿（配运行时长） |
| `Stopping` | 淡出脉动点 | `停止中…` | 琥珀黄 |
| `Crashed` | 三角感叹图标 `▲` | `▲ 异常退出 (code)` | 警告绯红（`--signal-error`） |

### 5.3 主工作区顶栏与按钮预算
- **严格单主按钮规则**：
  - 当项目为 **`Stopped` / `Crashed`** 时：最右侧唯一突出按钮为 **`▶ 启动`**（使用 `--accent-primary` + `--accent-fg`）；
  - 当项目为 **`Running` / `Starting` / `Stopping`** 时：最右侧唯一突出按钮切换为 **`■ 停止`**；左侧 `重启`、`IDE`、`目录`、`配置` 全部收敛为无边框单色「图标 + 小字」工具栏动作（单按钮热区 `≥ 36×36px`），彻底消除色彩打架；日志与终端内打印的访问地址支持 `Ctrl + 左键` 直达外部浏览器。
- **窗口控制（Windows 无边框）**：`— □ ×` 固定位于最右上角（`32×28px`），关闭按钮悬停仅在 hover 时呈现红底白叉。

### 5.4 日志区、空状态与扩展面板一致性
- **内联控制条**：紧贴日志区正上方（`42px`），左段控 `实时日志 | Git 状态 | 终端`，右 `搜索日志 (Ctrl+F)` + 双标准 Toggle Switch（`仅看报错`、`自动滚动`）+ `复制报错` / `清屏` 图标按钮。
- **停止态空画面（Empty State）**：当项目已停止且无历史日志时，不再展示一片纯黑/纯白空白，而是居中呈现轻量引导卡片：显示即将执行的命令（如 `npm run dev`）、期望端口（`:8080`）与一句清晰提示「点击右上角 **启动** 或按 `Ctrl+R` 运行服务」。
- **扩展视图全主题适配**：
  - **端口监控表格**：复用 `--bg-canvas`、`--border-subtle` 与表头微抬升底色；危险操作（强杀进程）使用 `Destructive` 角色，Docker/WSL 宿主保护标签明确标识；
  - **Git 状态面板**：改动文件树与 SVG 提交泳道图跟随 `--text-*`、`--signal-*` 变量，在浅色主题下线条依然清晰；
  - **管理员 ConPTY 终端（`xterm.js`）**：切换主题时同步调用 `term.options.theme = buildXtermTheme(themeId)`，保证终端底色与 16 色 ANSI 字符无缝融入当前深/浅主题；
  - **弹窗（`<dialog>`）与右键菜单**：使用 `--bg-overlay` + `1px solid var(--border-strong)` + `--shadow-overlay`，底部主操作按钮遵循 `buttons.md › Role`（确认右侧主色，取消次级，不可逆操作配警告与取消）。

---

## 6. 无障碍、快捷键与 Tauri v2 工程接入约定

### 6.1 键盘导航与标准快捷键
- 所有可交互元素必须提供清晰键盘焦点环：`outline: 2px solid var(--focus-ring); outline-offset: 2px;`（仅 `:focus-visible` 触发，不污染鼠标点击）。
- 统一桌面快捷键：
  - `Ctrl+F`：聚焦当前子视图搜索框（日志搜索 / Git 文件筛选 / 端口过滤）
  - `Ctrl+B`：折叠 / 展开左侧项目边栏
  - `Ctrl+L`：清空当前日志视口
  - `Ctrl+R`：启动 / 重启当前选中项目（端口监控页为立即扫描）
  - `Ctrl+左键`：在系统默认浏览器中打开实时日志或内置终端中的 URL
  - `Esc`：关闭弹窗、右键菜单、添加菜单或提交文件抽屉（搜索框非空时优先清空输入）

### 6.2 系统无障碍媒体查询兜底
```css
@media (prefers-contrast: more) {
  :root {
    --border-subtle: var(--border-strong);
  }
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    transition-duration: 0.01ms !important;
    animation-duration: 0.01ms !important;
  }
}
```

### 6.3 Rust / Tauri v2 主题持久化与托盘唤醒零闪屏
1. **向后兼容配置（`src-tauri/src/config.rs`）**：
   - 在 `AppSettings` 中新增字段 `theme: String`（`#[serde(default = "default_theme")]`），合法值枚举：`frost-crimson | mist-blue | muted-sage | cloud-blue | dusty-rose | pale-sage | warm-oat`；未知旧值安全回退默认主题。
2. **托盘重建 WebView2 零闪白/闪黑（`src-tauri/src/lib.rs`）**：
   - 在 `show_or_rebuild_main_window` 中读取当前 `settings.theme`：
     - 深色家族（`frost-crimson / mist-blue / muted-sage`）→ 设置 `.theme(Some(Theme::Dark))` 与 `.background_color(Color(15, 15, 18, 255))`；
     - 浅色家族（`cloud-blue / dusty-rose / pale-sage`）→ 设置 `.theme(Some(Theme::Light))` 与 `.background_color(Color(255, 255, 255, 255))`（`warm-oat` 为 `Color(252, 251, 249, 255)`）；
   - 前端首帧渲染前同步写入 `document.documentElement.dataset.theme`，再触发 `reveal_main_window`，确保托盘 `< 80ms` 秒级唤醒全程零闪烁。
3. **设置页主题选择器**：
   - 在「设置」弹窗顶部新增可视化「外观主题」分区，分为 **深色莫兰迪（3 套）** 与 **浅色莫兰迪（4 套）** 两排色卡缩略块（展示侧栏色 + 画布色 + 强调色圆点），点击即刻实时预览整窗效果，点击「保存」原子落盘。
