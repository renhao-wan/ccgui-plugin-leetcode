// 高亮 tokenizer 的契约测试。
//
// 最重要的不变量：`tokenize()` 的所有 token 拼回去必须与输入逐字节相同。
// 编辑器是叠层实现（下层高亮 <pre>、上层透明 textarea），差一个字符就会错行，
// 而这种错位在预览截图里只是「有点歪」，很难当成 bug 报出来。
import test from "node:test";
import assert from "node:assert/strict";

import { tokenize, langConfig, highlightTokens, highlightSpans } from "../src/lib/highlight.mjs";
import { completions } from "../src/lib/complete.mjs";

const PY = `class Solution:
    def twoSum(self, nums: List[int], target: int) -> List[int]:
        # 哈希表
        seen = {}
        for i, n in enumerate(nums):
            if target - n in seen:
                return [seen[target - n], i]
            seen[n] = i
        return []
`;

const JAVA = `class Solution {
    public int[] twoSum(int[] nums, int target) {
        // 双重循环
        for (int i = 0; i < nums.length; i++) {
            for (int j = i + 1; j < nums.length; j++) {
                if (nums[i] + nums[j] == target) return new int[]{i, j};
            }
        }
        return new int[]{};
    }
}
`;

const CPP = `class Solution {
public:
    vector<int> twoSum(vector<int>& nums, int target) {
        unordered_map<int, int> seen;
        for (int i = 0; i < (int)nums.size(); ++i) {
            auto it = seen.find(target - nums[i]);
            if (it != seen.end()) return {it->second, i};
            seen[nums[i]] = i;
        }
        return {};
    }
};
`;

const JS = `var twoSum = function(nums, target) {
  const seen = new Map();
  for (let i = 0; i < nums.length; i++) {
    const n = nums[i];
    if (seen.has(target - n)) return [seen.get(target - n), i];
    seen.set(n, i);
  }
  return [];
};
`;

const CASES = [
  ["python3", PY],
  ["java", JAVA],
  ["cpp", CPP],
  ["javascript", JS],
  // 不认识的 slug 也必须原样返回
  ["brainfuck", "+++[->++<]>.\\n# not code"],
  ["python3", ""],
  ["python3", "\n\n\n"],
];

test("tokenize 拼回去与原文逐字节相同", () => {
  for (const [lang, src] of CASES) {
    const joined = tokenize(src, lang).map((t) => t.text).join("");
    assert.equal(joined, src, `${lang} 的 token 拼回原文不一致`);
  }
});

test("tokenize 在不认识的语言上退化为单段 plain", () => {
  const toks = tokenize("anything at all", "no-such-lang");
  assert.equal(toks.length, 1);
  assert.equal(toks[0].type, "plain");
  assert.equal(toks[0].text, "anything at all");
});

test("关键字 / 字符串 / 注释 / 数字都被识别", () => {
  const py = tokenize(PY, "python3");
  const types = new Set(py.map((t) => t.type));
  assert.ok(types.has("keyword"), "python 没识别到关键字");
  assert.ok(types.has("comment"), "python 没识别到注释");
  assert.ok(types.has("punct"), "python 没识别到标点");
  assert.ok(py.some((t) => t.type === "keyword" && t.text === "class"));
  assert.ok(py.some((t) => t.type === "keyword" && t.text === "return"));
  assert.ok(py.some((t) => t.type === "comment" && t.text.includes("哈希表")));
  // `List[int]` 里的泛型参数不该被当成关键字
  assert.ok(!py.some((t) => t.type === "keyword" && t.text === "List"));

  const java = tokenize(JAVA, "java");
  assert.ok(java.some((t) => t.type === "keyword" && t.text === "public"));
  assert.ok(java.some((t) => t.type === "comment" && t.text.includes("双重循环")));
  assert.ok(java.some((t) => t.type === "number" && t.text === "0"));

  const cpp = tokenize(CPP, "cpp");
  assert.ok(cpp.some((t) => t.type === "keyword" && t.text === "public"));
  assert.ok(cpp.some((t) => t.type === "builtin" && t.text === "vector"));
});

test("字符串里的关键字不会被染色", () => {
  const src = 'const s = "return class const if";\n';
  const toks = tokenize(src, "javascript");
  const strTok = toks.find((t) => t.type === "string");
  assert.ok(strTok, "没识别到字符串");
  assert.equal(strTok.text, '"return class const if"');
});

test("注释里的引号不会吞掉后续代码", () => {
  const src = '// don\'t panic\nlet x = 1;\n';
  const toks = tokenize(src, "javascript");
  assert.equal(toks.map((t) => t.text).join(""), src);
  assert.ok(toks.some((t) => t.type === "keyword" && t.text === "let"));
  assert.ok(toks.some((t) => t.type === "number" && t.text === "1"));
});

test("未闭合的单行字符串只吞到行尾", () => {
  const src = 'let s = "unterminated\nlet ok = 2;\n';
  const toks = tokenize(src, "javascript");
  assert.equal(toks.map((t) => t.text).join(""), src);
  assert.ok(toks.some((t) => t.type === "keyword" && t.text === "let"));
  const nums = toks.filter((t) => t.type === "number").map((t) => t.text);
  assert.deepEqual(nums, ["2"], "第二行的数字应该恢复正常识别");
});

