/** Cookie 解析与组装（纯函数）。 */

/**
 * 从 Cookie 头或 `name=value; ...` 串里取指定字段。
 */
export function pickCookie(header, name) {
  const src = String(header || "");
  const re = new RegExp("(?:^|;\\s*)" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "=([^;]*)");
  const m = src.match(re);
  return m ? decodeURIComponent(m[1].trim()) : "";
}

export function extractSession(header) {
  return pickCookie(header, "LEETCODE_SESSION");
}

export function extractCsrf(header) {
  return pickCookie(header, "csrftoken");
}

/**
 * 用 session + csrf 拼请求 Cookie 头。已有完整 header 时优先原样返回。
 */
export function buildCookieHeader(auth) {
  if (!auth || typeof auth !== "object") return "";
  if (auth.cookieHeader && String(auth.cookieHeader).includes("LEETCODE_SESSION=")) {
    return String(auth.cookieHeader);
  }
  const parts = [];
  if (auth.session) parts.push("LEETCODE_SESSION=" + auth.session);
  if (auth.csrf) parts.push("csrftoken=" + auth.csrf);
  return parts.join("; ");
}

export function authFromStatus(status) {
  if (!status || !status.ok) return null;
  const session = String(status.session || "").trim();
  if (!session) return null;
  return {
    session,
    csrf: String(status.csrf || "").trim(),
    cookieHeader: String(status.cookieHeader || "").trim() || buildCookieHeader({ session, csrf: status.csrf }),
    username: String(status.username || "").trim(),
  };
}

export function isAuthShape(v) {
  return Boolean(v && typeof v === "object" && typeof v.session === "string" && v.session.length > 0);
}
