/**
 * Zero-XSS ANSI SGR parser for live terminal logs:
 * - Supports 16-color, 256-color (38;5;n / 48;5;n), TrueColor RGB (38;2;r;g;b / 48;2;r;g;b),
 *   bold, dim, italic, underline, strikethrough.
 * - Strips non-color terminal control sequences (\x1b[2K, \x1b[1G, \x1b[?25l, OSC hyperlinks, etc.).
 * - Renders directly via DOM TextNodes and <span> elements (never uses innerHTML -> 100% XSS immune).
 */

const ANSI_16_PALETTE: readonly string[] = [
  "var(--ansi-0)",  // 0 black (readable on smoked glass dark bg)
  "var(--ansi-1)",  // 1 red
  "var(--ansi-2)",  // 2 green
  "var(--ansi-3)",  // 3 yellow
  "var(--ansi-4)",  // 4 blue
  "var(--ansi-5)",  // 5 magenta
  "var(--ansi-6)",  // 6 cyan
  "var(--ansi-7)",  // 7 white
  "var(--ansi-8)",  // 8 bright black
  "var(--ansi-9)",  // 9 bright red
  "var(--ansi-10)", // 10 bright green
  "var(--ansi-11)", // 11 bright yellow
  "var(--ansi-12)", // 12 bright blue
  "var(--ansi-13)", // 13 bright magenta
  "var(--ansi-14)", // 14 bright cyan
  "var(--ansi-15)", // 15 bright white
];

function ansi256ToCss(code: number): string {
  if (code < 0 || code > 255) return "";
  if (code < 16) return ANSI_16_PALETTE[code];
  if (code >= 232) {
    const level = 8 + (code - 232) * 10;
    return `rgb(${level},${level},${level})`;
  }
  const idx = code - 16;
  const r = Math.floor(idx / 36);
  const g = Math.floor((idx % 36) / 6);
  const b = idx % 6;
  const map = (v: number) => (v === 0 ? 0 : 55 + v * 40);
  return `rgb(${map(r)},${map(g)},${map(b)})`;
}

interface SgrStyle {
  fg: string | null;
  bg: string | null;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
}

function defaultStyle(): SgrStyle {
  return {
    fg: null,
    bg: null,
    bold: false,
    dim: false,
    italic: false,
    underline: false,
    strike: false,
  };
}

function hasAnyStyle(st: SgrStyle): boolean {
  return Boolean(st.fg || st.bg || st.bold || st.dim || st.italic || st.underline || st.strike);
}

function applySgrParams(st: SgrStyle, rawParams: string): void {
  const parts = rawParams === "" ? [0] : rawParams.split(";").map((s) => (s === "" ? 0 : parseInt(s, 10)));

  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (Number.isNaN(p)) continue;

    if (p === 0) {
      st.fg = null;
      st.bg = null;
      st.bold = false;
      st.dim = false;
      st.italic = false;
      st.underline = false;
      st.strike = false;
    } else if (p === 1) {
      st.bold = true;
    } else if (p === 2) {
      st.dim = true;
    } else if (p === 3) {
      st.italic = true;
    } else if (p === 4) {
      st.underline = true;
    } else if (p === 9) {
      st.strike = true;
    } else if (p === 22) {
      st.bold = false;
      st.dim = false;
    } else if (p === 23) {
      st.italic = false;
    } else if (p === 24) {
      st.underline = false;
    } else if (p === 29) {
      st.strike = false;
    } else if (p >= 30 && p <= 37) {
      st.fg = ANSI_16_PALETTE[p - 30];
    } else if (p === 39) {
      st.fg = null;
    } else if (p >= 90 && p <= 97) {
      st.fg = ANSI_16_PALETTE[p - 90 + 8];
    } else if (p >= 40 && p <= 47) {
      st.bg = ANSI_16_PALETTE[p - 40];
    } else if (p === 49) {
      st.bg = null;
    } else if (p >= 100 && p <= 107) {
      st.bg = ANSI_16_PALETTE[p - 100 + 8];
    } else if (p === 38 || p === 48) {
      const isFg = p === 38;
      const mode = parts[i + 1];
      if (mode === 5 && i + 2 < parts.length) {
        const col = ansi256ToCss(parts[i + 2]);
        if (isFg) st.fg = col;
        else st.bg = col;
        i += 2;
      } else if (mode === 2 && i + 4 < parts.length) {
        const r = Math.min(255, Math.max(0, parts[i + 2] || 0));
        const g = Math.min(255, Math.max(0, parts[i + 3] || 0));
        const b = Math.min(255, Math.max(0, parts[i + 4] || 0));
        const col = `rgb(${r},${g},${b})`;
        if (isFg) st.fg = col;
        else st.bg = col;
        i += 4;
      }
    }
  }
}

// Matches CSI sequences (\x1b[...<final>), OSC sequences (\x1b]...BEL or ST), or 2-byte ESC codes
const ESC_TOKEN_RE = /\x1b(?:\[([0-?]*[ -/]*)(@|~|[A-Za-z])|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

/**
 * Strip all ANSI / terminal escape codes to produce clean plain text (e.g., for clipboard export).
 */
export function stripAnsiText(raw: string): string {
  if (!raw.includes("\x1b")) return raw;
  return raw.replace(ESC_TOKEN_RE, "");
}

/**
 * Render an ANSI string into a safe DOM DocumentFragment (zero innerHTML, XSS-safe).
 */
export function renderAnsiToFragment(raw: string): DocumentFragment {
  const frag = document.createDocumentFragment();

  if (!raw.includes("\x1b")) {
    frag.appendChild(document.createTextNode(raw));
    return frag;
  }

  const style = defaultStyle();
  let lastIdx = 0;
  ESC_TOKEN_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = ESC_TOKEN_RE.exec(raw)) !== null) {
    if (match.index > lastIdx) {
      appendStyledSegment(frag, raw.slice(lastIdx, match.index), style);
    }

    const params = match[1];
    const finalByte = match[2];
    // Only interpret SGR (`m`) sequences as visual styles; drop cursor/erase/OSC control codes cleanly
    if (finalByte === "m" && params !== undefined) {
      applySgrParams(style, params);
    }

    lastIdx = ESC_TOKEN_RE.lastIndex;
  }

  if (lastIdx < raw.length) {
    appendStyledSegment(frag, raw.slice(lastIdx), style);
  }

  return frag;
}

function appendStyledSegment(frag: DocumentFragment, text: string, st: SgrStyle): void {
  if (!text) return;
  if (!hasAnyStyle(st)) {
    frag.appendChild(document.createTextNode(text));
    return;
  }

  const span = document.createElement("span");
  if (st.fg) span.style.color = st.fg;
  if (st.bg) span.style.backgroundColor = st.bg;
  if (st.bold) span.style.fontWeight = "600";
  if (st.dim) span.style.opacity = "0.72";
  if (st.italic) span.style.fontStyle = "italic";
  if (st.underline || st.strike) {
    const dec: string[] = [];
    if (st.underline) dec.push("underline");
    if (st.strike) dec.push("line-through");
    span.style.textDecoration = dec.join(" ");
  }
  span.textContent = text;
  frag.appendChild(span);
}
