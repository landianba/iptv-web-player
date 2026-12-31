//! M3U 解析、播放列表改写与 URL 编解码工具（与 Node 版 / 飞牛插件版保持同一口径）

use base64::Engine;
use regex::Regex;
use std::collections::HashSet;
use std::sync::LazyLock;
use url::Url;

pub const HP_PREFIX: &str = "/_hp/";
pub const STREAM_PREFIX: &str = "/stream/";

static RE_CATCHUP_ATTR: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)catchup\s*=|catchup-source\s*=").unwrap());
static RE_HEADER_TVG: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)\s(?:x-tvg-url|url-tvg)\s*=\s*(?:"([^"]*)"|'([^']*)')"#).unwrap());
static RE_HEADER_TVG_STRIP: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)\s+(?:x-tvg-url|url-tvg)\s*=\s*(?:"[^"]*"|'[^']*')"#).unwrap());
static RE_GROUP_TITLE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)group-title\s*=\s*"([^"]*)""#).unwrap());
static RE_REWRITE_CATCHUP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)(catchup-source\s*=\s*)(?:"(https?://[^"]+)"|'(https?://[^']+)')"#).unwrap()
});

pub fn encode_b64url(s: &str) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(s.as_bytes())
}

pub fn decode_b64url(token: &str) -> String {
    let tok = token.trim().trim_end_matches('=');
    match base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(tok.as_bytes()) {
        Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        Err(_) => String::new(),
    }
}

pub fn encode_hp_url(url: &str) -> String {
    format!("{}{}", HP_PREFIX, encode_b64url(url))
}

pub fn encode_stream_url(url: &str) -> String {
    format!("{}{}", STREAM_PREFIX, encode_b64url(url))
}

pub fn decode_m3u_bytes(buf: &[u8]) -> String {
    let data = if buf.len() >= 3 && buf[0] == 0xEF && buf[1] == 0xBB && buf[2] == 0xBF {
        &buf[3..]
    } else {
        buf
    };
    match std::str::from_utf8(data) {
        Ok(s) => s.to_string(),
        Err(_) => {
            let (cow, _, _) = encoding_rs::GB18030.decode(data);
            cow.into_owned()
        }
    }
}

pub fn is_http_url(value: &str) -> bool {
    matches!(Url::parse(value.trim()), Ok(u) if matches!(u.scheme(), "http" | "https"))
}

fn has_catchup_attr(line: &str) -> bool {
    RE_CATCHUP_ATTR.is_match(line)
}

pub fn extract_header_tvg_url(text: &str, base_url: &str) -> String {
    let cleaned = text.trim_start_matches('\u{feff}');
    let header = cleaned
        .lines()
        .map(|l| l.trim())
        .find(|l| l.to_uppercase().starts_with("#EXTM3U"))
        .unwrap_or("");
    if header.is_empty() {
        return String::new();
    }
    let caps = match RE_HEADER_TVG.captures(header) {
        Some(c) => c,
        None => return String::new(),
    };
    let raw = caps
        .get(1)
        .or_else(|| caps.get(2))
        .map(|m| m.as_str().trim())
        .unwrap_or("");
    if raw.is_empty() {
        return String::new();
    }
    let first = raw
        .split(|c| c == '|' || c == ',')
        .map(|s| s.trim())
        .find(|s| !s.is_empty())
        .unwrap_or("");
    if first.is_empty() {
        return String::new();
    }
    if let Ok(base) = Url::parse(base_url) {
        if let Ok(joined) = base.join(first) {
            return joined.to_string();
        }
    }
    first.to_string()
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Schemes {
    #[serde(default)]
    pub http: i64,
    #[serde(default)]
    pub https: i64,
    #[serde(default)]
    pub rtp: i64,
    #[serde(default)]
    pub rtsp: i64,
    #[serde(default)]
    pub udp: i64,
    #[serde(default)]
    pub other: i64,
}

impl Default for Schemes {
    fn default() -> Self {
        Self { http: 0, https: 0, rtp: 0, rtsp: 0, udp: 0, other: 0 }
    }
}

pub struct M3uAnalysis {
    pub channel_count: i64,
    pub source_count: i64,
    pub group_count: i64,
    pub catchup_count: i64,
    pub schemes: Schemes,
    pub tvg_url: String,
    pub sample: String,
}

pub fn analyze_m3u(text: &str, base_url: &str) -> M3uAnalysis {
    let cleaned = text.trim_start_matches('\u{feff}');
    let mut channel_count = 0i64;
    let mut source_count = 0i64;
    let mut groups: HashSet<String> = HashSet::new();
    let mut schemes = Schemes::default();
    let mut catchup_count = 0i64;
    let mut in_entry = false;
    let mut entry_has_catchup = false;
    let mut sample = String::new();

    for raw in cleaned.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with("#EXTINF") {
            if in_entry && entry_has_catchup {
                catchup_count += 1;
            }
            channel_count += 1;
            in_entry = true;
            entry_has_catchup = has_catchup_attr(line);
            if sample.is_empty() {
                if let Some(comma) = line.rfind(',') {
                    let name = line[comma + 1..].trim();
                    if !name.is_empty() && name.chars().count() <= 60 {
                        sample = name.to_string();
                    }
                }
            }
            for gm in RE_GROUP_TITLE.captures_iter(line) {
                if let Some(g) = gm.get(1) {
                    for part in g.as_str().split(';') {
                        let gname = part.trim();
                        if !gname.is_empty() {
                            groups.insert(gname.to_string());
                        }
                    }
                }
            }
        } else if !line.starts_with('#') {
            source_count += 1;
            let lower = line.to_lowercase();
            if lower.starts_with("http://") {
                schemes.http += 1;
            } else if lower.starts_with("https://") {
                schemes.https += 1;
            } else if lower.starts_with("rtp://") {
                schemes.rtp += 1;
            } else if lower.starts_with("rtsp://") {
                schemes.rtsp += 1;
            } else if lower.starts_with("udp://") {
                schemes.udp += 1;
            } else {
                schemes.other += 1;
            }
        }
    }
    if in_entry && entry_has_catchup {
        catchup_count += 1;
    }

    M3uAnalysis {
        channel_count,
        source_count,
        group_count: groups.len() as i64,
        catchup_count,
        schemes,
        tvg_url: extract_header_tvg_url(text, base_url),
        sample,
    }
}

