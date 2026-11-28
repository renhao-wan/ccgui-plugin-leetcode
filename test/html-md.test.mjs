import assert from "node:assert/strict";
import test from "node:test";
import { htmlToMarkdown, safeHref } from "../src/lib/html-md.mjs";

test("safeHref 只放行 http(s)", () => {
  assert.equal(safeHref("https://leetcode.cn/problems/two-sum/"), "https://leetcode.cn/problems/two-sum/");
  assert.equal(safeHref("http://example.com"), "http://example.com");
  assert.equal(safeHref("javascript:alert(1)"), "");
  assert.equal(safeHref("data:text/html,hi"), "");
});

test("htmlToMarkdown 转换常见标签且去掉脚本", () => {
  const md = htmlToMarkdown(
    `<p>给定数组 <code>nums</code></p><script>evil()</script><pre><code>int a=1;</code></pre><a href="https://example.com">链接</a><a href="javascript:x">坏链</a>`,
  );
  assert.match(md, /给定数组/);
  assert.match(md, /`nums`/);
  assert.match(md, /```[\s\S]*int a=1/);
  assert.match(md, /\[链接\]\(https:\/\/example\.com\)/);
  assert.doesNotMatch(md, /evil/);
  assert.doesNotMatch(md, /javascript:/);
});
