use chrono::Local;
use encoding_rs::GBK;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::sync::OnceLock;

pub const MAX_SINGLE_LINE_BYTES: usize = 4096;
pub const TRUNCATION_MARKER: &str = " [...单行超 4KB 已截断]";

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum LogStream {
    Stdout,
    Stderr,
    System,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum LogLevel {
    Info,
    Warn,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LogLine {
    pub seq: u64,
    pub timestamp: String,
    pub stream: LogStream,
    pub level: LogLevel,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum LogStreamPayload {
    Snapshot {
        lines: Vec<LogLine>,
        #[serde(rename = "latestSeq")]
        latest_seq: u64,
    },
    Append {
        lines: Vec<LogLine>,
    },
    ReplaceLine {
        line: LogLine,
    },
    Clear,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedChunkEvent {
    pub text: String,
    pub replace_last: bool,
    pub is_final_line: bool,
}

/// Stateful per-stream byte decoder:
/// - Line-level UTF-8 -> GBK fallback decoding (never splits UTF-8 multi-byte chars across reads)
/// - Cross-chunk CRLF (`\r` at end of read 1 + `\n` at start of read 2) merging via `pending_cr`
/// - Isolated `\r` & 80ms progress flush via `ReplaceLine`
/// - O(1) memory `discarding_until_newline` cap once a single line hits 4096 bytes
#[derive(Debug, Default)]
pub struct LineDecoder {
    buf: Vec<u8>,
    pending_cr: bool,
    awaiting_lf_after_flushed_cr: bool,
    discarding_until_newline: bool,
    emitted_in_place: bool,
}

impl LineDecoder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn has_pending_data(&self) -> bool {
        !self.buf.is_empty() || self.pending_cr
    }

    /// Feed raw bytes read from an Overlapped named pipe.
    pub fn push_bytes(&mut self, chunk: &[u8]) -> Vec<DecodedChunkEvent> {
        let mut events = Vec::new();
        let mut idx = 0;

        while idx < chunk.len() {
            let b = chunk[idx];

            // Handle state carried over from a trailing `\r` in a previous chunk
            if self.pending_cr {
                self.pending_cr = false;
                if b == b'\n' {
                    // Cross-chunk `\r\n` completed!
                    idx += 1;
                    if self.discarding_until_newline {
                        self.discarding_until_newline = false;
                        self.emitted_in_place = false;
                        self.awaiting_lf_after_flushed_cr = false;
                        continue;
                    }
                    if self.awaiting_lf_after_flushed_cr {
                        // Already emitted before timeout; finalize line cleanly without duplicating
                        self.awaiting_lf_after_flushed_cr = false;
                        self.emitted_in_place = false;
                        continue;
                    }
                    let text = decode_line_bytes(&self.buf, false);
                    self.buf.clear();
                    events.push(DecodedChunkEvent {
                        text,
                        replace_last: self.emitted_in_place,
                        is_final_line: true,
                    });
                    self.emitted_in_place = false;
                    continue;
                } else {
                    // The previous `\r` was an isolated carriage return (in-place progress refresh)
                    self.awaiting_lf_after_flushed_cr = false;
                    if self.discarding_until_newline {
                        // Carriage return after a discarded >4KB segment resets line only on \n,
                        // keep discarding until actual \n to maintain O(1) bound against spam.
                    } else if !self.buf.is_empty() {
                        let text = decode_line_bytes(&self.buf, false);
                        self.buf.clear();
                        events.push(DecodedChunkEvent {
                            text,
                            replace_last: self.emitted_in_place,
                            is_final_line: false,
                        });
                        self.emitted_in_place = true;
                    }
                    // Fall through to process current byte `b`
                }
            }

            // O(1) memory discard mode until actual `\n`
            if self.discarding_until_newline {
                if let Some(pos) = chunk[idx..].iter().position(|&c| c == b'\n') {
                    idx += pos + 1;
                    self.discarding_until_newline = false;
                    self.emitted_in_place = false;
                    self.awaiting_lf_after_flushed_cr = false;
                    continue;
                } else {
                    // Skip the entire rest of this chunk in O(1) memory
                    break;
                }
            }

            match b {
                b'\n' => {
                    idx += 1;
                    let text = decode_line_bytes(&self.buf, false);
                    self.buf.clear();
                    events.push(DecodedChunkEvent {
                        text,
                        replace_last: self.emitted_in_place,
                        is_final_line: true,
                    });
                    self.emitted_in_place = false;
                }
                b'\r' => {
                    idx += 1;
                    if idx < chunk.len() {
                        if chunk[idx] == b'\n' {
                            // Standard `\r\n` inside same chunk
                            idx += 1;
                            let text = decode_line_bytes(&self.buf, false);
                            self.buf.clear();
                            events.push(DecodedChunkEvent {
                                text,
                                replace_last: self.emitted_in_place,
                                is_final_line: true,
                            });
                            self.emitted_in_place = false;
                        } else {
                            // Isolated `\r` inside same chunk -> emit progress update in place
                            if !self.buf.is_empty() {
                                let text = decode_line_bytes(&self.buf, false);
                                self.buf.clear();
                                events.push(DecodedChunkEvent {
                                    text,
                                    replace_last: self.emitted_in_place,
                                    is_final_line: false,
                                });
                                self.emitted_in_place = true;
                            }
                        }
                    } else {
                        // `\r` is the last byte in this chunk; defer decision to next chunk or 80ms timeout
                        self.pending_cr = true;
                    }
                }
                _ => {
                    // Copy contiguous non-CR/LF bytes up to remaining 4KB capacity
                    let slice = &chunk[idx..];
                    let next_ctl = slice
                        .iter()
                        .position(|&c| c == b'\n' || c == b'\r')
                        .unwrap_or(slice.len());
                    let remaining_cap = MAX_SINGLE_LINE_BYTES.saturating_sub(self.buf.len());

                    if next_ctl < remaining_cap {
                        self.buf.extend_from_slice(&slice[..next_ctl]);
                        idx += next_ctl;
                    } else {
                        // Line hits or exceeds 4096 bytes -> decode immediately with truncation marker
                        // and enter O(1) `discarding_until_newline` mode!
                        self.buf.extend_from_slice(&slice[..remaining_cap]);
                        idx += remaining_cap;

                        // Check if the very next byte happens to be `\n` or `\r\n` (exact 4096-byte line)
                        if idx < chunk.len() && chunk[idx] == b'\n' {
                            // Exactly 4096 bytes followed immediately by \n -> not truncated
                            continue;
                        }
                        if idx + 1 < chunk.len() && chunk[idx] == b'\r' && chunk[idx + 1] == b'\n' {
                            continue;
                        }

                        let mut text = decode_line_bytes(&self.buf, true);
                        text.push_str(TRUNCATION_MARKER);
                        self.buf.clear();
                        events.push(DecodedChunkEvent {
                            text,
                            replace_last: self.emitted_in_place,
                            is_final_line: true,
                        });
                        self.emitted_in_place = false;
                        self.discarding_until_newline = true;
                    }
                }
            }
        }

        events
    }

    /// Triggered after ~80ms with no newline so progress bars / unbuffered prompts display live.
    pub fn flush_progress_timeout(&mut self) -> Option<DecodedChunkEvent> {
        if self.discarding_until_newline {
            return None;
        }
        if self.pending_cr {
            if !self.buf.is_empty() {
                let text = decode_line_bytes(&self.buf, false);
                self.buf.clear();
                let replace = self.emitted_in_place;
                self.emitted_in_place = true;
                self.awaiting_lf_after_flushed_cr = true;
                return Some(DecodedChunkEvent {
                    text,
                    replace_last: replace,
                    is_final_line: false,
                });
            }
            return None;
        }
        if !self.buf.is_empty() {
            // Preview without clearing `buf`, so subsequent bytes append cleanly via ReplaceLine
            let text = decode_line_bytes(&self.buf, false);
            let replace = self.emitted_in_place;
            self.emitted_in_place = true;
            return Some(DecodedChunkEvent {
                text,
                replace_last: replace,
                is_final_line: false,
            });
        }
        None
    }

    /// Flush any remaining bytes upon pipe EOF.
    pub fn finish(&mut self) -> Option<DecodedChunkEvent> {
        if self.discarding_until_newline {
            self.discarding_until_newline = false;
            return None;
        }
        if !self.buf.is_empty() {
            let text = decode_line_bytes(&self.buf, false);
            self.buf.clear();
            let replace = self.emitted_in_place;
            self.emitted_in_place = false;
            self.pending_cr = false;
            return Some(DecodedChunkEvent {
                text,
                replace_last: replace,
                is_final_line: true,
            });
        }
        None
    }
}

/// Zero-overhead UTF-8 primary decoder with automatic GBK fallback.
/// When `truncated_at_limit == true`, preserves valid UTF-8 prefix if cut mid-codepoint at byte 4096.
pub fn decode_line_bytes(bytes: &[u8], truncated_at_limit: bool) -> String {
    match std::str::from_utf8(bytes) {
        Ok(s) => s.to_string(),
        Err(err) => {
            // If truncated right at 4KB boundary inside a trailing multi-byte UTF-8 sequence,
            // keep valid UTF-8 instead of misinterpreting the whole line as GBK!
            if truncated_at_limit
                && err.error_len().is_none()
                && err.valid_up_to() >= bytes.len().saturating_sub(3)
                && err.valid_up_to() > 0
            {
                return std::str::from_utf8(&bytes[..err.valid_up_to()])
                    .unwrap_or("")
                    .to_string();
            }
            let (cow, _, _) = GBK.decode(bytes);
            cow.into_owned()
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BuildProgress {
    /// "building" | "ready" | "error"
    pub phase: String,
    /// 0..=100 (`None` when indeterminate before first percentage or non-% bundlers like Vite/Next)
    pub percent: Option<u8>,
    /// Concise human-readable stage text (e.g. "正在构建模块 (1258/1326)")
    pub stage: String,
    /// Optional short active file / elapsed time detail
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BuildSignal {
    Started {
        stage: String,
    },
    Progress {
        percent: u8,
        stage: String,
        detail: Option<String>,
    },
    Completed {
        detail: Option<String>,
    },
    Failed {
        detail: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConflictHint {
    AddressInUse(Option<u16>),
    WinNatReserved(Option<u16>),
}

#[derive(Debug, Clone, Default)]
pub struct LineInsight {
    pub detected_url: Option<String>,
    pub detected_port: Option<u16>,
    pub detected_scheme: Option<String>,
    pub conflict_hint: Option<ConflictHint>,
    pub build_signal: Option<BuildSignal>,
    /// True for noisy bundler progress tick lines (e.g. `<s> [webpack.Progress] 67% ...`)
    /// that should update the visual progress bar instead of flooding the log viewport.
    pub suppress_log: bool,
}

/// Strip ANSI CSI / OSC / SGR escape sequences cleanly for accurate regex extraction.
pub fn strip_ansi(input: &str) -> String {
    static ANSI_RE: OnceLock<Regex> = OnceLock::new();
    let re = ANSI_RE.get_or_init(|| {
        Regex::new(r"\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])").unwrap()
    });
    re.replace_all(input, "").into_owned()
}

/// Fast byte-level pre-filter -> full ANSI strip -> URL, conflict & bundler progress extraction.
pub fn extract_line_insight(raw_text: &str) -> LineInsight {
    let mut insight = LineInsight::default();

    let lower_fast = raw_text.to_ascii_lowercase();
    let maybe_url = lower_fast.contains("http://") || lower_fast.contains("https://");
    let maybe_conflict = lower_fast.contains("eaddrinuse")
        || lower_fast.contains("eacces")
        || lower_fast.contains("10013")
        || lower_fast.contains("already in use")
        || lower_fast.contains("address in use")
        || lower_fast.contains("forbidden by its access permissions");
    let maybe_progress_or_build = raw_text.contains('%')
        || lower_fast.contains("progress")
        || lower_fast.contains("compil")
        || lower_fast.contains("starting")
        || lower_fast.contains("building...")
        || lower_fast.contains("bundling...")
        || lower_fast.contains("webpack")
        || lower_fast.contains("rspack")
        || lower_fast.contains("vite")
        || lower_fast.contains("next.js")
        || lower_fast.contains("ready in")
        || lower_fast.contains("built in")
        || lower_fast.contains("app running at")
        || lower_fast.contains("bundle generation")
        || lower_fast.contains("build failed");

    if !maybe_url && !maybe_conflict && !maybe_progress_or_build {
        return insight;
    }

    let clean = strip_ansi(raw_text);

    if maybe_progress_or_build {
        if let Some((signal, suppress)) = parse_build_signal(&clean) {
            insight.build_signal = Some(signal);
            insight.suppress_log = suppress;
        }
    }

    // Do not try to extract URLs/conflicts from suppressed bundler progress frames
    if insight.suppress_log {
        return insight;
    }

    if maybe_url {
        static URL_RE: OnceLock<Regex> = OnceLock::new();
        let url_re = URL_RE.get_or_init(|| {
            Regex::new(
                r#"(?i)(https?)://(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::\]|(?:\d{1,3}\.){3}\d{1,3}):(\d{2,5})(/[^\s"'<>)\]]*)?"#,
            )
            .unwrap()
        });

        // Prefer localhost / 127.0.0.1 / 0.0.0.0 / [::] over arbitrary LAN IPs if multiple URLs appear on one line
        let mut best_match: Option<(bool, String, u16, String)> = None;
        for cap in url_re.captures_iter(&clean) {
            let scheme = cap.get(1).map(|m| m.as_str().to_ascii_lowercase()).unwrap_or_else(|| "http".into());
            let host = cap.get(2).map(|m| m.as_str()).unwrap_or("localhost");
            let port_ok = cap.get(3).and_then(|m| m.as_str().parse::<u16>().ok());
            let path = cap.get(4).map(|m| m.as_str()).unwrap_or("");
            if let Some(port) = port_ok {
                let is_local_or_wildcard = host.eq_ignore_ascii_case("localhost")
                    || host == "127.0.0.1"
                    || host == "0.0.0.0"
                    || host == "[::]";
                let rewritten_host = if host == "0.0.0.0" || host == "[::]" {
                    "localhost"
                } else {
                    host
                };
                let full = format!("{}://{}:{}{}", scheme, rewritten_host, port, path);
                if best_match.is_none() || (is_local_or_wildcard && !best_match.as_ref().unwrap().0) {
                    best_match = Some((is_local_or_wildcard, full, port, scheme));
                }
            }
        }

        if let Some((_, url, port, scheme)) = best_match {
            insight.detected_url = Some(url);
            insight.detected_port = Some(port);
            insight.detected_scheme = Some(scheme);
        }
    }

    if maybe_conflict {
        let clean_lower = clean.to_ascii_lowercase();
        let port = extract_conflict_port(&clean);
        if clean_lower.contains("eacces")
            || clean_lower.contains("10013")
            || clean_lower.contains("forbidden by its access permissions")
        {
            insight.conflict_hint = Some(ConflictHint::WinNatReserved(port));
        } else if clean_lower.contains("eaddrinuse")
            || clean_lower.contains("already in use")
            || clean_lower.contains("address in use")
        {
            insight.conflict_hint = Some(ConflictHint::AddressInUse(port));
        }
    }

    insight
}

fn extract_conflict_port(clean: &str) -> Option<u16> {
    static CONFLICT_PORT_RE: OnceLock<Regex> = OnceLock::new();
    let re = CONFLICT_PORT_RE.get_or_init(|| {
        Regex::new(r"(?i)(?:port\s+|:\s*|127\.0\.0\.1:|0\.0\.0\.0:|:::)(\d{2,5})\b").unwrap()
    });
    re.captures(clean)
        .and_then(|c| c.get(1))
        .and_then(|m| m.as_str().parse::<u16>().ok())
}

/// Detect frontend bundler startup/compilation progress, completion, and failure signals.
/// Returns `Some((signal, suppress_log))` where `suppress_log == true` absorbs repetitive
/// progress ticks (`<s> [webpack.Progress] 67% building ...`) into the visual progress bar.
pub fn parse_build_signal(clean: &str) -> Option<(BuildSignal, bool)> {
    let trimmed = clean.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();

    // 1. Explicit Webpack / Rspack / ProgressPlugin tick lines (suppress from log stream!)
    // Examples:
    //   "<s> [webpack.Progress] 67% building 1258/1326 modules 63 active D:\...\brush.js"
    //   "<s> [webpack.Progress] 100%"
    //   "67% building 540/560 modules 20 active ..."
    //   "● Client █████████░░░░░░ 45% (building ...)"
    if let Some((pct, rest)) = extract_bundler_progress_tick(trimmed, &lower) {
        let (stage, detail) = format_bundler_progress_stage(pct, rest);
        return Some((
            BuildSignal::Progress {
                percent: pct,
                stage,
                detail,
            },
            true,
        ));
    }

    // 2. Build failure signals (keep in log, mark progress bar as error, prevent auto-open)
    if lower.contains("failed to compile")
        || lower.contains("compilation failed")
        || lower.contains("build failed")
        || is_webpack_compiled_with_errors(&lower)
    {
        return Some((
            BuildSignal::Failed {
                detail: Some(truncate_chars(trimmed, 96)),
            },
            false,
        ));
    }

    // 3. Build / dev-server completion signals (keep in log, jump progress bar to 100% ready!)
    if lower.contains("compiled successfully")
        || is_compiled_with_warnings(&lower)
        || lower.contains("browser application bundle generation complete")
        || is_vite_or_next_ready(&lower)
        || lower.contains("app running at:")
    {
        let duration = extract_build_duration(trimmed);
        let detail = if is_compiled_with_warnings(&lower) {
            match duration {
                Some(d) => Some(format!("耗时 {} · 含警告", d)),
                None => Some("编译完成（含警告）".into()),
            }
        } else {
            duration.map(|d| format!("耗时 {}", d))
        };
        return Some((BuildSignal::Completed { detail }, false));
    }

    // 4. Dev-server / bundler start-of-build banners (arm waiting gate so early port bind won't open browser!)
    if lower.contains("starting development server")
        || lower.contains("starting the development server")
        || lower.contains("[webpack-dev-server] project is running at")
        || lower.contains("generating browser application bundles")
        || lower.contains("▲ next.js")
        || (lower.contains("starting...") && (trimmed.contains('✓') || lower.starts_with("starting...")))
        || is_wait_compiling_banner(&lower)
    {
        let stage = if lower.contains("compiling") {
            "正在编译构建...".to_string()
        } else if lower.contains("next.js") {
            "正在启动 Next.js 开发服务...".to_string()
        } else if lower.contains("bundle") {
            "正在生成前端构建包...".to_string()
        } else {
            "正在启动并编译前端服务...".to_string()
        };
        return Some((BuildSignal::Started { stage }, false));
    }

    None
}

fn extract_bundler_progress_tick<'a>(trimmed: &'a str, lower: &str) -> Option<(u8, &'a str)> {
    // Pattern A: explicit `[webpack.Progress]` or `[rspack.Progress]` prefix
    if lower.contains("[webpack.progress]") || lower.contains("[rspack.progress]") {
        static PROG_RE: OnceLock<Regex> = OnceLock::new();
        let re = PROG_RE.get_or_init(|| {
            Regex::new(r"(?i)\[(?:webpack|rspack)\.progress\]\s*(\d{1,3})%(.*)$").unwrap()
        });
        if let Some(cap) = re.captures(trimmed) {
            let pct = cap.get(1)?.as_str().parse::<u16>().ok()?.min(100) as u8;
            let rest = cap.get(2).map(|m| m.as_str().trim()).unwrap_or("");
            return Some((pct, rest));
        }
    }

    // Pattern B: bare Webpack 4 / vue-cli-service progress without `[webpack.Progress]` tag:
    // e.g. "67% building 1258/1326 modules 63 active ..." or "98% after emitting CopyPlugin"
    static BARE_WEBPACK_RE: OnceLock<Regex> = OnceLock::new();
    let bare_re = BARE_WEBPACK_RE.get_or_init(|| {
        Regex::new(
            r"^(?:<s>\s*|<i>\s*)?(\d{1,3})%\s+((?:setup|before|compil|building|finish|seal|optimiz|chunk|module|hashing|asset|emitting|after\s+|done|record|processing|resolve).*)$",
        )
        .unwrap()
    });
    if let Some(cap) = bare_re.captures(trimmed) {
        let pct = cap.get(1)?.as_str().parse::<u16>().ok()?.min(100) as u8;
        let rest = cap.get(2).map(|m| m.as_str().trim()).unwrap_or("");
        return Some((pct, rest));
    }

    // Pattern C: WebpackBar / RspackBar / Nuxt / Umi visual progress bars (contains block chars █ / ░ / ▓)
    if trimmed.contains('█') || trimmed.contains('░') || trimmed.contains('▓') {
        static BAR_RE: OnceLock<Regex> = OnceLock::new();
        let bar_re = BAR_RE.get_or_init(|| Regex::new(r"(\d{1,3})%\s*(.*)$").unwrap());
        if let Some(cap) = bar_re.captures(trimmed) {
            let pct = cap.get(1)?.as_str().parse::<u16>().ok()?.min(100) as u8;
            let rest = cap.get(2).map(|m| m.as_str().trim()).unwrap_or("");
            return Some((pct, rest));
        }
    }

    None
}

fn format_bundler_progress_stage(pct: u8, rest: &str) -> (String, Option<String>) {
    if rest.is_empty() {
        if pct >= 100 {
            return ("正在完成构建收尾...".into(), None);
        }
        return ("正在编译构建...".into(), None);
    }

    static MODULES_RE: OnceLock<Regex> = OnceLock::new();
    let mod_re = MODULES_RE.get_or_init(|| Regex::new(r"(?i)(\d+)\s*/\s*(\d+)\s+modules").unwrap());

    let lower = rest.to_ascii_lowercase();
    let stage = if let Some(cap) = mod_re.captures(rest) {
        let done = cap.get(1).map(|m| m.as_str()).unwrap_or("0");
        let total = cap.get(2).map(|m| m.as_str()).unwrap_or("0");
        format!("正在构建模块 ({}/{})", done, total)
    } else if lower.contains("after emitting") || lower.contains("done") {
        "正在完成构建收尾".into()
    } else if lower.contains("emit") || lower.contains("asset") {
        "正在生成构建资源".into()
    } else if lower.contains("optimiz") || lower.contains("chunk") {
        "正在优化与分包".into()
    } else if lower.contains("seal") || lower.contains("finish") {
        "正在封装模块依赖".into()
    } else if lower.contains("hash") || lower.contains("ids") {
        "正在计算模块哈希".into()
    } else if lower.contains("building") || lower.contains("build") {
        "正在构建模块".into()
    } else if lower.contains("compil") || lower.contains("setup") {
        "正在初始化编译".into()
    } else {
        format!("正在构建 · {}", truncate_chars(rest, 36))
    };

    let detail = extract_short_active_detail(rest);
    (stage, detail)
}

fn extract_short_active_detail(rest: &str) -> Option<String> {
    // Webpack format: "... 63 active D:\path\to\node_modules\echarts\lib\component\brush.js"
    // or "... active babel-loader!...!src\App.vue"
    if let Some(pos) = rest.to_ascii_lowercase().find("active ") {
        let raw_target = rest[pos + 7..].trim();
        if raw_target.is_empty() {
            return None;
        }
        // Strip webpack loader chain prefix (`loader1!...!actual/file.js`)
        let target = raw_target.rsplit('!').next().unwrap_or(raw_target).trim();
        // Strip query params (`?vue&type=script...`)
        let clean_path = target.split('?').next().unwrap_or(target).trim();
        let normalized = clean_path.replace('\\', "/");
        if normalized.is_empty() {
            return None;
        }

        if let Some(nm_idx) = normalized.to_ascii_lowercase().rfind("/node_modules/") {
            let pkg_rel = &normalized[nm_idx + "/node_modules/".len()..];
            return Some(truncate_chars(pkg_rel, 64));
        }
        if let Some(src_idx) = normalized.to_ascii_lowercase().rfind("/src/") {
            let src_rel = &normalized[src_idx + 1..];
            return Some(truncate_chars(src_rel, 64));
        }
        let segments: Vec<&str> = normalized.split('/').filter(|s| !s.is_empty()).collect();
        if segments.len() >= 2 {
            let tail = format!(
                "{}/{}",
                segments[segments.len() - 2],
                segments[segments.len() - 1]
            );
            return Some(truncate_chars(&tail, 64));
        }
        return Some(truncate_chars(&normalized, 64));
    }

    // Plugin / sub-stage detail (e.g. "after emitting CopyPlugin" -> "CopyPlugin")
    let cleaned = rest.trim().trim_matches(|c| c == '(' || c == ')').trim();
    if cleaned.len() > 3 && !cleaned.to_ascii_lowercase().starts_with("building") {
        return Some(truncate_chars(cleaned, 60));
    }
    None
}

fn is_webpack_compiled_with_errors(lower: &str) -> bool {
    static ERR_COMPILE_RE: OnceLock<Regex> = OnceLock::new();
    let re = ERR_COMPILE_RE.get_or_init(|| {
        Regex::new(r"compiled\s+with\s+\d+\s+errors?\b").unwrap()
    });
    re.is_match(lower)
}

fn is_compiled_with_warnings(lower: &str) -> bool {
    static WARN_COMPILE_RE: OnceLock<Regex> = OnceLock::new();
    let re = WARN_COMPILE_RE.get_or_init(|| {
        Regex::new(r"compiled\s+with\s+(?:\d+\s+)?warnings?\b").unwrap()
    });
    re.is_match(lower)
}

fn is_vite_or_next_ready(lower: &str) -> bool {
    static READY_RE: OnceLock<Regex> = OnceLock::new();
    let re = READY_RE.get_or_init(|| {
        Regex::new(r"\b(?:ready|built)\s+in\s+\d+(?:\.\d+)?\s*(?:ms|s)\b").unwrap()
    });
    re.is_match(lower)
}

fn is_wait_compiling_banner(lower: &str) -> bool {
    static WAIT_RE: OnceLock<Regex> = OnceLock::new();
    let re = WAIT_RE.get_or_init(|| {
        Regex::new(r"(?:^|\s)(?:wait\s+compiling|compiling\.\.\.|building\.\.\.|bundling\.\.\.)").unwrap()
    });
    re.is_match(lower)
}

fn extract_build_duration(clean: &str) -> Option<String> {
    static DUR_RE: OnceLock<Regex> = OnceLock::new();
    let re = DUR_RE.get_or_init(|| Regex::new(r"(?i)\bin\s+(\d+(?:\.\d+)?)\s*(ms|s)\b").unwrap());
    let cap = re.captures(clean)?;
    let num_str = cap.get(1)?.as_str();
    let unit = cap.get(2)?.as_str().to_ascii_lowercase();
    if unit == "ms" {
        if let Ok(ms) = num_str.parse::<f64>() {
            if ms >= 1000.0 {
                return Some(format!("{:.1}s", ms / 1000.0));
            }
            return Some(format!("{}ms", ms.round() as u64));
        }
    }
    Some(format!("{}{}", num_str, unit))
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for (i, ch) in s.chars().enumerate() {
        if i >= max_chars {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

/// Dual-capped (line count + total byte size) ring buffer per project with
/// stack-trace-aware error level classification.
#[derive(Debug)]
pub struct ProjectLogBuffer {
    lines: VecDeque<LogLine>,
    total_bytes: usize,
    next_seq: u64,
    max_lines: usize,
    max_bytes: usize,
    in_error_stack: bool,
}

impl ProjectLogBuffer {
    pub fn new(max_lines: usize, max_bytes: usize) -> Self {
        Self {
            lines: VecDeque::with_capacity(max_lines.min(4096)),
            total_bytes: 0,
            next_seq: 1,
            max_lines: max_lines.max(100),
            max_bytes: max_bytes.max(65_536),
            in_error_stack: false,
        }
    }

    pub fn update_limits(&mut self, max_lines: usize, max_bytes: usize) {
        self.max_lines = max_lines.max(100);
        self.max_bytes = max_bytes.max(65_536);
        self.evict_if_needed();
    }

    pub fn len(&self) -> usize {
        self.lines.len()
    }

    pub fn is_empty(&self) -> bool {
        self.lines.is_empty()
    }

    pub fn total_bytes(&self) -> usize {
        self.total_bytes
    }

    pub fn latest_seq(&self) -> u64 {
        self.next_seq.saturating_sub(1)
    }

    pub fn snapshot(&self) -> (Vec<LogLine>, u64) {
        (self.lines.iter().cloned().collect(), self.latest_seq())
    }

    pub fn clear(&mut self) {
        self.lines.clear();
        self.total_bytes = 0;
        self.in_error_stack = false;
    }

    /// Push a new line or replace the tail line in-place, returning the stored `LogLine`,
    /// whether it was a replacement, and extracted line insights.
    pub fn record(
        &mut self,
        stream: LogStream,
        text: String,
        replace_last: bool,
    ) -> (LogLine, bool, LineInsight) {
        let insight = if stream == LogStream::System {
            LineInsight::default()
        } else {
            extract_line_insight(&text)
        };
        let (line, replaced) = self.record_line(stream, text, replace_last);
        (line, replaced, insight)
    }

    /// Push a new line or replace the tail line in-place without re-running `extract_line_insight`.
    pub fn record_line(
        &mut self,
        stream: LogStream,
        text: String,
        replace_last: bool,
    ) -> (LogLine, bool) {
        let level = self.classify_level(stream, &text);
        let timestamp = Local::now().format("%H:%M:%S").to_string();

        if replace_last {
            if let Some(last) = self.lines.back_mut() {
                if last.stream == stream {
                    self.total_bytes = self.total_bytes.saturating_sub(last.text.len());
                    self.total_bytes += text.len();
                    last.text = text;
                    last.level = level;
                    last.timestamp = timestamp;
                    let cloned = last.clone();
                    self.evict_if_needed();
                    return (cloned, true);
                }
            }
        }

        let seq = self.next_seq;
        self.next_seq += 1;
        self.total_bytes += text.len();

        let line = LogLine {
            seq,
            timestamp,
            stream,
            level,
            text,
        };
        self.lines.push_back(line.clone());
        self.evict_if_needed();
        (line, false)
    }

    fn evict_if_needed(&mut self) {
        while self.lines.len() > self.max_lines
            || (self.total_bytes > self.max_bytes && self.lines.len() > 1)
        {
            if let Some(popped) = self.lines.pop_front() {
                self.total_bytes = self.total_bytes.saturating_sub(popped.text.len());
            } else {
                break;
            }
        }
    }

    fn classify_level(&mut self, stream: LogStream, raw_text: &str) -> LogLevel {
        if stream == LogStream::System {
            self.in_error_stack = false;
            if raw_text.contains('✖') {
                return LogLevel::Error;
            }
            if raw_text.contains('⚠') || raw_text.contains("失败") || raw_text.contains("冲突") {
                return LogLevel::Warn;
            }
            return LogLevel::Info;
        }

        let clean = strip_ansi(raw_text);
        let trimmed = clean.trim();
        if trimmed.is_empty() {
            self.in_error_stack = false;
            return LogLevel::Info;
        }

        // Check stack continuation while already in an error stack
        if self.in_error_stack && is_stack_continuation(&clean) {
            return LogLevel::Error;
        }

        if is_error_line(&clean) {
            self.in_error_stack = true;
            return LogLevel::Error;
        }

        self.in_error_stack = false;

        if is_warn_line(&clean) {
            return LogLevel::Warn;
        }

        LogLevel::Info
    }
}

fn is_error_line(clean: &str) -> bool {
    static ERR_RE: OnceLock<Regex> = OnceLock::new();
    let re = ERR_RE.get_or_init(|| {
        Regex::new(
            r"(?i)(?:^|\s|\[)(?:error|err!|fatal|fail(?:ed|ure)?|panic!|panicked at|exception|traceback|eaddrinuse|eacces|syntaxerror|typeerror|referenceerror|assertionerror|modulenotfounderror)(?:\b|[:\]\(])|error\[E\d+\]:|os error 10013",
        )
        .unwrap()
    });
    re.is_match(clean)
}

fn is_stack_continuation(clean: &str) -> bool {
    static STACK_RE: OnceLock<Regex> = OnceLock::new();
    let re = STACK_RE.get_or_init(|| {
        Regex::new(r"^(?:\s+at\s+|\s+File\s+|Caused by:|\s+\.\.\.\s+\d+\s+more|\s+\d*\s*\||\s+\^|\s+in\s+)").unwrap()
    });
    re.is_match(clean)
}

fn is_warn_line(clean: &str) -> bool {
    static WARN_RE: OnceLock<Regex> = OnceLock::new();
    let re = WARN_RE.get_or_init(|| {
        Regex::new(r"(?i)(?:^|\s|\[)(?:warn(?:ing)?|deprecated)(?:\b|[:\]])").unwrap()
    });
    re.is_match(clean)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_utf8_and_gbk_mixed_lines_and_cross_chunk_utf8() {
        let mut dec = LineDecoder::new();

        // Split a 3-byte UTF-8 Chinese character "你" (0xE4 0xBD 0xA0) across two read() chunks!
        let utf8_line = "启动成功：你好世界\r\n".as_bytes();
        let split_at = 7; // right inside a multi-byte UTF-8 character
        let e1 = dec.push_bytes(&utf8_line[..split_at]);
        assert!(e1.is_empty());
        let e2 = dec.push_bytes(&utf8_line[split_at..]);
        assert_eq!(e2.len(), 1);
        assert_eq!(e2[0].text, "启动成功：你好世界");
        assert!(!e2[0].replace_last);

        // Next line from cmd.exe in GBK encoding
        let (gbk_bytes, _, _) = GBK.encode("不是内部或外部命令，也不是可运行的程序\r\n");
        let e3 = dec.push_bytes(&gbk_bytes);
        assert_eq!(e3.len(), 1);
        assert_eq!(e3[0].text, "不是内部或外部命令，也不是可运行的程序");
    }

    #[test]
    fn test_cross_chunk_crlf_and_isolated_cr_progress() {
        let mut dec = LineDecoder::new();

        // Cross-chunk CRLF: `\r` at end of chunk 1, `\n` at start of chunk 2
        let e1 = dec.push_bytes(b"line one\r");
        assert!(e1.is_empty());
        let e2 = dec.push_bytes(b"\nline two\r\n");
        assert_eq!(e2.len(), 2);
        assert_eq!(e2[0].text, "line one");
        assert!(!e2[0].replace_last);
        assert_eq!(e2[1].text, "line two");
        assert!(!e2[1].replace_last);

        // Isolated `\r` progress bar updates -> ReplaceLine
        let p1 = dec.push_bytes(b"progress 10%\rprogress 50%\r");
        assert_eq!(p1.len(), 1);
        assert_eq!(p1[0].text, "progress 10%");
        assert!(!p1[0].replace_last);

        let p2 = dec.push_bytes(b"progress 100%\r\n");
        assert_eq!(p2.len(), 2);
        assert_eq!(p2[0].text, "progress 50%");
        assert!(p2[0].replace_last);
        assert_eq!(p2[1].text, "progress 100%");
        assert!(p2[1].replace_last);
    }

    #[test]
    fn test_4kb_truncation_o1_discard_until_newline() {
        let mut dec = LineDecoder::new();

        // Feed a 20KB single minified line with no newline until the very end
        let giant_chunk = vec![b'A'; 10_000];
        let e1 = dec.push_bytes(&giant_chunk);
        assert_eq!(e1.len(), 1);
        assert!(e1[0].text.ends_with(TRUNCATION_MARKER));
        assert!(e1[0].text.len() <= MAX_SINGLE_LINE_BYTES + TRUNCATION_MARKER.len());

        // Feed another 10KB without newline -> must discard completely in O(1) memory!
        let e2 = dec.push_bytes(&giant_chunk);
        assert!(e2.is_empty());

        // Now send newline + normal next line -> resumes cleanly!
        let e3 = dec.push_bytes(b"tail-discarded\nnormal next line\n");
        assert_eq!(e3.len(), 1);
        assert_eq!(e3[0].text, "normal next line");
    }

    #[test]
    fn test_dual_cap_ring_buffer_and_ansi_url_error_extraction() {
        let mut buf = ProjectLogBuffer::new(100, 65_536);

        // ANSI TrueColor banner before URL must NOT truncate URL extraction
        let ansi_url = format!(
            "{}  ➜  Local:   \x1b[36mhttp://0.0.0.0:5173/\x1b[0m",
            "\x1b[38;2;46;230;166m#\x1b[0m".repeat(40)
        );
        let (_, _, insight) = buf.record(LogStream::Stdout, ansi_url, false);
        assert_eq!(insight.detected_port, Some(5173));
        assert_eq!(insight.detected_url.as_deref(), Some("http://localhost:5173/"));

        // Error stack state machine (even on stdout!)
        let (l1, _, _) = buf.record(
            LogStream::Stdout,
            "TypeError: Cannot read properties of undefined".into(),
            false,
        );
        assert_eq!(l1.level, LogLevel::Error);
        let (l2, _, _) = buf.record(
            LogStream::Stdout,
            "    at Server.listen (D:\\app\\server.js:42:11)".into(),
            false,
        );
        assert_eq!(l2.level, LogLevel::Error);
        let (l3, _, _) = buf.record(LogStream::Stderr, "   Compiling devdeck v1.0.0".into(), false);
        assert_eq!(l3.level, LogLevel::Info);

        // WinNAT 10013 detection
        let (_, _, winnat) = buf.record(
            LogStream::Stderr,
            "Error: listen EACCES: permission denied 0.0.0.0:5173 (os error 10013)".into(),
            false,
        );
        assert_eq!(winnat.conflict_hint, Some(ConflictHint::WinNatReserved(Some(5173))));

        // Verify byte cap eviction
        let mut small = ProjectLogBuffer::new(3000, 65_536);
        let payload = "x".repeat(2048);
        for _ in 0..80 {
            small.record(LogStream::Stdout, payload.clone(), false);
        }
        assert!(small.total_bytes() <= 65_536);
        assert!(small.len() <= 32);
    }

    #[test]
    fn test_webpack_vite_nextjs_progress_parsing_and_log_suppression() {
        // Exact Webpack / Vue CLI progress tick line -> suppressed from log, parsed to clean stage + detail
        let wp = extract_line_insight(
            r"<s> [webpack.Progress] 67% building 1258/1326 modules 63 active D:\AAAPorject\VScodeProjects\web\litang-grass-web\node_modules\echarts\lib\component\brush.js",
        );
        assert!(wp.suppress_log);
        assert_eq!(
            wp.build_signal,
            Some(BuildSignal::Progress {
                percent: 67,
                stage: "正在构建模块 (1258/1326)".into(),
                detail: Some("echarts/lib/component/brush.js".into()),
            })
        );

        let wp_emit = extract_line_insight("<s> [webpack.Progress] 98% after emitting CopyPlugin");
        assert!(wp_emit.suppress_log);
        assert!(matches!(
            wp_emit.build_signal,
            Some(BuildSignal::Progress { percent: 98, .. })
        ));

        let wp_100 = extract_line_insight("<s> [webpack.Progress] 100%");
        assert!(wp_100.suppress_log);
        assert!(matches!(
            wp_100.build_signal,
            Some(BuildSignal::Progress { percent: 100, .. })
        ));

        // Start banners -> preserved in log, arm build-in-progress gate
        let start_vue = extract_line_insight(" INFO  Starting development server...");
        assert!(!start_vue.suppress_log);
        assert!(matches!(start_vue.build_signal, Some(BuildSignal::Started { .. })));

        let start_wp5 = extract_line_insight("<i> [webpack-dev-server] Project is running at:");
        assert!(!start_wp5.suppress_log);
        assert!(matches!(start_wp5.build_signal, Some(BuildSignal::Started { .. })));

        let start_next = extract_line_insight("  ▲ Next.js 15.0.0");
        assert!(!start_next.suppress_log);
        assert!(matches!(start_next.build_signal, Some(BuildSignal::Started { .. })));

        // Completion signals -> preserved in log, jump to ready
        let done_wp = extract_line_insight(" DONE  Compiled successfully in 18420ms");
        assert!(!done_wp.suppress_log);
        assert_eq!(
            done_wp.build_signal,
            Some(BuildSignal::Completed {
                detail: Some("耗时 18.4s".into()),
            })
        );

        let done_warn = extract_line_insight(" WARNING  Compiled with 3 warnings");
        assert!(!done_warn.suppress_log);
        assert!(matches!(
            done_warn.build_signal,
            Some(BuildSignal::Completed { .. })
        ));

        let done_vite = extract_line_insight("  VITE v5.4.2  ready in 312 ms");
        assert!(!done_vite.suppress_log);
        assert_eq!(
            done_vite.build_signal,
            Some(BuildSignal::Completed {
                detail: Some("耗时 312ms".into()),
            })
        );

        let done_next = extract_line_insight(" ✓ Ready in 2.3s");
        assert!(!done_next.suppress_log);
        assert_eq!(
            done_next.build_signal,
            Some(BuildSignal::Completed {
                detail: Some("耗时 2.3s".into()),
            })
        );

        // Compile failure -> preserved in log, marks error so browser will not auto-open
        let fail_wp = extract_line_insight(" ERROR  Failed to compile with 2 errors");
        assert!(!fail_wp.suppress_log);
        assert!(matches!(fail_wp.build_signal, Some(BuildSignal::Failed { .. })));
    }

    #[test]
    fn test_system_stream_classifies_fatal_cross_as_error_and_warnings_as_warn() {
        let mut buf = ProjectLogBuffer::new(200, 65_536);

        let (start_line, _) = buf.record_line(LogStream::System, "▶ 启动命令: pnpm run dev".into(), false);
        assert_eq!(start_line.level, LogLevel::Info);

        let (stop_fallback, _) = buf.record_line(
            LogStream::System,
            "⚠ 解析自定义停止命令失败: 未找到可执行命令".into(),
            false,
        );
        assert_eq!(stop_fallback.level, LogLevel::Warn);

        let (spawn_err, _) = buf.record_line(
            LogStream::System,
            "✖ 启动失败: 未找到可执行命令 bad-cmd".into(),
            false,
        );
        assert_eq!(spawn_err.level, LogLevel::Error);

        let (crash_err, _) = buf.record_line(
            LogStream::System,
            "✖ 进程异常退出（退出码 1）".into(),
            false,
        );
        assert_eq!(crash_err.level, LogLevel::Error);
    }
}
