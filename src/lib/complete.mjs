/**
 * 代码补全：把「光标前的一小段字」变成「一列候选」。
 *
 * 和 Monaco 的差距要说清楚：真正的好补全要**类型推断**——看到 `nums.` 就
 * 知道 `nums` 是 `int[]`，因此给出 `length` 而不是 `len`。那需要解析整棵树、
 * 维护符号表，不是零依赖单文件能扛的。这里做的是「词法级补全」：
 *
 *   1. 文中已出现的标识符（变量名、函数名）——写 `left` 后到处能补出 `left`
 *   2. 当前语言的关键字 / 字面量 / 内置函数——`for` / `None` / `len`
 *   3. 常见方法名——`append` / `push_back` / `getOrDefault`
 *   4. 力扣高频套路片段——`for (int i = 0; i < n; i++)`
 *
 * 刷题时这四类覆盖了绝大多数重复输入。给不出 `nums.length` 这种精确建议，
 * 但至少不会在你打 `ap` 时一片空白。
 *
 * 纯函数、无 DOM 依赖，可单测。
 */

import { langConfig, tokenize } from "./highlight.mjs";

/**
 * 一段文字里「补全用的词」。
 *
 * 跳过注释和字符串：`// 这里算 nums` 里的 `nums` 不该出现在候选里，
 * 打 `nu` 时冒出来的第一个是注释里的词，比什么都难受。词法分析
 * `highlight.mjs` 已经做过了，直接复用它切出来的 token 类型。
 */
export function wordsInText(text, langSlug) {
  const set = new Set();
  const re = /[A-Za-z_$][A-Za-z0-9_$]*/g;
  const src = String(text || "");
  for (const tok of tokenize(src, langSlug)) {
    if (tok.type === "comment" || tok.type === "string") continue;
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(tok.text))) {
      // 太短（1 个字符）的词不补：`i` `j` `n` 这类打出来就完了，
      // 放在候选里反而把有用的挤下去。
      if (m[0].length >= 2) set.add(m[0]);
    }
  }
  return set;
}

/**
 * 光标前的「补全前缀」。
 *
 * 只往前取连续的标识符字符；遇到 `.` 时把点前的接收者也带上，用来判断
 * 「是在打方法名还是在打变量名」。
 *
 * @param {string} text
 * @param {number} caret
 * @returns {{ word: string, receiver: string, start: number }}
 *   `word` 是当前正在输入的词，`receiver` 是 `.` 前面的部分（没有则为空）
 */
export function completionPrefix(text, caret) {
  const src = String(text || "");
  const pos = Math.max(0, Math.min(Number(caret) || 0, src.length));
  let start = pos;
  while (start > 0 && /[A-Za-z0-9_$]/.test(src[start - 1])) start -= 1;
  const word = src.slice(start, pos);

  let receiver = "";
  if (src[start - 1] === ".") {
    let rEnd = start - 1;
    let rStart = rEnd;
    while (rStart > 0 && /[A-Za-z0-9_$]/.test(src[rStart - 1])) rStart -= 1;
    receiver = src.slice(rStart, rEnd);
  }
  return { word, receiver, start };
}

/**
 * 各语言的常见方法名。**只收力扣题里真正高频的**，不做完整标准库——
 * 列表越长，候选里噪声越多，补全反而变慢。
 *
 * 键是 langConfig 的 key（也就是 ALIASES 归一化后的值）。
 */