fn split_url_label(line: &str) -> (&str, &str) {
    if let Some(idx) = line.rfind('$') {
        if idx > 0 && !line[idx..].contains('/') {
            return (&line[..idx], &line[idx..]);
        }
    }
    (line, "")
}

fn rewrite_catchup_source_attr(line: &str) -> String {
    RE_REWRITE_CATCHUP
        .replace_all(line, |caps: &regex::Captures| {
            let prefix = caps.get(1).map(|m| m.as_str()).unwrap_or("");
            if let Some(url) = caps.get(2) {
                let u = url.as_str();
                if u.to_lowercase().starts_with("https://") {
                    return format!("{prefix}\"{}\"", encode_hp_url(u));
                }
                format!("{prefix}\"{u}\"")
            } else if let Some(url) = caps.get(3) {
                let u = url.as_str();
                if u.to_lowercase().starts_with("https://") {
                    return format!("{prefix}'{}'", encode_hp_url(u));
                }
                format!("{prefix}'{u}'")
            } else {
                caps.get(0).map(|m| m.as_str().to_string()).unwrap_or_default()
            }
        })
        .into_owned()
}

pub fn count_rtsp_catchup_injections(text: &str) -> i64 {
    let cleaned = text.trim_start_matches('\u{feff}');
    let lines: Vec<&str> = cleaned.lines().collect();
    let header = lines
        .iter()
        .map(|l| l.trim())
        .find(|l| !l.is_empty() && !l.starts_with("#EXTINF"))
        .unwrap_or("");
    if has_catchup_attr(header) {
        return 0;
    }
    let mut injected = 0i64;
    let mut extinf_has_catchup = false;
    let mut saw_extinf = false;
    for raw in lines {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with("#EXTINF") {
            saw_extinf = true;
            extinf_has_catchup = has_catchup_attr(line);
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        if saw_extinf {
            let (url, _) = split_url_label(line);
            if !extinf_has_catchup && url.to_lowercase().starts_with("rtsp://") {
                injected += 1;
            }
            saw_extinf = false;
        }
    }
    injected
}

/// 生成 Windows 版播放列表：
///  - 所有频道源地址改写为同源 /stream/<base64url>
///  - EPG 地址指向同源 /epg.xml(.gz)
///  - RTSP 单播自动注入 catchup="append" catchup-source="?playseek=..."
pub fn build_windows_playlist(raw_text: &str, epg_rel: Option<&str>, rtsp_catchup: bool) -> String {
    let cleaned = raw_text.trim_start_matches('\u{feff}');
    let mut raw_lines: Vec<String> = cleaned.split('\n').map(|l| l.trim_end_matches('\r').to_string()).collect();
    let mut idx = raw_lines.iter().position(|l| !l.trim().is_empty()).unwrap_or(usize::MAX);
    if idx == usize::MAX {
        return String::new();
    }
    if !raw_lines[idx].trim().to_uppercase().starts_with("#EXTM3U") {
        raw_lines.insert(0, "#EXTM3U".to_string());
        idx = 0;
    }
    let mut header = RE_HEADER_TVG_STRIP.replace_all(raw_lines[idx].trim(), "").into_owned();
    header = rewrite_catchup_source_attr(&header);
    let header_has_catchup = has_catchup_attr(&header);
    if let Some(rel) = epg_rel {
        if !rel.is_empty() {
            header.push_str(&format!(" x-tvg-url=\"/{rel}\""));
        }
    }

    let mut out: Vec<String> = Vec::new();
    let mut current_extinf_idx: Option<usize> = None;
    let mut current_extinf_has_catchup = false;

    for (i, raw_line) in raw_lines.iter().enumerate() {
        if i == idx {
            out.push(header.clone());
            continue;
        }
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            out.push(String::new());
            continue;
        }
        if trimmed.starts_with("#EXTINF") {
            out.push(rewrite_catchup_source_attr(raw_line));
            current_extinf_idx = Some(out.len() - 1);
            current_extinf_has_catchup = has_catchup_attr(trimmed);
            continue;
        }
        if trimmed.starts_with('#') {
            out.push(rewrite_catchup_source_attr(raw_line));
            continue;
        }
        let (url, label) = split_url_label(trimmed);
        let lower = url.to_lowercase();
        let is_supported = lower.starts_with("http://")
            || lower.starts_with("https://")
            || lower.starts_with("rtsp://")
            || lower.starts_with("rtp://")
            || lower.starts_with("udp://");
        let mapped = if is_supported {
            if rtsp_catchup
                && !header_has_catchup
                && !current_extinf_has_catchup
                && lower.starts_with("rtsp://")
            {
                if let Some(ei) = current_extinf_idx {
                    let extinf = out[ei].trim_end().to_string();
                    let attrs = " catchup=\"append\" catchup-source=\"?playseek=${(b)yyyyMMddHHmmss}-${(e)yyyyMMddHHmmss}\"";
                    out[ei] = match extinf.rfind(',') {
                        Some(comma) => format!("{}{}{}", &extinf[..comma], attrs, &extinf[comma..]),
                        None => format!("{extinf}{attrs}"),
                    };
                    current_extinf_has_catchup = true;
                }
            }
            format!("{}{}", encode_stream_url(url), label)
        } else {
            raw_line.clone()
        };
        out.push(mapped);
    }

    let mut joined = out.join("\n");
    while joined.contains("\n\n\n") {
        joined = joined.replace("\n\n\n", "\n\n");
    }
    let trimmed = joined.trim_end();
    if trimmed.is_empty() {
        String::new()
    } else {
        format!("{trimmed}\n")
    }
}

