/**
 * Zero-XSS ANSI SGR parser for live terminal logs:
 * - Supports 16-color, 256-color (38;5;n / 48;5;n), TrueColor RGB (38;2;r;g;b / 48;2;r;g;b),
 *   bold, dim, italic, underline, strikethrough.
 * - Supports OSC 8 hyperlinks and HTTP/HTTPS URL linkification across ANSI SGR boundaries
 *   (e.g. Vite's bolded port inside a colored URL).
 * - Strips non-color terminal control sequences (\x1b[2K, \x1b[1G, \x1b[?25l, etc.).
 * - Renders directly via DOM TextNodes and <span> elements (never uses innerHTML -> 100% XSS immune).
 */

import { findHttpUrls, normalizeExternalUrl } from "./url";

const ANSI_16_FG_PALETTE: readonly string[] = [
  "var(--ansi-0)",  // 0 black (theme-readable on canvas)
  "var(--ansi-1)",  // 1 red
  "var(--ansi-2)",  // 2 green
  "var(--ansi-3)",  // 3 yellow
  "var(--ansi-4)",  // 4 blue
  "var(--ansi-5)",  // 5 magenta
  "var(--ansi-6)",  // 6 cyan
  "var(--ansi-7)",  // 7 white (theme-readable on canvas)
  "var(--ansi-8)",  // 8 bright black
  "var(--ansi-9)",  // 9 bright red
  "var(--ansi-10)", // 10 bright green
  "var(--ansi-11)", // 11 bright yellow
  "var(--ansi-12)", // 12 bright blue
  "var(--ansi-13)", // 13 bright magenta
  "var(--ansi-14)", // 14 bright cyan
  "var(--ansi-15)", // 15 bright white (theme-readable on canvas)
];

const ANSI_16_BG_PALETTE: readonly string[] = [
  "var(--ansi-bg-0)",
  "var(--ansi-bg-1)",
  "var(--ansi-bg-2)",
  "var(--ansi-bg-3)",
  "var(--ansi-bg-4)",
  "var(--ansi-bg-5)",
  "var(--ansi-bg-6)",
  "var(--ansi-bg-7)",
  "var(--ansi-bg-8)",
  "var(--ansi-bg-9)",
  "var(--ansi-bg-10)",
  "var(--ansi-bg-11)",
  "var(--ansi-bg-12)",
  "var(--ansi-bg-13)",
  "var(--ansi-bg-14)",
  "var(--ansi-bg-15)",
];

interface AnsiColorSpec {
  ansiIndex: number | null;
  css: string;
}

function ansi16Color(index: number, isFg: boolean): AnsiColorSpec {
  return {
    ansiIndex: index,
    css: isFg ? ANSI_16_FG_PALETTE[index] : ANSI_16_BG_PALETTE[index],
  };
}

function ansi256ToColorSpec(code: number, isFg: boolean): AnsiColorSpec | null {
  if (code < 0 || code > 255) return null;
  if (code < 16) return ansi16Color(code, isFg);
  if (code >= 232) {
    const level = 8 + (code - 232) * 10;
    return { ansiIndex: null, css: `rgb(${level},${level},${level})` };
  }
  const idx = code - 16;
  const r = Math.floor(idx / 36);
  const g = Math.floor((idx % 36) / 6);
  const b = idx % 6;
  const map = (v: number) => (v === 0 ? 0 : 55 + v * 40);
  return { ansiIndex: null, css: `rgb(${map(r)},${map(g)},${map(b)})` };
}

interface SgrStyle {
  fg: AnsiColorSpec | null;
  bg: AnsiColorSpec | null;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  inverse: boolean;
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
    inverse: false,
  };
}