const METHODS = {
  python3: [
    "append", "extend", "insert", "pop", "remove", "index", "count", "sort", "reverse",
    "keys", "values", "items", "get", "setdefault", "update", "add", "discard",
    "isalpha", "isdigit", "isalnum", "isspace", "lower", "upper", "strip", "split", "join",
    "startswith", "endswith", "replace", "find", "format",
  ],
  java: [
    "length", "charAt", "substring", "indexOf", "lastIndexOf", "toCharArray", "equals",
    "compareTo", "isEmpty", "contains", "containsKey", "containsValue", "keySet", "entrySet",
    "getOrDefault", "putIfAbsent", "computeIfAbsent", "addLast", "addFirst", "pollFirst",
    "pollLast", "peekFirst", "peekLast", "offer", "poll", "peek", "size", "toString",
  ],
  cpp: [
    "size", "push_back", "pop_back", "emplace_back", "emplace", "begin", "end", "rbegin",
    "rend", "empty", "clear", "erase", "insert", "find", "count", "substr", "length",
    "front", "back", "top", "push", "pop", "first", "second", "lower_bound", "upper_bound",
  ],
  c: ["strlen", "strcmp", "strcpy", "memset", "memcpy", "malloc", "calloc", "free", "qsort"],
  javascript: [
    "length", "push", "pop", "shift", "unshift", "slice", "splice", "concat", "join",
    "map", "filter", "reduce", "forEach", "find", "findIndex", "includes", "indexOf",
    "sort", "reverse", "split", "trim", "toLowerCase", "toUpperCase", "charAt", "substring",
    "has", "add", "delete", "get", "set", "keys", "values", "entries", "max", "min",
  ],
  typescript: [
    "length", "push", "pop", "shift", "unshift", "slice", "splice", "concat", "join",
    "map", "filter", "reduce", "forEach", "find", "findIndex", "includes", "indexOf",
    "sort", "reverse", "split", "trim", "toLowerCase", "toUpperCase", "charAt", "substring",
    "has", "add", "delete", "get", "set", "keys", "values", "entries", "max", "min",
  ],
  golang: [
    "append", "len", "cap", "make", "new", "copy", "delete", "range", "Push", "Pop",
    "PushBack", "PopBack", "Back", "Front", "Len",
  ],
  rust: [
    "len", "push", "pop", "iter", "into_iter", "iter_mut", "map", "filter", "collect",
    "fold", "rev", "sort", "sort_by", "sort_unstable", "to_string", "chars", "bytes",
    "contains", "insert", "remove", "get", "get_mut", "entry", "or_insert", "unwrap",
  ],
  kotlin: [
    "size", "add", "remove", "get", "set", "addFirst", "addLast", "removeFirst", "removeLast",
    "first", "last", "isEmpty", "contains", "indexOf", "sorted", "sortedBy", "map", "filter",
    "fold", "sum", "toInt", "toLong", "toCharArray", "substring", "charAt",
  ],
  swift: [
    "count", "append", "insert", "remove", "removeAll", "contains", "first", "last",
    "sorted", "map", "filter", "reduce", "prefix", "suffix", "isEmpty", "max", "min",
  ],
  ruby: ["push", "pop", "shift", "unshift", "length", "size", "each", "map", "select", "reduce", "sort", "reverse", "include?", "index"],
  php: ["count", "array_push", "array_pop", "array_shift", "array_merge", "sort", "usort", "implode", "explode", "strlen", "substr", "str_split", "in_array"],
  scala: ["length", "size", "head", "tail", "map", "filter", "foldLeft", "sortBy", "sorted", "reverse", "append", "prepend", "isEmpty", "contains"],
  sql: ["COUNT", "SUM", "AVG", "MAX", "MIN", "GROUP", "ORDER", "HAVING", "LIMIT", "OFFSET", "JOIN", "UNION"],
  bash: ["echo", "read", "printf", "expr", "test", "exit", "export"],
};

/**
 * 套路片段。
 *
 * `insert` 里用 `$0` 标记「敲完之后光标停在哪」。不写标记就落在末尾——
 * 但 `for (...) { ... }` 这种结构，光标必须停在花括号里面，落在 `}` 后面
 * 等于每次都得再按一次上方向键。
 *
 * 只收「每次刷题都要手打一遍」的几种：遍历、二分、哈希表。为什么不做成大
 * 而全的片段库：补全列表是给「打到一半想省事」用的，几十条候选里翻找比手打更慢。
 */
const SNIPPETS = {
  python3: [
    { label: "for range", insert: "for i in range(n):\n    $0" },
    { label: "for enumerate", insert: "for i, x in enumerate(arr):\n    $0" },
    { label: "while loop", insert: "while left <= right:\n    $0" },
    { label: "dict get", insert: "seen.get(x, 0)" },
    { label: "binary search", insert: "lo, hi = 0, len(nums) - 1\nwhile lo <= hi:\n    mid = (lo + hi) // 2\n    $0" },
  ],
  java: [
    { label: "for loop", insert: "for (int i = 0; i < n; i++) {\n    $0\n}" },
    { label: "enhanced for", insert: "for (int x : nums) {\n    $0\n}" },
    { label: "while loop", insert: "while (left <= right) {\n    $0\n}" },
    { label: "HashMap get", insert: "map.getOrDefault(key, 0)" },
    { label: "HashMap put", insert: "map.put(key, map.getOrDefault(key, 0) + 1);" },
  ],
  cpp: [
    { label: "for loop", insert: "for (int i = 0; i < n; i++) {\n    $0\n}" },
    { label: "range for", insert: "for (auto& x : nums) {\n    $0\n}" },
    { label: "while loop", insert: "while (left <= right) {\n    $0\n}" },
    { label: "unordered_map", insert: "unordered_map<int, int> mp;" },
    { label: "sort", insert: "sort(nums.begin(), nums.end());" },
  ],
  javascript: [
    { label: "for loop", insert: "for (let i = 0; i < n; i++) {\n    $0\n}" },
    { label: "for of", insert: "for (const x of nums) {\n    $0\n}" },
    { label: "Map get", insert: "map.get(key) ?? 0" },
    { label: "Map set", insert: "map.set(key, (map.get(key) ?? 0) + 1);" },
    { label: "binary search", insert: "let lo = 0, hi = nums.length - 1;\nwhile (lo <= hi) {\n    const mid = (lo + hi) >> 1;\n    $0\n}" },
  ],
  typescript: [
    { label: "for loop", insert: "for (let i = 0; i < n; i++) {\n    $0\n}" },
    { label: "for of", insert: "for (const x of nums) {\n    $0\n}" },
    { label: "Map get", insert: "map.get(key) ?? 0" },
    { label: "Map set", insert: "map.set(key, (map.get(key) ?? 0) + 1);" },
  ],
};

