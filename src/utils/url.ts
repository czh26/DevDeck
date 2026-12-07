export interface UrlMatch {
  start: number;
  end: number;
  raw: string;
  url: string;
}

const HTTP_URL_RE =
  /(?<![A-Za-z0-9_])https?:\/\/(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?)*)(?::\d{1,5})?(?:[/?#][^\s"'<>`\\，。；：！？（）【】《》「」『』、]*)?/gi;

const WILDCARD_BIND_HOST_RE =
  /^(https?:\/\/)(?:0\.0\.0\.0|\[::\]|\[0:0:0:0:0:0:0:0\])(?=[:/?#]|$)/i;

function trimTrailingPunctuation(raw: string): string {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1];
    if (ch === "." || ch === "," || ch === ";" || ch === ":" || ch === "!" || ch === "?") {
      end--;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      const open = ch === ")" ? "(" : ch === "]" ? "[" : "{";
      let opens = 0;
      let closes = 0;
      for (let i = 0; i < end; i++) {
        const c = raw[i];
        if (c === open) opens++;
        else if (c === ch) closes++;
      }
      if (closes > opens) {
        end--;
        continue;
      }
    }
    break;
  }
  return raw.slice(0, end);
}

/**
 * Validate and normalize an HTTP/HTTPS URL for safe opening in the system default browser.
 * Wildcard bind hosts (`0.0.0.0`, `[::]`, `[0:0:0:0:0:0:0:0]`) are rewritten to `localhost`.
 */
export function normalizeExternalUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  const rewritten = trimmed
    .replace(/^https?:\/\//i, (m) => m.toLowerCase())
    .replace(WILDCARD_BIND_HOST_RE, "$1localhost");

  try {
    const parsed = new URL(rewritten);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (!parsed.hostname) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Find all valid `http://` and `https://` URLs within plain text,
 * trimming surrounding punctuation and unbalanced closing delimiters.
 */
export function findHttpUrls(text: string): UrlMatch[] {
  if (!text.includes("://")) return [];

  const matches: UrlMatch[] = [];
  HTTP_URL_RE.lastIndex = 0;

  let m: RegExpExecArray | null;
  while ((m = HTTP_URL_RE.exec(text)) !== null) {
    const cleaned = trimTrailingPunctuation(m[0]);
    if (!cleaned) continue;
    const normalized = normalizeExternalUrl(cleaned);
    if (!normalized) continue;
    matches.push({
      start: m.index,
      end: m.index + cleaned.length,
      raw: cleaned,
      url: normalized,
    });
  }

  return matches;
}
