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
  assert.deepEqual(completionPrefix("nums = [1]", 4), { word: "nums", start: 0 });
  assert.deepEqual(completionPrefix("x = foo", 7), { word: "foo", start: 4 });
  // 光标在词中间：只取前半截
  assert.deepEqual(completionPrefix("foobar", 3), { word: "foo", start: 0 });
});

test("completionPrefix 遇到点就断在点上", () => {
  // 没有类型推断，点后面的词仍按普通前缀处理：`nums.ap` 的前缀是 `ap`
  assert.deepEqual(completionPrefix("nums.ap", 7), { word: "ap", start: 5 });
  // 只有点、还没打字母：前缀为空
  assert.deepEqual(completionPrefix("nums.", 5), { word: "", start: 5 });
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

test("completions 打了点不弹", () => {
  // 没有成员表也没有类型推断：`nums.` 后面给不出可靠候选，空着比乱给强。
  assert.deepEqual(completions({ text: "nums.", caret: 5, langSlug: "python3" }), []);
  assert.deepEqual(completions({ text: "nums.ap", caret: 7, langSlug: "python3" }), []);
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

test("completions 正文里的语言词汇不标成变量", () => {
  // Java 的 int 是关键字、Integer 是内置类型。它们正文里有，是因为语言
  // 本来就该这么写；标成「变量」会让用户以为是自己定义的，还会把真变量挤下去。
  const text = "class Solution {\n    int n = 0;\n    Integer x = null;\n    in";
  const items = completions({ text, caret: text.length, langSlug: "java" });
  const byLabel = Object.fromEntries(items.map((x) => [x.label, x.kind]));
  assert.equal(byLabel.int, "keyword", "int 是关键字，不是变量");
  assert.equal(byLabel.Integer, "function", "Integer 是内置类型，不是变量");
  assert.ok(!items.some((x) => x.kind === "word" && /^(int|Integer)$/.test(x.label)));
});

test("completions 真变量仍然排在词汇前面", () => {
  // `infor` 是用户自己的变量，`int` 是关键字：打 `inf` 时变量在前。
  const text = "int infor = 0;\n inf";
  const items = completions({ text, caret: text.length, langSlug: "java" });
  assert.equal(items[0].label, "infor");
  assert.equal(items[0].kind, "word");
});

test("completions 没有方法名与片段两类来源", () => {
  // 打 `ap`：词表里没有 append，文中也没有，就该什么也不给。
  assert.deepEqual(completions({ text: "ap", caret: 2, langSlug: "python3" }), []);
  // 打 `for`：只可能命中关键字本身，不可能冒出 `for range` 之类的片段。
  const items = completions({ text: "for", caret: 3, langSlug: "java" });
  const kinds = items.map((x) => x.kind);
  assert.ok(!kinds.includes("snippet"), "片段来源已删除");
  assert.ok(!kinds.includes("method"), "方法名来源已删除");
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

test("completions 候选只带 label 与 kind", () => {
  const items = completions({ text: "fo", caret: 2, langSlug: "python3" });
  assert.ok(items.length > 0);
  for (const it of items) {
    assert.deepEqual(Object.keys(it).sort(), ["kind", "label"]);
  }
});

test("applyCompletion 替换前缀并落光标到末尾", () => {
  const r = applyCompletion("nums.ap", 7, { label: "append" });
  assert.equal(r.text, "nums.append");
  assert.equal(r.caret, 11);
  assert.equal(r.caret, r.text.length);
});

test("applyCompletion 支持在词中间替换", () => {
  const r = applyCompletion("nums.apX", 7, { label: "append" });
  assert.equal(r.text, "nums.appendX");
  assert.equal(r.caret, 11);
});
