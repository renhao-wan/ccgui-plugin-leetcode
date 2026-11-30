import test from "node:test";
import assert from "node:assert/strict";

import {
  wordsInText,
  completionPrefix,
  completions,
  applyCompletion,
  insideCommentOrString,
} from "../src/lib/complete.mjs";

test("completionPrefix 取光标前连续标识符", () => {
  assert.deepEqual(completionPrefix("nums = [1]", 4), { word: "nums", receiver: "", start: 0 });
  assert.deepEqual(completionPrefix("x = foo", 7), { word: "foo", receiver: "", start: 4 });
  // 光标在词中间：只取前半截
  assert.deepEqual(completionPrefix("foobar", 3), { word: "foo", receiver: "", start: 0 });
});

test("completionPrefix 认出点前面的接收者", () => {
  assert.deepEqual(completionPrefix("nums.ap", 7), { word: "ap", receiver: "nums", start: 5 });
  // 只有点、还没打字母
  assert.deepEqual(completionPrefix("nums.", 5), { word: "", receiver: "nums", start: 5 });
});

test("wordsInText 跳过注释与字符串里的词", () => {
  const w = wordsInText('x = 1  # 这里的 hidden 不算\ns = "also hidden"\nvisible', "python3");
  assert.ok(w.has("visible"));
  assert.ok(!w.has("hidden"), "注释里的词不该进候选");
  assert.ok(!w.has("also"), "字符串里的词不该进候选");
});

test("wordsInText 丢掉单字符词", () => {
  const w = wordsInText("i = j + k", "python3");
  assert.equal(w.size, 0);
});

test("completions 光标停在空白处不弹", () => {
  assert.deepEqual(completions({ text: "x = 1 ", caret: 6, langSlug: "python3" }), []);
});

test("completions 注释里不弹", () => {
  const text = "nums = 1\n# nu";
  assert.deepEqual(completions({ text, caret: text.length, langSlug: "python3" }), []);
});

test("completions 字符串里不弹", () => {
  const text = 's = "nu';
  assert.deepEqual(completions({ text, caret: text.length, langSlug: "python3" }), []);
});

test("completions 离开注释后恢复", () => {
  const text = "nums = 1\n# xx\nnu";
  const items = completions({ text, caret: text.length, langSlug: "python3" });
  assert.ok(items.some((x) => x.label === "nums"));
});

test("insideCommentOrString 只认注释与字符串", () => {
  assert.equal(insideCommentOrString("# ab", 4, "python3"), true);
  assert.equal(insideCommentOrString("x = 1", 5, "python3"), false);
  // 注释起点那个 # 本身还没「进入」注释：敲它的瞬间不该关补全
  assert.equal(insideCommentOrString("x = #", 5, "python3"), true);
  assert.equal(insideCommentOrString("x = 1\n#", 6, "python3"), false);
});

test("completions 优先补文中已有的变量名", () => {
  const text = "target = 1\nreturn tar";
  const items = completions({ text, caret: text.length, langSlug: "python3" });
  assert.equal(items[0].label, "target");
  assert.equal(items[0].kind, "word");
});

test("completions 补关键字与内置函数", () => {
  const items = completions({ text: "fo", caret: 2, langSlug: "python3" });
  const labels = items.map((x) => x.label);
  assert.ok(labels.includes("for"), "关键字 for 应在候选里");
  assert.ok(!labels.includes("foo"), "文中没有的词不该凭空出现");
});

test("completions 打了点只给方法，不给变量和片段", () => {
  const items = completions({ text: "nums.ap", caret: 7, langSlug: "python3" });
  const labels = items.map((x) => x.label);
  assert.ok(labels.includes("append"));
  assert.ok(!labels.includes("for range"), "点后面不该接片段");
  assert.ok(items.every((x) => x.kind === "method"), "只应有方法类候选");
  assert.equal(items[0].detail, "nums.");
});

test("completions 片段只在短前缀时给", () => {
  // 前缀是光标前那个词，不含空格：`for lo` 的前缀是 `lo`，`for` 本身已是上一条语句。
  const short = completions({ text: "for", caret: 3, langSlug: "python3" });
  const labels = short.map((x) => x.label);
  assert.ok(labels.includes("for range"), "前缀 for 应当命中片段");

  const long = completions({ text: "abcdefg", caret: 7, langSlug: "python3" });
  assert.ok(!long.some((x) => x.kind === "snippet"));
});

test("completions 前缀大小写不敏感，但原样返回词表大小写", () => {
  const items = completions({ text: "TRU", caret: 3, langSlug: "python3" });
  assert.ok(items.some((x) => x.label === "True"));
});

test("completions 不返回与已输入完全相同的词", () => {
  const items = completions({ text: "return None", caret: 11, langSlug: "python3" });
  assert.ok(!items.some((x) => x.label === "None"));
});

test("completions 未知语言不影响文中变量补全", () => {
  const items = completions({ text: "myVar = 1\nmyV", caret: 15, langSlug: "brainfuck" });
  assert.ok(items.some((x) => x.label === "myVar"));
});

test("applyCompletion 替换前缀并落光标到末尾", () => {
  const r = applyCompletion("nums.ap", 7, { label: "append" });
  assert.equal(r.text, "nums.append");
  assert.equal(r.caret, 11);
});

test("applyCompletion 用 insert 覆盖 label（片段）", () => {
  const r = applyCompletion("for", 3, { label: "for range", insert: "for i in range(n):\n    " });
  assert.equal(r.text, "for i in range(n):\n    ");
  assert.equal(r.caret, 23);
});

test("applyCompletion 的 $0 决定光标位置，且不写进正文", () => {
  const r = applyCompletion("fo", 2, { label: "for loop", insert: "for (int i = 0; i < n; i++) {\n    $0\n}" });
  assert.ok(!r.text.includes("$0"), "$0 是光标记号，不能留在代码里");
  assert.equal(r.text, "for (int i = 0; i < n; i++) {\n    \n}");
  // 光标应停在花括号内那一行（缩进之后），不是最后的 } 后面
  assert.equal(r.text.slice(0, r.caret), "for (int i = 0; i < n; i++) {\n    ");
});

test("applyCompletion 没有 $0 时光标落在末尾", () => {
  const r = applyCompletion("nums.ap", 7, { label: "append" });
  assert.equal(r.caret, r.text.length);
});
