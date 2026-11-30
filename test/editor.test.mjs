import test from "node:test";
import assert from "node:assert/strict";

import {
  caretPosition,
  lineStartOffset,
  indentSelection,
  indentOnEnter,
  skipOverClose,
  autoPair,
  lineMarkers,
  splitLines,
  leadingWhitespace,
  indentWidth,
} from "../src/lib/editor.mjs";

test("splitLines 保留 \\r：不能替用户重写换行符", () => {
  assert.deepEqual(splitLines("a\r\nb"), ["a\r", "b"]);
  assert.deepEqual(splitLines("a\n"), ["a", ""]);
  assert.deepEqual(splitLines(""), [""]);
  assert.deepEqual(splitLines(null), [""]);
});

test("caretPosition 行号 1 起、列号 0 起", () => {
  const t = "abc\ndef";
  assert.deepEqual(caretPosition(t, 0), { line: 1, col: 0 });
  assert.deepEqual(caretPosition(t, 3), { line: 1, col: 3 });
  // 换行符本身属于上一行末尾
  assert.deepEqual(caretPosition(t, 4), { line: 2, col: 0 });
  assert.deepEqual(caretPosition(t, 6), { line: 2, col: 2 });
  // 越界夹紧
  assert.deepEqual(caretPosition(t, 999), { line: 2, col: 3 });
  assert.deepEqual(caretPosition(t, -5), { line: 1, col: 0 });
});

test("lineStartOffset 与 caretPosition 互为反函数", () => {
  const t = "aa\nbbbb\n\nc";
  for (let line = 1; line <= 4; line += 1) {
    const off = lineStartOffset(t, line);
    assert.equal(caretPosition(t, off).line, line, `第 ${line} 行起点反解不回行号`);
    assert.equal(caretPosition(t, off).col, 0);
  }
});

test("leadingWhitespace / indentWidth：tab 按 tabSize 折算", () => {
  assert.equal(leadingWhitespace("    x"), "    ");
  assert.equal(leadingWhitespace("\t\tx"), "\t\t");
  assert.equal(leadingWhitespace("x"), "");
  assert.equal(indentWidth("    "), 4);
  assert.equal(indentWidth("\t"), 4);
  // 2 个空格后接 tab：tab 补到下一个 4 的倍数 → 4
  assert.equal(indentWidth("  \t"), 4);
});

test("indentSelection 单行缩进：光标不落在行首也要整行缩进", () => {
  const src = "foo\nbar";
  const r = indentSelection(src, 5, 5, false); // caret 在 bar 的 r 前
  assert.equal(r.text, "foo\n    bar");
  assert.equal(r.start, 9);
  assert.equal(r.end, 9);
});

test("indentSelection 多行缩进：起止光标各自跟随", () => {
  const src = "a\nb\nc";
  const r = indentSelection(src, 0, 5, false); // 选中 "a\nb\nc" 全部
  assert.equal(r.text, "    a\n    b\n    c");
  // 起点在第 1 行行首 → +4 = 4；终点在原文末尾，前面每行都多了 4 个空格
  // 外加最后一行也缩进了，所以是 5 + 4*3 = 17。
  assert.equal(r.start, 4);
  assert.equal(r.end, 17);
});

test("indentSelection 选区停在换行符上时不带上下一行", () => {
  const src = "aa\nbb\ncc";
  // 选中从 0 到 3（"aa\n"），第 2 行不该被缩进
  const r = indentSelection(src, 0, 3, false);
  assert.equal(r.text, "    aa\nbb\ncc");
});

test("indentSelection 空行不加缩进：否则回车会越滚越深", () => {
  const src = "a\n\nb";
  const r = indentSelection(src, 0, src.length, false);
  assert.equal(r.text, "    a\n\n    b");
});

test("indentSelection 反缩进：优先吃 tab，其次一层空格", () => {
  assert.equal(indentSelection("\tx", 1, 1, true).text, "x");
  assert.equal(indentSelection("    x", 4, 4, true).text, "x");
  // 只有 2 个空格时吃掉这 2 个
  assert.equal(indentSelection("  x", 3, 3, true).text, "x");
  // 没有缩进时不动
  assert.equal(indentSelection("x", 0, 0, true).text, "x");
});

test("indentSelection 起止颠倒也能正确处理", () => {
  const src = "a\nb";
  const r = indentSelection(src, 3, 0, false);
  assert.equal(r.text, "    a\n    b");
  assert.ok(r.start <= r.end);
});

test("indentOnEnter 沿用当前行缩进", () => {
  const src = "    foo";
  const r = indentOnEnter(src, 7);
  // "    foo" (7) + "\n" + "    " (4) = 12；光标落在新行缩进之后
  assert.equal(r.text, "    foo\n    ");
  assert.equal(r.caret, 12);
});

test("indentOnEnter 行尾是开括号时多缩一层", () => {
  const src = "def f():";
  const r = indentOnEnter(src, 8);
  assert.equal(r.text, "def f():\n    ");
});

test("indentOnEnter 光标夹在成对括号中间时拆成三行", () => {
  const src = "if (x) {}";
  // caret 在 } 前
  const r = indentOnEnter(src, 8);
  assert.equal(r.text, "if (x) {\n    \n}");
  assert.equal(r.caret, 13);
});

test("indentOnEnter 有选区时先删再换行", () => {
  const src = "abcdef";
  const r = indentOnEnter(src, 1, 4);
  // 删掉选中的 "bcd"，在 a 之后插入换行；当前行 "a" 无缩进，新行也不缩进。
  assert.equal(r.text, "a\nef");
  assert.equal(r.caret, 2);
});

test("skipOverClose 右边是同一字符时跳过", () => {
  const src = "()";
  assert.equal(skipOverClose(src, 1, ")"), 2);
  assert.equal(skipOverClose(src, 0, ")"), null);
});

test("autoPair 补括号，遇到词边界则不补", () => {
  const r = autoPair("foo", 3, "(");
  assert.equal(r.text, "foo()");
  assert.equal(r.caret, 4);
  // 后面紧跟标识符：不补，避免 foo(|)bar
  assert.equal(autoPair("foobar", 3, "("), null);
  // 已经有右括号：不补
  assert.equal(autoPair("foo)", 3, "("), null);
});

test("autoPair 引号：词后不补，空处补", () => {
  assert.equal(autoPair("", 0, '"').text, '""');
  // 紧跟在标识符后面（例如字符串字面量重复触发）不补
  assert.equal(autoPair("ab", 2, '"'), null);
  // 后面紧跟下一个词时不补
  assert.equal(autoPair("ab", 0, '"'), null);
});

test("lineMarkers 生成 1 起行号并标出当前行", () => {
  const m = lineMarkers(3, 2);
  assert.deepEqual(
    m.map((x) => x.n),
    [1, 2, 3],
  );
  assert.deepEqual(
    m.map((x) => x.active),
    [false, true, false],
  );
  // 非法行数至少给一行，否则行号列会塌掉
  assert.equal(lineMarkers(0, 0).length, 1);
});