function hasAnyStyle(st: SgrStyle): boolean {
  return Boolean(
    st.fg || st.bg || st.bold || st.dim || st.italic || st.underline || st.strike || st.inverse
  );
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
      st.inverse = false;
    } else if (p === 1) {
      st.bold = true;
    } else if (p === 2) {
      st.dim = true;
    } else if (p === 3) {
      st.italic = true;
    } else if (p === 4) {
      st.underline = true;
    } else if (p === 7) {
      st.inverse = true;
    } else if (p === 9) {
      st.strike = true;
    } else if (p === 22) {
      st.bold = false;
      st.dim = false;
    } else if (p === 23) {
      st.italic = false;
    } else if (p === 24) {
      st.underline = false;
    } else if (p === 27) {
      st.inverse = false;
    } else if (p === 29) {
      st.strike = false;
    } else if (p >= 30 && p <= 37) {
      st.fg = ansi16Color(p - 30, true);
    } else if (p === 39) {
      st.fg = null;
    } else if (p >= 90 && p <= 97) {
      st.fg = ansi16Color(p - 90 + 8, true);
    } else if (p >= 40 && p <= 47) {
      st.bg = ansi16Color(p - 40, false);
    } else if (p === 49) {
      st.bg = null;
    } else if (p >= 100 && p <= 107) {
      st.bg = ansi16Color(p - 100 + 8, false);
    } else if (p === 38 || p === 48) {
      const isFg = p === 38;
      const mode = parts[i + 1];
      if (mode === 5 && i + 2 < parts.length) {
        const col = ansi256ToColorSpec(parts[i + 2], isFg);
        if (isFg) st.fg = col;
        else st.bg = col;
        i += 2;
      } else if (mode === 2 && i + 4 < parts.length) {
        const r = Math.min(255, Math.max(0, parts[i + 2] || 0));
        const g = Math.min(255, Math.max(0, parts[i + 3] || 0));
        const b = Math.min(255, Math.max(0, parts[i + 4] || 0));
        const col: AnsiColorSpec = { ansiIndex: null, css: `rgb(${r},${g},${b})` };
        if (isFg) st.fg = col;
        else st.bg = col;
        i += 4;
      }
    }
  }
}

// Matches CSI sequences (\x1b[...<final>), OSC sequences (\x1b]...BEL or ST), or 2-byte ESC codes
const ESC_TOKEN_RE = /\x1b(?:\[([0-?]*[ -/]*)(@|~|[A-Za-z])|\]([^\x07\x1b]*)(?:\x07|\x1b\\)|[@-Z\\-_])/g;

interface StyledRun {
  text: string;
  style: SgrStyle;
  oscUrl: string | null;
  start: number;
  end: number;
}

interface LinkSpan {
  start: number;
  end: number;
  raw: string;
  url: string;
}

function cloneStyle(st: SgrStyle): SgrStyle {
  return {
    fg: st.fg ? { ...st.fg } : null,
    bg: st.bg ? { ...st.bg } : null,
    bold: st.bold,
    dim: st.dim,
    italic: st.italic,
    underline: st.underline,
    strike: st.strike,
    inverse: st.inverse,
  };
}

function parseOsc8Url(oscBody: string): string | null {
  if (!oscBody.startsWith("8;")) return null;
  const secondSep = oscBody.indexOf(";", 2);
  if (secondSep < 0) return null;
  const rawHref = oscBody.slice(secondSep + 1);
  return rawHref ? normalizeExternalUrl(rawHref) : null;
}

