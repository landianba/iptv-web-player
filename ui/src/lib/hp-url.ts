/**
 * 同源媒体代理地址（/_hp/<base64url>）。
 * 后端会把 M3U 中的 https:// 流地址与 https:// 回看模板改写为该前缀的形式，
 * 由 fnOS 插件后端代理拉流并在 HLS 场景下改写分片地址。
 */
export const HP_PREFIX = "/_hp/";

function toBase64Url(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(token: string): string {
  const normalized = token.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "===".slice((normalized.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

export function isProxiedMediaUrl(url: string): boolean {
  return url.startsWith(HP_PREFIX);
}

export function encodeProxiedMediaUrl(url: string): string {
  return HP_PREFIX + toBase64Url(url);
}

/** 解码 /_hp/<token>（忽略紧跟在 token 后的查询串之外的任何内容）。 */
export function decodeProxiedMediaUrl(url: string): string | null {
  if (!url.startsWith(HP_PREFIX)) return null;
  try {
    return fromBase64Url(url.slice(HP_PREFIX.length));
  } catch {
    return null;
  }
}
