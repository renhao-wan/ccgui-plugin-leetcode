import assert from "node:assert/strict";
import test from "node:test";
import {
  authFromStatus,
  buildCookieHeader,
  extractCsrf,
  extractSession,
  isAuthShape,
  pickCookie,
} from "../src/lib/cookie.mjs";

test("从 Cookie 头提取 LEETCODE_SESSION / csrftoken", () => {
  const header =
    "csrftoken=abc123; LEETCODE_SESSION=sess-value-829; other=1";
  assert.equal(extractSession(header), "sess-value-829");
  assert.equal(extractCsrf(header), "abc123");
  assert.equal(pickCookie(header, "other"), "1");
  assert.equal(extractSession(""), "");
});

test("buildCookieHeader 只由 session + csrf 派生，不原样透传完整 header", () => {
  // 完整 header 是旧版本落盘形态（域内全部 cookie）。这里必须忽略它并重新派生，
  // 否则旧数据会把凭据面原样带回来。
  const full = buildCookieHeader({
    cookieHeader: "LEETCODE_SESSION=x; csrftoken=y; _gat=1",
    session: "s",
    csrf: "c",
  });
  assert.equal(full, "LEETCODE_SESSION=s; csrftoken=c");
  assert.equal(buildCookieHeader({ session: "a", csrf: "b" }), "LEETCODE_SESSION=a; csrftoken=b");
  assert.equal(buildCookieHeader({ session: "a" }), "LEETCODE_SESSION=a");
});

test("authFromStatus / isAuthShape", () => {
  assert.equal(authFromStatus({ ok: false }), null);
  assert.equal(authFromStatus({ ok: true, session: "" }), null);
  const auth = authFromStatus({
    ok: true,
    session: "S",
    csrf: "C",
    username: "u",
    cookieHeader: "LEETCODE_SESSION=S; csrftoken=C; _gat=1",
  });
  assert.equal(auth.username, "u");
  // 状态文件里可能带旧的完整 header：只认 session + csrf。
  assert.equal(auth.cookieHeader, "LEETCODE_SESSION=S; csrftoken=C");
  assert.equal(isAuthShape(auth), true);
  assert.equal(isAuthShape({}), false);
});