function createLogLinkElement(url: string, rawText: string): HTMLSpanElement {
  const el = document.createElement("span");
  el.className = "log-link";
  el.dataset.url = url;
  const normalizedRaw = rawText.trim().replace(/^https?:\/\//i, (m) => m.toLowerCase());
  const sameDisplay = normalizedRaw === url || `${normalizedRaw}/` === url;
  el.title = sameDisplay
    ? `Ctrl + 左键在默认浏览器中打开\n${url}`
    : `Ctrl + 左键在默认浏览器中打开\n实际访问：${url}`;
  return el;
}

function collectLinkSpans(runs: StyledRun[], plainText: string): LinkSpan[] {
  const spans: LinkSpan[] = [];

  // 1. Collect explicit OSC 8 hyperlink spans first
  let activeOscUrl: string | null = null;
  let activeOscStart = 0;
  let activeOscEnd = 0;
  const flushOsc = () => {
    if (activeOscUrl && activeOscEnd > activeOscStart) {
      spans.push({
        start: activeOscStart,
        end: activeOscEnd,
        raw: plainText.slice(activeOscStart, activeOscEnd),
        url: activeOscUrl,
      });
    }
    activeOscUrl = null;
  };

  for (const run of runs) {
    if (run.oscUrl) {
      if (activeOscUrl === run.oscUrl && run.start === activeOscEnd) {
        activeOscEnd = run.end;
      } else {
        flushOsc();
        activeOscUrl = run.oscUrl;
        activeOscStart = run.start;
        activeOscEnd = run.end;
      }
    } else {
      flushOsc();
    }
  }
  flushOsc();

  // 2. Detect HTTP/HTTPS URLs on plain text (crossing ANSI SGR boundaries cleanly)
  const detected = findHttpUrls(plainText);
  if (detected.length > 0) {
    if (spans.length === 0) {
      return detected;
    }
    for (const m of detected) {
      const overlapsOsc = spans.some((s) => m.start < s.end && m.end > s.start);
      if (!overlapsOsc) {
        spans.push(m);
      }
    }
    spans.sort((a, b) => a.start - b.start);
  }

  return spans;
}

/**
 * Strip all ANSI / terminal escape codes to produce clean plain text (e.g., for clipboard export).
 */
export function stripAnsiText(raw: string): string {
  if (!raw.includes("\x1b")) return raw;
  return raw.replace(ESC_TOKEN_RE, "");
}

/**
 * Render an ANSI string into a safe DOM DocumentFragment (zero innerHTML, XSS-safe),
 * wrapping detected HTTP/HTTPS URLs and OSC 8 hyperlinks in `.log-link` elements while
 * preserving nested ANSI styling.
 */
export function renderAnsiToFragment(raw: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  const hasEsc = raw.includes("\x1b");
  const maybeLink = raw.includes("://");

  if (!hasEsc) {
    if (!maybeLink) {
      frag.appendChild(document.createTextNode(raw));
      return frag;
    }
    const urls = findHttpUrls(raw);
    if (urls.length === 0) {
      frag.appendChild(document.createTextNode(raw));
      return frag;
    }
    let cursor = 0;
    for (const u of urls) {
      if (u.start > cursor) {
        frag.appendChild(document.createTextNode(raw.slice(cursor, u.start)));
      }
      const linkEl = createLogLinkElement(u.url, u.raw);
      linkEl.textContent = u.raw;
      frag.appendChild(linkEl);
      cursor = u.end;
    }
    if (cursor < raw.length) {
      frag.appendChild(document.createTextNode(raw.slice(cursor)));
    }
    return frag;
  }

  if (!maybeLink) {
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

  // Full ANSI + link pass: parse styled runs, detect URLs on plain text, and wrap link spans
  // without breaking ANSI styles (such as Vite bolding the port number inside a cyan URL).
  const style = defaultStyle();
  const runs: StyledRun[] = [];
  let plainOffset = 0;
  let lastIdx = 0;
  let currentOscUrl: string | null = null;
  ESC_TOKEN_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = ESC_TOKEN_RE.exec(raw)) !== null) {
    if (match.index > lastIdx) {
      const text = raw.slice(lastIdx, match.index);
      runs.push({
        text,
        style: cloneStyle(style),
        oscUrl: currentOscUrl,
        start: plainOffset,
        end: plainOffset + text.length,
      });
      plainOffset += text.length;
    }

    const params = match[1];
    const finalByte = match[2];
    const oscBody = match[3];
    if (finalByte === "m" && params !== undefined) {
      applySgrParams(style, params);
    } else if (oscBody !== undefined && oscBody.startsWith("8;")) {
      currentOscUrl = parseOsc8Url(oscBody);
    }

    lastIdx = ESC_TOKEN_RE.lastIndex;
  }

  if (lastIdx < raw.length) {
    const text = raw.slice(lastIdx);
    runs.push({
      text,
      style: cloneStyle(style),
      oscUrl: currentOscUrl,
      start: plainOffset,
      end: plainOffset + text.length,
    });
  }

  if (runs.length === 0) return frag;

  const plainText = runs.map((r) => r.text).join("");
  const linkSpans = collectLinkSpans(runs, plainText);

  if (linkSpans.length === 0) {
    for (const run of runs) {
      appendStyledSegment(frag, run.text, run.style);
    }
    return frag;
  }

  let spanIdx = 0;
  let currentLinkEl: HTMLSpanElement | null = null;
  let currentSpanEnd = -1;

  for (const run of runs) {
    let cursor = run.start;
    while (cursor < run.end) {
      while (spanIdx < linkSpans.length && linkSpans[spanIdx].end <= cursor) {
        spanIdx++;
      }

      const span = spanIdx < linkSpans.length ? linkSpans[spanIdx] : null;
      if (span && cursor >= span.start && cursor < span.end) {
        if (!currentLinkEl || currentSpanEnd !== span.end) {
          currentLinkEl = createLogLinkElement(span.url, span.raw);
          currentSpanEnd = span.end;
          frag.appendChild(currentLinkEl);
        }
        const sliceEnd = Math.min(run.end, span.end);
        const subText = run.text.slice(cursor - run.start, sliceEnd - run.start);
        appendStyledSegment(currentLinkEl, subText, run.style);
        cursor = sliceEnd;
        if (cursor >= span.end) {
          currentLinkEl = null;
          currentSpanEnd = -1;
          spanIdx++;
        }
      } else {
        currentLinkEl = null;
        currentSpanEnd = -1;
        const nextBoundary = span ? Math.min(run.end, span.start) : run.end;
        const subText = run.text.slice(cursor - run.start, nextBoundary - run.start);
        appendStyledSegment(frag, subText, run.style);
        cursor = nextBoundary;
      }
    }
  }

  return frag;
}

