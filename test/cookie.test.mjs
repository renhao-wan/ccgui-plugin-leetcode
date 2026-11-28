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

test("buildCookieHeader 优先完整 header", () => {
  const full = buildCookieHeader({
    cookieHeader: "LEETCODE_SESSION=x; csrftoken=y",
    session: "ignored",
  });
  assert.equal(full, "LEETCODE_SESSION=x; csrftoken=y");
  assert.equal(buildCookieHeader({ session: "a", csrf: "b" }), "LEETCODE_SESSION=a; csrftoken=b");
});

test("authFromStatus / isAuthShape", () => {
  assert.equal(authFromStatus({ ok: false }), null);
  assert.equal(authFromStatus({ ok: true, session: "" }), null);
  const auth = authFromStatus({
    ok: true,
    session: "S",
    csrf: "C",
    username: "u",
    cookieHeader: "LEETCODE_SESSION=S; csrftoken=C",
  });
  assert.equal(auth.username, "u");
  assert.equal(isAuthShape(auth), true);
  assert.equal(isAuthShape({}), false);
});