pub fn rewrite_hls_uri(uri: &str, base_url: &str) -> String {
    let trimmed = uri.trim();
    if trimmed.is_empty() {
        return uri.to_string();
    }
    let lower = trimmed.to_lowercase();
    if lower.starts_with("data:") || lower.starts_with("skd:") || lower.starts_with("sky:") || lower.starts_with("file:") {
        return uri.to_string();
    }
    if let Ok(base) = Url::parse(base_url) {
        if let Ok(abs) = base.join(trimmed) {
            let abs_s = abs.to_string();
            if abs_s.starts_with("http://") || abs_s.starts_with("https://") {
                return encode_hp_url(&abs_s);
            }
        }
    }
    uri.to_string()
}

static RE_HLS_URI_ATTR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?i)URI="([^"]+)""#).unwrap());

pub fn rewrite_hls_manifest(text: &str, base_url: &str) -> String {
    text.split('\n')
        .map(|line| {
            let line = line.strip_suffix('\r').unwrap_or(line);
            let trimmed = line.trim();
            if trimmed.is_empty() {
                return line.to_string();
            }
            if trimmed.starts_with('#') {
                return RE_HLS_URI_ATTR
                    .replace_all(line, |caps: &regex::Captures| {
                        let uri = caps.get(1).map(|m| m.as_str()).unwrap_or("");
                        format!("URI=\"{}\"", rewrite_hls_uri(uri, base_url))
                    })
                    .into_owned();
            }
            rewrite_hls_uri(trimmed, base_url)
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn is_hls_response(content_type: &str, url_like: &str) -> bool {
    let ct = content_type.to_lowercase();
    if ct.contains("mpegurl") || ct.contains("x-mpegurl") || ct.contains("vnd.apple.mpegurl") {
        return true;
    }
    if let Ok(u) = Url::parse(url_like) {
        let p = u.path().to_lowercase();
        if p.ends_with(".m3u8") || p.ends_with(".m3u") {
            return true;
        }
    }
    false
}

pub fn count_occurrences(haystack: &[u8], needle: &str) -> i64 {
    let n = needle.as_bytes();
    if n.is_empty() || haystack.len() < n.len() {
        return 0;
    }
    let mut count = 0i64;
    let mut i = 0usize;
    while i + n.len() <= haystack.len() {
        if &haystack[i..i + n.len()] == n {
            count += 1;
            i += n.len();
        } else {
            i += 1;
        }
    }
    count
}