function isLightAnsiBadgeSurface(ansiIndex: number): boolean {
  return ansiIndex === 7 || ansiIndex === 15;
}

function resolveNonInverseColors(
  fgSpec: AnsiColorSpec | null,
  bgSpec: AnsiColorSpec | null
): { fg: string | null; bg: string | null } {
  if (!bgSpec) {
    const fg = fgSpec
      ? fgSpec.ansiIndex !== null
        ? ANSI_16_FG_PALETTE[fgSpec.ansiIndex]
        : fgSpec.css
      : null;
    return { fg, bg: null };
  }

  const bgIdx = bgSpec.ansiIndex;
  const bg = bgIdx !== null ? ANSI_16_BG_PALETTE[bgIdx] : bgSpec.css;

  if (!fgSpec) {
    if (bgIdx !== null) {
      return {
        fg: isLightAnsiBadgeSurface(bgIdx)
          ? "var(--ansi-on-bg-dark)"
          : "var(--ansi-on-bg-light)",
        bg,
      };
    }
    return { fg: null, bg };
  }

  const fgIdx = fgSpec.ansiIndex;
  if (bgIdx !== null && fgIdx !== null) {
    if (isLightAnsiBadgeSurface(bgIdx)) {
      // Light badge surface (47m / 107m): dark neutral ink for black/white FG, or calibrated
      // saturated chromatic ink (>= 4.53:1 on #F6F8FB / #F8FAFC across dark & light themes).
      if (fgIdx === 0 || fgIdx === 7 || fgIdx === 8 || fgIdx === 15) {
        return { fg: "var(--ansi-on-bg-dark)", bg };
      }
      return { fg: ANSI_16_BG_PALETTE[fgIdx], bg };
    }

    // Dark/saturated badge surface (40m..46m, 100m..106m): CLI badges like Vitest/Chalk
    // `bgGreen.black` (`42;30m`) or `bgRed.white` (`41;37m`) require light badge ink for WCAG AA.
    if (
      fgIdx === 0 ||
      fgIdx === 7 ||
      fgIdx === 8 ||
      fgIdx === 15 ||
      fgIdx % 8 === bgIdx % 8
    ) {
      return { fg: "var(--ansi-on-bg-light)", bg };
    }

    // Two distinct chromatic ANSI-16 indices on a dark badge: fall back to high-contrast light ink
    return { fg: "var(--ansi-on-bg-light)", bg };
  }

  if (fgIdx !== null) {
    if (fgIdx === 0 || fgIdx === 8) {
      return { fg: "var(--ansi-on-bg-dark)", bg };
    }
    if (fgIdx === 7 || fgIdx === 15) {
      return { fg: "var(--ansi-on-bg-light)", bg };
    }
    return { fg: ANSI_16_FG_PALETTE[fgIdx], bg };
  }

  return { fg: fgSpec.css, bg };
}

function resolveEffectiveColors(st: SgrStyle): { fg: string | null; bg: string | null } {
  if (!st.inverse) {
    return resolveNonInverseColors(st.fg, st.bg);
  }

  // SGR 7 Reverse Video: swap foreground and background while maintaining WCAG AA legibility
  if (!st.fg && !st.bg) {
    return { fg: "var(--bg-canvas)", bg: "var(--text-primary)" };
  }
  if (st.fg && !st.bg) {
    if (st.fg.ansiIndex !== null) {
      return resolveNonInverseColors(null, st.fg);
    }
    return { fg: "var(--bg-canvas)", bg: st.fg.css };
  }
  if (!st.fg && st.bg) {
    return resolveNonInverseColors(st.bg, null);
  }
  return resolveNonInverseColors(st.bg, st.fg);
}

function appendStyledSegment(parent: Node, text: string, st: SgrStyle): void {
  if (!text) return;
  if (!hasAnyStyle(st)) {
    parent.appendChild(document.createTextNode(text));
    return;
  }

  const span = document.createElement("span");
  const { fg, bg } = resolveEffectiveColors(st);
  if (fg) span.style.color = fg;
  if (bg) span.style.backgroundColor = bg;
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
  parent.appendChild(span);
}
