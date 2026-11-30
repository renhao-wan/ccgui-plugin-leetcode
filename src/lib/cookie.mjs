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
 * 用 session + csrf 拼请求 Cookie 头。
 *
 * 刻意**不**优先返回 `auth.cookieHeader`：那是旧版本落盘的完整域内 cookie
 * （含埋点、A/B 分桶等与力扣接口无关的键）。存与传都只留这两个，请求头
 * 一样能通过校验。旧数据靠这条函数自然收敛掉。
 */
export function buildCookieHeader(auth) {
  if (!auth || typeof auth !== "object") return "";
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
    // 状态文件里可能还有旧脚本写的 cookieHeader：忽略它，只认这两个字段。
    cookieHeader: buildCookieHeader({ session, csrf: status.csrf }),
    username: String(status.username || "").trim(),
  };
}

export function isAuthShape(v) {
  return Boolean(v && typeof v === "object" && typeof v.session === "string" && v.session.length > 0);
}