/**
 * 生成候选列表。
 *
 * 排序规则（分数高的在前）：
 *   4 = 前缀完全相等且是关键词
 *   3 = 文中出现过的标识符（用户自己的变量，最可能想补）
 *   2 = 前缀匹配的内置函数 / 方法
 *   1 = 前缀匹配的关键字
 *   0 = 片段（只在输入很短时给）
 *
 * @param {object} opts
 * @param {string} opts.text 全文
 * @param {number} opts.caret 光标位置
 * @param {string} opts.langSlug 力扣的 langSlug
 * @param {number} [opts.limit] 最多返回几条，默认 12
 * @returns {Array<{ label: string, kind: string, detail: string, insert?: string, caretOffset?: number }>}
 */
export function completions(opts) {
  const src = String((opts && opts.text) || "");
  const caret = Number((opts && opts.caret) || 0);
  const langSlug = (opts && opts.langSlug) || "";
  const limit = Math.max(1, Number((opts && opts.limit) || 12));

  const { word, receiver } = completionPrefix(src, caret);
  const lower = word.toLowerCase();
  const cfg = langConfig(langSlug);
  const key = keyFor(langSlug);

  // 光标不在任何词上（刚敲了空格 / 换行）：什么都不弹。
  // 这一条是「补全什么时候出现」的总闸——不然每按一次空格都跳一次列表。
  if (!word && !receiver) return [];

  // 注释 / 字符串里不补：写 `# 遍历 nums` 时弹出 `nums` 只会挡视线。
  // 判据复用高亮的分词器——它已经知道各语言的注释与字符串边界，
  // 再写一套正则必然和它漂开。
  if (insideCommentOrString(src, caret, langSlug)) return [];

  const scored = new Map(); // label → { score, item }

  const consider = (label, kind, detail, score, extra) => {
    if (!label || label === word) return;
    if (lower && !label.toLowerCase().startsWith(lower)) return;
    const prev = scored.get(label);
    if (prev && prev.score >= score) return;
    scored.set(label, {
      score,
      item: Object.assign({ label, kind, detail }, extra || {}),
    });
  };

  const methods = METHODS[key] || [];

  if (receiver) {
    // 打了点：用户明确在选某个对象的成员，**只给方法**。
    // 这时候再把变量名塞进候选，只会把 `append` 挤到列表外面。
    // 并且不给片段——`nums.` 后面不可能接 `for loop`。
    //
    // detail 写接收者，而不是「方法」两个字：徽章已经标了「方法」，
    // 这里重复一遍等于白占一列；写 `nums.` 反而让人一眼看出补的是谁的方法。
    for (const m of methods) consider(m, "method", receiver + ".", 3);
  } else {
    // 自己的变量名排最前：`nums` `target` 这类是刷题时补得最多的。
    // 用语言词表切，字符串/注释里的词不进候选；没有该语言时 tokenize
    // 退回「整段 plain」，行为等同直接扫全文。**这一步不依赖 cfg**，
    // 词表里没有的语言也照样补自己的变量名。
    for (const w of wordsInText(src, langSlug)) {
      consider(w, "word", "", 3);
    }
    if (cfg) {
      for (const b of cfg.builtins || []) consider(b, "function", "", 2);
      for (const k of cfg.keywords || []) consider(k, "keyword", "", 1);
      for (const l of cfg.literals || []) consider(l, "literal", "", 1);
    }

    for (const m of methods) consider(m, "method", "", 0.5);

    // 片段只在「刚起头」时给：前缀不超过 3 个字符，且片段名以它开头。
    // 用 startsWith 而不是 includes：打 `or` 时不该冒出 `for loop`。
    if (word.length <= 3) {
      for (const sn of SNIPPETS[key] || []) {
        if (lower && !sn.label.toLowerCase().startsWith(lower)) continue;
        // 片段用独立键，避免 label 与普通词同名时互相覆盖。
        // detail 放插入内容的首行预览——「片段」两个字徽章已经说了，
        // 再重复一遍等于白占一列；真正的信息是「敲下去会变成什么」。
        scored.set("snippet:" + sn.label, {
          score: 0,
          item: {
            label: sn.label,
            kind: "snippet",
            detail: snippetPreview(sn.insert),
            insert: sn.insert,
          },
        });
      }
    }
  }

  const list = [...scored.values()].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    // 打了点的时候候选全是方法，按词表原顺序（常用的排在前面）更合理，
    // 别被「短词优先」打乱成 size / get / set 那种顺序。
    if (receiver) return 0;
    // 否则短词优先：`len` 比 `length` 更可能是想打的。
    return a.item.label.length - b.item.label.length || a.item.label.localeCompare(b.item.label);
  });

  return list.slice(0, limit).map((x) => x.item);
}

