/**
 * 代码补全：把「光标前的一小段字」变成「一列候选」。
 *
 * 和 Monaco 的差距要说清楚：真正的好补全要**类型推断**——看到 `nums.` 就
 * 知道 `nums` 是 `int[]`，因此给出 `length` 而不是 `len`。那需要解析整棵树、
 * 维护符号表，不是零依赖单文件能扛的。这里做的是「词法级补全」，只有两类来源：
 *
 *   1. 文中已出现的标识符（变量名、函数名）——写 `left` 后到处能补出 `left`
 *   2. 当前语言的关键字 / 字面量 / 内置函数——`for` / `None` / `len`
 *
 * 刻意**不做**「常见方法名」和「套路片段」。方法名表没有类型推断撑着，就只是
 * 一堆噪声：打 `nums.` 后弹出一串 `append`，可 `nums` 在 Java 里根本没有它；
 * 片段则会在刚起头时把用户真正想补的变量挤到后面。宁可少给，也不给错。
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
 * 光标前的「补全前缀」：往前取连续的一段标识符字符。
 *
 * @param {string} text
 * @param {number} caret
 * @returns {{ word: string, start: number }} `word` 是正在输入的词，`start` 是它的起点
 */
export function completionPrefix(text, caret) {
  const src = String(text || "");
  const pos = Math.max(0, Math.min(Number(caret) || 0, src.length));
  let start = pos;
  while (start > 0 && /[A-Za-z0-9_$]/.test(src[start - 1])) start -= 1;
  return { word: src.slice(start, pos), start };
}

/**
 * 一个词在当前语言里**本来是干什么的**。
 *
 * 正文里扫到的词不能一律当「用户的变量」：Java 的 `int` 是关键字、
 * `Integer` 是内置类型，它们出现在正文里是因为语言本来就这么写，
 * 标成「变量」既错又会把真正的变量挤下去。这里按词表反查一次。
 */
function vocabularyKind(cfg, label) {
  if (!cfg) return "";
  const lower = label.toLowerCase();
  // 大小写不敏感的语言（SQL）要用小写索引判断，否则正文里的 `COUNT`
  // 明明是个内置函数却会被当成用户变量。
  const builtinHit = cfg.caseInsensitive
    ? cfg.builtinLower && cfg.builtinLower.has(lower)
    : cfg.builtinSet && cfg.builtinSet.has(label);
  if (builtinHit) return "function";
  if (cfg.keysLower && cfg.keysLower.has(lower)) return "keyword";
  if (cfg.litLower && cfg.litLower.has(lower)) return "literal";
  return "";
}

/**
 * 生成候选列表。
 *
 * 排序规则（分数高的在前）：
 *   3 = 文中出现的、且不是语言词汇的标识符（用户自己的变量，最可能想补）
 *   2 = 词表里的项：内置函数 / 关键字 / 字面量
 * 同分时短词优先——`len` 比 `length` 更可能是想打的。
 *
 * 注意：正文扫到的词如果本身是词汇（`int` / `Integer` / `None`），按词汇
 * 算分与归类，不按「变量」——否则打 `in` 时第一个是标着「变量」的 `int`。
 *
 * @param {object} opts
 * @param {string} opts.text 全文
 * @param {number} opts.caret 光标位置
 * @param {string} opts.langSlug 力扣的 langSlug
 * @param {number} [opts.limit] 最多返回几条，默认 12
 * @returns {Array<{ label: string, kind: string }>}
 */
export function completions(opts) {
  const src = String((opts && opts.text) || "");
  const caret = Number((opts && opts.caret) || 0);
  const langSlug = (opts && opts.langSlug) || "";
  const limit = Math.max(1, Number((opts && opts.limit) || 12));

  const { word } = completionPrefix(src, caret);
  const lower = word.toLowerCase();
  const cfg = langConfig(langSlug);

  // 光标不在任何词上（刚敲了空格 / 换行 / 点）：什么都不弹。
  // 这一条是「补全什么时候出现」的总闸——不然每按一次空格都跳一次列表。
  // `nums.` 也落在这里：没有类型推断就不知道 `nums` 是什么，点后面给不出
  // 可靠候选，空着比乱给强。
  if (!word) return [];

  // 注释 / 字符串里不补：写 `# 遍历 nums` 时弹出 `nums` 只会挡视线。
  // 判据复用高亮的分词器——它已经知道各语言的注释与字符串边界，
  // 再写一套正则必然和它漂开。
  if (insideCommentOrString(src, caret, langSlug)) return [];

  const scored = new Map(); // label → { score, item }

  const consider = (label, kind, score) => {
    if (!label || label === word) return;
    if (lower && !label.toLowerCase().startsWith(lower)) return;
    const prev = scored.get(label);
    if (prev && prev.score >= score) return;
    scored.set(label, { score, item: { label, kind } });
  };

  // 自己的变量名排最前：`nums` `target` 这类是刷题时补得最多的。
  // 用语言词表切，字符串/注释里的词不进候选；没有该语言时 tokenize
  // 退回「整段 plain」，行为等同直接扫全文。**这一步不依赖 cfg**，
  // 词表里没有的语言也照样补自己的变量名。
  //
  // 扫到的词若是语言本身的词汇（Java 的 `int`、`Integer`），按词汇归类
  // 计 2 分——把它标成「变量」会把真变量挤下去，用户也会以为它是自己写的。
  for (const w of wordsInText(src, langSlug)) {
    const kind = vocabularyKind(cfg, w);
    if (kind) consider(w, kind, 2);
    else consider(w, "word", 3);
  }
  if (cfg) {
    for (const b of cfg.builtins || []) consider(b, "function", 2);
    for (const k of cfg.keywords || []) consider(k, "keyword", 2);
    for (const l of cfg.literals || []) consider(l, "literal", 2);
  }

  return [...scored.values()]
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.item.label.length - b.item.label.length ||
        a.item.label.localeCompare(b.item.label),
    )
    .slice(0, limit)
    .map((x) => x.item);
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

/**
 * 把一条候选应用到文本上：替换掉光标前的半截词，光标落到词尾。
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
  const label = item && item.label ? String(item.label) : "";
  const next = src.slice(0, start) + label + src.slice(pos);
  return { text: next, caret: start + label.length };
}