test("SQL 关键字大小写不敏感", () => {
  const toks = tokenize("SELECT id FROM t WHERE x = 1;", "mysql");
  const kws = toks.filter((t) => t.type === "keyword").map((t) => t.text);
  assert.deepEqual(kws, ["SELECT", "FROM", "WHERE"]);
});

test("highlightSpans 丢掉 plain/punct，只留可着色 token", () => {
  const spans = highlightSpans("int a = 1 + 2;", "cpp", "lc");
  assert.ok(spans.length > 0);
  for (const s of spans) {
    assert.ok(s.type !== "plain" && s.type !== "punct");
    assert.equal(s.cls, "lc-hl-" + s.type);
  }
});

test("langConfig 别名归一", () => {
  assert.ok(langConfig("go"), "golang 别名 go 应该可用");
  assert.ok(langConfig("C++"), "c++ 别名应该可用");
  assert.ok(langConfig("MYSQL"), "mysql 应该归一成 sql");
  assert.ok(langConfig("postgresql"), "postgresql 复用 sql 词表");
  assert.ok(langConfig("pandas"), "pandas 别名归一到 pythondata");
  assert.equal(langConfig("brainfuck"), null, "没收录的语言才返回 null");
});

test("力扣 languageList 的 26 种语言全部有词表", () => {
  // 名单来源：https://leetcode.cn/graphql/ query { languageList { id name } }
  // 少一种就意味着那种语言的代码只剩文中标识符可补、关键字一个都不给。
  const LEETCODE = [
    "cpp", "java", "python", "c", "csharp", "javascript", "ruby", "bash", "swift",
    "golang", "python3", "scala", "kotlin", "mssql", "oraclesql", "rust", "php",
    "typescript", "racket", "erlang", "elixir", "dart", "pythondata", "postgresql",
    "cangjie", "mysql",
  ];
  const missing = LEETCODE.filter((s) => !langConfig(s));
  assert.deepEqual(missing, [], "这些语言没有词表：" + missing.join(" "));
});

test("新补的七种语言都能切出关键字", () => {
  const cases = [
    ["dart", "final x = 1; for (var i = 0; i < 3; i++) { print(x); }", ["for", "var"]],
    ["racket", "(define (f x) (if (> x 0) x 0))", ["define", "if"]],
    ["erlang", "f(X) when X > 0 -> case X of 1 -> ok; _ -> no end.", ["when", "case"]],
    ["elixir", "defmodule A do def f(x), do: case x do 1 -> :ok end end", ["defmodule", "def"]],
    ["cangjie", "func add(a: Int64, b: Int64): Int64 { return a + b }", ["func", "return"]],
    ["postgresql", "SELECT id FROM t WHERE x IS NOT NULL;", ["SELECT", "WHERE"]],
    ["pythondata", "import pandas as pd\ndf = pd.DataFrame()", ["import"]],
  ];
  for (const [slug, code, need] of cases) {
    const kinds = new Map(tokenize(code, slug).map((t) => [t.text, t.type]));
    for (const w of need) {
      assert.equal(kinds.get(w), "keyword", slug + " 里 " + w + " 应是关键字");
    }
  }
});

test("SQL 大小写不敏感：COUNT 与 count 都是内置函数", () => {
  // 漏了这个判定，大写写法会被当成普通文本，补全里也不会出现。
  for (const code of ["SELECT COUNT(*) FROM t", "select count(*) from t"]) {
    const bi = tokenize(code, "mysql").filter((t) => t.type === "builtin").map((t) => t.text);
    assert.equal(bi.length, 1, code + " 应有一个内置函数 token");
  }
  const items = completions({ text: "select co", caret: 9, langSlug: "mysql" });
  assert.ok(items.some((x) => x.label === "count" && x.kind === "function"), "小写 co 应补出内置 count");
});

test("Pandas 题的 pandas API 归成内置而非普通文本", () => {
  const toks = tokenize("df.groupby('a').agg('sum')", "pythondata");
  const bi = toks.filter((t) => t.type === "builtin").map((t) => t.text);
  assert.ok(bi.includes("groupby"), "groupby 应是内置");
  assert.ok(bi.includes("agg"), "agg 应是内置");
});

test("补全在新增语言里能给出关键字", () => {
  const items = completions({ text: "fu", caret: 2, langSlug: "cangjie" });
  assert.ok(items.some((x) => x.label === "func"), "仓颉打 fu 应补出 func");
});

test("highlightTokens 与 tokenize 等价", () => {
  assert.deepEqual(highlightTokens(PY, "python3"), tokenize(PY, "python3"));
});

test("大文件不会卡死（1000 行 python）", () => {
  const big = PY.repeat(200);
  const t0 = Date.now();
  const toks = tokenize(big, "python3");
  assert.equal(toks.map((t) => t.text).join(""), big);
  assert.ok(Date.now() - t0 < 1500, "1000 行代码高亮耗时超过 1.5s");
});