/**
 * 光标是不是落在注释或字符串里。
 *
 * 复用 `tokenize()` 的切分：它是真按各语言的词法边界走的，比再写一套正则
 * 可靠得多，也不会和着色层漂开。没有对应语言配置时 tokenize 返回整段
 * plain，这里自然返回 false——退化成「哪里都能补」，不是错误。
 */
export function insideCommentOrString(text, caret, langSlug) {
  const src = String(text || "");
  const pos = Math.max(0, Math.min(Number(caret) || 0, src.length));
  let seen = 0;
  for (const tok of tokenize(src, langSlug)) {
    const end = seen + tok.text.length;
    // 光标落在 token 内部（含最后一个字符之后的位置）就算在里面。
    // 用 `pos > seen` 而不是 `>=`：行注释起点本身是敲 `#` 的瞬间，那时
    // 还没进注释，不该立刻关掉补全。
    if (pos > seen && pos <= end) {
      return tok.type === "comment" || tok.type === "string";
    }
    seen = end;
  }
  return false;
}

/** 片段插入内容的一行预览：去掉 $0 记号，压掉空白，太长就截断。 */
function snippetPreview(insert) {
  const s = String(insert || "").replace(/\$0/g, "");
  // 空白（含换行）压成单个空格：弹层是一行 26px 的高，多行显示不下。
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > 42 ? flat.slice(0, 41) + "…" : flat;
}

/** 力扣 langSlug → METHODS/SNIPPETS 的键。与 highlight 的 ALIASES 保持一致。 */
function keyFor(langSlug) {
  const s = String(langSlug || "").toLowerCase();
  const map = {
    python: "python3", py: "python3", python3: "python3", "python3.10": "python3",
    cpp: "cpp", "c++": "cpp", c: "c",
    java: "java",
    javascript: "javascript", js: "javascript", nodejs: "javascript",
    typescript: "typescript", ts: "typescript",
    golang: "golang", go: "golang",
    rust: "rust", rs: "rust",
    kotlin: "kotlin", swift: "swift", ruby: "ruby", rb: "ruby",
    php: "php", scala: "scala",
    bash: "bash", sh: "bash", shell: "bash",
    mysql: "sql", mssql: "sql", oraclesql: "sql", sql: "sql",
  };
  return map[s] || s;
}

/**
 * 把一条候选应用到文本上。
 *
 * 光标位置由 `$0` 标记决定（片段），没有标记就落到插入内容末尾。
 * 标记本身不写进正文——它是「光标停这里」的记号，不是文本的一部分。
 *
 * @param {string} text
 * @param {number} caret
 * @param {object} item completions() 返回的一项
 * @returns {{ text: string, caret: number }}
 */
export function applyCompletion(text, caret, item) {
  const src = String(text || "");
  const pos = Math.max(0, Math.min(Number(caret) || 0, src.length));
  const { start } = completionPrefix(src, pos);
  let insertText = item && typeof item.insert === "string" ? item.insert : item ? item.label : "";
  let offset = insertText.length;
  const mark = insertText.indexOf("$0");
  if (mark !== -1) {
    offset = mark;
    insertText = insertText.slice(0, mark) + insertText.slice(mark + 2);
  }
  const next = src.slice(0, start) + insertText + src.slice(pos);
  return { text: next, caret: start + offset };
}
