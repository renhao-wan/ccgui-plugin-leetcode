/**
 * 力扣学习计划（CC GUI 插件）。
 *
 * 登录：落盘 scripts/login.mjs + mini-ws.mjs → exec:node 起 Chrome CDP 取 cookie。
 * 数据：plugin_http_request → https://leetcode.cn/graphql/
 * AI：ctx.agent.start 生成题解；不做自动提交。
 */

// ---- 以下由 src/lib/*.mjs 与共用库 内联生成 ----
// ---- src/lib/graphql.mjs ----
/** GraphQL 查询与变量校验（纯函数，可单测）。 */

const PROGRESS_TYPES = Object.freeze(["ON_GOING", "HISTORY"]);

const Q_USER_STATUS = `query{userStatus{isSignedIn username isPremium isVerified avatar}}`;

const Q_MY_PLANS = `query GetMyStudyPlan($progressType: PlanUserProgressTypeEnum!, $offset: Int!, $limit: Int!) {
  studyPlanV2UserProgresses(progressType: $progressType, offset: $offset, limit: $limit) {
    hasMore
    total
    planUserProgresses {
      id
      plan { slug name questionNum premiumOnly onGoing highlight cover }
      finishedQuestionNum
      startedAt
      latestSubmissionAt
      allCompletedAt
      quittedAt
      nextQuestionInfo {
        inPremiumSubgroup
        nextQuestion { id questionFrontendId title titleSlug translatedTitle }
      }
    }
  }
}`;

// 不要写 award：它是对象类型 MedalNode，必须带子选择，
// 裸写字段会 400「Field "award" of type "MedalNode" must have a sub selection」。
// 注意注释只能写在这里，不能写进模板字符串——GraphQL 的注释符是 `#` 不是 `//`，
// 写进去会被当成语法字符，服务器回「Syntax Error GraphQL Unexpected character」。
//
// topicTags 的中文字段名**按节点类型不同**，两者正好相反（真实接口验证）：
//   plan.questions[].topicTags → CommonTagNode，字段 nameTranslated
//   question.topicTags         → TopicTagNode，字段 translatedName
// 写反直接 400「Cannot query field ...」，整个查询挂掉。
const Q_PLAN_DETAIL = `query($planSlug: String!) {
  studyPlanV2Detail(planSlug: $planSlug) {
    slug name highlight description premiumOnly
    planSubGroups {
      slug name questionNum premiumOnly
      questions {
        titleSlug title translatedTitle questionFrontendId
        difficulty
        status
        topicTags { name nameTranslated slug }
      }
    }
  }
}`;

const Q_QUESTION = `query getQuestionDetail($titleSlug: String!) {
  question(titleSlug: $titleSlug) {
    questionId title translatedTitle difficulty
    content translatedContent
    codeSnippets { lang langSlug code }
    sampleTestCase exampleTestcases
    metaData
    enableRunCode stats likes dislikes
    topicTags { name translatedName slug }
  }
}`;

function assertProgressType(progressType) {
  if (!PROGRESS_TYPES.includes(progressType)) {
    throw new Error("invalid progressType: " + progressType + "（仅 ON_GOING / HISTORY）");
  }
  return progressType;
}

function buildMyPlansBody(progressType, offset = 0, limit = 20) {
  return {
    query: Q_MY_PLANS,
    variables: {
      progressType: assertProgressType(progressType),
      offset: Math.max(0, Number(offset) || 0),
      limit: Math.min(50, Math.max(1, Number(limit) || 20)),
    },
  };
}

function buildPlanDetailBody(planSlug) {
  const slug = String(planSlug || "").trim();
  if (!slug) throw new Error("planSlug 不能为空");
  return { query: Q_PLAN_DETAIL, variables: { planSlug: slug } };
}

function buildQuestionBody(titleSlug) {
  const slug = String(titleSlug || "").trim();
  if (!slug) throw new Error("titleSlug 不能为空");
  return { query: Q_QUESTION, variables: { titleSlug: slug } };
}

function buildUserStatusBody() {
  return { query: Q_USER_STATUS };
}

/**
 * 解析 GraphQL 响应；接口变更时给出明确文案。
 * @returns {{ ok: true, data: object } | { ok: false, kind: string, message: string }}
 */
function parseGraphqlJson(raw) {
  let json;
  try {
    json = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return { ok: false, kind: "parse", message: "力扣返回了无法解析的内容" };
  }
  if (!json || typeof json !== "object") {
    return { ok: false, kind: "parse", message: "力扣返回为空" };
  }
  if (Array.isArray(json.errors) && json.errors.length) {
    const msg = String((json.errors[0] && json.errors[0].message) || "GraphQL 错误");
    if (/invalid value|Unknown type|Cannot query field|Field .* doesn't exist/i.test(msg)) {
      return { ok: false, kind: "schema", message: "接口可能已变更：" + msg.slice(0, 120) };
    }
    return { ok: false, kind: "graphql", message: msg.slice(0, 160) };
  }
  return { ok: true, data: json.data || {} };
}

// ---- src/lib/cookie.mjs ----
/** Cookie 解析与组装（纯函数）。 */

/**
 * 从 Cookie 头或 `name=value; ...` 串里取指定字段。
 */
function pickCookie(header, name) {
  const src = String(header || "");
  const re = new RegExp("(?:^|;\\s*)" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "=([^;]*)");
  const m = src.match(re);
  return m ? decodeURIComponent(m[1].trim()) : "";
}

function extractSession(header) {
  return pickCookie(header, "LEETCODE_SESSION");
}

function extractCsrf(header) {
  return pickCookie(header, "csrftoken");
}

/**
 * 用 session + csrf 拼请求 Cookie 头。
 *
 * 刻意**不**优先返回 `auth.cookieHeader`：那是旧版本落盘的完整域内 cookie
 * （含埋点、A/B 分桶等与力扣接口无关的键）。存与传都只留这两个，请求头
 * 一样能通过校验。旧数据靠这条函数自然收敛掉。
 */
function buildCookieHeader(auth) {
  if (!auth || typeof auth !== "object") return "";
  const parts = [];
  if (auth.session) parts.push("LEETCODE_SESSION=" + auth.session);
  if (auth.csrf) parts.push("csrftoken=" + auth.csrf);
  return parts.join("; ");
}

function authFromStatus(status) {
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

function isAuthShape(v) {
  return Boolean(v && typeof v === "object" && typeof v.session === "string" && v.session.length > 0);
}

// ---- src/lib/progress.mjs ----
/** 学习计划进度计算与列表归一化。 */

function progressPercent(finished, total) {
  const f = Math.max(0, Number(finished) || 0);
  const t = Math.max(0, Number(total) || 0);
  if (t <= 0) return 0;
  return Math.min(100, Math.round((f / t) * 100));
}

function progressLabel(finished, total) {
  const f = Math.max(0, Number(finished) || 0);
  const t = Math.max(0, Number(total) || 0);
  return f + "/" + t;
}

/**
 * 归一化 studyPlanV2UserProgresses 一项。
 */
function normalisePlanProgress(row) {
  if (!row || typeof row !== "object") return null;
  const plan = row.plan && typeof row.plan === "object" ? row.plan : {};
  const slug = String(plan.slug || "").trim();
  if (!slug) return null;
  const next = row.nextQuestionInfo && row.nextQuestionInfo.nextQuestion;
  return {
    id: String(row.id || slug),
    slug,
    name: String(plan.name || slug),
    questionNum: Number(plan.questionNum) || 0,
    premiumOnly: Boolean(plan.premiumOnly),
    finishedQuestionNum: Number(row.finishedQuestionNum) || 0,
    startedAt: row.startedAt || null,
    latestSubmissionAt: row.latestSubmissionAt || null,
    allCompletedAt: row.allCompletedAt || null,
    quittedAt: row.quittedAt || null,
    nextQuestion: next
      ? {
          titleSlug: String(next.titleSlug || ""),
          title: String(next.translatedTitle || next.title || next.titleSlug || ""),
          questionFrontendId: String(next.questionFrontendId || ""),
        }
      : null,
  };
}

function normalisePlanList(payload) {
  if (payload == null) return { total: 0, hasMore: false, items: [], signedOut: true };
  const rows = Array.isArray(payload.planUserProgresses) ? payload.planUserProgresses : [];
  const items = [];
  for (const row of rows) {
    const n = normalisePlanProgress(row);
    if (n) items.push(n);
  }
  return {
    total: typeof payload.total === "number" ? payload.total : items.length,
    hasMore: Boolean(payload.hasMore),
    items,
    signedOut: false,
  };
}

function countByStatus(questions) {
  const out = { TO_DO: 0, PAST_SOLVED: 0, other: 0 };
  for (const q of questions || []) {
    const s = q && q.status;
    if (s === "TO_DO") out.TO_DO += 1;
    else if (s === "PAST_SOLVED") out.PAST_SOLVED += 1;
    else out.other += 1;
  }
  return out;
}

function filterQuestions(questions, opts) {
  const o = opts || {};
  const kw = String(o.keyword || "")
    .trim()
    .toLowerCase();
  const status = o.status || "ALL";
  const difficulty = o.difficulty || "ALL";
  return (questions || []).filter((q) => {
    if (!q) return false;
    if (status !== "ALL" && q.status !== status) return false;
    if (difficulty !== "ALL" && q.difficulty !== difficulty) return false;
    if (!kw) return true;
    const hay = [q.titleSlug, q.title, q.translatedTitle, q.questionFrontendId]
      .map((x) => String(x || "").toLowerCase())
      .join(" ");
    return hay.includes(kw);
  });
}

function flattenPlanQuestions(detail) {
  const groups = (detail && detail.planSubGroups) || [];
  const out = [];
  for (const g of groups) {
    const gSlug = g && g.slug ? g.slug : "";
    const gName = g && g.name ? g.name : gSlug;
    for (const q of (g && g.questions) || []) {
      out.push({
        ...q,
        groupSlug: gSlug,
        groupName: gName,
      });
    }
  }
  return out;
}

// ---- src/lib/html-md.mjs ----
/**
 * 题面 HTML → Markdown（轻量），以及安全链接校验。
 * 不用 DOM / innerHTML：只做字符串变换，再交给共用包 markdown 渲染。
 */

const BLOCK_TAGS = /^(p|div|section|article|h[1-6]|li|tr|blockquote|pre|ul|ol|table|br|hr)$/i;

function safeHref(href) {
  const s = String(href || "").trim();
  if (/^https?:\/\//i.test(s)) return s;
  return "";
}

function decodeEntities(s) {
  return String(s || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : "";
    });
}

function stripTags(html) {
  return decodeEntities(String(html || "").replace(/<[^>]+>/g, ""));
}

/**
 * 把力扣题面 HTML 收成 Markdown。覆盖常见标签；未知标签剥掉。
 */
function htmlToMarkdown(html) {
  let s = String(html || "");
  if (!s.trim()) return "";

  // 脚本/样式整段丢掉
  s = s.replace(/<script[\s\S]*?<\/script>/gi, "");
  s = s.replace(/<style[\s\S]*?<\/style>/gi, "");

  // 代码块
  s = s.replace(/<pre[^>]*>\s*<code[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/gi, (_, code) => {
    return "\n```\n" + stripTags(code).replace(/\n$/, "") + "\n```\n";
  });
  s = s.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_, code) => {
    return "\n```\n" + stripTags(code).replace(/\n$/, "") + "\n```\n";
  });

  // 行内代码
  s = s.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_, code) => "`" + stripTags(code) + "`");

  // 标题
  s = s.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level, inner) => {
    return "\n" + "#".repeat(Number(level)) + " " + stripTags(inner).trim() + "\n";
  });

  // 粗体/斜体
  s = s.replace(/<(strong|b)[^>]*>([\s\S]*?)<\/\1>/gi, (_, _t, inner) => "**" + stripTags(inner) + "**");
  s = s.replace(/<(em|i)[^>]*>([\s\S]*?)<\/\1>/gi, (_, _t, inner) => "*" + stripTags(inner) + "*");

  // 链接：只放行 http(s)
  s = s.replace(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, inner) => {
    const safe = safeHref(href);
    const text = stripTags(inner).trim() || safe;
    return safe ? "[" + text + "](" + safe + ")" : text;
  });

  // 列表
  s = s.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_, inner) => "- " + stripTags(inner).trim() + "\n");
  s = s.replace(/<\/?(ul|ol)[^>]*>/gi, "\n");

  // 图片 → 纯文本说明（不拉远程）
  s = s.replace(/<img\b[^>]*alt\s*=\s*["']([^"']*)["'][^>]*>/gi, (_, alt) => (alt ? "[图片: " + alt + "]" : "[图片]"));
  s = s.replace(/<img\b[^>]*>/gi, "[图片]");

  // 换行与段落
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<\/p>/gi, "\n\n");
  s = s.replace(/<p[^>]*>/gi, "");
  s = s.replace(/<\/div>/gi, "\n");
  s = s.replace(/<div[^>]*>/gi, "");
  s = s.replace(/<hr\s*\/?>/gi, "\n---\n");

  // 表格简化成纯文本行
  s = s.replace(/<\/tr>/gi, "\n");
  s = s.replace(/<\/(td|th)>/gi, " | ");
  s = s.replace(/<(td|th|tr|table|thead|tbody)[^>]*>/gi, "");

  // 清掉剩余标签
  s = s.replace(/<\/?[a-zA-Z][^>]*>/g, "");
  s = decodeEntities(s);

  // 压缩多余空行
  s = s.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return s;
}

/** 给测试用：判断一段 HTML 里是否还有危险标签残留意图（粗检）。 */
function looksLikeRawHtml(s) {
  return /<\s*(script|iframe|object|embed)\b/i.test(String(s || ""));
}

export { BLOCK_TAGS };

// ---- src/lib/highlight.mjs ----
/**
 * 轻量代码高亮：把源码切成 [{ text, type }]，由渲染层套成带类名的 span。
 *
 * 为什么自己写、不引 highlight.js / Prism：
 * 插件运行时零依赖，所有库都要在构建期内联进 main.js，且总产物要压在 2MB 内。
 * highlight.js 全量约 1MB（gzip 前），Prism 带常用语言也要几百 KB。
 * 而这个插件只需要「看得清结构」——关键字、字符串、注释、数字区分开就够，
 * 不需要语义着色。下面这套约 200 行，覆盖力扣常考的十来种语言。
 *
 * 一个硬要求：**拼回去必须与原文逐字节相同**。高亮错了会让人误读代码，
 * 高亮层还必须与 textarea 逐字符对齐（编辑器是叠层实现），少一个空格就错行。
 * `test/highlight.test.mjs` 用真实代码钉住这条。
 */

// 各语言的词表。只收高频的，宁可少收也不要误判——误判（把普通标识符染成
// 关键字色）比不染色更影响阅读。
const LANGS = {
  python3: {
    line: ["#"],
    block: null,
    strings: ['"""', "'''", '"', "'"],
    keywords: [
      "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del",
      "elif", "else", "except", "finally", "for", "from", "global", "if", "import", "in",
      "is", "lambda", "nonlocal", "not", "or", "pass", "raise", "return", "try", "while",
      "with", "yield",
    ],
    literals: ["True", "False", "None", "self", "cls"],
    builtins: [
      "abs", "all", "any", "bool", "dict", "enumerate", "filter", "float", "int", "len",
      "list", "map", "max", "min", "print", "range", "reversed", "set", "sorted", "str",
      "sum", "tuple", "zip",
    ],
  },
  java: {
    line: ["//"],
    block: ["/*", "*/"],
    strings: ['"', "'"],
    keywords: [
      "abstract", "boolean", "break", "byte", "case", "catch", "char", "class", "const",
      "continue", "default", "do", "double", "else", "enum", "extends", "final", "finally",
      "float", "for", "if", "implements", "import", "instanceof", "int", "interface", "long",
      "new", "package", "private", "protected", "public", "return", "short", "static", "super",
      "switch", "synchronized", "this", "throw", "throws", "try", "void", "while",
    ],
    literals: ["true", "false", "null"],
    builtins: ["String", "Integer", "Long", "Double", "Boolean", "List", "Map", "Set", "ArrayDeque"],
  },
  cpp: {
    line: ["//"],
    block: ["/*", "*/"],
    strings: ['"', "'"],
    keywords: [
      "alignas", "auto", "bool", "break", "case", "catch", "char", "class", "const",
      "constexpr", "continue", "default", "delete", "do", "double", "else", "enum", "explicit",
      "extern", "false", "float", "for", "friend", "if", "inline", "int", "long", "mutable",
      "namespace", "new", "noexcept", "nullptr", "operator", "private", "protected", "public",
      "return", "short", "sizeof", "static", "struct", "switch", "template", "this", "throw",
      "true", "try", "typedef", "typename", "union", "unsigned", "using", "virtual", "void",
      "volatile", "while",
    ],
    literals: ["true", "false", "nullptr", "NULL"],
    builtins: ["std", "string", "vector", "unordered_map", "unordered_set", "map", "set", "pair", "queue", "stack"],
  },
  c: {
    line: ["//"],
    block: ["/*", "*/"],
    strings: ['"', "'"],
    keywords: [
      "auto", "break", "case", "char", "const", "continue", "default", "do", "double", "else",
      "enum", "extern", "float", "for", "goto", "if", "inline", "int", "long", "register",
      "restrict", "return", "short", "signed", "sizeof", "static", "struct", "switch",
      "typedef", "union", "unsigned", "void", "volatile", "while",
    ],
    literals: ["NULL", "true", "false"],
    builtins: ["malloc", "free", "printf", "scanf", "memcpy", "memset", "strlen"],
  },
  javascript: {
    line: ["//"],
    block: ["/*", "*/"],
    strings: ['"', "'", "`"],
    keywords: [
      "async", "await", "break", "case", "catch", "class", "const", "continue", "debugger",
      "default", "delete", "do", "else", "export", "extends", "finally", "for", "from", "function",
      "if", "import", "in", "instanceof", "let", "new", "of", "return", "static", "super",
      "switch", "this", "throw", "try", "typeof", "var", "void", "while", "yield",
    ],
    literals: ["true", "false", "null", "undefined", "NaN", "Infinity"],
    builtins: ["console", "Math", "JSON", "Object", "Array", "String", "Number", "Map", "Set", "Promise"],
  },
  typescript: {
    line: ["//"],
    block: ["/*", "*/"],
    strings: ['"', "'", "`"],
    keywords: [
      "abstract", "as", "async", "await", "break", "case", "catch", "class", "const", "continue",
      "declare", "default", "delete", "do", "else", "enum", "export", "extends", "finally", "for",
      "from", "function", "if", "implements", "import", "in", "instanceof", "interface", "keyof",
      "let", "namespace", "new", "of", "private", "protected", "public", "readonly", "return",
      "static", "super", "switch", "this", "throw", "try", "type", "typeof", "var", "void",
      "while", "yield",
    ],
    literals: ["true", "false", "null", "undefined"],
    builtins: ["console", "Math", "JSON", "Object", "Array", "String", "Number", "Map", "Set", "Promise", "Record", "Partial"],
  },
  golang: {
    line: ["//"],
    block: ["/*", "*/"],
    strings: ['"', "`", "'"],
    keywords: [
      "break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough",
      "for", "func", "go", "goto", "if", "import", "interface", "map", "package", "range",
      "return", "select", "struct", "switch", "type", "var",
    ],
    literals: ["true", "false", "nil", "iota"],
    builtins: ["append", "cap", "close", "copy", "delete", "len", "make", "new", "panic", "recover", "string", "int", "byte", "rune", "bool", "error"],
  },
  rust: {
    line: ["//"],
    block: ["/*", "*/"],
    strings: ['"', "'"],
    keywords: [
      "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum",
      "extern", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut",
      "pub", "ref", "return", "self", "static", "struct", "super", "trait", "type", "unsafe",
      "use", "where", "while",
    ],
    literals: ["true", "false", "Some", "None", "Ok", "Err"],
    builtins: ["i32", "i64", "u32", "u64", "usize", "isize", "f32", "f64", "bool", "str", "String", "Vec", "HashMap", "Option", "Result"],
  },
  kotlin: {
    line: ["//"],
    block: ["/*", "*/"],
    strings: ['"""', '"', "'"],
    keywords: [
      "as", "break", "class", "continue", "do", "else", "false", "for", "fun", "if", "in",
      "interface", "is", "null", "object", "package", "return", "super", "this", "throw",
      "true", "try", "typealias", "val", "var", "when", "while",
    ],
    literals: ["true", "false", "null"],
    builtins: ["Int", "Long", "Double", "Boolean", "String", "List", "MutableList", "Map", "MutableMap", "Set"],
  },
  swift: {
    line: ["//"],
    block: ["/*", "*/"],
    strings: ['"""', '"'],
    keywords: [
      "associatedtype", "class", "deinit", "enum", "extension", "fileprivate", "func", "import",
      "init", "inout", "internal", "let", "open", "operator", "private", "protocol", "public",
      "static", "struct", "subscript", "typealias", "var", "break", "case", "continue",
      "default", "defer", "do", "else", "fallthrough", "for", "guard", "if", "in", "repeat",
      "return", "switch", "where", "while",
    ],
    literals: ["true", "false", "nil", "self", "Self"],
    builtins: ["Int", "Double", "Bool", "String", "Array", "Dictionary", "Set", "Optional"],
  },
  csharp: {
    line: ["//"],
    block: ["/*", "*/"],
    strings: ['@"', '"', "'"],
    keywords: [
      "abstract", "as", "base", "bool", "break", "byte", "case", "catch", "char", "checked",
      "class", "const", "continue", "decimal", "default", "delegate", "do", "double", "else",
      "enum", "event", "explicit", "extern", "finally", "fixed", "float", "for", "foreach",
      "goto", "if", "implicit", "in", "int", "interface", "internal", "is", "lock", "long",
      "namespace", "new", "null", "object", "operator", "out", "override", "params", "private",
      "protected", "public", "readonly", "ref", "return", "sbyte", "sealed", "short", "sizeof",
      "stackalloc", "static", "string", "struct", "switch", "this", "throw", "try", "typeof",
      "uint", "ulong", "unchecked", "unsafe", "ushort", "using", "virtual", "void", "volatile",
      "while",
    ],
    literals: ["true", "false", "null"],
    builtins: ["Console", "List", "Dictionary", "HashSet", "Queue", "Stack", "Math", "String"],
  },
  ruby: {
    line: ["#"],
    block: null,
    strings: ['"', "'"],
    keywords: [
      "alias", "begin", "break", "case", "class", "def", "defined?", "do", "else", "elsif",
      "end", "ensure", "for", "if", "in", "module", "next", "nil", "not", "or", "redo",
      "rescue", "retry", "return", "self", "super", "then", "undef", "unless", "until",
      "when", "while", "yield",
    ],
    literals: ["true", "false", "nil", "self"],
    builtins: ["puts", "print", "require", "attr_accessor", "Array", "Hash", "String"],
  },
  php: {
    line: ["//", "#"],
    block: ["/*", "*/"],
    strings: ['"', "'"],
    keywords: [
      "abstract", "and", "array", "as", "break", "callable", "case", "catch", "class", "clone",
      "const", "continue", "declare", "default", "do", "echo", "else", "elseif", "empty",
      "enddeclare", "endfor", "endforeach", "endif", "endswitch", "endwhile", "extends", "final",
      "finally", "for", "foreach", "function", "global", "goto", "if", "implements", "include",
      "instanceof", "insteadof", "interface", "isset", "list", "namespace", "new", "or", "print",
      "private", "protected", "public", "require", "return", "static", "switch", "throw", "trait",
      "try", "unset", "use", "var", "while", "xor",
    ],
    literals: ["true", "false", "null", "TRUE", "FALSE", "NULL"],
    builtins: ["count", "array_map", "array_filter", "strlen", "implode", "explode"],
  },
  scala: {
    line: ["//"],
    block: ["/*", "*/"],
    strings: ['"""', '"', "'"],
    keywords: [
      "abstract", "case", "catch", "class", "def", "do", "else", "extends", "false", "final",
      "finally", "for", "forSome", "if", "implicit", "import", "lazy", "match", "new", "null",
      "object", "override", "package", "private", "protected", "return", "sealed", "super",
      "this", "throw", "trait", "try", "true", "type", "val", "var", "while", "with", "yield",
    ],
    literals: ["true", "false", "null", "None", "Some"],
    builtins: ["Int", "Long", "Double", "Boolean", "String", "List", "Map", "Set", "Array"],
  },
  bash: {
    line: ["#"],
    block: null,
    strings: ['"', "'"],
    keywords: [
      "if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case",
      "esac", "function", "in", "return", "local", "export", "source", "echo", "exit",
    ],
    literals: ["true", "false"],
    builtins: ["cd", "ls", "cat", "grep", "sed", "awk", "rm", "cp", "mv", "mkdir", "chmod"],
  },
  sql: {
    line: ["--"],
    block: ["/*", "*/"],
    strings: ["'", '"', "`"],
    keywords: [
      "add", "all", "alter", "and", "any", "as", "asc", "between", "by", "case", "check",
      "column", "constraint", "create", "database", "default", "delete", "desc", "distinct",
      "drop", "else", "end", "exists", "foreign", "from", "full", "group", "having", "in",
      "index", "inner", "insert", "into", "is", "join", "left", "like", "limit", "not", "null",
      "on", "or", "order", "outer", "primary", "references", "right", "select", "set", "table",
      "then", "union", "unique", "update", "values", "view", "when", "where", "with",
      // PostgreSQL 及其余方言的公共部分
      "offset", "fetch", "returning", "conflict", "lateral", "window", "over", "partition",
      "recursive", "materialized", "extension", "tablespace", "sequence", "trigger", "function",
      "procedure", "declare", "begin", "commit", "rollback", "transaction", "grant", "revoke",
      "cascade", "restrict", "if", "elseif", "loop", "while", "for", "foreach", "return",
    ],
    literals: ["true", "false", "null"],
    builtins: [
      "count", "sum", "avg", "max", "min", "coalesce", "cast", "round", "nullif", "greatest",
      "least", "now", "date_trunc", "extract", "to_char", "to_date", "string_agg", "array_agg",
      "row_number", "rank", "dense_rank", "lag", "lead", "json_agg", "jsonb_agg", "unnest",
    ],
    caseInsensitive: true,
  },
  dart: {
    line: ["//"],
    block: ["/*", "*/"],
    strings: ['"""', "'''", '"', "'"],
    keywords: [
      "abstract", "as", "assert", "async", "await", "break", "case", "catch", "class", "const",
      "continue", "covariant", "default", "deferred", "do", "dynamic", "else", "enum", "export",
      "extends", "extension", "external", "factory", "false", "final", "finally", "for",
      "get", "hide", "if", "implements", "import", "in", "interface", "is", "late", "library",
      "mixin", "new", "null", "on", "operator", "part", "required", "rethrow", "return", "set",
      "show", "static", "super", "switch", "sync", "this", "throw", "true", "try", "typedef",
      "var", "void", "while", "with", "yield",
    ],
    literals: ["true", "false", "null"],
    builtins: [
      "List", "Map", "Set", "String", "int", "double", "bool", "num", "Object", "Duration",
      "Future", "Stream", "Iterable", "Queue", "LinkedList", "HashMap", "HashSet",
      "Comparator", "Math", "BigInt", "print", "identical", "dynamic",
    ],
  },
  racket: {
    line: [";"],
    block: ["#|", "|#"],
    strings: ['"'],
    keywords: [
      "define", "lambda", "let", "let*", "letrec", "if", "cond", "else", "begin", "set!",
      "quote", "quasiquote", "unquote", "unquote-splicing", "and", "or", "not", "when",
      "unless", "case", "match", "require", "provide", "struct", "define-struct", "let-values",
      "define-values", "values", "for", "for/list", "for/vector", "in-range", "in-list",
      "in-vector", "in-naturals", "call-with-values",
    ],
    literals: ["#t", "#f", "null", "empty"],
    builtins: [
      "display", "displayln", "newline", "car", "cdr", "cons", "list", "vector",
      "make-vector", "vector-ref", "vector-set!", "string-append", "string-length",
      "string-ref", "substring", "number->string", "string->number", "map", "filter",
      "foldl", "foldr", "apply", "error", "void",
    ],
  },
  erlang: {
    line: ["%"],
    block: null,
    strings: ['"', "'"],
    keywords: [
      "after", "and", "andalso", "band", "begin", "bnot", "bor", "bsl", "bsr", "bxor", "case",
      "catch", "cond", "div", "end", "fun", "if", "let", "not", "of", "or", "orelse", "receive",
      "rem", "try", "when", "xor", "module", "export", "import", "record", "spec", "type",
      "behaviour", "include", "define", "undef", "ifdef", "ifndef", "endif",
    ],
    literals: ["true", "false"],
    builtins: [
      "lists", "maps", "io", "string", "tuple", "list", "atom", "integer", "float", "binary",
      "pid", "port", "reference", "length", "hd", "tl", "element", "setelement",
    ],
  },
  elixir: {
    line: ["#"],
    block: null,
    strings: ['"""', "'''", '"', "'"],
    keywords: [
      "def", "defp", "defmodule", "defstruct", "defimpl", "defprotocol", "defmacro",
      "defmacrop", "defguard", "defguardp", "do", "end", "fn", "case", "cond", "if", "unless",
      "with", "for", "receive", "try", "rescue", "catch", "after", "else", "when", "and", "or",
      "not", "in", "true", "false", "nil", "alias", "import", "require", "use", "quote",
      "unquote", "super", "raise", "throw", "exit", "send", "spawn", "self",
    ],
    literals: ["true", "false", "nil"],
    builtins: [
      "Enum", "Map", "List", "String", "Keyword", "Stream", "Tuple", "IO", "Agent",
      "GenServer", "Task", "Process", "__MODULE__", "__DIR__", "__ENV__", "__CALLER__",
    ],
  },
  cangjie: {
    line: ["//"],
    block: ["/*", "*/"],
    strings: ['"""', '"', "'"],
    keywords: [
      // 声明
      "as", "abstract", "class", "const", "enum", "extend", "func", "foreign", "import", "init",
      "interface", "let", "macro", "main", "mut", "open", "operator", "override", "package",
      "private", "prop", "protected", "public", "redef", "static", "struct", "super",
      "synchronized", "this", "This", "type", "unsafe", "where", "quote",
      // 控制流
      "break", "case", "catch", "continue", "do", "else", "finally", "for", "if", "match",
      "return", "spawn", "try", "throw", "while",
    ],
    literals: ["true", "false"],
    builtins: [
      "Bool", "Rune", "Float16", "Float32", "Float64", "Int8", "Int16", "Int32", "Int64",
      "IntNative", "UInt8", "UInt16", "UInt32", "UInt64", "UIntNative", "Array", "VArray",
      "String", "Nothing", "Unit", "println", "print",
    ],
  },
  pythondata: {
    // 力扣的 Pandas 题：底层就是 Python 3，注释与字符串规则完全一致。
    line: ["#"],
    block: null,
    strings: ['"""', "'''", '"', "'"],
    keywords: [
      "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del",
      "elif", "else", "except", "finally", "for", "from", "global", "if", "import", "in",
      "is", "lambda", "nonlocal", "not", "or", "pass", "raise", "return", "try", "while",
      "with", "yield",
    ],
    literals: ["True", "False", "None", "self", "cls"],
    builtins: [
      // Python 内建
      "abs", "all", "any", "bool", "dict", "enumerate", "filter", "float", "int", "len",
      "list", "map", "max", "min", "print", "range", "reversed", "set", "sorted", "str",
      "sum", "tuple", "zip", "isinstance", "type",
      // pandas / numpy 高频 API —— 数据题里几乎每题都要用
      "pd", "np", "DataFrame", "Series", "read_csv", "concat", "merge", "groupby",
      "pivot_table", "apply", "applymap", "agg", "reset_index", "set_index", "sort_values",
      "dropna", "fillna", "drop_duplicates", "value_counts", "astype", "to_dict", "to_list",
      "iloc", "loc", "head", "tail", "shape", "columns", "index", "values",
    ],
  },
};

/** 力扣 langSlug → 词表 key。没收录的语言返回 null，渲染时走纯文本。 */
const ALIASES = {
  python: "python3",
  py: "python3",
  // 力扣自己的 slug 就是 `python3`，不写这一条会退化成纯文本
  python3: "python3",
  "python3.10": "python3",
  cpp: "cpp",
  "c++": "cpp",
  c: "c",
  csharp: "csharp",
  "c#": "csharp",
  cs: "csharp",
  java: "java",
  javascript: "javascript",
  js: "javascript",
  nodejs: "javascript",
  typescript: "typescript",
  ts: "typescript",
  golang: "golang",
  go: "golang",
  rust: "rust",
  rs: "rust",
  kotlin: "kotlin",
  swift: "swift",
  ruby: "ruby",
  rb: "ruby",
  php: "php",
  scala: "scala",
  bash: "bash",
  sh: "bash",
  shell: "bash",
  mysql: "sql",
  mssql: "sql",
  oraclesql: "sql",
  sql: "sql",
  // 力扣数据库题的另一套：PostgreSQL 与 sql 词表通用
  postgresql: "sql",
  // Pandas 题（力扣 slug 是 `pythondata`）：Python 3 + pandas API
  pythondata: "pythondata",
  pandas: "pythondata",
  // 其余力扣支持但此前缺失的四种
  dart: "dart",
  racket: "racket",
  erlang: "erlang",
  elixir: "elixir",
  ex: "elixir",
  cangjie: "cangjie",
  cj: "cangjie",
};

const IDENT_START = /[A-Za-z_$À-ɏ]/;
const IDENT_PART = /[A-Za-z0-9_$À-ɏ]/;
const DIGIT = /[0-9]/;

function langConfig(langSlug) {
  const key = ALIASES[String(langSlug || "").toLowerCase()] || null;
  if (!key) return null;
  const cfg = LANGS[key];
  return cfg
    ? Object.assign({}, cfg, {
        keysLower: new Set((cfg.keywords || []).map((s) => s.toLowerCase())),
        litLower: new Set((cfg.literals || []).map((s) => s.toLowerCase())),
        builtinSet: new Set(cfg.builtins || []),
        // builtinSet 保留原样（补全要按词表里的写法返回），
        // 但大小写不敏感的语言（SQL）还需要一份小写索引来判归属。
        builtinLower: new Set((cfg.builtins || []).map((s) => s.toLowerCase())),
      })
    : null;
}

/**
 * 把源码切成 token。
 * @returns {Array<{text: string, type: string}>} type ∈
 *   plain | keyword | literal | builtin | string | comment | number | punct | type
 */
function tokenize(code, langSlug) {
  const src = String(code || "");
  const cfg = langConfig(langSlug);
  if (!cfg || !src) return src ? [{ text: src, type: "plain" }] : [];

  const out = [];
  const push = (text, type) => {
    if (!text) return;
    const last = out[out.length - 1];
    // 同类型合并，减少 span 数量——200 行代码能少出上千个节点。
    if (last && last.type === type) last.text += text;
    else out.push({ text, type });
  };

  const strings = (cfg.strings || []).slice().sort((a, b) => b.length - a.length);
  const lineMarks = cfg.line || [];
  const block = cfg.block || null;

  let i = 0;
  while (i < src.length) {
    const ch = src[i];

    // ---- 块注释 ----
    if (block && src.startsWith(block[0], i)) {
      const end = src.indexOf(block[1], i + block[0].length);
      const stop = end === -1 ? src.length : end + block[1].length;
      push(src.slice(i, stop), "comment");
      i = stop;
      continue;
    }

    // ---- 行注释 ----
    let matchedLine = false;
    for (const mark of lineMarks) {
      if (src.startsWith(mark, i)) {
        // `#` 在 C 系里是预处理指令，但那些语言没把 # 列进 line，
        // 所以这里不用担心误判。
        const nl = src.indexOf("\n", i);
        const stop = nl === -1 ? src.length : nl;
        push(src.slice(i, stop), "comment");
        i = stop;
        matchedLine = true;
        break;
      }
    }
    if (matchedLine) continue;

    // ---- 字符串 ----
    let matchedStr = false;
    for (const q of strings) {
      if (!src.startsWith(q, i)) continue;
      let j = i + q.length;
      let closed = false;
      while (j < src.length) {
        if (src[j] === "\\") {
          j += 2;
          continue;
        }
        if (src.startsWith(q, j)) {
          j += q.length;
          closed = true;
          break;
        }
        // 单行字符串遇到换行就收尾，避免一个没闭合的引号把整段代码吞掉。
        if (q.length === 1 && src[j] === "\n") break;
        j += 1;
      }
      if (!closed && q.length === 1) {
        // 没闭合：只吃到行尾，剩下的当普通文本继续扫。
        const nl = src.indexOf("\n", i);
        j = nl === -1 ? src.length : nl;
      }
      push(src.slice(i, j), "string");
      i = j;
      matchedStr = true;
      break;
    }
    if (matchedStr) continue;

    // ---- 数字 ----
    // 手写扫描，不用字符类正则：`[0-9a-fA-FxX_b.'+-eE]` 里 `+-e` 会被当成
    // 从 `+`(0x2B) 到 `e`(0x65) 的范围，把 `;` `:` `=` 全吸进来——实测过。
    if (DIGIT.test(ch)) {
      let j = i;
      const hexLike = src[i] === "0" && /[xXbBoO]/.test(src[j + 1] || "");
      if (hexLike) {
        j += 2;
        while (j < src.length && /[0-9a-fA-F_]/.test(src[j])) j += 1;
      } else {
        while (j < src.length && /[0-9_]/.test(src[j])) j += 1;
        // 小数点只在后面紧跟数字时才算（避免把 `1.foo` 当数字）
        if (src[j] === "." && DIGIT.test(src[j + 1] || "")) {
          j += 1;
          while (j < src.length && /[0-9_]/.test(src[j])) j += 1;
        }
        // 指数
        if (/[eE]/.test(src[j] || "") && /[0-9+-]/.test(src[j + 1] || "")) {
          const save = j;
          j += 1;
          if (src[j] === "+" || src[j] === "-") j += 1;
          if (DIGIT.test(src[j] || "")) {
            while (j < src.length && DIGIT.test(src[j])) j += 1;
          } else {
            j = save;
          }
        }
      }
      // 类型后缀（C++ 的 f / L / u / ll 等），只在纯字母且紧贴数字时吞掉
      while (j < src.length && /[flLuU]/.test(src[j])) j += 1;
      push(src.slice(i, j), "number");
      i = j;
      continue;
    }

    // ---- 标识符 ----
    if (IDENT_START.test(ch)) {
      let j = i + 1;
      while (j < src.length && IDENT_PART.test(src[j])) j += 1;
      const word = src.slice(i, j);
      const lower = word.toLowerCase();
      if (cfg.caseInsensitive ? cfg.keysLower.has(lower) : cfg.keywords.includes(word)) {
        push(word, "keyword");
      } else if (cfg.caseInsensitive ? cfg.litLower.has(lower) : (cfg.literals || []).includes(word)) {
        push(word, "literal");
      } else if (cfg.caseInsensitive ? cfg.builtinLower.has(lower) : cfg.builtinSet.has(word)) {
        // SQL 不区分大小写：`COUNT(*)` 与 `count(*)` 都是内置函数。
        // 只看 builtinSet 的话大写写法会漏成普通文本。
        push(word, "builtin");
      } else {
        push(word, "plain");
      }
      i = j;
      continue;
    }

    // ---- 其余 ----
    if (/[{}()[\];,.:]/.test(ch)) {
      push(ch, "punct");
    } else {
      push(ch, "plain");
    }
    i += 1;
  }

  return out;
}

/** 渲染用：token 数组 → [{ text, cls }]，类名由插件 CSS 负责。 */
function highlightSpans(code, langSlug, prefix = "lc") {
  return tokenize(code, langSlug)
    .filter((t) => t.type !== "plain" && t.type !== "punct")
    .map((t) => ({ text: t.text, cls: prefix + "-hl-" + t.type, type: t.type }));
}

/**
 * 整段 token 拆分（含 plain/punct），渲染层按顺序输出。
 * 与 highlightSpans 的区别：这个不丢 plain，用于需要保留完整文本的叠层高亮。
 */
function highlightTokens(code, langSlug) {
  return tokenize(code, langSlug);
}

const SUPPORTED_LANGS = Object.keys(LANGS);

// ---- src/lib/editor.mjs ----
/**
 * 代码编辑器的**纯逻辑**：缩进、自动配对、光标换算。
 *
 * 这里不碰 DOM、不碰 React，全部是「文本进、文本出」的函数，所以能直接
 * 单测。组件层（`CodeEditor`）只负责把键盘事件换算成这里的调用，再把结果
 * 交回 store 并复位光标。
 *
 * 为什么不用 Monaco / CodeMirror：插件运行时零依赖，只发一个 `main.js`，
 * 用户不跑 npm install。Monaco 压缩后也有几 MB，直接出局。能接受的代价是
 * 没有补全和跳转定义——那两项必须有语言服务，不是补几行代码能解决的。
 * 这里补的是「没有它就没法顺畅写代码」的那一层：Tab 缩进、回车保持缩进、
 * 括号闭合、行号、当前行。
 */

/** 一层缩进。力扣各语言模板都用 4 个空格（C 系也是空格不是 \t），
 *  统一 4 个，不按语言区分——多一份会漂的配置就多一处 bug。 */
const INDENT = "    ";

/**
 * 按 `\n` 切行，行尾的 `\r` 保留在行内容里。
 *
 * 不能顺手把 `\r` 去掉：用户在 Windows 上粘贴的代码是 CRLF，改了就等于
 * 替他重写文件，提交上去和本地不一致。
 *
 * @param {string} text
 * @returns {string[]} 至少一项；结尾换行会产生一个空行，与编辑器显示一致
 */
function splitLines(text) {
  return String(text == null ? "" : text).split("\n");
}

/**
 * 光标所在的行号（1 起）与列号（0 起）。
 *
 * @param {string} text
 * @param {number} caret
 * @returns {{ line: number, col: number }}
 */
function caretPosition(text, caret) {
  const src = String(text || "");
  const pos = Math.max(0, Math.min(Number(caret) || 0, src.length));
  let line = 1;
  let last = -1;
  for (let i = 0; i < pos; i += 1) {
    if (src[i] === "\n") {
      line += 1;
      last = i;
    }
  }
  return { line, col: pos - last - 1 };
}

/**
 * 第 `line`（1 起）行的起始偏移。
 *
 * @param {string} text
 * @param {number} line
 * @returns {number}
 */
function lineStartOffset(text, line) {
  const src = String(text || "");
  const target = Math.max(1, Number(line) || 1);
  let cur = 1;
  for (let i = 0; i < src.length; i += 1) {
    if (cur === target) return i;
    if (src[i] === "\n") cur += 1;
  }
  return src.length;
}

/** 一行的前导空白（空格与 tab 混合时原样保留）。 */
function leadingWhitespace(line) {
  const m = /^[ \t]*/.exec(String(line || ""));
  return m ? m[0] : "";
}

/** 空白串的视觉宽度：tab 按 `tabSize` 折算，用于缩进对齐判断。 */
function indentWidth(ws, tabSize) {
  const tab = tabSize || 4;
  let w = 0;
  for (const ch of String(ws || "")) w += ch === "\t" ? tab - (w % tab) : 1;
  return w;
}

/**
 * Tab / Shift+Tab：多行选区整体缩进或反缩进。
 *
 * 单行与多行走同一条路径——选中一行中间某处按 Tab，行为要和选中整行一致，
 * 否则用户得先精确选中行首才能缩进。
 *
 * @param {string} text
 * @param {number} start 选区起点
 * @param {number} end 选区终点
 * @param {boolean} outdent true 为 Shift+Tab
 * @returns {{ text: string, start: number, end: number }}
 */
function indentSelection(text, start, end, outdent) {
  const src = String(text || "");
  let s = Math.max(0, Math.min(Number(start) || 0, src.length));
  let e = Math.max(0, Math.min(Number(end) || 0, src.length));
  if (s > e) {
    const t = s;
    s = e;
    e = t;
  }

  // 选区终点正好停在换行符上时，那一行不该被算进来——否则选中到行尾按
  // Tab，会连**下一行**一起缩进。
  let blockEnd = e;
  if (blockEnd > s && src[blockEnd - 1] === "\n") blockEnd -= 1;
  const blockStart = src.lastIndexOf("\n", s - 1) + 1;
  const block = src.slice(blockStart, Math.max(blockEnd, blockStart));

  const lines = block.split("\n");
  const out = [];
  // 每行的插入位置（相对 blockStart）与插入长度。锚点只要在插入位置之后，
  // 就按这个长度平移——比「算行号再累加」简单，也不会在行尾这种边界上
  // 算错（之前 e 落在最后一行行尾时被挪进了下一行中间）。
  const edits = [];
  let consumed = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    let changed = line;
    let delta = 0;
    if (outdent) {
      // 反缩进：优先吃掉一个 tab，否则最多吃掉一层空格。
      if (line.startsWith("\t")) {
        changed = line.slice(1);
        delta = -1;
      } else if (line.startsWith(INDENT)) {
        changed = line.slice(INDENT.length);
        delta = -INDENT.length;
      } else {
        const ws = /^ {1,4}/.exec(line);
        if (ws) {
          changed = line.slice(ws[0].length);
          delta = -ws[0].length;
        }
      }
    } else {
      // 空行不缩进：给空行加空格，下次在那里回车会多出一层缩进，越滚越深。
      if (line.trim() !== "") {
        changed = INDENT + line;
        delta = INDENT.length;
      }
    }
    if (delta !== 0) edits.push({ at: blockStart + consumed, delta });
    out.push(changed);
    consumed += line.length + 1;
  }

  const nextText = src.slice(0, blockStart) + out.join("\n") + src.slice(blockStart + block.length);

  const shift = (anchor) => {
    let n = anchor;
    for (const ed of edits) if (ed.at <= anchor) n += ed.delta;
    return clamp(n, 0, nextText.length);
  };

  return { text: nextText, start: shift(s), end: shift(e) };
}

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(n, hi));
}

/**
 * 回车时的自动缩进。
 *
 * 新行沿用当前行的前导空白；如果当前行以开括号或冒号结尾，再多缩进一层。
 * 另外，光标正好夹在 `{}` `()` `[]` 中间时，要把右括号换到下一行并单独
 * 缩进一层——这是写代码时回车频率最高的一种情况。
 *
 * @param {string} text
 * @param {number} caret
 * @param {number} [selectionEnd] 有选区时先删选区
 * @returns {{ text: string, caret: number }}
 */
function indentOnEnter(text, caret, selectionEnd) {
  const src = String(text || "");
  const pos = clamp(Number(caret) || 0, 0, src.length);
  const selEnd = selectionEnd == null ? pos : clamp(Number(selectionEnd) || 0, 0, src.length);
  const selStart = Math.min(pos, selEnd);

  // 有选区时回车等价于「删掉选区再换行」，和浏览器默认行为一致。
  const base = src.slice(0, selStart) + src.slice(Math.max(pos, selEnd));
  const at = selStart;

  const lineBegin = base.lastIndexOf("\n", at - 1) + 1;
  const lineEndRaw = base.indexOf("\n", at);
  const lineEnd = lineEndRaw === -1 ? base.length : lineEndRaw;
  const before = base.slice(lineBegin, at);
  const after = base.slice(at, lineEnd);
  const ws = leadingWhitespace(base.slice(lineBegin, lineEnd));

  // 光标夹在成对括号中间：`{|}` → 拆成三行，中间那行多缩进一层。
  const prevCh = before.slice(-1);
  const nextCh = after.slice(0, 1);
  if ((prevCh === "{" && nextCh === "}") || (prevCh === "(" && nextCh === ")") || (prevCh === "[" && nextCh === "]")) {
    const inner = ws + INDENT;
    const insert = "\n" + inner + "\n" + ws;
    const next = base.slice(0, at) + insert + base.slice(at);
    return { text: next, caret: at + 1 + inner.length };
  }

  // 行尾是开括号 / 冒号（Python 的 `:`、C 系的 `{`）：多缩一层。
  const trimmed = before.replace(/[ \t]+$/, "");
  const opensBlock = /[{([]$/.test(trimmed) || (trimmed.endsWith(":") && !trimmed.endsWith("::"));
  const inner = opensBlock ? ws + INDENT : ws;
  const insert = "\n" + inner;
  return { text: base.slice(0, at) + insert + base.slice(at), caret: at + insert.length };
}

/**
 * 输入收尾括号或引号时的「跳过」判断：光标右边正好是同一个字符，就不再插一个。
 *
 * @param {string} text
 * @param {number} caret
 * @param {string} char 即将输入的单个字符
 * @returns {number|null} 需要跳到的光标位置；null 表示按普通输入处理
 */
function skipOverClose(text, caret, char) {
  const src = String(text || "");
  const pos = clamp(Number(caret) || 0, 0, src.length);
  return src[pos] === char ? pos + 1 : null;
}

/** 开括号 → 闭括号。只收这三种，引号要按「前面是不是标识符」判断，另走一条。 */
const PAIRS = Object.freeze({ "(": ")", "[": "]", "{": "}" });

/** 引号字符集合。 */
const QUOTES = Object.freeze(['"', "'", "`"]);

/**
 * 自动补全配对字符。
 *
 * 只在「后面没有可以抢的字符」时补——否则在 `foo|bar` 里打括号会得到
 * `foo(|)bar` 之外还夹一个不该有的右边，写代码时非常烦。
 *
 * @param {string} text
 * @param {number} caret
 * @param {string} char
 * @returns {{ text: string, caret: number }|null} null 表示不处理
 */
function autoPair(text, caret, char) {
  const src = String(text || "");
  const pos = clamp(Number(caret) || 0, 0, src.length);

  if (PAIRS[char]) {
    const next = src[pos] || "";
    // 右边已经是可配对字符时，说明用户在「重复输入」，不补——否则
    // 已经有 `)` 的位置再打 `(` 会变成 `())`。这一点和「右边是标识符」
    // 同理：凡是右边有内容能接住，就让用户自己打。
    if (next && /[\w$'"`()[\]{}]/.test(next)) return null;
    const close = PAIRS[char];
    return { text: src.slice(0, pos) + char + close + src.slice(pos), caret: pos + 1 };
  }

  if (QUOTES.includes(char)) {
    const next = src[pos] || "";
    const prev = src[pos - 1] || "";
    // 已经在引号里、或紧跟在词后面（别名字符串之类）时不补。
    if (next && /[\w$]/.test(next)) return null;
    if (prev && /[\w$]/.test(prev)) return null;
    // 单引号在 C 系里是字符字面量，在 Python 里是字符串，两者都该成对补。
    return { text: src.slice(0, pos) + char + char + src.slice(pos), caret: pos + 1 };
  }

  return null;
}

/**
 * 计算行号列：每行一个条目，带是否当前行。
 *
 * @param {number} lineCount
 * @param {number} activeLine 1 起；0 表示没有（失焦时）
 * @returns {Array<{ n: number, active: boolean }>}
 */
function lineMarkers(lineCount, activeLine) {
  const n = Math.max(1, Number(lineCount) || 1);
  const out = new Array(n);
  for (let i = 0; i < n; i += 1) out[i] = { n: i + 1, active: i + 1 === activeLine };
  return out;
}

/**
 * 编辑后要恢复的选区。
 *
 * 受控 textarea 每次 `value` 变化都会把光标甩到末尾，所以组件要显式记住
 * 「下一次渲染后光标应该在哪」。这里统一成 `{ start, end }`，没有选中时
 * 两者相等。
 */
function caretRange(start, end) {
  const a = Math.max(0, Number(start) || 0);
  const b = end == null ? a : Math.max(0, Number(end) || 0);
  return { start: Math.min(a, b), end: Math.max(a, b) };
}

// ---- src/lib/complete.mjs ----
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


/**
 * 一段文字里「补全用的词」。
 *
 * 跳过注释和字符串：`// 这里算 nums` 里的 `nums` 不该出现在候选里，
 * 打 `nu` 时冒出来的第一个是注释里的词，比什么都难受。词法分析
 * `highlight.mjs` 已经做过了，直接复用它切出来的 token 类型。
 */
function wordsInText(text, langSlug) {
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
function completionPrefix(text, caret) {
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
function completions(opts) {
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
function insideCommentOrString(text, caret, langSlug) {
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
function applyCompletion(text, caret, item) {
  const src = String(text || "");
  const pos = Math.max(0, Math.min(Number(caret) || 0, src.length));
  const { start } = completionPrefix(src, pos);
  const label = item && item.label ? String(item.label) : "";
  const next = src.slice(0, start) + label + src.slice(pos);
  return { text: next, caret: start + label.length };
}

// ---- src/lib/prompt.mjs ----
/** AI 解题 prompt 拼装。 */

const LANG_HINT = {
  cpp: "C++",
  java: "Java",
  python3: "Python3",
  python: "Python",
  javascript: "JavaScript",
  typescript: "TypeScript",
  csharp: "C#",
  go: "Go",
  golang: "Go",
  rust: "Rust",
};

function langLabel(slug) {
  const key = String(slug || "").toLowerCase();
  return LANG_HINT[key] || slug || "代码";
}

/**
 * @param {object} opts
 * @param {string} opts.title
 * @param {string} opts.titleSlug
 * @param {string} opts.difficulty
 * @param {string} opts.contentMd  已转成 Markdown 的题面
 * @param {string} opts.langSlug
 * @param {string} opts.template
 * @param {string} [opts.sampleTestCase]
 */
function buildSolvePrompt(opts) {
  const o = opts || {};
  const title = String(o.title || o.titleSlug || "题目").trim();
  const slug = String(o.titleSlug || "").trim();
  const diff = String(o.difficulty || "").trim();
  const lang = langLabel(o.langSlug);
  const content = String(o.contentMd || "").trim() || "（题面为空）";
  const template = String(o.template || "").trim();
  const sample = String(o.sampleTestCase || "").trim();

  const parts = [];
  parts.push("请解答力扣题目「" + title + "」" + (slug ? "（" + slug + "）" : "") + "。");
  if (diff) parts.push("难度：" + diff + "。");
  parts.push("目标语言：" + lang + "。");
  parts.push("");
  parts.push("## 题面");
  parts.push(content);
  if (sample) {
    parts.push("");
    parts.push("## 示例输入");
    parts.push("```");
    parts.push(sample);
    parts.push("```");
  }
  if (template) {
    parts.push("");
    parts.push("## 代码模板（请在此基础上填写完整可提交代码）");
    parts.push("```" + String(o.langSlug || "").toLowerCase());
    parts.push(template);
    parts.push("```");
  }
  parts.push("");
  parts.push("## 要求");
  parts.push("1. 先用简短中文说明思路与复杂度。");
  parts.push("2. 再给出完整可运行代码（不要省略关键逻辑）。");
  parts.push("3. 不要提交到力扣；只在回复里给出代码。");
  return parts.join("\n");
}

/** 从 AI 回复里尽量抽出第一段代码块，便于「复制代码」。 */
function extractFirstCodeBlock(text) {
  const src = String(text || "");
  const m = src.match(/```[a-zA-Z0-9_+-]*\r?\n([\s\S]*?)```/);
  return m ? m[1].replace(/\s+$/, "") : "";
}

function solutionFileName(titleSlug, langSlug) {
  const slug = String(titleSlug || "solution")
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "-") || "solution";
  const extMap = {
    cpp: "cpp",
    java: "java",
    python3: "py",
    python: "py",
    javascript: "js",
    typescript: "ts",
    csharp: "cs",
    go: "go",
    golang: "go",
    rust: "rs",
  };
  const ext = extMap[String(langSlug || "").toLowerCase()] || "txt";
  return slug + "." + ext;
}

// ---- src/lib/judge.mjs ----
/**
 * 力扣判题（运行测试用例 / 提交）——与 vsc-leetcode-cli 同一套 REST 三端点：
 *
 *   运行：POST /problems/{slug}/interpret_solution/  → { interpret_id, interpret_expected_id? }
 *   提交：POST /problems/{slug}/submit/             → { submission_id }
 *   查询：GET  /submissions/detail/{id}/check/       → { state: "PENDING"|"STARTED"|"SUCCESS", ... }
 *
 * 本文件只放纯函数：地址拼接、请求体构造、结果归一化、轮询节奏。
 * 真正发请求与等待在 main.head.js 里做，这样这些逻辑能被单测钉住。
 */

const JUDGE_LANG_SLUGS = Object.freeze({
  python3: "python3",
  java: "java",
  cpp: "cpp",
  javascript: "javascript",
  typescript: "typescript",
  golang: "go",
  rust: "rust",
  csharp: "csharp",
});

/** 轮询节奏：力扣判题通常 1～3 秒出结果，前几次问得勤一点。 */
const CHECK_INTERVAL_MS = 1200;
const CHECK_MAX_TRIES = 30;

function judgeUrl(kind, slug, id) {
  // check 端点只认判题 id，跟 slug 无关——所以 slug 的校验必须放在分支里，
  // 不能提到最前面，否则「查询判题结果」会被误判成「缺少 slug」。
  if (kind === "check") {
    const sid = String(id == null ? "" : id).trim();
    if (!sid) throw new Error("判题 id 不能为空");
    return "https://leetcode.cn/submissions/detail/" + sid + "/check/";
  }
  const s = String(slug || "").trim();
  if (!s) throw new Error("slug 不能为空");
  if (kind === "test") return "https://leetcode.cn/problems/" + s + "/interpret_solution/";
  if (kind === "submit") return "https://leetcode.cn/problems/" + s + "/submit/";
  throw new Error("未知判题类型：" + kind);
}

/**
 * 构造判题请求体。
 *
 * 与 vsc-leetcode-cli 的差异只在字段来源：它是从文件里 `@lc code=start` 之间
 * 截代码，这里是用户在插件里直接编辑的全文。
 *
 * @param {"test"|"submit"} kind
 * @param {{ questionId: number|string, lang: string, code: string, dataInput?: string }} opts
 */
function buildJudgeBody(kind, opts) {
  const o = opts || {};
  const qid = Number(o.questionId);
  if (!Number.isFinite(qid) || qid <= 0) throw new Error("questionId 无效");
  const lang = String(o.lang || "").trim();
  if (!lang) throw new Error("lang 不能为空");
  const code = String(o.code == null ? "" : o.code);
  if (!code.trim()) throw new Error("代码不能为空");

  const body = {
    lang,
    question_id: qid,
    typed_code: code,
  };
  if (kind === "test") {
    // data_input 是测试用例的原文（可能多行），必须原样传，不能 trim。
    body.data_input = String(o.dataInput == null ? "" : o.dataInput);
    body.test_mode = false;
  } else if (kind === "submit") {
    body.test_mode = false;
    body.judge_type = "large";
  } else {
    throw new Error("未知判题类型：" + kind);
  }
  return body;
}

/**
 * 从判题响应里取任务 id。
 * 力扣中国站运行测试会给两个 id：你的输出 + 期望输出，要分开轮询。
 */
function parseJudgeTask(kind, payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  if (kind === "test") {
    const id = p.interpret_id;
    if (!id) return null;
    const ids = [{ type: "Actual", id: String(id) }];
    if (p.interpret_expected_id) ids.push({ type: "Expected", id: String(p.interpret_expected_id) });
    return ids;
  }
  if (kind === "submit") {
    if (!p.submission_id) return null;
    return [{ type: "Actual", id: String(p.submission_id) }];
  }
  return null;
}

/**
 * 判题结果的归一化。
 *
 * 线上字段很不整齐：
 * - 运行测试用 code_answer / expected_code_answer，提交用 code_output / expected_output
 * - 编译错误放在 full_compile_error / compile_error 等若干 `_error` 结尾的字段里
 * - input / last_testcase 两种都可能出现
 *
 * @returns {{ ok: boolean, state: string, passed: number, total: number,
 *   runtime: string, memory: string, runtimePercentile: number|null,
 *   memoryPercentile: number|null, answer: string, expected: string,
 *   stdout: string, compileError: string, testcase: string, raw: object }}
 */
function normalizeJudgeResult(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const joinLines = (v) => (Array.isArray(v) ? v.join("\n") : v == null ? "" : String(v));

  const errors = Object.keys(r)
    .filter((k) => /_error$/.test(k))
    .map((k) => r[k])
    .filter((v) => v && String(v).trim());

  const state = String(r.status_msg || "");
  const passed = Number(r.total_correct) || 0;
  const total = Number(r.total_testcases) || 0;
  const compileError = errors.length ? errors.map(String).join("\n") : "";

  // 只有真的跑完、全部通过、且没有编译错误才算 ok。
  // 注意 "Runtime Error" / "Wrong Answer" 这类都要算失败，所以还要看 state。
  const ok =
    r.run_success === true &&
    !compileError &&
    state === "Accepted" &&
    total > 0 &&
    passed === total;

  const isTest = /[runcode|interpret]/.test(String(r.submission_id || ""));
  const answer = isTest ? joinLines(r.code_answer) : joinLines(r.code_output);
  const expected = isTest ? joinLines(r.expected_code_answer) : joinLines(r.expected_output);
  const stdout = isTest ? joinLines(r.code_output) : joinLines(r.std_output);

  return {
    ok,
    state: state || (compileError ? "Compile Error" : ""),
    passed,
    total,
    runtime: String(r.status_runtime || ""),
    memory: String(r.status_memory || ""),
    runtimePercentile: numberOrNull(r.runtime_percentile),
    memoryPercentile: numberOrNull(r.memory_percentile),
    answer,
    expected,
    stdout,
    compileError,
    testcase: joinLines(r.input != null ? r.input : r.last_testcase),
    raw: r,
  };
}

function numberOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * 这一次判题响应该继续等，还是结束。
 * @returns {"done"|"wait"|"fail"}
 */
function judgeTick(payload) {
  const p = payload && typeof payload === "object" ? payload : null;
  if (!p) return "fail";
  const state = String(p.state || "").toUpperCase();
  if (state === "SUCCESS") return "done";
  // PENDING / STARTED / 空 都继续等
  if (state === "" || state === "PENDING" || state === "STARTED") return "wait";
  return "fail";
}

/**
 * 力扣对提交频率有限制：HTTP 200，但 body.error 里说 "too soon"。
 * 这不是失败，是让等一会儿再试。
 */
function isTooSoon(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  const err = p.error != null ? String(p.error) : "";
  return /too soon/i.test(err);
}

// ---- ccgui-plugin-shared/feedback.mjs ----
/**
 * 反馈渠道的纯函数层：正文归一化、Issue 链接拼装、请求体收敛、响应文案。
 *
 * 全部离线可测。网络与 UI 在 main.head.js 里，这一层只回答「发什么」和
 * 「回什么」，方便把隐私边界钉死在测试里：请求体只允许五个字段。
 */

/** 正文上限。再长就不是一条反馈，而是一篇文档了。 */
const TEXT_LIMIT = 1000;

/**
 * 收敛用户输入：去控制字符、统一换行、折叠连续空行与行尾空白、限长。
 * 保留大小写、中文、emoji 与**换行**——用户最常贴的就是报错日志，
 * 压成一行后堆栈就没法看了。
 *
 * @param {unknown} raw
 * @returns {string}
 */
function normaliseFeedbackText(raw) {
  return String(raw === undefined || raw === null ? "" : raw)
    // 先统一换行，再剥控制字符（保留 \n）。制表符换成空格——堆栈缩进有用。
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, " ")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f�]/g, "")
    // 只去行尾空白与整段的首尾空白。**正文内行首缩进要留着**：
    // 报错堆栈靠它对齐，去掉后 `at fetchTrending` 就和日志正文混在一起了。
    .replace(/[ \t]+$/gm, "")
    .replace(/^[ \t]+/, "")
    // 三个以上连续换行压成两个（一段空行），既保留分段又不留大片空白。
    .replace(/\n{3,}/g, "\n\n")
    // 首尾空行去掉。
    .replace(/^\n+|\n+$/g, "")
    .slice(0, TEXT_LIMIT)
    .replace(/[ \t\n]+$/, "");
}

/**
 * GitHub 新建 Issue 的预填链接。
 *
 * 用预填而不是直接调 API：API 要 PAT，PAT 写进插件源码等于公开。预填链接
 * 只依赖用户浏览器里已有的登录态，插件一行网络代码都不用写。
 *
 * @param {{repo: string, pluginName: string, text: string, pluginVersion: string, hostVersion: string}} o
 * @returns {string}
 */
function buildIssueUrl(o) {
  const text = normaliseFeedbackText(o.text);
  const body = [
    text || "_（请在这里描述问题或建议）_",
    "",
    "---",
    "插件：" + String(o.pluginName || "") + " " + String(o.pluginVersion || ""),
    "CC GUI：" + String(o.hostVersion || ""),
  ].join("\n");
  const q = new URLSearchParams({
    title: "[反馈] " + String(o.pluginName || ""),
    body,
  });
  return "https://github.com/" + String(o.repo || "") + "/issues/new?" + q.toString();
}

/** 请求体允许的字段。白名单而非黑名单：漏传字段比误传路径好。 */
const PAYLOAD_FIELDS = ["text", "pluginId", "pluginVersion", "hostVersion", "ts"];

/**
 * 组装发往中转的请求体，只保留白名单字段。
 *
 * @param {object} o
 * @returns {{text: string, pluginId: string, pluginVersion: string, hostVersion: string, ts: number}}
 */
function buildFeedbackPayload(o) {
  const src = {
    text: normaliseFeedbackText(o.text),
    pluginId: String(o.pluginId || ""),
    pluginVersion: String(o.pluginVersion || ""),
    hostVersion: String(o.hostVersion || ""),
    ts: Number(o.now) || Date.now(),
  };
  const out = {};
  for (const k of PAYLOAD_FIELDS) out[k] = src[k];
  return out;
}

function parseJson(body) {
  if (typeof body !== "string" || !body) return null;
  try {
    const v = JSON.parse(body);
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

/**
 * 把服务端给的额度字段收敛成 `number | null`。
 *
 * **别用 `Number.isFinite(Number(v))`**：`Number(null)` 与 `Number("")` 都是 0，
 * 于是「中转没带这个字段」会被读成「今天 0 条额度」，界面就对刚发送成功的
 * 用户说「今天的额度已用完」。这里只认真正的数字与非空数字字符串。
 *
 * @param {unknown} v
 * @returns {number|null}
 */
function quotaCount(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") {
    if (!v.trim()) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * 发送成功后更新界面上的剩余额度。
 *
 * 服务端回传的额度优先（顺手纠正「暂时连不上」）；没给就按本地旧值自减
 * 一条，旧值也没有就原样保留。纯函数，单测钉住「别把 null 读成 0」。
 *
 * @param {{remaining?: number, dailyLimit?: number, offline?: boolean}|null} prev
 * @param {unknown} fromServer 服务端回传的 remaining
 * @returns {object|null}
 */
function nextQuota(prev, fromServer) {
  const n = quotaCount(fromServer);
  const fallback = normalizeFallback(prev);
  if (n !== null) {
    return { remaining: n, dailyLimit: (prev && prev.dailyLimit) || 1, fallbackRemaining: fallback };
  }
  const prevRemaining = prev && typeof prev.remaining === "number" ? prev.remaining : null;
  if (prevRemaining === null) return prev;
  return {
    remaining: Math.max(0, prevRemaining - 1),
    dailyLimit: prev.dailyLimit || 1,
    fallbackRemaining: fallback,
  };
}

/** 兜底额度字段的收敛：不是数字就当未知（null），避免 NaN 漏到界面。 */
function normalizeFallback(prev) {
  const v = quotaCount(prev && prev.fallbackRemaining);
  return v === null ? null : Math.max(0, v);
}

/**
 * 把一次中转响应翻译成界面文案。
 *
 * 一条原则：**永远给出「你还能做什么」**。反馈发不出去不是用户的错，
 * 所以每条失败文案都要么说清原因，要么指向还能走的路（GitHub Issue）。
 * 泛泛一句「发送失败」等于让用户卡死在这里。
 *
 * @param {{status?: number, body?: string, error?: Error}} r
 * @returns {{ok: boolean, kind: string, message: string, remaining: number|null}}
 */
function describeFeedbackResult(r) {
  if (r && r.error) {
    const raw = String(r.error.message || r.error);
    if (/timed?\s*out|timeout|ETIMEDOUT/i.test(raw)) {
      return {
        ok: false,
        kind: "timeout",
        message: "发送超时。中转可能被网络挡住，可改用 GitHub Issue 反馈",
        remaining: null,
      };
    }
    if (/network:|permission|授权/i.test(raw)) {
      return { ok: false, kind: "denied", message: "网络权限未生效，请重新安装插件", remaining: null };
    }
    // DNS 污染、代理没开、防火墙——国内最常见的三种，用户能分不清，
    // 但「检查网络或代理」这句对他们是有用的动作。
    return {
      ok: false,
      kind: "network",
      message: "连不上反馈服务，请检查网络或代理，也可改用 GitHub Issue 反馈",
      remaining: null,
    };
  }

  const status = Number(r && r.status) || 0;
  const data = parseJson(r && r.body);
  const remaining = data ? quotaCount(data.remaining) : null;
  const code = data && typeof data.error === "string" ? data.error : "";

  if (status >= 200 && status < 300) {
    // 成功响应必须带 ok:true。只看状态码会把运营商劫持页、登录门户、
    // 代理错误页（都会返回 200）当成「已发送」——用户以为发出去了，
    // 实际什么都没有。
    if (!data || data.ok !== true) {
      return {
        ok: false,
        kind: "garbled",
        message: "反馈服务返回了无法识别的内容，可能被网络拦截，可改用 GitHub Issue 反馈",
        remaining: null,
      };
    }
    return { ok: true, kind: "sent", message: "反馈已发送，谢谢", remaining };
  }

  if (status === 429) {
    // kind 由 Worker 给出：
    //   burst    = 兜底池的 10 分钟窗口撞了（本插件仍在 48h 冷却里）
    //   cooldown = 本插件 48h 冷却中，且兜底池也空了
    // 分不清按 cooldown 说——让人等十分钟比让人白等一天更糟。
    const burst = data && data.kind === "burst";
    return {
      ok: false,
      kind: "rate_limited",
      message: burst
        ? "发得太快了，稍等几分钟再试，或改用 GitHub Issue 反馈"
        : "这个插件每 48 小时只能提交 1 条反馈，可稍后再来，或改用 GitHub Issue 反馈",
      // burst 时兜底池其实还有剩；剩余额度由服务端回传，没给才写 0。
      remaining: burst ? remaining : 0,
    };
  }

  if (status === 413) {
    return { ok: false, kind: "invalid", message: "反馈内容太长了，请缩短后重试", remaining };
  }

  if (status === 400) {
    // 400 的几种原因要分开说：empty_text 是用户没写，unknown_plugin 是
    // 版本错位，叫用户去「缩短内容」是把他引到错的方向。
    if (code === "unknown_plugin") {
      return {
        ok: false,
        kind: "invalid",
        message: "中转不认识这个插件版本，请更新插件，或改用 GitHub Issue 反馈",
        remaining,
      };
    }
    if (code === "empty_text") {
      return { ok: false, kind: "invalid", message: "反馈内容是空的，写点内容再发", remaining };
    }
    return { ok: false, kind: "invalid", message: "反馈内容不合要求，请缩短后重试", remaining };
  }

  if (status === 502 || status === 503 || status === 500) {
    return {
      ok: false,
      kind: "http",
      // 502 = 发不出邮件、503 = KV 不可用、500 = 中转内部错误。
      // 三种都是中转那边的事，用户唯一能做的是稍后再试或换 Issue。
      message: "中转暂时不可用，稍后再试，或改用 GitHub Issue 反馈",
      remaining,
    };
  }

  if (status === 0) {
    // 请求根本没拿到响应：和网络错误一样处理，别把 "HTTP 0" 甩给用户。
    return {
      ok: false,
      kind: "network",
      message: "连不上反馈服务，请检查网络或代理，也可改用 GitHub Issue 反馈",
      remaining: null,
    };
  }

  return {
    ok: false,
    kind: "http",
    message: "发送失败（HTTP " + status + "），可改用 GitHub Issue 反馈",
    remaining,
  };
}

/**
 * 额度提示文案。查不到额度时也要给一句话，不能空着。
 *
 * 额度口径是「本插件每 48 小时 1 条 + 每 IP 每天共享兜底 3 条」，所以
 * 要区分三种状态：
 *   - `{offline: true}`：请求失败（网络/代理/中转挂了）。说「额度有限」
 *     会把网络故障说成用户在刷屏，把他引到错误的方向。
 *   - remaining=1：本插件现在能发。
 *   - remaining=0：本插件在 48 小时冷却里；若 fallbackRemaining>0，仍可
 *     借共享兜底发出去，文案要说清，别让用户以为彻底没戏。
 *
 * @param {{remaining?: number, dailyLimit?: number, fallbackRemaining?: number, offline?: boolean}|null} quota
 * @returns {{remaining: number|null, message: string, canRetry?: boolean}}
 */
function describeQuota(quota) {
  if (quota && quota.offline) {
    return { remaining: null, message: "暂时连不上反馈服务，发送时再试", canRetry: true };
  }
  // Number(null) === 0、Number("") === 0：不显式挡掉，脏数据会被读成「0 条」，
  // 界面就说「今天的额度已用完」。先用「是不是数字」把它挡在这一层。
  const raw = quota ? quota.remaining : undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return { remaining: null, message: "额度有限，请勿刷屏", canRetry: true };
  }
  const remaining = Math.max(0, raw);
  const fallback = quotaCount(quota ? quota.fallbackRemaining : undefined);
  if (remaining > 0) {
    return { remaining, message: "每个插件每两天可提交 1 条反馈", canRetry: false };
  }
  if (fallback !== null && fallback > 0) {
    return {
      remaining: 0,
      message: "本插件额度已用，仍可借共享额度再发 " + fallback + " 条",
      canRetry: false,
    };
  }
  return { remaining: 0, message: "本插件的反馈额度已用完，48 小时后再来", canRetry: true };
}

// ---- ccgui-plugin-shared/feedback-net.mjs ----
/**
 * 反馈渠道的网络层：`send` 发一条反馈，`quota` 查今天还剩几条。
 *
 * 用工厂而不是两个裸函数，是为了让「插件身份」只能从一处来：`pluginId`
 * 同时决定请求体里的 pluginId 和 User-Agent 前缀，不可能出现「体里是 A、
 * UA 里是 B」的错位。宿主版本也只在这里读一次。
 *
 * 这一层只做「发什么、怎么发、回什么」的搬运；文案全部交给
 * describeFeedbackResult / describeQuota，隐私边界由 buildFeedbackPayload
 * 的白名单钉住。
 */

/**
 * 给 promise 加超时。超时抛 `Error("<label> timeout")`，
 * describeFeedbackResult 靠这个字符串识别超时。
 *
 * 名字带 `fbNet` 前缀：库文件会和 main.head.js 拼进同一作用域，
 * 那边已经有一个给工作区登记与解读用的顶层 withTimeout，重名不是覆盖
 * 而是整个模块语法错误（build.mjs 的顶层重名自检会直接拦住）。
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string} label
 * @returns {Promise<T>}
 */
function fbNetTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label + " timeout")), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * 宿主版本。老版本宿主可能没有这一项，取不到就留空——不能因此发不出反馈。
 *
 * @param {object} ctx
 * @returns {string}
 */
function fbNetHostVersion(ctx) {
  try {
    return ctx && ctx.host && typeof ctx.host.appVersion === "string" ? ctx.host.appVersion : "";
  } catch {
    return "";
  }
}

/**
 * 建一整套反馈网络调用。
 *
 * @param {object} ctx 插件上下文（要用 ctx.bridge / ctx.version / ctx.host）
 * @param {{endpoint: string, pluginId: string, timeoutMs?: number}} opts
 *   endpoint 必须与 manifest 的 `network:<host>` 一致，否则宿主会拒。
 * @returns {{send: (text: string) => Promise<object>, quota: () => Promise<object|null>}}
 */
function createFeedbackNet(ctx, opts) {
  const endpoint = String(opts.endpoint || "").replace(/\/+$/, "");
  const pluginId = String(opts.pluginId || "");
  const timeoutMs = Number(opts.timeoutMs) || 15000;
  const userAgent = () => "ccgui-" + pluginId + "/" + ctx.version;

  /**
   * 发一条反馈。返回值就是 describeFeedbackResult 的结果，界面直接渲染。
   *
   * 不做连接层重试：反馈是 POST，重试会把同一条内容发两遍——用户看到
   * 「发送失败」再点一次，比静默重复更可控。
   *
   * @param {string} text
   * @returns {Promise<object>}
   */
  async function send(text) {
    const payload = buildFeedbackPayload({
      text,
      pluginId,
      pluginVersion: ctx.version,
      hostVersion: fbNetHostVersion(ctx),
    });
    try {
      const res = await fbNetTimeout(
        ctx.bridge.invoke("plugin_http_request", {
          method: "POST",
          url: endpoint + "/feedback",
          headers: { "Content-Type": "application/json", "User-Agent": userAgent() },
          body: JSON.stringify(payload),
        }),
        timeoutMs,
        "feedback",
      );
      return describeFeedbackResult({ status: Number(res && res.status) || 0, body: res && res.body });
    } catch (error) {
      return describeFeedbackResult({ error });
    }
  }

  /**
   * 查本插件当前的额度。失败时返回 `{offline: true}`——额度查不到不能挡住
   * 发反馈，但要让界面知道「是连不上」而不是「额度紧张」，两句话说给用户
   * 听的意思完全不同。
   *
   * 必须带 `?pluginId=`：冷却按插件区分，不带的话服务端只能回乐观值。
   *
   * @returns {Promise<{remaining: number, dailyLimit: number, fallbackRemaining?: number}|{offline: true}|null>}
   */
  async function quota() {
    try {
      const res = await fbNetTimeout(
        ctx.bridge.invoke("plugin_http_request", {
          method: "GET",
          url: endpoint + "/quota?pluginId=" + encodeURIComponent(pluginId),
          headers: { "User-Agent": userAgent() },
          body: null,
        }),
        timeoutMs,
        "quota",
      );
      const status = Number(res && res.status) || 0;
      if (!(status >= 200 && status < 300)) return { offline: true };
      const body = res && typeof res.body === "string" ? res.body : "";
      // 劫持页、登录门户都返回 200 + HTML：JSON.parse 会抛，被外层 catch 接住，
      // 与「请求失败」同样按连不上处理——不需要单独再判一次。
      const data = body ? JSON.parse(body) : null;
      // 用 quotaCount 而不是 Number.isFinite(Number(...))：后者把 null/"" 读成 0，
      // 界面会说「额度已用完」。
      const remaining = data ? quotaCount(data.remaining) : null;
      if (remaining === null) return null;
      const fallback = data ? quotaCount(data.fallbackRemaining) : null;
      const out = { remaining, dailyLimit: Number(data.dailyLimit) || 1 };
      if (fallback !== null) out.fallbackRemaining = Math.max(0, fallback);
      return out;
    } catch {
      return { offline: true };
    }
  }

  return { send, quota };
}

// ---- ccgui-plugin-shared/feedback-ui.mjs ----
/**
 * 反馈区的行为层：状态、提交、额度、Issue 链接全在这里，四个插件共用。
 *
 * 为什么分成「行为 + 渲染」两步而不是一个组件：
 * - 每日热点 / 工作志 / 斜杠面板有 CSS 文件，类名各有前缀（gt- / wl- / sp-）；
 * - CLI 安装检测整套 UI 用内联 style，根本没有 CSS 文件。
 *
 * 所以这里只输出「长得一样」的元素树，类名与样式类由调用方传进来；
 * 内联 style 的那个插件可以只用 useFeedbackForm、自己写渲染。
 *
 * 逻辑部分原本在四个插件里各抄一份，而重复的恰好是最容易写错的那几段：
 * sendingRef 挡双击、成功后只清「这次发出去的那段」、额度不能被 null 读成 0。
 * 这些行为现在由 test/feedback-ui.test.mjs 逐个钉住。
 *
 * 依赖 feedback.mjs 的纯函数。内联进 main.js 后两者在同一作用域；
 * 单测里通过这条 import 直接解析。build.mjs 会剥掉这行 import。
 */


/**
 * 反馈区的状态与动作。
 *
 * @param {{useState: Function, useRef: Function, useEffect: Function}} R React 子系统
 *   （插件里是 ctx.react，测试里是假 React 的 api）。
 * @param {object} opts
 * @param {string} opts.repo           Issue 落到哪个仓库（owner/name）。
 * @param {string} opts.pluginName     Issue 标题里的插件中文名。
 * @param {string} opts.pluginVersion  写进请求体与 Issue 的插件版本。
 * @param {string} [opts.hostVersion]  CC GUI 版本，取不到就留空。
 * @param {(text: string) => Promise<object>} opts.send
 * @param {() => Promise<object|null>} opts.quota
 * @returns {object} 状态 + 动作 + `render(h, styleOpts)`
 */
function useFeedbackForm(R, opts) {
  const textState = R.useState("");
  const text = textState[0];
  const setText = textState[1];
  // "" -> "sending" -> "sent"/"error"
  const sendState = R.useState("");
  const sendStatus = sendState[0];
  const setSendStatus = sendState[1];
  const resultState = R.useState(null);
  const result = resultState[0];
  const setResult = resultState[1];
  const quotaState = R.useState(null);
  const quota = quotaState[0];
  const setQuota = quotaState[1];
  // 「只在挂载时查一次额度」的标志。用 ref 而不是 state：它只在 effect
  // 里读写，不该触发重渲染。
  const quotaTried = R.useRef(false);
  // 同步的在途标志。canSend 是渲染时的闭包值，同一 tick 内两次触发都会
  // 读到旧的 sendStatus=""，只在状态里防不住双击。
  const sendingRef = R.useRef(false);

  // 查不到就保持 {canRetry:true}，UI 说明是「连不上」而不是「额度紧张」
  // ——两句话对用户的意思完全不同。
  async function loadQuota() {
    const q = await opts.quota();
    setQuota(q);
    return q;
  }

  R.useEffect(() => {
    if (quotaTried.current) return;
    quotaTried.current = true;
    void loadQuota();
    // 只在挂载时查一次；之后由「重试」按钮或发送结果更新。
  }, []);

  const trimmed = normaliseFeedbackText(text);
  const canSend = trimmed.length > 0 && sendStatus !== "sending";

  const issueUrl = buildIssueUrl({
    repo: opts.repo,
    pluginName: opts.pluginName,
    text: trimmed,
    pluginVersion: opts.pluginVersion,
    hostVersion: opts.hostVersion || "",
  });

  async function submit() {
    // sendingRef 是同步的：同一 tick 内两次触发都会读到 true，挡住双击。
    // sendStatus 要等重渲染才更新，靠它挡不住。
    if (!canSend || sendingRef.current) return;
    sendingRef.current = true;
    const submitted = trimmed;
    setSendStatus("sending");
    setResult(null);

    let r;
    try {
      r = await opts.send(submitted);
    } finally {
      sendingRef.current = false;
    }

    setSendStatus(r.ok ? "sent" : "error");
    setResult(r);
    // 失败时正文原样留着：用户重打一遍比什么都糟。
    if (!r.ok) return;

    // 只清掉「这次发出去的那段」。发送期间用户可能又敲了内容（那几个请求
    // 往返里 textarea 没禁用），直接清空会把他新写的也抹掉。
    setText((cur) => (cur === submitted ? "" : cur));

    // 额度优先用服务端回传的真实值。查额度时失败了也不要紧——成功响应里
    // 带了 remaining，正好顺手把「暂时连不上」纠正过来。没有回传就自减一格。
    setQuota((prev) => nextQuota(prev, r.remaining));
  }

  /** 正文变化。重新输入等于开了一条新反馈，上一条的回执（成功或失败）都该撤掉。 */
  function changeText(value) {
    setText(value);
    if (sendStatus !== "sending") {
      setSendStatus("");
      setResult(null);
    }
  }

  const quotaText = describeQuota(quota);
  const statusText =
    sendStatus === "sending" ? "发送中…" : result ? result.message : "";
  // 成功时正文被清空，按钮会变成不可点的死按钮。若文案还停在「发送反馈」，
  // 用户看到的就是「点了没反应」——回执必须落在按钮自己身上。
  const sendLabel =
    sendStatus === "sending" ? "发送中…" : sendStatus === "sent" ? "已发送" : "发送反馈";

  /**
   * 渲染成元素树。
   *
   * @param {Function} h createElement
   * @param {object} [style]
   * @param {string} [style.prefix]      类名前缀，如 "gt"；产出 `${prefix}-feedback-*`
   * @param {number} [style.rows]        正文框行数
   * @param {string} [style.variant]     "section"（带 section 外壳）或 "bare"
   * @param {object} [style.classes]     各插件的样式类：input / primaryBtn /
   *   secondaryBtn / hint / note / linkBtn。缺省为空。
   */
  function render(h, style) {
    const s = style || {};
    const prefix = s.prefix || "fb";
    const rows = s.rows || 5;
    const c = s.classes || {};
    // 统一样式钩子（行为稳定、可被任何插件套）与各插件自己的样式类
    // （决定长什么样）拼在一起。两者都要，缺了哪一半都不行。
    const cls = (name, extra) => {
      const own = prefix + "-feedback-" + name;
      return extra ? own + " " + extra : own;
    };
    const join = (a, b) => (a && b ? a + " " + b : a || b || "");

    // variant 决定外壳，三选一：
    //   "section" —— 自带标题 + 说明 + 外框卡片（默认）。六个插件的反馈区
    //               曾有「有标题有卡片 / 只有标题 / 两者都没有」三种形态，
    //               用户看到的就是「有些外面有反馈字样和外框，有些没有」。
    //   "bare"    —— 只出控件，外壳由调用方给（力扣套在自己的 settingSection 里）。
    //   不写      —— 同 "bare"，保留旧行为。
    const withShell = s.variant !== "bare";

    const body = [
      h("textarea", {
        className: cls("text", c.input),
        value: text,
        rows: rows,
        maxLength: TEXT_LIMIT,
        placeholder: "描述问题或建议…（最多 " + TEXT_LIMIT + " 字）",
        spellCheck: false,
        "aria-label": "反馈正文",
        onChange: (e) => changeText(e.target.value),
      }),
      h(
        "div",
        { className: cls("row") },
        h("span", { className: cls("count", c.hint) }, text.length + " / " + TEXT_LIMIT),
        h(
          "span",
          { className: cls("quota", c.hint) },
          quotaText.message,
          // 额度查不到 / 用完了都给一条重试路径，否则用户只能重开设置页。
          quotaText.canRetry
            ? h(
                "button",
                {
                  type: "button",
                  className: cls("quota-retry", c.linkBtn),
                  disabled: sendStatus === "sending",
                  onClick: () => void loadQuota(),
                },
                "重试",
              )
            : null,
        ),
      ),
      h(
        "div",
        { className: cls("actions") },
        h(
          "a",
          {
            className: join(
              cls("issue", c.secondaryBtn),
              // 正文为空时 Issue 链接仍可点，但看起来不该和「能发」时一样重。
              // 判断口径必须与 canSend 一致，所以这里用同一个 trimmed，
              // 不能让调用方自己再算一遍（那样两边迟早漂开）。
              trimmed ? "" : c.muted || "",
            ),
            href: issueUrl,
            target: "_blank",
            rel: "noreferrer noopener",
            title: "在浏览器里打开预填好的 Issue 页面",
          },
          "通过 GitHub 提 Issue",
        ),
        h(
          "button",
          {
            type: "button",
            className: cls("send", c.primaryBtn) + (sendStatus === "sent" ? " " + cls("sent") : ""),
            disabled: !canSend,
            onClick: () => void submit(),
          },
          sendLabel,
        ),
      ),
      statusText
        ? h(
            "p",
            {
              className:
                cls("status", c.note) +
                (sendStatus === "sent" ? " is-ok" : "") +
                (sendStatus === "error" ? " is-bad" : ""),
              role: "status",
              "aria-live": "polite",
            },
            statusText,
          )
        : null,
      h(
        "p",
        { className: c.hint || "" },
        "发送的内容只有这段文字、插件版本与 CC GUI 版本。不含会话、代码或本机路径。",
      ),
    ].filter(Boolean);

    if (withShell) {
      // 类名统一走 `prefix-feedback-*`：外壳也是共用视觉层的一部分，
      // 不能再让各插件用 `xx-section` 自己拼一套（wc 的 .wc-section-panel
      // 就是这么来的——类名写了、CSS 从没写，于是没有外框）。
      //
      // 外面这层 wrap 只做一件事：声明容器。反馈区的折叠断点是
      // `@container (max-width: 720px)`，而容器查询只对**容器内部的后代**生效——
      // sp / wc / cli 的页面根元素没有 container-type，它们的反馈区就永远
      // 不会折叠（截图里能看到前三格已经单列、后三格还是双列）。
      // 把容器就近放，六个插件折叠的时机就一致了，也不去动插件全局布局
      // （给页面根加 container-type 会改掉 fixed 定位的包含块）。
      return h(
        "div",
        { className: prefix + "-feedback-wrap" },
        h(
          "section",
          { className: prefix + "-feedback-section" + (c.section ? " " + c.section : "") },
          h(
            "div",
            { className: prefix + "-feedback-label" },
            h("h2", null, s.title || "反馈"),
            h("p", null, s.description || "遇到问题或想提建议，两种方式任选其一。"),
          ),
          h(
            "div",
            { className: prefix + "-feedback-panel" + (c.panel ? " " + c.panel : "") },
            body,
          ),
        ),
      );
    }
    return h("div", { className: prefix + "-feedback" }, body);
  }

  return {
    text,
    setText: changeText,
    sendStatus,
    result,
    quota,
    quotaText,
    canSend,
    submit,
    retryQuota: loadQuota,
    issueUrl,
    statusText,
    sendLabel,
    render,
  };
}

// ---- ccgui-plugin-shared/feedback-style.mjs ----
/**
 * 反馈区的**视觉层**——与 feedback-ui 的行为层配对，六个插件共用。
 *
 * 为什么必须有这一份：
 * feedback-ui 只统一了「结构和行为」，样式一直由各插件手抄。结果是同一个
 * 反馈区在六个插件里有六套外观：按钮高度 26 / 30 / 32 / 34 / 36px，
 * hover 有的有有的没有，输入框圆角 6 / 7 / 9px。用户抽查三个插件就能看出
 * 「不是一套东西」，而这恰恰是设置页最后一眼看到的地方。
 *
 * 更糟的是 cli-install-audit：它整套 UI 用内联 style，而**内联 style 写不出
 * `:hover` / `:focus`**，所以那个插件的反馈按钮移上去毫无反应——交互也不一样。
 *
 * 和 Dropdown 那次是同一个病：五份手抄 → 抽进共用包。这里也照做，
 * 只不过抽的是 CSS 文本而不是组件：各插件的 token 命名不同（--gt-* / --wl-*
 * / --lc-*），色值继续由调用方通过 vars 传进来，结构、尺寸、交互一律由本库定。
 *
 * ## 统一的基准（从每日热点的参照实现取值）
 *
 * | 项 | 值 | 说明 |
 * |---|---|---|
 * | 控件高 | 32px | 原来 26/30/32/34/36 五种，取中位数；wc 正好是这个 |
 * | 圆角 | 7px | 与各插件的按钮/输入框一致 |
 * | 字号 | 13px | 12px 在高分屏上偏小，13px 是三个插件的既有值 |
 * | 输入框最小高 | 96px | 五行正文的舒适高度 |
 * | 焦点环 | `outline: 2px` 内缩 1px | 与各插件既有写法一致 |
 *
 * ## 为什么 vars 一律带中性兜底
 *
 * 早先有插件写 `var(--color-background-primary-default, #232326)`，兜底是
 * **深色**，浅色主题下就成一块黑底。这里所有色值都由调用方传入；
 * 传空则退到 `currentColor` / `rgba(127,127,127,...)` 这类**与主题无关**的中性值，
 * 在深浅两色下都不会突兀。
 */

/** 反馈区产出的类名后缀。行为层加类名、校验层查 CSS，都以这一份为准。 */
const FEEDBACK_CLASS_SUFFIXES = Object.freeze([
  // 外壳：标题 + 说明 + 卡片。各插件曾有三种形态（有标题有卡片 / 有标题无卡片 /
  // 两者都没有），用户看到的就是「有些外面有反馈字样和外框，有些没有」。
  "section",
  "label",
  "panel",
  // 只有外壳才有的容器层：给 @container 提供就近的包含块（理由见 feedbackCss）。
  "wrap",
  "text",
  "row",
  "count",
  "quota",
  "quota-retry",
  "actions",
  "issue",
  "send",
  "sent",
  "status",
]);

/**
 * 深色主题下的卡片底色覆盖。
 *
 * 三路适配与开发指南 §5.8 一致：`.dark` 由宿主切换类名、
 * `html.dark` 兼容类名挂在 <html> 上的情况、`prefers-color-scheme`
 * 覆盖系统级深色但宿主没有显式类名的情况。
 *
 * 只覆盖卡片底色，不覆盖别处——"跟随宿主"的插件其余部分仍用宿主的色，
 * 这里只把它缺的那一层补上。
 */
function cardDarkRule(v, selector) {
  return `/* 深色主题：卡片底色单独给一个值，否则透明页面上会露出一块白板。 */
.dark ${selector}, html.dark ${selector} { background: ${v.cardDark}; }
@media (prefers-color-scheme: dark) {
  ${selector} { background: ${v.cardDark}; }
}`;
}

/** 中性兜底值：不依赖主题，深浅两色下都成立。 */
function neutralVars() {
  return {
    border: "rgba(127,127,127,.3)",
    surface: "transparent",
    // card 是外壳卡片的底色。与 surface 分开：输入框常要和卡片同底（透明），
    // 但卡片本身必须有底色，否则外框里透出页面底色，看起来像没有外框。
    card: "#ffffff",
    raised: "rgba(127,127,127,.08)",
    text: "inherit",
    muted: "rgba(127,127,127,.85)",
    accent: "#4c8dff",
    ok: "#37b24d",
    bad: "#e03131",
    radius: "7px",
    // 分节几何。默认值与 settingsCss() 的骨架**必须一致**——反馈区外壳就是
    // 设置页分节的复制品，两者数值一分叉就会出现「反馈卡片比上下几节宽/窄」。
    // 这组默认值在 test 里有交叉校验，改一处不改另一处会红。
    labelWidth: "260px",
    sectionPadding: "26px 0",
    sectionGap: "32px",
    panelGap: "18px",
    panelPadding: "18px",
    cardRadius: "12px",
    // 折叠成单列的宽度阈值。与设置页其余分节保持一致；
    // 各插件若自己的分节用别的值（wl 是 760），可以传自己的。
    breakpoint: "720px",
  };
}

/**
 * 生成一整套反馈区 CSS。
 *
 * @param {string} prefix 类名前缀，与 `form.render(h, { prefix })` 保持一致
 * @param {object} [vars] 各插件把自己的 token 映射进来；缺省走中性值
 * @param {string} [vars.border] 边框色
 * @param {string} [vars.surface] 控件底色（输入框、次要按钮）
 * @param {string} [vars.card] 外壳卡片底色。和 surface 分开：输入框常与卡片同底，
 *   但卡片自己必须有底色，否则外框里透出页面底色，看着就像没有外框。
 * @param {string} [vars.raised] hover 底色
 * @param {string} [vars.text] 正文色
 * @param {string} [vars.muted] 次要文字色
 * @param {string} [vars.accent] 强调色（焦点环、重试链接）
 * @param {string} [vars.ok] 成功色
 * @param {string} [vars.bad] 失败色
 * @param {string} [vars.radius] 圆角
 * @param {string} [vars.scope] 选择器前缀，如 `.gt-settings `；默认空
 * @param {string} [vars.labelWidth] 左侧标签栏宽度，默认 `260px`
 * @param {string} [vars.sectionPadding] 分节上下内边距，默认 `26px 0`
 * @param {string} [vars.sectionGap] 左右两栏间距，默认 `32px`
 * @param {string} [vars.panelGap] 卡片内元素间距，默认 `18px`
 * @param {string} [vars.panelPadding] 卡片内边距，默认 `18px`
 * @param {string} [vars.cardRadius] 卡片圆角，默认 `12px`
 * @param {string} [vars.cardDark] 深色主题下的卡片底色。给了它就会额外产出
 *   `.dark` / `html.dark` 两条覆盖规则（与开发指南 §5.8 的三路适配一致）。
 *   给"跟随宿主"的插件用：它们整页是透明的，卡片必须自己深浅各给一个值，
 *   否则深色宿主下会变成一块白板。
 * @param {string} [vars.breakpoint] 折成单列的宽度阈值，默认 `720px`
 * @returns {string} 可直接拼进注入 CSS 的文本
 */
function feedbackCss(prefix, vars) {
  const v = Object.assign(neutralVars(), vars || {});
  // 作用域可选：leetcode 这类整页样式会写 `.lc-settings .lc-feedback-text`
  // 避免影响同页其它区域；cli 这种全局注入则不需要。
  const s = prefix + "-feedback";
  const scope = v.scope ? v.scope.trim() + " " : "";
  const c = (name) => scope + "." + s + "-" + name;
  // 外壳：`.xx-feedback-section` 是网格容器，label 在左、panel 在右。
  // 这两个不挂 scope —— 它们本身就是分节容器，再嵌一层没有意义。
  const sc = "." + s + "-section";

  return `
/* ---------- 反馈区外壳 ----------
 * 与设置页其余分节同一套：260px 左标签、右侧卡片、顶部 1px 分隔线。
 * 这套结构原来是各插件手写的（gt/wl/lc 有，wc/sp/cli 没有），
 * 结果同一个「反馈」区块在不同插件里有的带标题和外框、有的一整片裸的。 */
${c("wrap")} { container-type: inline-size; }
${sc} {
  display: grid; grid-template-columns: ${v.labelWidth} minmax(0, 1fr); gap: ${v.sectionGap};
  padding: ${v.sectionPadding}; margin: 0; border-top: 1px solid ${v.border};
}
/* 与设置页其余分节同一条豁免：分节排在第一时不要顶部分隔线。 */
${sc}:first-of-type { border-top: 0; padding-top: 8px; }
${c("label")} { min-width: 0; }
${c("label")} h2 { margin: 0; font-size: 16px; font-weight: 600; line-height: 1.4; color: ${v.text}; }
${c("label")} p { margin: 6px 0 0; font-size: 13px; line-height: 1.55; color: ${v.muted}; }
${c("panel")} {
  display: flex; flex-direction: column; gap: ${v.panelGap};
  background: ${v.card}; border: 1px solid ${v.border};
  border-radius: ${v.cardRadius}; padding: ${v.panelPadding}; box-sizing: border-box;
}
${v.cardDark ? cardDarkRule(v, c("panel")) : ""}
/* 窄屏收成一列：260px 标签栏在设计宽度以下会把输入框挤成一条最小高度都撑不住。
 *
 * 媒体查询和容器查询各写一条，原因是宿主把插件塞进的不一定是整窗：
 *   - 设置页根元素带 container-type 的插件（gt / wl / lc）按**容器**宽度折叠，
 *     和页面里其余分节同一条断点，不会出现「上面那一节已经单列、反馈区还双列」；
 *   - 没带容器查询的插件（sp / wc / cli）退到按**视口**折叠。
 * 两条同时存在时谁窄谁生效，语义就是「任一维度不够宽就折」。
 *
 * 阈值取 720：gt / lc 的分节规则就是 720，工作志是 760（略宽一点，无妨）。 */
@media (max-width: ${v.breakpoint}) {
  ${sc} { grid-template-columns: minmax(0, 1fr); gap: 14px; padding: 20px 0; }
}
@container (max-width: ${v.breakpoint}) {
  ${sc} { grid-template-columns: minmax(0, 1fr); gap: 14px; padding: 20px 0; }
}
/* ---------- 反馈区控件 ----------
 * 六个插件共用这一套：尺寸、圆角、hover、焦点环全部一致。
 * 色值由调用方传入，这里只管结构与交互。 */
${c("text")} {
  width: 100%; min-height: 96px; box-sizing: border-box; resize: vertical;
  padding: 9px 12px; font: inherit; font-size: 13px; line-height: 1.6;
  border: 1px solid ${v.border}; border-radius: ${v.radius};
  background: ${v.surface}; color: ${v.text};
  transition: border-color 120ms ease;
}
${c("text")}::placeholder { color: ${v.muted}; }
${c("text")}:hover:not(:disabled) { border-color: ${v.accent}; }
${c("text")}:focus { outline: 2px solid ${v.accent}; outline-offset: -1px; }
${c("text")}:disabled { opacity: .55; cursor: not-allowed; }

${c("row")} {
  display: flex; align-items: baseline; justify-content: space-between;
  gap: 12px; margin-top: 6px; font-size: 12px; color: ${v.muted};
}
${c("count")} { font-variant-numeric: tabular-nums; flex: none; }
/* 额度用完时这句要能读懂，不要靠颜色区分——颜色在深浅色里不一致。 */
${c("quota")} { text-align: right; }

/* 额度区的「重试」：长得像链接但仍是按钮，键盘可达。 */
${c("quota-retry")} {
  margin-left: 6px; padding: 0; border: 0; background: none;
  font: inherit; font-size: 12px; color: ${v.accent};
  text-decoration: underline; text-underline-offset: 2px; cursor: pointer;
}
${c("quota-retry")}:hover:not(:disabled) { opacity: .8; }
${c("quota-retry")}:disabled { opacity: .5; cursor: not-allowed; }
${c("quota-retry")}:focus-visible { outline: 2px solid ${v.accent}; outline-offset: 2px; }

${c("actions")} { display: flex; align-items: center; gap: 8px; margin-top: 10px; flex-wrap: wrap; }

/* <a> 当按钮用没有 <button> 的默认盒模型，补上同样的外观，
 * 否则两个按钮在基线上对不齐。 */
${c("issue")} {
  display: inline-flex; align-items: center; justify-content: center;
  height: 32px; box-sizing: border-box; padding: 0 14px;
  border: 1px solid ${v.border}; border-radius: ${v.radius};
  background: ${v.surface}; color: ${v.text};
  font: inherit; font-size: 13px; line-height: 1; text-decoration: none;
  cursor: pointer; transition: background-color 120ms ease, border-color 120ms ease;
}
${c("issue")}:hover { background: ${v.raised}; border-color: ${v.accent}; }
${c("issue")}:focus-visible { outline: 2px solid ${v.accent}; outline-offset: 2px; }

${c("send")} {
  display: inline-flex; align-items: center; justify-content: center;
  height: 32px; box-sizing: border-box; padding: 0 14px;
  border: 1px solid ${v.accent}; border-radius: ${v.radius};
  background: ${v.accent}; color: #fff;
  font: inherit; font-size: 13px; font-weight: 600; line-height: 1; cursor: pointer;
  transition: opacity 120ms ease, background-color 120ms ease;
}
${c("send")}:hover:not(:disabled) { opacity: .88; }
${c("send")}:active:not(:disabled) { opacity: .78; }
${c("send")}:focus-visible { outline: 2px solid ${v.accent}; outline-offset: 2px; }
${c("send")}:disabled { opacity: .45; cursor: not-allowed; }

/* 成功回执：按钮从「主操作」变成「已完成」——保留描边而不是整块变绿，
 * 免得和「发送中」的忙碌态混淆；文字本身已改成「已发送」。
 * opacity:1 是必须的——:disabled 的 .45 会把它又糊成灰色，等于没改。 */
${c("sent")} {
  border-color: ${v.ok}; background: transparent; color: ${v.ok};
  opacity: 1; cursor: default;
}
${c("sent")}:hover:not(:disabled) { opacity: 1; background: transparent; }

${c("status")} { margin: 10px 0 0; font-size: 13px; line-height: 1.55; }
${c("status")}.is-ok { color: ${v.ok}; font-weight: 500; }
${c("status")}.is-bad { color: ${v.bad}; }
`.trim();
}

// ---- ccgui-plugin-shared/settings-style.mjs ----
/**
 * 设置页**骨架**的视觉层：分节（左标签 + 右卡片）、字段、页面容器。
 *
 * 起因：六个插件的设置页各写一份，同构的三处（每日热点 / 工作志 / 力扣）
 * 连数值都几乎一样，只是抄自不同的时间点——
 *   标签栏 260 / 280px，上下边距 26 / 28px，间距都是 32px，卡片都是
 *   `background + 1px 边框 + 12px 圆角`。
 * 另外三处（斜杠命令 / 工作区配置 / CLI）根本不是这个骨架，见 §13.4。
 *
 * 为什么值得抽：**反馈区的外壳本来就是分节的复制品**。上一轮把反馈区外壳
 * 单独写了一遍，结果出现「反馈卡片和旁边几节的卡片底色不一致」这种别扭——
 * 根因不是色值传错，而是同一套骨架存在两份实现。抽出来之后反馈区直接复用，
 * 两份变一份，底色自然不可能再分叉。
 *
 * 为什么色值仍然由调用方传：三个插件的 token 体系不同（--gt-* / --wl-* /
 * --lc-*），而且几何略有差异（工作志 280/28，其余 260/26）。骨架抽的是
 * **结构与默认值**，差异走参数。这不是「没抽干净」——数值差异是有意的，
 * 消失了反而会和插件页面里其余分节错位。
 */

/** 设置页骨架的类名后缀。行为层加类名、校验层查 CSS，都以这一份为准。 */
const SETTINGS_CLASS_SUFFIXES = Object.freeze([
  // 页面容器：宽度上限 + 纵向排列 + 容器查询基准
  "page",
  // 分节：左标签 + 右卡片
  "section",
  "label",
  "panel",
  // 字段：标签在上、控件在下
  "field",
  "field-label",
  "field-hint",
]);

/**
 * 表单控件基元的类名后缀（`controlCss` 产出）。
 *
 * 与骨架分开导出，因为骨架是「布局」、控件是「皮肤」：只有设置页用控件，
 * 但控件也可以单独用在面板里。
 */
const CONTROL_CLASS_SUFFIXES = Object.freeze([
  "input",
  "textarea",
  "btn",
  "btn--primary",
  "btn--ghost",
  "path",
  "path-value",
  "path-pick",
]);

/** 骨架的中性兜底值，与 feedback-style 保持同一套语义。 */
function neutralSettingsVars() {
  return {
    border: "rgba(127,127,127,.3)",
    card: "#ffffff",
    text: "inherit",
    muted: "rgba(127,127,127,.85)",
    radius: "12px",
    // 分节几何
    labelWidth: "260px",
    gap: "32px",
    sectionPadding: "26px 0",
    panelGap: "18px",
    panelPadding: "18px",
    // 折叠阈值
    breakpoint: "720px",
    // 页面容器
    maxWidth: "1080px",
  };
}

/**
 * 表单控件的中性兜底值。
 *
 * 与骨架分开：控件的皮肤（高度、圆角、focus 环）在全项目里是同一套，
 * 而骨架的几何各插件可以不同。两套默认值也刻意不同——骨架圆角 12px 是卡片，
 * 控件圆角 6px 是输入框，混用会让输入框看起来像个小卡片。
 */
function neutralControlVars() {
  return {
    border: "rgba(127,127,127,.3)",
    surface: "transparent",
    raised: "rgba(127,127,127,.08)",
    text: "inherit",
    muted: "rgba(127,127,127,.85)",
    accent: "#4c8dff",
    // 控件高度。设置页里三处同构的插件都是 36px，工作志行内控件是 32px——
    // 它是两种用途，因此开成参数而不是挑一个。
    height: "36px",
    radius: "6px",
    fontSize: "13px",
    // 选择器前缀，如 ".gt-settings "。与 feedbackCss 的 scope 同一语义。
    scope: "",
    // 类名映射。默认产出 `${prefix}-ctl-*`；插件若已有现成类名（并已在
    // 主界面使用），传进来即可复用规则，不必改 DOM。
    names: null,
  };
}

/**
 * 默认类名映射。插件可以用 `vars.names` 逐项覆盖——
 * 这是刻意保留的能力，不是「没抽干净」。
 *
 * 为什么需要覆盖：gt / wl / lc 的设置页输入框和按钮与**主界面共用类名**
 * （gt 的搜索框也是 `.gt-input`，工作志的工具栏也是 `.wl-btn`）。
 * 强行改名会让两套规则命中同一元素、靠书写顺序决胜负；用 scope 限定
 * 则规则仍只有一份、DOM 零改动、主界面一条都不影响。
 */
function defaultControlNames(prefix) {
  return {
    input: prefix + "-ctl-input",
    textarea: prefix + "-ctl-textarea",
    btn: prefix + "-ctl-btn",
    btnPrimary: prefix + "-ctl-btn--primary",
    btnGhost: prefix + "-ctl-btn--ghost",
    path: prefix + "-ctl-path",
    pathValue: prefix + "-ctl-path-value",
    pathPick: prefix + "-ctl-path-pick",
  };
}

/**
 * 生成设置页骨架 CSS。
 *
 * 产出的类名形如 `.xx-set-section`，与 `feedbackCss` 的 `.xx-feedback-*`
 * 互不重叠。分节的几何值与反馈区外壳共用同一批默认值，所以两者天然对齐。
 *
 * @param {string} prefix 类名前缀（`gt` / `wl` / `lc`）
 * @param {object} [vars]
 * @param {string} [vars.border] 边框/分隔线色
 * @param {string} [vars.card] 卡片（右侧面板）底色
 * @param {string} [vars.text] 正文色
 * @param {string} [vars.muted] 次要文字色
 * @param {string} [vars.radius] 卡片圆角，默认 12px
 * @param {string} [vars.labelWidth] 左侧标签栏宽度，默认 260px
 * @param {string} [vars.gap] 左右两栏间距，默认 32px
 * @param {string} [vars.sectionPadding] 分节上下内边距，默认 26px 0
 * @param {string} [vars.panelGap] 卡片内元素间距，默认 18px
 * @param {string} [vars.panelPadding] 卡片内边距，默认 18px
 * @param {string} [vars.breakpoint] 折成单列的宽度阈值，默认 720px
 * @param {string} [vars.maxWidth] 页面容器最大宽度，默认 1080px
 * @returns {string} 可直接拼进注入 CSS 的文本
 */
function settingsCss(prefix, vars) {
  const v = Object.assign(neutralSettingsVars(), vars || {});
  const c = (name) => "." + prefix + "-set-" + name;
  const page = c("page");
  const section = c("section");

  return `
/* ---------- 设置页：页面容器 ----------
 * 宽度上限 + 纵向排列 + 容器查询基准。
 * 三路主题适配不在这里做——token 由调用方声明，本层只消费。 */
${page} {
  max-width: ${v.maxWidth}; margin: 0 auto;
  display: flex; flex-direction: column;
  color: ${v.text};
  container-type: inline-size;
}

/* ---------- 设置页：分节（左标签 + 右卡片） ---------- */
${section} {
  display: grid; grid-template-columns: ${v.labelWidth} minmax(0, 1fr); gap: ${v.gap};
  padding: ${v.sectionPadding}; margin: 0;
  border-top: 1px solid ${v.border};
}
/* 排在第一的分节不要顶部分隔线，否则页面顶上多一条横线。 */
${section}:first-of-type { border-top: 0; padding-top: 8px; }
${c("label")} { min-width: 0; }
${c("label")} h2 { margin: 0; font-size: 16px; font-weight: 600; line-height: 1.4; color: ${v.text}; }
${c("label")} p { margin: 6px 0 0; font-size: 13px; line-height: 1.55; color: ${v.muted}; }
${c("panel")} {
  display: flex; flex-direction: column; gap: ${v.panelGap};
  background: ${v.card}; border: 1px solid ${v.border};
  border-radius: ${v.radius}; padding: ${v.panelPadding}; box-sizing: border-box;
}

/* ---------- 设置页：字段（标签在上、控件在下） ---------- */
${c("field")} { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
${c("field-label")} { font-size: 14px; font-weight: 500; color: ${v.text}; }
${c("field-hint")} { margin: 0; font-size: 12px; line-height: 1.5; color: ${v.muted}; }

/* 窄屏收成一列：标签栏会把控件挤成一条。
 * 媒体查询与容器查询各一条——宿主塞进来的不一定是整窗，
 * 只写 @media 会在容器窄于视口时漏折。 */
@media (max-width: ${v.breakpoint}) {
  ${section} { grid-template-columns: minmax(0, 1fr); gap: 14px; padding: 20px 0; }
}
@container (max-width: ${v.breakpoint}) {
  ${section} { grid-template-columns: minmax(0, 1fr); gap: 14px; padding: 20px 0; }
}
`.trim();
}

/**
 * 生成**表单控件**的 CSS。
 *
 * 设置页骨架只管到 `.xx-set-panel` 这一层；再往里一层（输入框、按钮、路径选择）
 * 三个同构插件是逐字相同的：
 *
 * ```css
 * width: 100%; height: 36px; box-sizing: border-box; font: inherit; font-size: 13px;
 * padding: 0 12px; border-radius: 6px;
 * border: 1px solid var(--xx-control); background: var(--xx-surface); color: var(--xx-text);
 * ```
 *
 * gt 与 lc 除了 token 名之外**一个字都不差**，wl 也是同一套、只是历史上写成 32px。
 * 三份实现、每份三十来行，参数只有高度和圆角——和按钮 26/30/32/34/36 那次是同一个病。
 *
 * ## 为什么支持 scope 与类名映射
 *
 * 插件的 `.xx-input` / `.xx-btn` 在主界面也在用（搜索框、工具栏按钮是另一套
 * 尺寸）。两种接入方式：
 *
 *   1. 默认：产出 `-ctl-*` 新类名，插件把设置页里的 DOM 改成新类名；
 *   2. 传 `scope` + `names`：沿用插件已有的类名，规则限定在设置页作用域内。
 *
 * 第 2 种是给 gt / wl / lc 用的——它们设置页里的控件本来就叫 `.gt-input`
 * 之类，改成新类名要动十几处 DOM，而挂 scope 效果完全等价（规则只有一份），
 * 主界面一条规则都不受影响。这不是「没抽干净」，是为了不做无谓的 DOM 改动。
 *
 * @param {string} prefix 类名前缀
 * @param {object} [vars]
 * @param {string} [vars.border] 控件边框色
 * @param {string} [vars.surface] 控件底色
 * @param {string} [vars.raised] 只读值 / hover 底色
 * @param {string} [vars.text] 正文色
 * @param {string} [vars.muted] 次要文字色（占位符、只读路径）
 * @param {string} [vars.accent] 强调色（焦点环、主按钮底色）
 * @param {string} [vars.height] 控件高度，默认 36px
 * @param {string} [vars.radius] 控件圆角，默认 6px
 * @param {string} [vars.fontSize] 控件字号，默认 13px
 * @param {string} [vars.scope] 选择器前缀，如 `.gt-settings `；默认空
 * @param {object} [vars.names] 类名映射（不带点），缺项走 `${prefix}-ctl-*`
 * @returns {string} 可直接拼进注入 CSS 的文本
 */
function controlCss(prefix, vars) {
  const v = Object.assign(neutralControlVars(), vars || {});
  const names = Object.assign(defaultControlNames(prefix), v.names || {});
  const scope = v.scope ? v.scope.trim() + " " : "";
  const sel = (key) => scope + "." + names[key];
  // 修饰符挂在基础类后面：`.xx-btn.xx-btn--primary`。
  // 这样同一元素写 className="xx-btn xx-btn--primary" 就能命中，
  // 与 BEM 的写法一致，也不会误伤只挂了修饰符的元素。
  const on = (baseKey, modKey) => sel(baseKey) + "." + names[modKey];

  return `
/* ---------- 表单控件：输入框 ----------
 * 设置页里的单行输入一律撑满字段宽度、统一高度。
 * 主界面那些 30/32px 的搜索框不在这套里（它们不在 scope 内，或类名不同）。 */
${sel("input")} {
  width: 100%; height: ${v.height}; box-sizing: border-box;
  font: inherit; font-size: ${v.fontSize};
  padding: 0 12px; border-radius: ${v.radius};
  border: 1px solid ${v.border}; background: ${v.surface}; color: ${v.text};
}
${sel("input")}::placeholder { color: ${v.muted}; }
${sel("input")}:focus { outline: 2px solid ${v.accent}; outline-offset: -1px; }
${sel("input")}:disabled { opacity: .55; cursor: not-allowed; }

/* 多行输入：外观同一套，只是放开高度并允许纵向拉伸。 */
${sel("textarea")} {
  width: 100%; box-sizing: border-box; font: inherit; font-size: ${v.fontSize};
  line-height: 1.55; padding: 9px 12px; border-radius: ${v.radius}; resize: vertical;
  border: 1px solid ${v.border}; background: ${v.surface}; color: ${v.text};
}
${sel("textarea")}::placeholder { color: ${v.muted}; }
${sel("textarea")}:focus { outline: 2px solid ${v.accent}; outline-offset: -1px; }

/* ---------- 表单控件：按钮 ----------
 * 与输入框同高，并排放时基线对齐。 */
${sel("btn")} {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  height: ${v.height}; box-sizing: border-box; padding: 0 14px;
  font: inherit; font-size: ${v.fontSize}; line-height: 1; white-space: nowrap;
  border: 1px solid ${v.border}; border-radius: ${v.radius};
  background: ${v.surface}; color: ${v.text};
  cursor: pointer; transition: background-color 120ms ease, border-color 120ms ease;
}
${sel("btn")}:hover:not(:disabled) { background: ${v.raised}; }
${sel("btn")}:disabled { opacity: .45; cursor: not-allowed; }
${sel("btn")}:focus-visible { outline: 2px solid ${v.accent}; outline-offset: 2px; }
/* 主按钮：实心强调色。与 feedback 的「发送反馈」同一套语义。 */
${on("btn", "btnPrimary")} {
  border-color: ${v.accent}; background: ${v.accent}; color: #fff; font-weight: 600;
}
${on("btn", "btnPrimary")}:hover:not(:disabled) { opacity: .88; }
/* 幽灵按钮：去掉边框与底色，用于「重置 / 恢复默认」这类次要操作。 */
${on("btn", "btnGhost")} {
  border-color: transparent; background: transparent; color: ${v.muted};
}
${on("btn", "btnGhost")}:hover:not(:disabled) {
  background: ${v.raised}; color: ${v.text};
}

/* ---------- 表单控件：路径字段 ----------
 * 只读展示 + 选择按钮。路径只能由系统选择器产生（手打没有 grant），
 * 所以它不是 input 而是 div——用 input 会让用户以为能编辑。 */
${sel("path")} { display: flex; align-items: center; gap: 8px; min-width: 0; }
${sel("pathValue")} {
  flex: 1 1 auto; min-width: 0; height: ${v.height}; box-sizing: border-box;
  display: block; padding: 0 12px; line-height: calc(${v.height} - 2px);
  border: 1px solid ${v.border}; border-radius: ${v.radius};
  background: ${v.raised}; color: ${v.text}; font-size: ${v.fontSize};
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
${sel("pathValue")}.is-empty, ${sel("pathValue")}.is-default { color: ${v.muted}; }
${sel("pathPick")} { flex: none; }
`.trim();
}

// ---- ccgui-plugin-shared/markdown-style.mjs ----
/**
 * Markdown 的**视觉层**——与 markdown-view 的结构层配对。
 *
 * 起因：`renderMarkdown()` 早在共用包里，类名 `${prefix}-md-*` 也统一了，
 * 但 CSS 一直由各插件手抄。到 2026-11-29 已经漂开：
 *
 * | | 每日热点 | 工作区配置 | 力扣 |
 * |---|---|---|---|
 * | h1 / h2 | 18 / 16.5px | 16 / 14px | 14px（只到 h3） |
 * | h4~h6 | 有 | 有 | **没有规则** |
 * | 表格 | 下边框 + 斑马纹 | 全边框 | **没有规则** |
 * | pre | 带边框 | 无边框 | 无边框 |
 * | blockquote / hr | 有 | 有 | **没有规则** |
 *
 * 同一份 `renderMarkdown` 产出的内容，在三个插件里字号、表格、引用块全不一样。
 * 和 feedback 第一轮「行为统一了、外观各抄一份」是同一个病，只是这次更隐蔽：
 * 结构层早就统一了，所以没人怀疑外观层。
 *
 * ## 为什么正文基准取 13px
 *
 * 三个插件的取值是 12 / 12.5 / 13。取 13：高分屏上 12px 偏小，
 * 且这张表最终是**报告正文**，不是辅助信息。需要更紧凑的调用方传 `fontSize`。
 *
 * ## 为什么表格用「横线 + 斑马纹」而不是全边框
 *
 * 全边框在窄面板里格子挤成一团（工作区配置就是）。横线加浅底在 400px
 * 宽度下仍然可读，而且和列表行是同一种节奏。
 */

/** Markdown 视觉层产出的类名后缀（`${prefix}-md-` 之后的部分）。 */
const MARKDOWN_CLASS_SUFFIXES = Object.freeze([
  "h1", "h2", "h3", "h4", "h5", "h6",
  "p", "list", "quote", "hr", "code", "pre", "table-wrap", "table",
]);

/** 中性兜底值：与 feedback-style 同一套语义，不依赖主题。 */
function neutralMarkdownVars() {
  return {
    border: "rgba(127,127,127,.3)",
    raised: "rgba(127,127,127,.08)",
    text: "inherit",
    muted: "rgba(127,127,127,.85)",
    accent: "#4c8dff",
    fontSize: "13px",
    // 等宽字体。三个插件的写法略有出入（有的带 Menlo，有的带 Liberation Mono），
    // 取并集——反正都是系统已有的，找不到就退到 monospace。
    mono:
      'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
  };
}

/**
 * 生成一整套 Markdown 样式。
 *
 * @param {string} prefix 与 `renderMarkdown(h, text, { prefix })` 保持一致
 * @param {object} [vars]
 * @param {string} [vars.border] 分隔线 / 表格线 / 引用条色
 * @param {string} [vars.raised] 行内代码 / 代码块 / 表头底色
 * @param {string} [vars.text] 正文色
 * @param {string} [vars.muted] 引用块文字色
 * @param {string} [vars.accent] 链接色
 * @param {string} [vars.fontSize] 正文字号，默认 13px
 * @param {string} [vars.mono] 等宽字体栈
 * @returns {string}
 */
function markdownCss(prefix, vars) {
  const v = Object.assign(neutralMarkdownVars(), vars || {});
  const c = (name) => "." + prefix + "-md-" + name;
  const fs = v.fontSize;

  return `
/* ---------- Markdown 正文 ----------
 * 字号基准：${fs}。各标题按同一比例缩放，别单独调某一个。 */
${c("p")} { margin: 0 0 10px; }
${c("p")}:last-child { margin-bottom: 0; }
${c("h1")}, ${c("h2")}, ${c("h3")}, ${c("h4")}, ${c("h5")}, ${c("h6")} {
  margin: 18px 0 8px; font-weight: 600; line-height: 1.35; color: ${v.text};
}
${c("h1")}:first-child, ${c("h2")}:first-child, ${c("h3")}:first-child { margin-top: 0; }
${c("h1")} { font-size: calc(${fs} + 5px); }
${c("h2")} { font-size: calc(${fs} + 3px); }
${c("h3")} { font-size: calc(${fs} + 1px); }
${c("h4")}, ${c("h5")}, ${c("h6")} { font-size: ${fs}; }

/* 列表：解析器在缩进变化时重开一个列表，层级靠行内 marginLeft 表达，
 * 所以这里只要「不重复给 padding」——给了会和行内缩进叠加。 */
${c("list")} { margin: 0 0 10px; padding-left: 20px; display: flex; flex-direction: column; gap: 4px; }
${c("list")} ${c("list")} { margin: 4px 0 0; }

${c("quote")} {
  margin: 0 0 10px; padding: 2px 0 2px 10px;
  border-left: 2px solid ${v.border}; color: ${v.muted};
}
${c("hr")} { margin: 14px 0; border: 0; border-top: 1px solid ${v.border}; }

${c("code")} {
  padding: 1px 5px; border-radius: 4px; background: ${v.raised};
  font-family: ${v.mono}; font-size: calc(${fs} - 1px);
}
${c("pre")} {
  margin: 0 0 10px; padding: 10px 12px; border-radius: 8px;
  background: ${v.raised}; border: 1px solid ${v.border}; overflow-x: auto;
}
${c("pre")} code {
  font-family: ${v.mono}; font-size: calc(${fs} - 1px); line-height: 1.6; white-space: pre;
}

/* 表格：横线 + 斑马纹，不用全边框——窄面板里全边框会把格子挤成一团。 */
${c("table-wrap")} {
  margin: 0 0 10px; overflow-x: auto;
  border: 1px solid ${v.border}; border-radius: 8px;
}
${c("table")} {
  width: 100%; min-width: 420px; border-collapse: collapse;
  font-size: calc(${fs} - .5px); line-height: 1.55;
}
${c("table")} th, ${c("table")} td {
  padding: 7px 10px; text-align: left; vertical-align: top;
  border-bottom: 1px solid ${v.border}; word-break: break-word;
}
${c("table")} th { background: ${v.raised}; font-weight: 600; white-space: nowrap; }
${c("table")} tbody tr:last-child td { border-bottom: 0; }
${c("table")} tbody tr:nth-child(even) td { background: ${v.raised}; }

/* 链接：正文里的链接必须是强调色，否则和普通文字分不出来。 */
${c("p")} a, ${c("list")} a, ${c("quote")} a, ${c("table")} a { color: ${v.accent}; }
`.trim();
}

// ---- ccgui-plugin-shared/toast-style.mjs ----
/**
 * 操作反馈提示（Toast）的视觉层。
 *
 * 六个插件里有四个各写一套：
 *
 * | 插件 | 形态 | 盒模型 |
 * |---|---|---|
 * | 工作志 | 单个提示，固定在**视口**底部居中 | `position: fixed` |
 * | 工作区配置 | 提示栈，贴在**面板**底部 | `position: absolute` |
 * | 力扣 | 提示栈，贴在**面板**底部 | `position: absolute` |
 * | 斜杠命令 | 行内小标签 | 不是同一个组件，不在本层 |
 *
 * 前三种的「盒子」部分（内边距、圆角、字号、边框、ok/err 两态）完全重复，
 * 只有定位方式不同。本层把这两件事拆开：
 *
 *   - `.xx-toast`                容器（纵向排列、间距）
 *   - `.xx-toast--fixed`         定位：视口底部居中（工作志）
 *   - `.xx-toast--panel`         定位：贴在父容器底部（工作区配置 / 力扣）
 *   - `.xx-toast-line`           提示条本体
 *   - `.xx-toast-line--ok/--err` 两种状态
 *
 * ## 一处必须修的隐患
 *
 * 工作区配置原来的写法是：
 *
 * ```css
 * background: var(--color-background-primary-default, #232326);
 * ```
 *
 * 兜底值是 `#232326`——**深色**。宿主没提供这个 token 时，浅色主题下就是
 * 一块黑底黑字。这和 dropdown 那次是同一个坑（见开发指南 §5.8）。
 * 本层的兜底一律是中性值，深色主题由 `darkSurface` 显式给。
 */

/** Toast 视觉层产出的类名后缀。 */
const TOAST_CLASS_SUFFIXES = Object.freeze([
  "toast",
  "toast--fixed",
  "toast--panel",
  "toast-line",
  "toast-line--ok",
  "toast-line--err",
]);

/** 中性兜底值：不依赖主题。 */
function neutralToastVars() {
  return {
    border: "rgba(127,127,127,.3)",
    surface: "#ffffff",
    text: "inherit",
    muted: "rgba(127,127,127,.85)",
    ok: "#2f9e44",
    bad: "#d9534f",
    // 两态描边。默认取正文边框色，调用方有更精确的值再传。
    okBorder: "rgba(47,158,68,.35)",
    badBorder: "rgba(217,83,79,.35)",
    radius: "8px",
    fontSize: "13px",
    // 面板内定位的内缩。力扣 / 工作区配置都是 12px。
    inset: "12px",
    // 视口底部定位的离底距离。
    bottom: "24px",
    // 视口定位的最大宽度（超出就换行，不撑满整窗）。
    maxWidth: "440px",
    zIndex: "10",
    // 深色主题下的提示条底色。给了才产出三路覆盖。
    darkSurface: "",
    // 类名映射。默认是 BEM 风格；插件沿用老类名时传进来。
    names: null,
  };
}

/** 深色主题下提示条底色的三路覆盖，与 feedback-style 的 cardDark 同构。 */
function darkSurfaceRule(v, selector) {
  return `/* 深色主题：提示条底色单独给一个值，否则深色宿主下是一块白板。
 * 三路与开发指南 §5.8 一致：宿主切 .dark / 类名挂在 <html> / 只有系统偏好。 */
.dark ${selector}, html.dark ${selector} { background: ${v.darkSurface}; }
@media (prefers-color-scheme: dark) {
  ${selector} { background: ${v.darkSurface}; }
}`;
}

/**
 * 生成 Toast CSS。
 *
 * @param {string} prefix 类名前缀
 * @param {object} [vars]
 * @param {string} [vars.border] 提示条边框色
 * @param {string} [vars.surface] 提示条底色（浅色），默认 #ffffff
 * @param {string} [vars.darkSurface] 提示条底色（深色）。给定后才产出深色覆盖。
 * @param {string} [vars.text] 正文色
 * @param {string} [vars.ok] 成功色
 * @param {string} [vars.bad] 失败色
 * @param {string} [vars.okBorder] 成功态描边色
 * @param {string} [vars.badBorder] 失败态描边色
 * @param {string} [vars.radius] 圆角，默认 8px
 * @param {string} [vars.fontSize] 字号，默认 13px
 * @param {string} [vars.inset] 面板内定位的内缩，默认 12px
 * @param {string} [vars.bottom] 视口定位的离底距离，默认 24px
 * @param {string} [vars.maxWidth] 视口定位的最大宽度，默认 440px
 * @param {string} [vars.zIndex] 层级，默认 10
 * @param {object} [vars.names] 类名映射（不带点），缺项走默认 `xx-toast*`
 * @returns {string}
 */
function toastCss(prefix, vars) {
  const v = Object.assign(neutralToastVars(), vars || {});
  // 类名映射。默认产出 BEM 风格（`.xx-toast` / `.xx-toast--fixed` /
  // `.xx-toast-line` / `.xx-toast-line--ok`）；插件若已有现成类名
  // （wc / lc 的两态是 `.wc-toast-ok` 而不是 `.wc-toast-line--ok`），
  // 传进来即可复用规则、不必改 DOM。
  const names = Object.assign(
    {
      base: prefix + "-toast",
      fixed: prefix + "-toast--fixed",
      panel: prefix + "-toast--panel",
      line: prefix + "-toast-line",
      ok: prefix + "-toast-line--ok",
      err: prefix + "-toast-line--err",
    },
    v.names || {},
  );
  const dot = (name) => "." + name;
  const keyframes = prefix + "-toast-in";

  return `
/* ---------- 操作反馈 ---------- */
${dot(names.base)} { display: flex; flex-direction: column; gap: 6px; pointer-events: none; }

/* 贴在父容器底部：面板内的操作（刷新、保存、复制）用它。 */
${dot(names.panel)} {
  position: absolute; left: ${v.inset}; right: ${v.inset}; bottom: ${v.inset};
  z-index: ${v.zIndex};
}

/* 固定在视口底部居中：页面级操作，滚到哪都看得见。 */
${dot(names.fixed)} {
  position: fixed; left: 50%; bottom: ${v.bottom}; transform: translateX(-50%);
  z-index: ${v.zIndex}; width: max-content;
  max-width: min(${v.maxWidth}, calc(100vw - 32px));
  box-sizing: border-box;
  animation: ${keyframes} .16s ease;
}
@keyframes ${keyframes} {
  from { opacity: 0; transform: translate(-50%, 6px); }
  to { opacity: 1; transform: translate(-50%, 0); }
}
@media (prefers-reduced-motion: reduce) {
  ${dot(names.fixed)} { animation: none; }
}

/* 提示条本体。底色必须不透明：半透明会叠在下面的列表文字上，读不清。 */
${dot(names.line)} {
  padding: 9px 12px; border-radius: ${v.radius};
  font-size: ${v.fontSize}; line-height: 1.45;
  border: 1px solid ${v.border};
  background: ${v.surface}; color: ${v.text};
}
${v.darkSurface ? darkSurfaceRule(v, dot(names.line)) : ""}

/* 两态用文字色 + 描边表达，不整块染色——和反馈区的成功回执同一套克制。
 * 描边色由调用方传 okBorder / badBorder，不用 color-mix：
 * 那需要给每个色值再套一层 alpha，而调用方手里本来就有 rgba。 */
${dot(names.ok)} { color: ${v.ok}; border-color: ${v.okBorder}; }
${dot(names.err)} { color: ${v.bad}; border-color: ${v.badBorder}; }
`.trim();
}

// ---- ccgui-plugin-shared/markdown.mjs ----
/**
 * 解读正文用的 Markdown 子集解析。纯函数，输出的是「节点描述」而不是
 * HTML —— 渲染端自己把它们变成元素，避免把模型的输出当 HTML 执行。
 *
 * 覆盖模型最常写的那几种：标题、段落、有序/无序列表（含缩进层级）、
 * GFM 表格、代码块、行内代码、粗体、斜体、删除线、链接、引用、分隔线。
 *
 * 流式输入的容错是硬要求：解读是一个字一个字推过来的，任何时刻都可能停在
 * `**粗`、`| a | b`（分隔行还没来）、``` 未闭合这种半截状态。所以：
 * - 未闭合的行内标记按原文输出，不吞字符；
 * - 未闭合的代码块一直吃到末尾；
 * - 没有分隔行的表格行当普通段落。
 */

/** 行内标记。顺序即优先级：`**` 必须先于 `*`，否则粗体会被切成两个斜体。
 * 这里存的是不带 g 的「模板」：带 g 的正则 lastIndex 是实例状态，而 parseInline
 * 会递归，内层一重置就会把外层循环卡在原地。每次调用自己造实例。 */
const INLINE_RE = /(\*\*[^*\n]+\*\*|__[^_\n]+__|`[^`\n]+`|~~[^~\n]+~~|\[[^\]\n]+\]\([^)\s]+\)|\*[^*\n]+\*)/;

/** 链接只放行 http(s)。其他协议（javascript:、file:）一律降级成文字。
 * 名字带 md 前缀：这个文件会被内联进 main.js 顶层作用域，和插件里的
 * safeHref（给仓库链接用）重名就会直接语法错误。 */
function safeMdHref(href) {
  return /^https?:\/\//i.test(href) ? href : "";
}

/**
 * 把一行切成行内节点。
 *
 * 强调类标记（strong/em/del）的内容会递归解析：模型很爱写
 * `**\`owner/repo\`**` 这种「粗体包代码」，不递归的话反引号会原样显示出来。
 * 强调标记本身不嵌套（`*a **b** c*` 会先命中内层的 `**b**`），这是有意的
 * 简化：解读正文里几乎不会出现，换来的是流式输入下不会卡死。递归只往
 * 「非强调」的行内标记里走，层数限死 2 层。
 *
 * 正则每次调用都要新造实例：带 g 的正则 lastIndex 是实例状态，递归共用一个
 * 就会被内层重置，外层 exec 原地打转。
 *
 * @param {string} text
 * @param {number} [depth]
 * @returns {Array<{t: string, v: string, href?: string, children?: Array<object>}>}
 */
function parseInline(text, depth = 0) {
  const src = String(text == null ? "" : text);
  const out = [];
  let last = 0;
  let m;
  // 递归解析强调内容时不能和外层共用同一个带 g 的正则实例。
  const re = new RegExp(INLINE_RE.source, "g");
  while ((m = re.exec(src))) {
    if (m.index > last) out.push({ t: "text", v: src.slice(last, m.index) });
    const tok = m[0];
    const wrap = (t) => {
      const inner = tok.slice(t === "em" ? 1 : 2, t === "em" ? -1 : -2);
      const node = { t: t, v: inner };
      if (depth < 2) node.children = parseInline(inner, depth + 1);
      return node;
    };
    if (tok.startsWith("**")) {
      out.push(wrap("strong"));
    } else if (tok.startsWith("__")) {
      out.push(wrap("strong"));
    } else if (tok.startsWith("`")) {
      out.push({ t: "code", v: tok.slice(1, -1) });
    } else if (tok.startsWith("~~")) {
      out.push(wrap("del"));
    } else if (tok.startsWith("[")) {
      const link = /^\[([^\]\n]+)\]\(([^)\s]+)\)$/.exec(tok);
      const href = link ? safeMdHref(link[2]) : "";
      if (link && href) out.push({ t: "link", v: link[1], href: href });
      else out.push({ t: "text", v: tok });
    } else {
      out.push(wrap("em"));
    }
    last = m.index + tok.length;
  }
  if (last < src.length) out.push({ t: "text", v: src.slice(last) });
  return out;
}

/* ---- 表格与列表的识别 ---- */

const FENCE_RE = /^\s*(```|~~~)\s*([^\s`]*)\s*$/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*)$/;
const HR_RE = /^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/;
const QUOTE_RE = /^\s{0,3}>\s?(.*)$/;
const UL_RE = /^(\s*)[-*+]\s+(.*)$/;
const OL_RE = /^(\s*)\d+[.)]\s+(.*)$/;
const TABLE_DIV_RE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

function hasPipe(line) {
  return String(line || "").indexOf("|") >= 0;
}

/** 表头行 + `|---|` 分隔行；只有表头行时不算表格。 */
function isTableStart(lines, i) {
  return i + 1 < lines.length && hasPipe(lines[i]) && hasPipe(lines[i + 1]) && TABLE_DIV_RE.test(lines[i + 1]);
}

function splitRow(raw) {
  let s = String(raw || "").trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  // 手写扫描而不是 split(/(?<!\\)\|/)：lookbehind 在老版本 Chromium 上不支持，
  // 宿主的内置内核版本不在我们控制范围内。`\|` 是单元格内的转义竖线。
  const cells = [];
  let buf = "";
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === "\\" && s[i + 1] === "|") {
      buf += "|";
      i += 1;
      continue;
    }
    if (ch === "|") {
      cells.push(buf.trim());
      buf = "";
      continue;
    }
    buf += ch;
  }
  cells.push(buf.trim());
  return cells;
}

function cellAlign(spec) {
  const s = String(spec || "").trim();
  const left = s.startsWith(":");
  const right = s.endsWith(":");
  if (left && right) return "center";
  if (right) return "right";
  if (left) return "left";
  return "";
}

/** 缩进换算成层级：两个空格或一个 Tab 算一级，最多 4 级（再深也没人看）。 */
function depthOf(indent) {
  const expanded = String(indent || "").replace(/\t/g, "  ").length;
  return Math.min(4, Math.floor(expanded / 2));
}

/** 块级元素是否从这里开始；段落收集到这些行就停。 */
function startsBlock(lines, i) {
  const line = lines[i];
  return (
    FENCE_RE.test(line) ||
    HEADING_RE.test(line) ||
    HR_RE.test(line) ||
    QUOTE_RE.test(line) ||
    UL_RE.test(line) ||
    OL_RE.test(line) ||
    isTableStart(lines, i)
  );
}

/**
 * @param {string} text 模型输出的 Markdown
 * @returns {Array<object>} 块节点数组，结构见文件头注释
 */
function parseMarkdown(text) {
  const lines = String(text == null ? "" : text).replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let i = 0;
  let list = null;

  const flushList = () => {
    if (!list) return;
    out.push(list);
    list = null;
  };

  while (i < lines.length) {
    const line = lines[i];

    const fence = FENCE_RE.exec(line);
    if (fence) {
      flushList();
      const marker = fence[1];
      const lang = fence[2] || "";
      const buf = [];
      i += 1;
      // 闭合行只要以同样的围栏开头即可（```js 和 ``` 都算）
      while (i < lines.length && lines[i].trim().indexOf(marker) !== 0) {
        buf.push(lines[i]);
        i += 1;
      }
      // 未闭合时（流式中途）i 会停在末尾，代码原样输出，不丢内容
      if (i < lines.length) i += 1;
      out.push({ type: "code", lang: lang, text: buf.join("\n") });
      continue;
    }

    if (isTableStart(lines, i)) {
      flushList();
      const head = splitRow(line).map(parseInline);
      const align = splitRow(lines[i + 1]).map(cellAlign);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && hasPipe(lines[i]) && !startsBlock(lines, i)) {
        const cells = splitRow(lines[i]);
        // 列数按表头补齐/截断：模型偶尔少写一格，不能让整行错位
        const row = [];
        for (let c = 0; c < head.length; c += 1) row.push(parseInline(cells[c] == null ? "" : cells[c]));
        rows.push(row);
        i += 1;
      }
      out.push({ type: "table", align: align, head: head, rows: rows });
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      flushList();
      out.push({ type: "heading", level: Math.min(6, heading[1].length), inlines: parseInline(heading[2]) });
      i += 1;
      continue;
    }

    if (HR_RE.test(line)) {
      flushList();
      out.push({ type: "hr" });
      i += 1;
      continue;
    }

    if (QUOTE_RE.test(line)) {
      flushList();
      const buf = [];
      while (i < lines.length) {
        const q = QUOTE_RE.exec(lines[i]);
        if (!q) break;
        buf.push(q[1]);
        i += 1;
      }
      out.push({ type: "quote", inlines: parseInline(buf.join(" ")) });
      continue;
    }

    const ul = UL_RE.exec(line);
    const ol = OL_RE.exec(line);
    if (ul || ol) {
      const type = ul ? "ul" : "ol";
      // 有序/无序切换或缩进回退都要重开一个列表：混在一个 <ul> 里会全变成圆点
      if (!list || list.type !== type || list.depth !== depthOf((ul || ol)[1])) {
        flushList();
        list = { type: type, depth: depthOf((ul || ol)[1]), items: [] };
      }
      list.items.push({ inlines: parseInline((ul || ol)[2]), depth: depthOf((ul || ol)[1]) });
      i += 1;
      continue;
    }

    if (!line.trim()) {
      flushList();
      i += 1;
      continue;
    }

    flushList();
    const buf = [line];
    i += 1;
    while (i < lines.length && lines[i].trim() && !startsBlock(lines, i)) {
      buf.push(lines[i]);
      i += 1;
    }
    out.push({ type: "paragraph", inlines: parseInline(buf.join(" ")) });
  }

  flushList();
  return out;
}

// ---- ccgui-plugin-shared/markdown-view.mjs ----
/**
 * 把 markdown.mjs 的块节点渲染成元素。
 *
 * 解析与渲染分开的理由：worklog 与 github-trending 共用解析器，但渲染出来
 * 的类名与可交互节点不同——worklog 要把会话短 ID 变成可点的按钮，trending
 * 不需要。所以解析层是纯函数，渲染层接一个 `extraInline` 钩子。
 *
 * 全程不拼 HTML 字符串：模型输出属于不可信内容，只当文本处理。
 */


/**
 * 解析结果缓存。流式输出时每个 delta 都会重渲染整棵报告树，而解析要扫全文；
 * 内容没变（别处 set 触发的重渲染）就不该再解析一遍。
 */
const mdCache = new Map();
const MD_CACHE_LIMIT = 4;

/**
 * @param {string} text
 * @returns {Array<object>} 块节点；相同输入返回同一个数组引用
 */
function markdownBlocks(text) {
  const src = String(text || "");
  const hit = mdCache.get(src);
  if (hit) {
    // 命中后挪到队尾：Map 保持插入序，删第一个就是删最久没用的。
    mdCache.delete(src);
    mdCache.set(src, hit);
    return hit;
  }
  const blocks = parseMarkdown(src);
  mdCache.set(src, blocks);
  while (mdCache.size > MD_CACHE_LIMIT) mdCache.delete(mdCache.keys().next().value);
  return blocks;
}

/**
 * 行内节点 → 元素。
 *
 * @param {Function} h createElement
 * @param {Array<object>} inlines parseMarkdown 产出的行内节点
 * @param {string} keyBase
 * @param {string} codeClass 行内代码的类名（各插件前缀不同）
 * @param {(text: string, keyBase: string, h: Function) => Array|null} [textHook]
 *   纯文本节点的改写机会。返回数组就用它（可以拆成多个节点），返回 null
 *   就按普通文字输出。worklog 用它把会话短 ID 变成可点按钮。
 */
function inlineNodes(h, inlines, keyBase, codeClass, textHook) {
  return (inlines || []).map((n, i) => {
    const key = keyBase + "i" + i;
    if (n.children) {
      return h(n.t === "strong" ? "strong" : n.t === "em" ? "em" : "del", { key },
        inlineNodes(h, n.children, key + "_", codeClass, textHook));
    }
    if (n.t === "text" && typeof textHook === "function") {
      const got = textHook(n.v, key, h);
      if (got) return got;
    }
    if (n.t === "strong") return h("strong", { key }, n.v);
    if (n.t === "em") return h("em", { key }, n.v);
    if (n.t === "del") return h("del", { key }, n.v);
    if (n.t === "code") return h("code", { key, className: codeClass || "" }, n.v);
    if (n.t === "link") {
      return h("a", { key, href: n.href, target: "_blank", rel: "noreferrer noopener" }, n.v);
    }
    return n.v;
  });
}

/**
 * 渲染整份 Markdown。
 *
 * @param {Function} h createElement
 * @param {string} text
 * @param {object} [opts]
 * @param {string} [opts.prefix] 类名前缀，如 "wl"；产出 `${prefix}-md-*`
 * @param {(text: string, keyBase: string, h: Function) => Array|null} [opts.extraInline]
 *   纯文本节点的改写钩子。返回数组就用它（可以拆成多个节点），返回 null
 *   就走默认输出。worklog 用它把会话短 ID 变成可点按钮。
 * @returns {Array|null} 元素数组
 */
function renderMarkdown(h, text, opts) {
  const o = opts || {};
  const prefix = o.prefix || "md";
  const codeClass = prefix + "-md-code";
  const blocks = markdownBlocks(text);
  const inline = (inlines, keyBase) =>
    inlineNodes(h, inlines, keyBase, codeClass, o.extraInline);

  return blocks.map((b, i) => {
    const key = prefix + "md" + i;
    if (b.type === "heading") {
      return h("h" + b.level, { key, className: prefix + "-md-h" + b.level }, inline(b.inlines, key));
    }
    if (b.type === "paragraph") {
      return h("p", { key, className: prefix + "-md-p" }, inline(b.inlines, key));
    }
    if (b.type === "hr") return h("hr", { key, className: prefix + "-md-hr" });
    if (b.type === "quote") {
      return h("blockquote", { key, className: prefix + "-md-quote" }, inline(b.inlines, key));
    }
    if (b.type === "code") {
      return h(
        "pre",
        { key, className: prefix + "-md-pre" },
        h("code", { className: b.lang ? "language-" + b.lang : "" }, b.text),
      );
    }
    if (b.type === "ul" || b.type === "ol") {
      return h(
        b.type,
        {
          key,
          className: prefix + "-md-list",
          // 解析器在缩进变化时重开一个列表（混在一个 <ul> 里会全变圆点），
          // 所以层级信息落在块本身的 depth 上，渲染时按它缩进。
          style: b.depth ? { marginLeft: b.depth * 14 } : undefined,
        },
        b.items.map((item, j) =>
          h(
            "li",
            { key: key + "li" + j },
            inline(item.inlines, key + "li" + j),
          ),
        ),
      );
    }
    if (b.type === "table") {
      const cellStyle = (ci) => (b.align[ci] ? { textAlign: b.align[ci] } : undefined);
      return h(
        "div",
        { key, className: prefix + "-md-table-wrap" },
        h(
          "table",
          { className: prefix + "-md-table" },
          h(
            "thead",
            null,
            h(
              "tr",
              null,
              b.head.map((cell, ci) =>
                h("th", { key: key + "th" + ci, style: cellStyle(ci) }, inline(cell, key + "th" + ci)),
              ),
            ),
          ),
          h(
            "tbody",
            null,
            b.rows.map((row, ri) =>
              h(
                "tr",
                { key: key + "tr" + ri },
                row.map((cell, ci) =>
                  h(
                    "td",
                    { key: key + "td" + ci, style: cellStyle(ci) },
                    inline(cell, key + "td" + ri + "_" + ci),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
    }
    return null;
  });
}

// ---- ccgui-plugin-shared/dropdown.mjs ----
/**
 * 自绘下拉菜单（不用原生 <select>）。
 *
 * 为什么必须自绘：Windows 下 <select> 会渲染成系统控件，和宿主完全不是一套外观。
 *
 * 为什么放进共用包：trending / worklog / leetcode 各写了一份，129 / 156 / 129 行，
 * 行为一致但细节已经漂开——trending 有 ✓ 勾选和 hover 同步焦点，worklog 用的是
 * 两套 keydown handler（菜单里方向键会失效），leetcode 用文本 "▾" 而不是 CSS 箭头。
 * 每写一个新插件就重抄一遍，所以「下拉还有问题」反复出现。
 *
 * 库只产出**结构和类名**，不产出 CSS：类名固定为 `${prefix}-dd-*`，
 * 配色由各插件自己的 token 决定（自建 token 与直接用宿主 token 两条路线并存，不强行统一）。
 * 类名清单见 DROPDOWN_CLASS_SUFFIXES，validate-core 据此检查插件有没有把 CSS 写全。
 */

/** 下拉会产出的全部类名后缀。改这里必须同步改三个插件的 CSS。 */
const DROPDOWN_CLASS_SUFFIXES = Object.freeze([
  "trigger",
  "value",
  "caret",
  "scrim",
  "menu",
  "group",
  "item",
  "label",
  "check",
  "empty",
]);

/**
 * 浮层开合与方向。
 *
 * 向上弹的判断放在打开前做一次：菜单开着时再测，会把菜单自身的高度算进去。
 */
function useDdPopover(R) {
  const openState = R.useState(false);
  const upState = R.useState(false);
  const triggerRef = R.useRef(null);

  /** 打开前估一下菜单高度：下方不够且上方更宽裕时向上弹，免得被视口裁掉。 */
  const openPopover = (estHeight) => {
    const el = triggerRef.current;
    let shouldUp = false;
    if (el && typeof el.getBoundingClientRect === "function" && typeof window !== "undefined") {
      const rect = el.getBoundingClientRect();
      const below = (window.innerHeight || 800) - rect.bottom;
      shouldUp = below < estHeight + 12 && rect.top > below;
    }
    upState[1](shouldUp);
    openState[1](true);
  };

  return {
    open: openState[0],
    setOpen: openState[1],
    up: upState[0],
    triggerRef,
    openPopover,
  };
}

/**
 * 造一个 Dropdown 组件。
 *
 * `getR` 是**取 React 的函数**而不是 React 本身：插件的 `appCtx` 要等 activate
 * 才赋值，顶层写 `createDropdown(appCtx.react, ...)` 拿到的是 null。
 *
 * 选项形状：`{ value, label, disabled?, title?, group? }`
 *   - `disabled` 可以是布尔值，也可以是 `isDisabled(item)` 回调——语义一样，
 *     回调那种是给「禁用条件依赖选中值或外部状态」的调用方用的。
 *   - `title` 会落到选项的 title 属性上，用于「仅名称 / 仅手动」这类
 *     不看说明就看不懂的取值。
 *   - `group` 相同的连续选项前面会插一条分组标题。
 *
 * @param {() => object} getR  返回 { useState, useRef, useEffect, createElement }
 * @param {{ prefix: string }} opts  prefix 决定类名，如 "gt" → gt-dd-trigger
 */
function createDropdown(getR, opts) {
  const prefix = (opts && opts.prefix) || "dd";
  const base = prefix + "-dd";
  const cls = (name) => base + "-" + name;

  return function Dropdown(props) {
    const R = getR();
    const h = R.createElement;
    const { open, setOpen, up, triggerRef, openPopover } = useDdPopover(R);
    const focusState = R.useState(-1);
    const focusIdx = focusState[0];
    const setFocusIdx = focusState[1];
    const itemRefs = R.useRef([]);

    const items = Array.isArray(props.items) ? props.items : [];
    const value = props.value == null ? "" : String(props.value);
    const selectedIdx = items.findIndex((it) => String(it.value) === value);
    const selected = selectedIdx >= 0 ? items[selectedIdx] : null;
    const placeholder = props.placeholder || "请选择";

    /**
     * 统一的禁用判断。
     *
     * 组件里每个用到「这一项能不能选」的地方都走它，不要有的地方读
     * `item.disabled`、有的地方调回调——两套判断迟早分叉，表现是
     * 「灰着但能点」或「能点但方向键跳过去了」。
     */
    const disabledOf = (item) => {
      if (!item) return true;
      if (typeof props.isDisabled === "function") return Boolean(props.isDisabled(item));
      return Boolean(item.disabled);
    };

    R.useEffect(() => {
      if (!open) return;
      const el = itemRefs.current[focusIdx];
      if (el && typeof el.focus === "function") el.focus();
    }, [open, focusIdx]);

    const openMenu = () => {
      if (props.disabled || items.length === 0) return;
      let i = selectedIdx;
      if (i < 0) i = items.findIndex((it) => !disabledOf(it));
      setFocusIdx(i < 0 ? 0 : i);
      openPopover(Math.min(260, items.length * 32 + 8));
    };

    const choose = (item) => {
      if (!item || disabledOf(item)) return;
      setOpen(false);
      if (String(item.value) !== value) props.onChange(item.value);
    };

    const move = (step) => {
      if (!items.length) return;
      let i = focusIdx;
      for (let n = 0; n < items.length; n += 1) {
        i = (i + step + items.length) % items.length;
        if (!disabledOf(items[i])) break;
      }
      setFocusIdx(i);
    };

    /**
     * 键盘处理挂在**容器**上，不是 trigger 上。
     *
     * 菜单一打开，useEffect 会把焦点移到 option 上（option 带 tabIndex=-1），
     * 此后按键事件从 option 冒泡到容器。只挂在 trigger 上的话，打开之后方向键、
     * Enter 确认、Esc 关闭全部失灵——只剩鼠标能用。
     *
     * 容器与 trigger 不能各挂一个：同一事件会冒泡两遍，Enter 会触发两次 onChange。
     * 所以只有一个 handler，靠 ev.target 的 className 认来源。
     */
    const onKeyDown = (ev) => {
      if (props.disabled) return;
      // 按 className 认来源，不用 triggerRef.current：ref 在假宿主/替身里
      // 未必被赋值，一旦为 null 判断就会恒假，空格键静默失效。
      const t = ev && ev.target;
      const onTrigger = Boolean(
        t && typeof t.className === "string" && t.className.split(/\s+/).includes(cls("trigger")),
      );
      if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
        ev.preventDefault();
        if (!open) openMenu();
        else move(ev.key === "ArrowDown" ? 1 : -1);
      } else if (ev.key === "Enter") {
        ev.preventDefault();
        if (open) choose(items[focusIdx]);
        else openMenu();
      } else if (ev.key === " ") {
        // 空格只在 trigger 上当「打开」：菜单项里按空格同理会冒泡到这里，
        // 但那是可滚动列表，别为了这个吃掉滚动键。
        if (onTrigger) {
          ev.preventDefault();
          if (open) choose(items[focusIdx]);
          else openMenu();
        }
      } else if (ev.key === "Escape" && open) {
        ev.preventDefault();
        setOpen(false);
        // 焦点回到触发器：菜单关上后焦点若还留在已卸载的 option 上，
        // 浏览器会把焦点丢回 body，接着按 Tab 就得从头走一遍整页。
        const el = triggerRef.current;
        if (el && typeof el.focus === "function") el.focus();
      } else if (ev.key === "Tab" && open) {
        // 焦点会离开这个组件；scrim 是 fixed 全屏，不关掉会留下一层看不见的
        // 遮罩继续吞点击。
        setOpen(false);
      }
    };

    const noItems = items.length === 0;

    return h(
      "div",
      {
        // className 透传：调用方常靠它做布局（`.lc-settings .lc-dd { width:100% }`）。
        className:
          base +
          (props.className ? " " + props.className : "") +
          (open ? " is-open" : "") +
          (up ? " is-up" : ""),
        onKeyDown,
      },
      h(
        "button",
        {
          type: "button",
          className: cls("trigger"),
          ref: triggerRef,
          // 没有选项时也禁用：点开一个空菜单只会让人以为坏了。
          disabled: props.disabled || noItems,
          "aria-haspopup": "listbox",
          "aria-expanded": open,
          onClick: () => (open ? setOpen(false) : openMenu()),
        },
        h(
          "span",
          { className: cls("value") + (selected ? "" : " is-empty") },
          selected ? selected.label : noItems ? props.emptyText || "没有可选项" : placeholder,
        ),
        h("span", { className: cls("caret"), "aria-hidden": "true" }),
      ),
      open ? h("div", { className: cls("scrim"), onClick: () => setOpen(false) }) : null,
      open
        ? h(
            "div",
            { className: cls("menu"), role: "listbox" },
            items.length
              ? items.reduce((rows, item, i) => {
                  // 分组标题：只在组名变化时插一条，且不参与键盘焦点。
                  // 不用「值相同的项必然相邻」这种假设——按出现顺序判断，
                  // 调用方把同组项隔开就插两条标题，那是调用方的问题，不猜。
                  const prevGroup = i > 0 ? items[i - 1].group : undefined;
                  if (item.group && item.group !== prevGroup) {
                    rows.push(
                      h("div", { key: "g:" + item.group + ":" + i, className: cls("group") }, item.group),
                    );
                  }
                  const dis = disabledOf(item);
                  rows.push(
                    h(
                      "div",
                      {
                        // value 可能重复（不同分组的同名项），带上下标才唯一。
                        key: String(item.value) + ":" + i,
                        ref: (el) => {
                          itemRefs.current[i] = el;
                        },
                        className:
                          cls("item") +
                          (i === focusIdx ? " is-active" : "") +
                          (dis ? " is-disabled" : ""),
                        role: "option",
                        "aria-selected": String(item.value) === value,
                        "aria-disabled": dis ? true : undefined,
                        // 「仅名称 / 仅手动」这类取值，不看说明判断不了，
                        // 悬停必须给出完整含义。
                        title: item.title || undefined,
                        tabIndex: -1,
                        onClick: () => choose(item),
                        onMouseEnter: () => {
                          if (!dis) setFocusIdx(i);
                        },
                      },
                      h("span", { className: cls("label") }, item.label),
                      h("span", { className: cls("check"), "aria-hidden": "true" }, "✓"),
                    ),
                  );
                  return rows;
                }, [])
              : h("div", { className: cls("empty") }, props.emptyText || "没有可选项"),
          )
        : null,
    );
  };
}

// ---- ccgui-plugin-shared/segmented.mjs ----
/**
 * 分段控件（segmented control）：一排互斥按钮，选一个值。
 *
 * 为什么不和 Dropdown 合并成一个组件：**语义不同**。分段控件是「能从列表里
 * 一眼看出有几个选项」的场合用的，所以平铺；下拉是「选项多到摆不开」才用。
 * 每日热点的注释写得很清楚——视图切换是最高频操作，收进下拉等于每次都多一次
 * 点击，而且入口一藏起来用户根本不知道还有别的视图。
 *
 * 抽之前四个插件各写一份，行为和可访问性已经漂开：
 *
 * | 插件 | 类名 | role / aria | 禁用 | 焦点环 |
 * |---|---|---|---|---|
 * | 每日热点 | `gt-seg-item` + `is-on` | `role=group` + `aria-label` + `aria-pressed` | — | 有 |
 * | 力扣 | `lc-seg-item` + `is-active` | **完全没有** | — | **没有** |
 * | 工作志 | 裸 `<button>` + `on` | **完全没有** | 有 | **没有** |
 * | 工作区配置 | `wc-btn` + `wc-on` | `aria-pressed`（只有一处有 `aria-label`） | 有 | **没有** |
 *
 * 也就是说三个插件的分段控件在屏幕阅读器里是一排没有组名、没有选中态的按钮。
 * 这是缺陷，不是风格差异。
 *
 * ## 与 Dropdown 一样：只产出结构与类名，不产出 CSS
 *
 * 视觉形态有两种且都是有意的——
 *
 *   - **分离式**（gt / lc / wl）：容器 `padding: 2px; gap: 2px`，每项自带圆角
 *   - **连体式**（wc）：容器 `overflow: hidden`，相邻项之间一条 1px 分隔线
 *
 * 连体式是 iOS 分段控件的经典形态，工作区配置用它是为了在最窄的面板里省下
 * 每个按钮的左右内边距；强行统一会改变用户看得见的界面。所以类名统一、样式归插件，
 * 类名清单见 SEGMENTED_CLASS_SUFFIXES，validate-core 据此检查插件有没有写全 CSS。
 *
 * ## 键盘：只用原生 Tab，不做方向键
 *
 * 这里用的是 toggle button 模式（`role="group"` + `aria-pressed`），不是
 * listbox / tablist，规范允许 Tab 逐个聚焦，方向键不是必须。原生 `<button>`
 * 自带 Tab 聚焦与 Enter / Space 激活，一行都不用写。加方向键需要 roving tabindex
 * 与 ref 管理，收益配不上复杂度——四个插件现状也都没有。
 */

/** 分段控件会产出的全部类名后缀。 */
const SEGMENTED_CLASS_SUFFIXES = Object.freeze(["seg", "seg-item"]);

/**
 * 造一个 Segmented 组件。
 *
 * `getR` 是**取 React 的函数**而不是 React 本身——插件的 `appCtx` 要等 activate
 * 才赋值，顶层写 `createSegmented(appCtx.react, ...)` 拿到的是 null。
 *
 * 选项形状：`{ value, label, disabled?, title? }`
 *   - `value` 与 Dropdown 一致，方便两处共用同一份数据。
 *   - `disabled` 可以是布尔值，也可以用 `isDisabled(option)` 回调——语义一样，
 *     回调那种是给「禁用条件依赖选中值或外部状态」的调用方用的（技能四态里
 *     「跟随」会因团队层已禁用而变灰）。
 *   - `title` 落到按钮的 title 属性。分段按钮只有两三个字，光看字判断不了
 *     后果，悬停要给完整说明。
 *
 * 默认**点当前项不重发 onChange**：分段控件是单选语义（radio），重选没有意义；
 * 而调用方那边通常是一次写盘或网络请求，重发等于白跑一趟。
 * 少数「再点一次回到默认」的交互（工作区配置的记忆页：点「仅正文」两下回分栏）
 * 传 `allowReselect: true` 打开。
 *
 * @param {() => object} getR  返回 { createElement }
 * @param {{ prefix: string }} opts  prefix 决定类名，如 "gt" → gt-seg / gt-seg-item
 */
function createSegmented(getR, opts) {
  const prefix = (opts && opts.prefix) || "seg";
  const base = prefix + "-seg";

  return function Segmented(props) {
    const R = getR();
    const h = R.createElement;

    const options = Array.isArray(props.options) ? props.options : [];
    const value = props.value == null ? "" : String(props.value);

    /**
     * 统一的禁用判断。每个用到「这一项能不能点」的地方都走它，
     * 不要有的地方读 `option.disabled`、有的地方调回调——两套判断迟早分叉。
     */
    const disabledOf = (option) => {
      if (!option) return true;
      if (typeof props.isDisabled === "function") return Boolean(props.isDisabled(option));
      return Boolean(option.disabled);
    };

    return h(
      "div",
      {
        // className 透传：调用方常靠它做布局（`.wl-range .wl-seg` 的宽度约束）。
        className: base + (props.className ? " " + props.className : ""),
        // 组名必须有：没有 aria-label 的 role=group 在屏幕阅读器里会被跳过，
        // 用户听到的只是几颗孤立的按钮。
        role: "group",
        "aria-label": props.ariaLabel || undefined,
      },
      options.map((option) => {
        const on = String(option.value) === value;
        const disabled = Boolean(props.disabled) || disabledOf(option);
        return h(
          "button",
          {
            key: String(option.value),
            type: "button",
            className: base + "-item" + (on ? " is-on" : ""),
            disabled,
            title: option.title || undefined,
            // 选中态的两条通道：`is-on` 给 CSS，`aria-pressed` 给读屏。
            // 只写视觉的话，读屏用户完全听不出当前停在哪个视图上。
            "aria-pressed": on ? "true" : "false",
            onClick: () => {
              if (disabled) return;
              // 点当前项默认不重发 onChange：调用方那边通常是一次网络请求或写盘。
              // `allowReselect` 给「再点一次回到默认」的交互留口子。
              if (!props.allowReselect && String(option.value) === value) return;
              props.onChange(option.value);
            },
          },
          option.label,
        );
      }),
    );
  };
}


const MINI_WS_SOURCE = "/* 极简 WebSocket 客户端：只支持 CDP 需要的那部分\n * - 握手（HTTP Upgrade + Sec-WebSocket-Key）\n * - 文本帧收发（server→client 不掩码，client→server 必须掩码）\n * - 分片重组、ping→pong\n * 零依赖，Node 18+ 可用。\n */\nimport net from \"node:net\";\nimport crypto from \"node:crypto\";\n\n/** 编码一帧客户端 WebSocket 帧（必须掩码）。导出供单测。 */\nexport function encodeClientFrame(op, payload) {\n  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);\n  const mask = crypto.randomBytes(4);\n  const len = data.length;\n  let head;\n  if (len < 126) head = Buffer.from([0x80 | op, 0x80 | len]);\n  else if (len < 65536) {\n    head = Buffer.alloc(4);\n    head[0] = 0x80 | op;\n    head[1] = 0x80 | 126;\n    head.writeUInt16BE(len, 2);\n  } else {\n    head = Buffer.alloc(10);\n    head[0] = 0x80 | op;\n    head[1] = 0x80 | 127;\n    head.writeBigUInt64BE(BigInt(len), 2);\n  }\n  const body = Buffer.from(data.map((v, i) => v ^ mask[i % 4]));\n  return Buffer.concat([head, mask, body]);\n}\n\n/**\n * 解析服务端→客户端帧流（不掩码为主）。\n * @returns {{ frames: Array<{op:number, fin:boolean, text?:string, payload:Buffer}>, rest: Buffer }}\n */\nexport function decodeServerFrames(buf) {\n  const frames = [];\n  let cur = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);\n  while (cur.length >= 2) {\n    const b0 = cur[0];\n    const b1 = cur[1];\n    const op = b0 & 0x0f;\n    const fin = (b0 & 0x80) !== 0;\n    const masked = (b1 & 0x80) !== 0;\n    let len = b1 & 0x7f;\n    let off = 2;\n    if (len === 126) {\n      if (cur.length < 4) break;\n      len = cur.readUInt16BE(2);\n      off = 4;\n    } else if (len === 127) {\n      if (cur.length < 10) break;\n      len = Number(cur.readBigUInt64BE(2));\n      off = 10;\n    }\n    const maskLen = masked ? 4 : 0;\n    if (cur.length < off + maskLen + len) break;\n    let payload = cur.subarray(off + maskLen, off + maskLen + len);\n    if (masked) {\n      const m = cur.subarray(off, off + 4);\n      payload = Buffer.from(payload.map((v, i) => v ^ m[i % 4]));\n    }\n    cur = cur.subarray(off + maskLen + len);\n    const frame = { op, fin, payload };\n    if (op === 0x1 || op === 0x0) frame.text = payload.toString(\"utf8\");\n    frames.push(frame);\n  }\n  return { frames, rest: cur };\n}\n\nexport class MiniWS {\n  constructor(url) {\n    this.url = url;\n    this.buf = Buffer.alloc(0);\n    this.handlers = [];\n    this.frag = [];\n  }\n  connect() {\n    const u = new URL(this.url);\n    const key = crypto.randomBytes(16).toString(\"base64\");\n    return new Promise((resolve, reject) => {\n      const sock = net.connect(Number(u.port), u.hostname, () => {\n        sock.write(\n          `GET ${u.pathname}${u.search} HTTP/1.1\\r\\n` +\n            `Host: ${u.host}\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\n` +\n            `Sec-WebSocket-Key: ${key}\\r\\nSec-WebSocket-Version: 13\\r\\n\\r\\n`,\n        );\n      });\n      this.sock = sock;\n      sock.on(\"error\", reject);\n      let upgraded = false;\n      sock.on(\"data\", (chunk) => {\n        if (!upgraded) {\n          this.buf = Buffer.concat([this.buf, chunk]);\n          const i = this.buf.indexOf(\"\\r\\n\\r\\n\");\n          if (i === -1) return;\n          const head = this.buf.subarray(0, i).toString();\n          // Chrome 回的是 \"HTTP/1.1 101 WebSocket Protocol Handshake\"，\n          // 不是教材里的 \"101 Switching Protocols\"。\n          if (!/^HTTP\\/1\\.[01] 101/.test(head)) {\n            return reject(new Error(\"upgrade failed: \" + head.split(\"\\r\\n\")[0]));\n          }\n          upgraded = true;\n          this.buf = this.buf.subarray(i + 4);\n          resolve();\n          if (this.buf.length) this._drain();\n          return;\n        }\n        this.buf = Buffer.concat([this.buf, chunk]);\n        this._drain();\n      });\n    });\n  }\n  _drain() {\n    while (this.buf.length >= 2) {\n      const b0 = this.buf[0];\n      const b1 = this.buf[1];\n      const op = b0 & 0x0f;\n      const fin = (b0 & 0x80) !== 0;\n      const masked = (b1 & 0x80) !== 0;\n      let len = b1 & 0x7f;\n      let off = 2;\n      if (len === 126) {\n        if (this.buf.length < 4) return;\n        len = this.buf.readUInt16BE(2);\n        off = 4;\n      } else if (len === 127) {\n        if (this.buf.length < 10) return;\n        len = Number(this.buf.readBigUInt64BE(2));\n        off = 10;\n      }\n      const maskLen = masked ? 4 : 0;\n      if (this.buf.length < off + maskLen + len) return;\n      let payload = this.buf.subarray(off + maskLen, off + maskLen + len);\n      if (masked) {\n        const m = this.buf.subarray(off, off + 4);\n        payload = Buffer.from(payload.map((v, i) => v ^ m[i % 4]));\n      }\n      this.buf = this.buf.subarray(off + maskLen + len);\n      if (op === 0x1 || op === 0x0) {\n        // 分片消息：首帧 op=0x1，续帧 op=0x0，最后一帧 FIN=1 才拼接并派发。\n        // 不按 FIN 收尾会把一条大消息拆成几条半截 JSON 派发出去。\n        this.frag.push(payload.toString(\"utf8\"));\n        if (!fin) continue;\n        const text = this.frag.join(\"\");\n        this.frag = [];\n        for (const h of this.handlers) h(text);\n      } else if (op === 0x8) {\n        this.close();\n        return;\n      } else if (op === 0x9) {\n        this._frame(0xa, payload);\n      }\n    }\n  }\n  _frame(op, payload) {\n    this.sock.write(encodeClientFrame(op, payload));\n  }\n  send(text) {\n    this._frame(0x1, Buffer.from(text, \"utf8\"));\n  }\n  onMessage(fn) {\n    this.handlers.push(fn);\n  }\n  closed() {\n    return Boolean(this.sock && (this.sock.destroyed || !this.sock.writable));\n  }\n  close() {\n    try {\n      this.sock.destroy();\n    } catch {\n      /* ignore */\n    }\n  }\n}\n";
const LOGIN_SOURCE = "#!/usr/bin/env node\n/**\n * 力扣登录脚本：起系统 Chrome（独立 profile + CDP），等用户登录后取 cookie。\n * 由插件落盘后经 exec:node 启动；零 npm 依赖（只用 ./mini-ws.mjs）。\n *\n * 用法：\n *   node login.mjs --profile <dir> --status <file> [--port 9411] [--chrome <path>] [--timeout 300000]\n *   node login.mjs --list-browsers                    列出本机检测到的浏览器\n *   node login.mjs --scan-dir <dir> [<dir>...]        在给定目录里找浏览器可执行文件\n *   node login.mjs --clean --profile <dir>            删掉登录用的浏览器 profile（退出登录）\n *\n * 状态文件 JSON：\n *   { phase: \"starting\"|\"waiting\"|\"done\"|\"error\"|\"cancelled\", ... }\n */\nimport { spawn, execFileSync } from \"node:child_process\";\nimport fs from \"node:fs\";\nimport os from \"node:os\";\nimport path from \"node:path\";\nimport { MiniWS } from \"./mini-ws.mjs\";\n\nfunction parseArgs(argv) {\n  const out = {\n    profile: \"\",\n    status: \"\",\n    port: 9411,\n    chrome: \"\",\n    timeout: 300000,\n    prefer: [],\n    listBrowsers: false,\n    scanDirs: [],\n    clean: false,\n  };\n  for (let i = 2; i < argv.length; i += 1) {\n    const a = argv[i];\n    const next = argv[i + 1];\n    if (a === \"--profile\" && next) {\n      out.profile = next;\n      i += 1;\n    } else if (a === \"--status\" && next) {\n      out.status = next;\n      i += 1;\n    } else if (a === \"--port\" && next) {\n      out.port = Number(next) || 9411;\n      i += 1;\n    } else if (a === \"--chrome\" && next) {\n      out.chrome = next;\n      i += 1;\n    } else if (a === \"--timeout\" && next) {\n      out.timeout = Number(next) || 300000;\n      i += 1;\n    } else if (a === \"--prefer\" && next) {\n      // 浏览器优先级列表，分号分隔的绝对路径\n      out.prefer = next.split(\";\").map((s) => s.trim()).filter(Boolean);\n      i += 1;\n    } else if (a === \"--list-browsers\") {\n      out.listBrowsers = true;\n    } else if (a === \"--clean\") {\n      out.clean = true;\n    } else if (a === \"--scan-dir\") {\n      // 后面可以跟多个目录，直到下一个 -- 开头为止\n      let j = i + 1;\n      while (j < argv.length && !String(argv[j]).startsWith(\"--\")) {\n        out.scanDirs.push(argv[j]);\n        j += 1;\n      }\n      i = j - 1;\n    }\n  }\n  return out;\n}\n\nfunction writeStatus(file, obj) {\n  if (!file) return;\n  const payload = JSON.stringify({ ...obj, at: new Date().toISOString() });\n  fs.mkdirSync(path.dirname(file), { recursive: true });\n  fs.writeFileSync(file, payload, \"utf8\");\n}\n\nfunction sleep(ms) {\n  return new Promise((r) => setTimeout(r, ms));\n}\n\nfunction exists(p) {\n  try {\n    return Boolean(p) && fs.existsSync(p);\n  } catch {\n    return false;\n  }\n}\n\n/** 列出本机所有可用的 Chromium 系浏览器，按优先级排序（Chrome > Edge > 其他）。 */\nfunction detectBrowsers() {\n  const found = [];\n  const seen = new Set();\n  const add = (name, p) => {\n    if (!p || !exists(p)) return;\n    const key = p.toLowerCase();\n    if (seen.has(key)) return;\n    seen.add(key);\n    found.push({ name, path: p });\n  };\n  const plat = process.platform;\n\n  if (plat === \"win32\") {\n    // 注册表是跨安装位置的权威来源\n    for (const [exe, label] of [\n      [\"chrome.exe\", \"Google Chrome\"],\n      [\"msedge.exe\", \"Microsoft Edge\"],\n      [\"brave.exe\", \"Brave\"],\n      [\"vivaldi.exe\", \"Vivaldi\"],\n    ]) {\n      try {\n        const out = execFileSync(\n          \"reg\",\n          [\"query\", `HKLM\\\\SOFTWARE\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\App Paths\\\\${exe}`, \"/ve\"],\n          // 注册表键不存在时 reg 会往 stderr 写 ERROR 并把退出码设成 1；\n          // 不吞掉 stderr 的话，这个错误会污染 --list-browsers 的 JSON 输出。\n          { encoding: \"utf8\", stdio: [\"ignore\", \"pipe\", \"ignore\"] },\n        );\n        const m = out.match(/REG_SZ\\s+(.+\\.exe)/i);\n        if (m) add(label, m[1].trim());\n      } catch {\n        /* ignore */\n      }\n    }\n    const pf = process.env[\"PROGRAMFILES\"] || \"C:\\\\Program Files\";\n    const pf86 = process.env[\"PROGRAMFILES(X86)\"] || \"C:\\\\Program Files (x86)\";\n    const la = process.env.LOCALAPPDATA || \"\";\n    add(\"Google Chrome\", path.join(pf, \"Google\", \"Chrome\", \"Application\", \"chrome.exe\"));\n    add(\"Google Chrome\", path.join(pf86, \"Google\", \"Chrome\", \"Application\", \"chrome.exe\"));\n    add(\"Google Chrome\", path.join(la, \"Google\", \"Chrome\", \"Application\", \"chrome.exe\"));\n    add(\"Microsoft Edge\", path.join(pf86, \"Microsoft\", \"Edge\", \"Application\", \"msedge.exe\"));\n    add(\"Microsoft Edge\", path.join(pf, \"Microsoft\", \"Edge\", \"Application\", \"msedge.exe\"));\n    add(\"Microsoft Edge\", path.join(la, \"Microsoft\", \"Edge\", \"Application\", \"msedge.exe\"));\n    add(\"Brave\", path.join(pf, \"BraveSoftware\", \"Brave-Browser\", \"Application\", \"brave.exe\"));\n    add(\"Vivaldi\", path.join(la, \"Vivaldi\", \"Application\", \"vivaldi.exe\"));\n  } else if (plat === \"darwin\") {\n    add(\"Google Chrome\", \"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome\");\n    add(\"Microsoft Edge\", \"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge\");\n    add(\"Chromium\", \"/Applications/Chromium.app/Contents/MacOS/Chromium\");\n    add(\"Brave\", \"/Applications/Brave Browser.app/Contents/MacOS/Brave Browser\");\n    add(\"Vivaldi\", \"/Applications/Vivaldi.app/Contents/MacOS/Vivaldi\");\n  } else {\n    for (const [bin, label] of [\n      [\"google-chrome\", \"Google Chrome\"],\n      [\"google-chrome-stable\", \"Google Chrome\"],\n      [\"chromium\", \"Chromium\"],\n      [\"chromium-browser\", \"Chromium\"],\n      [\"microsoft-edge\", \"Microsoft Edge\"],\n      [\"brave-browser\", \"Brave\"],\n      [\"vivaldi-stable\", \"Vivaldi\"],\n    ]) {\n      try {\n        const out = execFileSync(\"which\", [bin], { encoding: \"utf8\", stdio: [\"ignore\", \"pipe\", \"ignore\"] }).trim();\n        add(label, out);\n      } catch {\n        /* ignore */\n      }\n    }\n  }\n  return found;\n}\n\n/** 在各个系统目录里找浏览器可执行文件。返回 [{name, path}]。 */\nconst BROWSER_EXES = (() => {\n  const win = [\n    [\"chrome.exe\", \"Google Chrome\"],\n    [\"msedge.exe\", \"Microsoft Edge\"],\n    [\"brave.exe\", \"Brave\"],\n    [\"vivaldi.exe\", \"Vivaldi\"],\n    [\"chromium.exe\", \"Chromium\"],\n  ];\n  const mac = [\n    [\"Google Chrome\", \"Google Chrome\"],\n    [\"Microsoft Edge\", \"Microsoft Edge\"],\n    [\"Brave Browser\", \"Brave\"],\n    [\"Vivaldi\", \"Vivaldi\"],\n    [\"Chromium\", \"Chromium\"],\n  ];\n  const linux = [\n    [\"google-chrome\", \"Google Chrome\"],\n    [\"google-chrome-stable\", \"Google Chrome\"],\n    [\"chromium\", \"Chromium\"],\n    [\"chromium-browser\", \"Chromium\"],\n    [\"microsoft-edge\", \"Microsoft Edge\"],\n    [\"brave-browser\", \"Brave\"],\n    [\"vivaldi-stable\", \"Vivaldi\"],\n  ];\n  const plat = process.platform;\n  return plat === \"win32\" ? win : plat === \"darwin\" ? mac : linux;\n})();\n\n/**\n * 在用户指定的目录里递归找浏览器可执行文件。\n * 深度上限 4：Chrome 的布局是 App/Application/chrome.exe，\n * 再深就只是在扫无关文件了。\n */\nfunction scanDirForBrowsers(dir, depth = 0, maxDepth = 4, out = []) {\n  if (depth > maxDepth) return out;\n  let entries;\n  try {\n    entries = fs.readdirSync(dir, { withFileTypes: true });\n  } catch {\n    return out;\n  }\n  for (const ent of entries) {\n    const full = path.join(dir, ent.name);\n    if (ent.isDirectory()) {\n      // 跳过体积巨大且绝不会有浏览器的目录，避免扫整块磁盘。\n      if (/^(node_modules|\\.git|Windows|System32|SysWOW64)$/i.test(ent.name)) continue;\n      scanDirForBrowsers(full, depth + 1, maxDepth, out);\n      continue;\n    }\n    const hit = BROWSER_EXES.find(([exe]) => exe.toLowerCase() === ent.name.toLowerCase());\n    if (hit) out.push({ name: hit[1], path: full });\n    // macOS 的浏览器是 .app 包，真正的可执行文件在 Contents/MacOS 下，\n    // 上面递归会自然走进去；这里再补一条直接命中 .app 的情况。\n    if (process.platform === \"darwin\" && ent.name.endsWith(\".app\")) {\n      const label = hit ? hit[1] : ent.name.replace(/\\.app$/, \"\");\n      const exe = path.join(full, \"Contents\", \"MacOS\", label);\n      if (exists(exe)) out.push({ name: label, path: exe });\n    }\n  }\n  return out;\n}\n\nfunction detectChrome(explicit, prefs) {\n  if (explicit && exists(explicit)) return explicit;\n  // 用户排过序的优先级列表优先：挑第一个还存在且是合法浏览器的\n  if (Array.isArray(prefs)) {\n    for (const p of prefs) {\n      if (typeof p === \"string\" && exists(p)) return p;\n    }\n  }\n  const list = detectBrowsers();\n  return list.length ? list[0].path : \"\";\n}\n\nasync function waitCdp(port, ms) {\n  const deadline = Date.now() + ms;\n  while (Date.now() < deadline) {\n    try {\n      const ver = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json());\n      if (ver && ver.webSocketDebuggerUrl) return ver;\n    } catch {\n      /* retry */\n    }\n    await sleep(400);\n  }\n  return null;\n}\n\nasync function listPages(port) {\n  const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());\n  return Array.isArray(list) ? list : [];\n}\n\nasync function main() {\n  const args = parseArgs(process.argv);\n\n  // 列出本机可用浏览器（设置页用来展示与排序），不需要 profile/status\n  if (args.listBrowsers) {\n    process.stdout.write(JSON.stringify({ ok: true, browsers: detectBrowsers() }) + \"\\n\");\n    process.exit(0);\n  }\n\n  // 在用户选的目录里找浏览器（对应设置页「选择文件夹」）\n  if (args.scanDirs.length) {\n    const found = [];\n    const seen = new Set();\n    for (const d of args.scanDirs) {\n      for (const b of scanDirForBrowsers(d)) {\n        const key = b.path.toLowerCase();\n        if (seen.has(key)) continue;\n        seen.add(key);\n        found.push(b);\n      }\n    }\n    process.stdout.write(JSON.stringify({ ok: true, browsers: found }) + \"\\n\");\n    process.exit(0);\n  }\n\n  // 退出登录：把整份浏览器 profile 删掉。只删 auth 键不够——Chrome 的\n  // Cookies 库还在里面，下次登录 readAuth() 会直接从残留 cookie 里取回\n  // 登录态，用户会看到「已退出」但实际从未退出。\n  if (args.clean) {\n    if (!args.profile) {\n      process.stdout.write(JSON.stringify({ ok: false, message: \"缺少 --profile\" }) + \"\\n\");\n      process.exit(2);\n    }\n    let removed = false;\n    try {\n      if (fs.existsSync(args.profile)) {\n        fs.rmSync(args.profile, { recursive: true, force: true });\n        removed = true;\n      }\n    } catch (err) {\n      const msg = err && err.message ? err.message : String(err);\n      process.stdout.write(JSON.stringify({ ok: false, message: \"删除 profile 失败：\" + msg }) + \"\\n\");\n      process.exit(1);\n    }\n    process.stdout.write(JSON.stringify({ ok: true, removed }) + \"\\n\");\n    process.exit(0);\n  }\n\n  if (!args.profile || !args.status) {\n    writeStatus(args.status || path.join(os.tmpdir(), \"lc-login-status.json\"), {\n      phase: \"error\",\n      ok: false,\n      message: \"缺少 --profile 或 --status\",\n    });\n    process.exit(2);\n  }\n\n  const chrome = detectChrome(args.chrome, args.prefer);\n  if (!chrome) {\n    writeStatus(args.status, {\n      phase: \"error\",\n      ok: false,\n      message: \"未找到 Chrome / Edge。请在设置里填写浏览器路径。\",\n    });\n    process.exit(3);\n  }\n\n  fs.mkdirSync(args.profile, { recursive: true });\n\n  let proc = null;\n  let exitInfo = null;\n\n  const probeExisting = async () => {\n    const ver = await waitCdp(args.port, 1200);\n    if (!ver) return null;\n    const pages = await listPages(args.port).catch(() => []);\n    return pages.find((t) => t.type === \"page\" && t.webSocketDebuggerUrl) || null;\n  };\n\n  // 上次脚本异常退出可能留下一个还开着调试端口的浏览器。它的 profile 会锁住，\n  // 直接起新的会失败，所以先把它关掉。注意：这里关的是「我们自己那个 profile 起的」，\n  // 因为调试端口是我们独占的。\n  const stale = await probeExisting();\n  if (stale) {\n    try {\n      const ws0 = new MiniWS(stale.webSocketDebuggerUrl);\n      await ws0.connect();\n      await new Promise((resolve) => {\n        ws0.send(JSON.stringify({ id: 1, method: \"Browser.close\" }));\n        setTimeout(resolve, 1500);\n      });\n      ws0.close();\n    } catch {\n      /* 关不掉就继续，起新的会自己报冲突 */\n    }\n    await sleep(800);\n  }\n\n  writeStatus(args.status, { phase: \"starting\", message: \"正在启动浏览器…\" });\n  proc = spawn(\n    chrome,\n    [\n      `--remote-debugging-port=${args.port}`,\n      `--user-data-dir=${args.profile}`,\n      \"--no-first-run\",\n      \"--no-default-browser-check\",\n      \"--disable-extensions\",\n      \"--window-size=1100,800\",\n      \"https://leetcode.cn/accounts/login/\",\n    ],\n    { detached: true, stdio: \"ignore\" },\n  );\n  // 浏览器启动即退出（profile 被占用、可执行文件损坏）时，不能干等超时后报\n  // 「登录超时」——用户完全看不出真实原因。留住退出信息供后面判定与报错。\n  proc.on(\"exit\", (code, signal) => {\n    exitInfo = { code, signal };\n  });\n  proc.on(\"error\", (err) => {\n    exitInfo = { code: null, signal: null, message: err && err.message ? err.message : String(err) };\n  });\n  proc.unref();\n\n  const ver = await waitCdp(args.port, 30000);\n  if (!ver) {\n    writeStatus(args.status, {\n      phase: \"error\",\n      ok: false,\n      message: exitInfo\n        ? `浏览器启动失败（退出码 ${exitInfo.code}${exitInfo.message ? \"：\" + exitInfo.message : \"\"}）`\n        : \"浏览器调试端口未就绪\",\n    });\n    process.exit(4);\n  }\n\n  let page = await probeExisting();\n  if (!page) {\n    await sleep(1000);\n    page = await probeExisting();\n  }\n  if (!page) {\n    writeStatus(args.status, { phase: \"error\", ok: false, message: \"找不到浏览器页面目标\" });\n    process.exit(5);\n  }\n\n  const ws = new MiniWS(page.webSocketDebuggerUrl);\n  await ws.connect();\n\n  let id = 0;\n  const pending = new Map();\n  ws.onMessage((t) => {\n    let d;\n    try {\n      d = JSON.parse(t);\n    } catch {\n      return;\n    }\n    if (d && pending.has(d.id)) {\n      pending.get(d.id)(d);\n      pending.delete(d.id);\n    }\n  });\n  const send = (method, params = {}) =>\n    new Promise((resolve, reject) => {\n      const mid = ++id;\n      const timer = setTimeout(() => {\n        pending.delete(mid);\n        reject(new Error(\"CDP timeout: \" + method));\n      }, 15000);\n      pending.set(mid, (d) => {\n        clearTimeout(timer);\n        resolve(d);\n      });\n      ws.send(JSON.stringify({ id: mid, method, params }));\n    });\n\n  await send(\"Network.enable\");\n\n  const readAuth = async () => {\n    const r = await send(\"Network.getCookies\", { urls: [\"https://leetcode.cn\"] });\n    const cookies = (r && r.result && r.result.cookies) || [];\n    const session = cookies.find((c) => c.name === \"LEETCODE_SESSION\");\n    const csrf = cookies.find((c) => c.name === \"csrftoken\");\n    if (!session || !session.value) return null;\n    // 这个 header 只用于本次的自检请求，不写进状态文件。\n    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join(\"; \");\n    const gql = await fetch(\"https://leetcode.cn/graphql/\", {\n      method: \"POST\",\n      headers: {\n        \"Content-Type\": \"application/json\",\n        Cookie: cookieHeader,\n        Referer: \"https://leetcode.cn/\",\n        \"User-Agent\":\n          \"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36\",\n      },\n      body: JSON.stringify({ query: \"query{userStatus{isSignedIn username}}\" }),\n    }).then((res) => res.json());\n    const st = gql && gql.data && gql.data.userStatus;\n    if (st && st.isSignedIn) {\n      // 不返回完整 cookieHeader：它会被写进 login-status.json 落盘，而那个文件\n      // 只是「子进程 → 插件」的中转。里面除了 session/csrf 还有一堆域内 cookie，\n      // 插件侧本来就能用 buildCookieHeader(session, csrf) 自己拼，没必要过磁盘。\n      return {\n        username: st.username || \"\",\n        session: session.value,\n        csrf: csrf ? csrf.value : \"\",\n      };\n    }\n    return null;\n  };\n\n  // profile 里已有登录态：直接取 cookie，关掉浏览器。\n  const existing = await readAuth();\n  if (existing) {\n    writeStatus(args.status, { phase: \"done\", ok: true, ...existing });\n    ws.close();\n    if (proc) {\n      try {\n        process.kill(proc.pid);\n      } catch {\n        /* ignore */\n      }\n    }\n    process.stdout.write(JSON.stringify({ ok: true, username: existing.username }) + \"\\n\");\n    process.exit(0);\n  }\n\n  writeStatus(args.status, {\n    phase: \"waiting\",\n    message: \"请在打开的浏览器中完成力扣登录（含滑块）\",\n  });\n\n  const deadline = Date.now() + args.timeout;\n  // 刚启动时 CDP 可能只有 service_worker、或暂时一个 page 都没有；浏览器开窗本身也要时间。\n  // 所以「探测不到 page」必须连续多次才算用户关窗，不能一次就判取消。\n  const MISS_LIMIT = 5;\n  let missStreak = 0;\n  let lastAlive = null;\n  while (Date.now() < deadline) {\n    await sleep(2500);\n    // 先看浏览器进程：真的挂了和用户关窗是两回事，报错必须分开。\n    if (exitInfo && exitInfo.code !== null && exitInfo.code !== 0) {\n      writeStatus(args.status, {\n        phase: \"error\",\n        ok: false,\n        message: `浏览器已退出（退出码 ${exitInfo.code}）`,\n      });\n      ws.close();\n      process.exit(6);\n    }\n    try {\n      const live = await listPages(args.port);\n      if (live.some((t) => t.type === \"page\")) {\n        missStreak = 0;\n        lastAlive = \"page\";\n      } else {\n        missStreak += 1;\n        lastAlive = \"no-page\";\n      }\n    } catch {\n      // 端口连不上：可能是浏览器正在退出，也可能是临时抖动。同样给宽限。\n      missStreak += 1;\n      lastAlive = \"unreachable\";\n    }\n    if (missStreak >= MISS_LIMIT) {\n      if (lastAlive === \"unreachable\" && exitInfo) {\n        writeStatus(args.status, {\n          phase: \"error\",\n          ok: false,\n          message: `浏览器已退出（退出码 ${exitInfo.code}）`,\n        });\n      } else {\n        writeStatus(args.status, { phase: \"cancelled\", ok: false, message: \"登录已取消（浏览器已关闭）\" });\n      }\n      ws.close();\n      process.exit(1);\n    }\n    try {\n      const auth = await readAuth();\n      if (auth) {\n        // 登录成功：cookie 交给插件保存，浏览器立刻关掉。\n        // 留着窗口只会让用户每次都要手动关，没有任何收益。\n        writeStatus(args.status, { phase: \"done\", ok: true, ...auth });\n        ws.close();\n        if (proc) {\n          try {\n            process.kill(proc.pid);\n          } catch {\n            /* ignore */\n          }\n        }\n        process.stdout.write(JSON.stringify({ ok: true, username: auth.username }) + \"\\n\");\n        process.exit(0);\n      }\n    } catch {\n      /* 网络抖动，继续等 */\n    }\n  }\n\n  ws.close();\n  if (proc) {\n    try {\n      process.kill(proc.pid);\n    } catch {\n      /* ignore */\n    }\n  }\n  writeStatus(args.status, { phase: \"error\", ok: false, message: \"登录超时，请重试\" });\n  process.exit(1);\n}\n\nmain().catch((err) => {\n  const msg = err && err.message ? err.message : String(err);\n  try {\n    const args = parseArgs(process.argv);\n    writeStatus(args.status, { phase: \"error\", ok: false, message: msg });\n  } catch {\n    /* ignore */\n  }\n  process.stderr.write(msg + \"\\n\");\n  process.exit(1);\n});\n";

const PLUGIN_ID = "leetcode";
const GQL_URL = "https://leetcode.cn/graphql/";
const FEEDBACK_ENDPOINT = "https://ccgui-feedback.2653990378.workers.dev";
const FEEDBACK_REPO = "renhao-wan/ccgui-plugin-leetcode";
const REQUEST_TIMEOUT_MS = 20000;
const FEEDBACK_TIMEOUT_MS = 15000;
const AGENT_TIMEOUT_MS = 180000;
const LOGIN_POLL_MS = 1200;
const DEFAULT_CDP_PORT = 9411;

let appCtx = null;
let activateSeq = 0;
let fetchSeq = 0;
/**
 * 题面/计划详情的代际号。两者都写「当前正在看什么」那组键
 * （question / questionSlug / planDetail / planSlug），而网络是乱序的：
 * 快速点 A 再点 B，B 先回、A 后回时，页面会显示 A 的题面配 B 的链接，
 * 判题请求的 slug 与 questionId 也会来自两道不同的题。
 */
let detailSeq = 0;
let solveSeq = 0;
let judgeSeq = 0;
let loginPollTimer = null;
let toastTimer = null;
let feedbackNet = null;
let activeSolve = null;

const DEFAULT_SETTINGS = {
  defaultLang: "python3",
  browserOrder: [],   // 浏览器优先级 + 自定义路径清单（探测不到的那部分）
  engine: "",
  model: "",
  workspacePath: "",  // AI 解题的工作目录；空 = 用插件数据目录
  solveSessionId: "",
};

const DEFAULT_AUTH = {
  session: "",
  csrf: "",
  cookieHeader: "",
  username: "",
};

const DEFAULT_STATE = {
  settings: { ...DEFAULT_SETTINGS },
  auth: { ...DEFAULT_AUTH },
  authLoaded: false,
  signedIn: false,
  username: "",
  view: "plans", // plans | plan | question
  tab: "ON_GOING", // ON_GOING | HISTORY
  ongoing: [],
  history: [],
  loading: false,
  loaded: false,
  error: "",
  errorKind: "",
  loginPhase: "", // "" | starting | waiting | done | error | cancelled
  loginMessage: "",
  planSlug: "",
  planDetail: null,
  planLoading: false,
  statusFilter: "ALL",
  difficultyFilter: "ALL",
  keyword: "",
  questionSlug: "",
  question: null,
  questionLoading: false,
  langSlug: "python3",
  // 判题（运行测试 / 提交）。代码是用户可编辑的，不是只读模板。
  codeText: "",
  judgeRunning: false,
  judgeKind: "",        // "" | test | submit
  judgePhase: "",       // "" | sending | polling
  // 题目页两栏折叠态。放在 store 而不是组件内 state：题目页在判题刷新、
  // 语言切换时都会重渲染，组件内 state 本身能活，但切题时我们希望它复位，
  // 复位就得有 ready 的落点——统一收在这里。
  descCollapsed: false,
  codeCollapsed: false,
  judgeResult: null,    // normalizeJudgeResult 的返回值
  judgeError: "",
  solving: false,
  solveText: "",
  solveError: "",
  solveStopped: false,
  toast: "",
  toastKind: "",
  catalog: [],
  catalogLoaded: false,
  storagePath: "",
  browsers: [],       // [{ name, path }]，本机探测到的 Chromium 系浏览器
  browsersLoaded: false,
  browserScanning: false,
};

function createStore(initial) {
  let snap = { ...initial };
  const listeners = new Set();
  return {
    get snap() {
      return snap;
    },
    set(patch) {
      snap = { ...snap, ...patch };
      for (const fn of listeners) fn(snap);
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

const store = createStore({ ...DEFAULT_STATE });
function set(patch) {
  store.set(patch);
}

function showToast(msg, kind) {
  set({ toast: String(msg || ""), toastKind: kind || "" });
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => set({ toast: "", toastKind: "" }), 2800);
}

function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error((label || "op") + " timeout")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function joinPath(root, ...parts) {
  const base = String(root || "").replace(/[\\/]+$/, "");
  const sep = base.includes("\\") ? "\\" : "/";
  let out = base;
  for (const p of parts) {
    const bit = String(p || "")
      .replace(/^[/\\]+/, "")
      .replace(/[/\\]+/g, sep);
    if (bit) out += sep + bit;
  }
  return out;
}

function hostAppVersion(ctx) {
  try {
    return ctx && ctx.host && typeof ctx.host.appVersion === "string" ? ctx.host.appVersion : "";
  } catch {
    return "";
  }
}

function getFeedbackNet() {
  if (!feedbackNet) {
    feedbackNet = createFeedbackNet(appCtx, {
      endpoint: FEEDBACK_ENDPOINT,
      pluginId: PLUGIN_ID,
      timeoutMs: FEEDBACK_TIMEOUT_MS,
    });
  }
  return feedbackNet;
}

async function sendFeedback(ctx, text) {
  return getFeedbackNet().send(text);
}
async function fetchQuota(ctx) {
  return getFeedbackNet().quota();
}

async function pluginDataDir(ctx) {
  if (store.snap.storagePath) return store.snap.storagePath;
  const ds = ctx && ctx.documentStorage;
  if (!ds || typeof ds.getLocation !== "function") return "";
  try {
    const loc = await ds.getLocation();
    const p = String(loc && loc.path ? loc.path : "").replace(/[\\/]+$/, "");
    if (p) set({ storagePath: p });
    return p;
  } catch {
    return "";
  }
}

async function writeDoc(ctx, rel, content) {
  const ds = ctx.documentStorage;
  const existing = await ds.readText(rel);
  if (existing && existing.version) {
    return ds.writeTextAtomic(rel, content, existing.version);
  }
  try {
    return await ds.writeTextAtomic(rel, content, null);
  } catch {
    const again = await ds.readText(rel);
    return ds.writeTextAtomic(rel, content, again && again.version ? again.version : null);
  }
}

async function readDocText(ctx, rel) {
  try {
    const r = await ctx.documentStorage.readText(rel);
    return r && typeof r.content === "string" ? r.content : "";
  } catch {
    return "";
  }
}

/** 删掉一个中转文件（读完就删，别把凭据留在磁盘上）。失败无妨。 */
async function removeDoc(ctx, rel) {
  const ds = ctx && ctx.documentStorage;
  if (!ds || typeof ds.remove !== "function") return;
  try {
    const doc = await ds.readText(rel);
    if (doc && doc.version) await ds.remove(rel, doc.version);
  } catch {
    /* ignore */
  }
}

const TRANSIENT_NET =
  /error sending request|econnreset|econnrefused|connection reset|connection closed|socket hang up|dns|tls|certificate|unexpected eof/i;

function messageOf(error) {
  const raw = error && error.message ? String(error.message) : String(error || "");
  if (/network:|no declared network|missing permission|without declaring/i.test(raw)) {
    return "网络授权未生效，请重新安装插件";
  }
  if (/timed?\s*out|timeout/i.test(raw)) return "请求超时，请稍后重试";
  if (TRANSIENT_NET.test(raw)) return "连不上力扣：检查本机网络或系统代理后重试";
  return raw || "请求失败";
}

async function httpRequestOnce(method, url, headers, body) {
  const res = await withTimeout(
    appCtx.bridge.invoke("plugin_http_request", {
      method,
      url,
      headers: headers || {},
      body: body == null ? null : body,
    }),
    REQUEST_TIMEOUT_MS,
    "http",
  );
  return { status: Number(res && res.status) || 0, body: res && typeof res.body === "string" ? res.body : "" };
}

async function httpRequest(method, url, headers, body) {
  try {
    return await httpRequestOnce(method, url, headers, body);
  } catch (error) {
    const raw = error && error.message ? String(error.message) : String(error || "");
    if (!TRANSIENT_NET.test(raw) || /timed?\s*out|timeout|permission|network:/i.test(raw)) throw error;
    await new Promise((r) => setTimeout(r, 400));
    return httpRequestOnce(method, url, headers, body);
  }
}

function authHeaders() {
  const auth = store.snap.auth;
  const cookie = buildCookieHeader(auth);
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
    Referer: "https://leetcode.cn/",
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  };
  if (cookie) headers.Cookie = cookie;
  if (auth && auth.csrf) headers["x-csrftoken"] = auth.csrf;
  return headers;
}

async function gql(body) {
  const res = await httpRequest("POST", GQL_URL, authHeaders(), JSON.stringify(body));
  if (res.status < 200 || res.status >= 300) {
    const hint = (res.body || "").replace(/\s+/g, " ").slice(0, 90);
    return {
      ok: false,
      kind: "http",
      message: "力扣返回 HTTP " + res.status + (hint ? "：" + hint : "") + "。如长期失败请反馈。",
    };
  }
  return parseGraphqlJson(res.body);
}

async function ensureScripts(ctx) {
  await writeDoc(ctx, "scripts/mini-ws.mjs", MINI_WS_SOURCE);
  await writeDoc(ctx, "scripts/login.mjs", LOGIN_SOURCE);
}

/* ---------- 判题：运行测试用例 / 提交 ---------- */

function judgeHeaders() {
  const auth = store.snap.auth;
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
    Referer: "https://leetcode.cn/",
    Origin: "https://leetcode.cn",
    "X-Requested-With": "XMLHttpRequest",
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  };
  const cookie = buildCookieHeader(auth);
  if (cookie) headers.Cookie = cookie;
  if (auth && auth.csrf) headers["x-csrftoken"] = auth.csrf;
  return headers;
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/** 发一次判题请求，处理「too soon」的线性退避；返回任务 id 列表或 null。 */
async function sendJudge(kind, slug, body) {
  const url = judgeUrl(kind, slug);
  let delay = 1;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const res = await httpRequest("POST", url, judgeHeaders(), JSON.stringify(body));
    if (res.status === 403 || res.status === 401) {
      throw new Error("登录已失效，请重新登录");
    }
    if (res.status < 200 || res.status >= 300) {
      const hint = String(res.body || "").replace(/\s+/g, " ").slice(0, 90);
      throw new Error("力扣返回 HTTP " + res.status + (hint ? "：" + hint : ""));
    }
    let payload = null;
    try {
      payload = JSON.parse(res.body);
    } catch {
      throw new Error("力扣返回了无法解析的判题任务");
    }
    if (isTooSoon(payload)) {
      // 「运行代码太快了」不是失败：等一会儿再发。
      await sleepMs(delay * 1000);
      delay += 1;
      continue;
    }
    if (payload && payload.error) throw new Error(String(payload.error));
    return parseJudgeTask(kind, payload);
  }
  throw new Error("力扣提示操作过于频繁，请稍后再试");
}

/** 轮询一个判题任务直到 SUCCESS 或超时。 */
async function waitJudge(taskId) {
  const url = judgeUrl("check", "", taskId);
  for (let i = 0; i < CHECK_MAX_TRIES; i += 1) {
    await sleepMs(CHECK_INTERVAL_MS);
    const res = await httpRequest("GET", url, judgeHeaders(), null);
    if (res.status === 403 || res.status === 401) throw new Error("登录已失效，请重新登录");
    if (res.status < 200 || res.status >= 300) continue;
    let payload = null;
    try {
      payload = JSON.parse(res.body);
    } catch {
      continue;
    }
    const tick = judgeTick(payload);
    if (tick === "done") return payload;
    if (tick === "fail") {
      // 力扣偶尔在还没排上队时给出非预期 state，别立刻失败，给它一次机会。
      if (i < 3) continue;
      throw new Error("判题失败：" + String((payload && payload.state) || "未知状态"));
    }
  }
  throw new Error("判题超时，请稍后重试");
}

/**
 * 运行测试用例 / 提交。
 *
 * 与 vsc-leetcode-cli 一致：先发一次拿到任务 id，再轮询 check 端点。
 * 运行测试会返回两个 id（你的输出 + 期望输出），两个都要等到才有完整结果。
 */
async function runJudge(ctx, kind) {
  const snap = store.snap;
  if (snap.judgeRunning) return;
  const q = snap.question;
  if (!q) return;
  const slug = snap.questionSlug;
  if (!slug) return;

  // questionId 与 questionFrontendId 在绝大多数题上相同，但前端展示用的
  // questionFrontendId 是字符串、且少数题两者不一致。判题接口要的是前者。
  const questionId = q.questionId;
  const lang = JUDGE_LANG_SLUGS[snap.langSlug] || snap.langSlug;
  const dataInput = kind === "test" ? String(q.sampleTestCase || q.exampleTestcases || "") : undefined;

  let body;
  try {
    body = buildJudgeBody(kind, {
      questionId,
      lang,
      code: snap.codeText,
      dataInput,
    });
  } catch (error) {
    set({ judgeError: messageOf(error), judgeResult: null });
    return;
  }

  set({
    judgeRunning: true,
    judgeKind: kind,
    judgePhase: "sending",
    judgeResult: null,
    judgeError: "",
  });

  const mySeq = ++judgeSeq;
  try {
    const tasks = await sendJudge(kind, slug, body);
    if (!tasks || !tasks.length) throw new Error("力扣没有返回判题任务 id");
    if (mySeq !== judgeSeq) return;
    set({ judgePhase: "polling" });

    const payloads = await Promise.all(tasks.map((t) => waitJudge(t.id)));
    if (mySeq !== judgeSeq) return;

    // Actual 那条是主结果；Expected 只用于展示期望输出。
    const actual = payloads[0];
    const result = normalizeJudgeResult(actual);
    const expected = payloads.find((p, i) => tasks[i] && tasks[i].type === "Expected");
    if (expected && !result.expected) {
      const e = normalizeJudgeResult(expected);
      result.expected = e.answer || e.stdout || "";
    }
    if (kind === "test" && result.ok) result.state = "通过（测试用例全部正确）";

    set({ judgeRunning: false, judgePhase: "", judgeResult: result });
    // 提交通过了就顺手刷新计划进度，用户能立刻看到「已做」的变化。
    if (kind === "submit" && result.ok) void refreshAfterSubmit(ctx);
  } catch (error) {
    if (mySeq !== judgeSeq) return;
    set({ judgeRunning: false, judgePhase: "", judgeError: messageOf(error) });
  }
}

function cancelJudge() {
  judgeSeq += 1;
  set({ judgeRunning: false, judgePhase: "", judgeKind: "" });
}

/**
 * 提交通过后刷新当前计划，让题目的「已做」状态与进度条跟上。
 *
 * 两个都不能做：
 *   - 不能切视图。`loadPlanDetail` 默认会 `view: "plan"`，用户正看着判题结果，
 *     一刷新就被踢回计划页——「提交成功后不需要返回界面」。
 *   - 不能弹提示。判题结果面板本身已经写明了「通过 / 通过数」，
 *     再叠一个 Toast 是重复告知，还会盖住结果。
 * 刷新是纯后台动作：成功了界面自然更新，失败了也只是下次进计划页看到旧数据。
 */
async function refreshAfterSubmit(ctx) {
  const slug = store.snap.planSlug;
  await loadPlans(ctx);
  if (slug) await loadPlanDetail(ctx, slug, { keepView: true });
}

function stopLoginPoll() {
  if (loginPollTimer) {
    clearInterval(loginPollTimer);
    loginPollTimer = null;
  }
}

async function applyAuth(ctx, auth) {
  const session = auth.session || "";
  const csrf = auth.csrf || "";
  // 只派生 session + csrf 两个 cookie。完整 cookieHeader 里是 leetcode.cn 域下
  // 的全部 cookie，请求侧用不到，存下来只是把凭据面放大。
  const next = {
    session,
    csrf,
    cookieHeader: buildCookieHeader({ session, csrf }),
    username: auth.username || "",
  };
  set({
    auth: next,
    signedIn: Boolean(next.session),
    username: next.username || "",
  });
  try {
    await ctx.storage.set("auth", next);
  } catch {
    /* ignore */
  }
}

async function clearAuth(ctx, opts) {
  const keepData = !(opts && opts.clearData);
  set({
    auth: { ...DEFAULT_AUTH },
    signedIn: false,
    username: "",
    loginPhase: "",
    loginMessage: keepData ? "登录已失效，请重新登录" : "",
  });
  try {
    await ctx.storage.delete("auth");
  } catch {
    /* ignore */
  }
}

async function checkUserStatus(ctx) {
  const parsed = await gql(buildUserStatusBody());
  if (!parsed.ok) return { ok: false, message: parsed.message, kind: parsed.kind };
  const st = parsed.data && parsed.data.userStatus;
  if (!st || !st.isSignedIn) {
    return { ok: true, signedIn: false, username: "" };
  }
  return { ok: true, signedIn: true, username: String(st.username || "") };
}

async function loadPlans(ctx) {
  const seq = ++fetchSeq;
  set({ loading: true, error: "", errorKind: "" });
  try {
    if (!store.snap.auth.session) {
      if (seq === fetchSeq) {
        set({
          loading: false,
          loaded: true,
          ongoing: [],
          history: [],
          signedIn: false,
        });
      }
      return;
    }

    const status = await checkUserStatus(ctx);
    if (seq !== fetchSeq) return;
    if (!status.ok) {
      set({ loading: false, loaded: true, error: status.message, errorKind: status.kind || "http" });
      return;
    }
    if (!status.signedIn) {
      // cookie 过期：提示重新登录，不清计划缓存以外的本地偏好
      set({
        signedIn: false,
        username: "",
        loginMessage: "登录已过期，请重新登录",
        loading: false,
        loaded: true,
        ongoing: [],
        history: [],
        error: "登录已过期，请到设置页重新登录力扣",
        errorKind: "auth",
      });
      return;
    }
    set({ signedIn: true, username: status.username });
    if (status.username && status.username !== store.snap.auth.username) {
      await applyAuth(ctx, { ...store.snap.auth, username: status.username });
    }

    const [ong, his] = await Promise.all([
      gql(buildMyPlansBody("ON_GOING", 0, 20)),
      gql(buildMyPlansBody("HISTORY", 0, 20)),
    ]);
    if (seq !== fetchSeq) return;

    if (!ong.ok) {
      set({ loading: false, loaded: true, error: ong.message, errorKind: ong.kind });
      return;
    }
    if (!his.ok) {
      set({ loading: false, loaded: true, error: his.message, errorKind: his.kind });
      return;
    }

    const ongoingPayload = ong.data.studyPlanV2UserProgresses;
    const historyPayload = his.data.studyPlanV2UserProgresses;
    if (ongoingPayload == null && historyPayload == null) {
      set({
        loading: false,
        loaded: true,
        signedIn: false,
        error: "登录已过期，请重新登录",
        errorKind: "auth",
        ongoing: [],
        history: [],
      });
      return;
    }

    const ongoing = normalisePlanList(ongoingPayload).items;
    const history = normalisePlanList(historyPayload).items;
    set({
      loading: false,
      loaded: true,
      ongoing,
      history,
      error: "",
      errorKind: "",
    });
  } catch (error) {
    if (seq !== fetchSeq) return;
    set({ loading: false, loaded: true, error: messageOf(error), errorKind: "net" });
  }
}

/**
 * 拉计划详情。
 *
 * @param {boolean} [opts.keepView] 不切视图。默认会切到 `view: "plan"`——
 *   从计划列表点进来时这是对的，但判题通过后的刷新不能切：用户正看着题面
 *   和判题结果，一刷新被踢回计划页，等于把刚提交完的结果吞了
 *   （用户报「提交成功后不需要返回界面」）。
 */
async function loadPlanDetail(ctx, planSlug, opts) {
  const slug = String(planSlug || "").trim();
  if (!slug) return;
  const mySeq = ++detailSeq;
  // 保持视图时完全不碰 planLoading / planDetail / view：
  //   - planDetail 置空会让题目页的面包屑和题目列表消失；
  //   - planLoading 置真会让计划页闪一下「加载中」，而用户根本不在那儿。
  // 刷新失败也只报 error，不回滚这三个键。
  const keepView = Boolean(opts && opts.keepView);
  if (!keepView) set({ planLoading: true, planSlug: slug, planDetail: null, error: "", view: "plan" });
  try {
    const parsed = await gql(buildPlanDetailBody(slug));
    if (mySeq !== detailSeq) return;
    if (!parsed.ok) {
      set(Object.assign({ error: parsed.message, errorKind: parsed.kind }, keepView ? null : { planLoading: false }));
      return;
    }
    const detail = parsed.data && parsed.data.studyPlanV2Detail;
    if (!detail) {
      set(
        Object.assign(
          { error: "接口可能已变更：未返回计划详情", errorKind: "schema" },
          keepView ? null : { planLoading: false },
        ),
      );
      return;
    }
    set(Object.assign({ planDetail: detail }, keepView ? null : { planLoading: false }));
  } catch (error) {
    if (mySeq !== detailSeq) return;
    set(Object.assign({ error: messageOf(error), errorKind: "net" }, keepView ? null : { planLoading: false }));
  }
}

async function loadQuestion(ctx, titleSlug) {
  const slug = String(titleSlug || "").trim();
  if (!slug) return;
  // 切题就把在途的两条流水线作废。不做的话：旧题的判题结果会画进新题的判题面板
  // （runJudge 的 mySeq 守卫判不过），旧题的 AI 题解会一行行写进新题的解题区，
  // 而新题因为 solving 还是 true 连「解题」按钮都点不了。dispose 里就是这么作废的。
  cancelJudge();
  cancelSolve(ctx);
  // 题面链路的代际号。快速点 A 再点 B 时网络会乱序：B 先回、A 后回，
  // A 的题面会覆盖 B 的，而 questionSlug 已经是 B —— 页面显示 A 的题、
  // 官方链接指向 B、判题请求里 slug 与 questionId 来自两道不同的题。
  const mySeq = ++detailSeq;
  const lang = store.snap.settings.defaultLang || "python3";
  set({
    questionLoading: true,
    questionSlug: slug,
    question: null,
    view: "question",
    langSlug: lang,
    solveText: "",
    solveError: "",
    solveStopped: false,
    error: "",
    // 换题时把两栏折叠态复位：上一题折了代码栏，下一题一进来就只剩半个页面，
    // 用户会以为加载坏了。
    descCollapsed: false,
    codeCollapsed: false,
  });
  try {
    const parsed = await gql(buildQuestionBody(slug));
    if (mySeq !== detailSeq) return;
    if (!parsed.ok) {
      set({ questionLoading: false, error: parsed.message, errorKind: parsed.kind });
      return;
    }
    const q = parsed.data && parsed.data.question;
    if (!q) {
      set({ questionLoading: false, error: "接口可能已变更：未返回题面", errorKind: "schema" });
      return;
    }
    const snippets = Array.isArray(q.codeSnippets) ? q.codeSnippets : [];
    let langSlug = store.snap.langSlug || lang;
    if (!snippets.some((s) => s && s.langSlug === langSlug) && snippets[0]) {
      langSlug = snippets[0].langSlug;
    }
    const snip = snippets.find((s) => s && s.langSlug === langSlug) || snippets[0];
    set({
      questionLoading: false,
      question: q,
      langSlug,
      // 每次进新题都重置判题态；代码初始值是该语言的模板。
      codeText: snip && snip.code ? snip.code : "",
      judgeResult: null,
      judgeError: "",
      judgeKind: "",
      judgePhase: "",
      judgeRunning: false,
    });
  } catch (error) {
    if (mySeq !== detailSeq) return;
    set({ questionLoading: false, error: messageOf(error), errorKind: "net" });
  }
}

/** 切换语言时同步换模板，但只在用户没改过代码（等于旧模板）时才换，免得吃掉手写内容。 */
function selectLang(snippets, nextLang) {
  const snap = store.snap;
  const prev = snippets.find((s) => s && s.langSlug === snap.langSlug) || snippets[0];
  const next = snippets.find((s) => s && s.langSlug === nextLang) || snippets[0];
  const prevCode = prev && prev.code ? prev.code : "";
  const untouched = !snap.codeText || snap.codeText === prevCode;
  set({ langSlug: nextLang, codeText: untouched && next && next.code ? next.code : snap.codeText });
}

/**
 * 激活时用已存的 cookie 快速验证一次登录态，只为把用户名补齐。
 * **不要在这里清 auth**：清空会让 loadPlans 拿着空 cookie 去拉数据、
 * 又把「登录已过期」再写一遍，状态互相打架。过期判定统一交给 loadPlans。
 */
async function verifySavedAuth(ctx) {
  if (!store.snap.auth.session) return;
  const mySeq = activateSeq;
  try {
    const status = await checkUserStatus(ctx);
    if (mySeq !== activateSeq) return;
    if (!status.ok) return; // 网络问题：不当作登录失效
    if (status.signedIn && status.username && status.username !== store.snap.username) {
      set({ username: status.username, auth: { ...store.snap.auth, username: status.username } });
    }
  } catch {
    /* 静默：loadPlans 会给明确错误 */
  }
}

/**
 * 探测本机浏览器列表。设置页要展示「实际装了什么」并允许排序，
 * 而不是让用户手打一个路径——手打路径没有校验，填错了只能等登录失败才发现。
 */
async function loadBrowsers(ctx) {
  const mySeq = activateSeq;
  try {
    await ensureScripts(ctx);
    const root = await pluginDataDir(ctx);
    if (!root || mySeq !== activateSeq) return;
    const loginJs = joinPath(root, "scripts", "login.mjs");
    const res = await withTimeout(
      ctx.bridge.invoke("plugin_exec_run", {
        bin: "node",
        args: [loginJs, "--list-browsers"],
        timeoutMs: 15000,
      }),
      20000,
      "browsers",
    );
    if (mySeq !== activateSeq) return;
    const out = String((res && res.stdout) || "").trim();
    let parsed = null;
    try {
      parsed = JSON.parse(out.split("\n").filter(Boolean).pop() || "");
    } catch {
      parsed = null;
    }
    const list = parsed && Array.isArray(parsed.browsers) ? parsed.browsers : [];
    set({ browsers: list, browsersLoaded: true });
  } catch {
    // 旧一代探测失败时不能把新实例标成「已探测过、没有浏览器」：
    // browsersLoaded 一旦置真就会挡住再次探测，用户只能手动静默等到重扫。
    if (mySeq !== activateSeq) return;
    set({ browsers: [], browsersLoaded: true });
  }
}

/**
 * 合并「探测到的浏览器」和「用户自选的额外路径」，按 browserOrder 排序。
 * 自选路径也要参与排序，否则用户加进去的那条永远排在最后、优先级改不了。
 */
function mergeBrowsers(detected, order) {
  const list = (Array.isArray(detected) ? detected : []).map((b) => ({
    name: b.name || "浏览器",
    path: b.path,
    custom: false,
  }));
  const known = new Set(list.map((b) => b.path.toLowerCase()));
  for (const p of Array.isArray(order) ? order : []) {
    if (typeof p !== "string" || !p) continue;
    if (known.has(p.toLowerCase())) continue;
    known.add(p.toLowerCase());
    list.push({ name: "自定义", path: p, custom: true });
  }
  return sortBrowsers(list, order);
}

/** 按用户的排序偏好排好浏览器列表；偏好里没提到的追加在后面。 */
function sortBrowsers(list, order) {
  const rank = new Map();
  (Array.isArray(order) ? order : []).forEach((p, i) => rank.set(String(p).toLowerCase(), i));
  return list.slice().sort((a, b) => {
    const ra = rank.has(a.path.toLowerCase()) ? rank.get(a.path.toLowerCase()) : 1e6;
    const rb = rank.has(b.path.toLowerCase()) ? rank.get(b.path.toLowerCase()) : 1e6;
    return ra - rb;
  });
}

async function startLogin(ctx) {
  stopLoginPoll();
  set({
    loginPhase: "starting",
    loginMessage: "正在准备登录…",
    error: "",
  });
  try {
    await ensureScripts(ctx);
    const root = await pluginDataDir(ctx);
    if (!root) {
      set({ loginPhase: "error", loginMessage: "读不到插件数据目录" });
      return;
    }
    await writeDoc(ctx, "login-status.json", JSON.stringify({ phase: "starting", message: "starting" }));

    const loginJs = joinPath(root, "scripts", "login.mjs");
    const profile = joinPath(root, "browser-profile");
    const statusFile = joinPath(root, "login-status.json");
    const args = [
      loginJs,
      "--profile",
      profile,
      "--status",
      statusFile,
      "--port",
      String(DEFAULT_CDP_PORT),
      "--timeout",
      "300000",
    ];
    // 用户排好序的浏览器优先级（含自定义路径）；脚本挑第一个存在的。
    const order = mergeBrowsers(store.snap.browsers, store.snap.settings.browserOrder).map((b) => b.path);
    if (order.length) {
      args.push("--prefer", order.join(";"));
    }

    // 浏览器由脚本自己负责在登录成功/超时后关闭；这里用 plugin 生命周期，
    // 万一脚本异常退出、浏览器还挂着，宿主会在插件卸载时一并回收。
    await ctx.bridge.invoke("plugin_exec_spawn", {
      bin: "node",
      args,
      lifecycle: "plugin",
    });

    set({ loginPhase: "waiting", loginMessage: "请在打开的浏览器中登录力扣" });

    const myActivate = activateSeq;
    loginPollTimer = setInterval(() => {
      void (async () => {
        if (myActivate !== activateSeq) {
          stopLoginPoll();
          return;
        }
        const raw = await readDocText(ctx, "login-status.json");
        if (!raw) return;
        let st;
        try {
          st = JSON.parse(raw);
        } catch {
          return;
        }
        const phase = st && st.phase;
        if (phase === "waiting" || phase === "starting") {
          set({
            loginPhase: phase,
            loginMessage: st.message || (phase === "waiting" ? "请在浏览器中完成登录" : "正在启动…"),
          });
          return;
        }
        stopLoginPoll();
        if (phase === "done" && st.ok) {
          const auth = authFromStatus(st);
          if (!auth) {
            set({ loginPhase: "error", loginMessage: "登录结果缺少 session" });
            return;
          }
          // 凭据已经进内存与 storage：这个中转文件没有留着的理由。
          await removeDoc(ctx, "login-status.json");
          await applyAuth(ctx, auth);
          set({
            loginPhase: "done",
            loginMessage: "已登录：" + (auth.username || ""),
            signedIn: true,
            username: auth.username || "",
            error: "",
          });
          showToast("登录成功" + (auth.username ? "：" + auth.username : ""), "ok");
          void loadPlans(ctx);
          return;
        }
        const msg = (st && st.message) || (phase === "cancelled" ? "登录已取消" : "登录失败");
        // 失败/取消也把中转文件清掉：里面可能已经写过半截 session。
        await removeDoc(ctx, "login-status.json");
        set({ loginPhase: phase || "error", loginMessage: msg });
        showToast(msg, "err");
      })();
    }, LOGIN_POLL_MS);
  } catch (error) {
    stopLoginPoll();
    const msg = messageOf(error);
    set({ loginPhase: "error", loginMessage: msg });
    showToast(msg, "err");
  }
}

async function logout(ctx) {
  stopLoginPoll();
  try {
    await ctx.bridge.invoke("plugin_exec_kill", {});
  } catch {
    /* ignore */
  }
  // 中转文件里是登录凭据（session/csrf），读它的轮询可能已经停了，
  // 不能指望别人来删。
  await removeDoc(ctx, "login-status.json");
  // 浏览器 profile 里是 Chrome 的 Cookies 库。不删的话下次登录
  // readAuth() 会直接从残留 cookie 里取回登录态——「退出」是假的。
  try {
    const root = await pluginDataDir(ctx);
    if (root) {
      await withTimeout(
        ctx.bridge.invoke("plugin_exec_run", {
          bin: "node",
          args: [joinPath(root, "scripts", "login.mjs"), "--clean", "--profile", joinPath(root, "browser-profile")],
          timeoutMs: 15000,
        }),
        20000,
        "clean profile",
      );
    }
  } catch {
    /* 删不掉也不能挡住退出：auth 已经从内存与 storage 清掉了 */
  }
  await clearAuth(ctx, { clearData: true });
  set({ ongoing: [], history: [], planDetail: null, question: null, view: "plans" });
  showToast("已退出登录", "ok");
}

async function persistSettings(ctx, patch) {
  const next = { ...store.snap.settings, ...patch };
  set({ settings: next });
  try {
    await ctx.storage.set("settings", next);
  } catch {
    /* ignore */
  }
}

async function loadCatalog(ctx) {
  try {
    if (!ctx.agent || typeof ctx.agent.catalog !== "function") {
      set({ catalog: [], catalogLoaded: true });
      return;
    }
    const cat = await ctx.agent.catalog();
    const engines = Array.isArray(cat && cat.engines) ? cat.engines : Array.isArray(cat) ? cat : [];
    set({ catalog: engines, catalogLoaded: true });
  } catch (error) {
    set({ catalog: [], catalogLoaded: true, solveError: messageOf(error) });
  }
}

function pickEntry(catalog, engineId) {
  const list = Array.isArray(catalog) ? catalog : [];
  if (engineId) {
    const hit = list.find((e) => e && e.engine === engineId);
    if (hit) return hit;
  }
  return list.find((e) => e && e.available !== false) || list[0] || null;
}

/** 可用的排前面，其余按显示名排序；下拉里不会一半禁用项挤在最前。 */
function sortCatalog(list) {
  return (Array.isArray(list) ? list.slice() : []).sort((a, b) => {
    const ai = a && a.available === false ? 1 : 0;
    const bi = b && b.available === false ? 1 : 0;
    if (ai !== bi) return ai - bi;
    return String((a && (a.label || a.engine)) || "").localeCompare(
      String((b && (b.label || b.engine)) || ""),
      "en",
    );
  });
}

function cancelSolve(ctx) {
  const session = activeSolve;
  activeSolve = null;
  solveSeq += 1;
  if (session) {
    session.cancelled = true;
    session.settled = true;
    if (session.timer) clearTimeout(session.timer);
    if (session.off) {
      try {
        session.off();
      } catch {
        /* ignore */
      }
    }
    if (session.runId && ctx && ctx.agent && typeof ctx.agent.interrupt === "function") {
      try {
        ctx.agent.interrupt(session.runId);
      } catch {
        /* ignore */
      }
    }
  }
  set({ solving: false, solveStopped: true });
}

async function startSolve(ctx) {
  const snap = store.snap;
  const q = snap.question;
  if (!q || snap.solving) return;

  const seq = ++solveSeq;
  set({ solving: true, solveText: "", solveError: "", solveStopped: false });

  const contentHtml = q.translatedContent || q.content || "";
  const contentMd = htmlToMarkdown(contentHtml);
  const snippets = Array.isArray(q.codeSnippets) ? q.codeSnippets : [];
  const snip = snippets.find((s) => s && s.langSlug === snap.langSlug) || snippets[0];
  const prompt = buildSolvePrompt({
    title: q.translatedTitle || q.title || snap.questionSlug,
    titleSlug: snap.questionSlug,
    difficulty: q.difficulty,
    contentMd,
    langSlug: snap.langSlug,
    template: snip ? snip.code : "",
    sampleTestCase: q.sampleTestCase || q.exampleTestcases || "",
  });

  if (!snap.catalogLoaded) await loadCatalog(ctx);
  if (seq !== solveSeq) return;

  const entry = pickEntry(store.snap.catalog, store.snap.settings.engine);
  if (!entry) {
    set({ solving: false, solveError: "没有可用引擎，请先在设置里选择" });
    return;
  }
  if (entry.available === false) {
    set({ solving: false, solveError: "所选引擎当前不可用" });
    return;
  }

  const models = (entry.models || []).filter((m) => m && typeof m.id === "string" && m.id.trim());
  const model =
    (store.snap.settings.model && models.some((m) => m.id === store.snap.settings.model)
      ? store.snap.settings.model
      : models[0] && models[0].id) || "";

  const workspace = await pluginDataDir(ctx);
  if (!workspace) {
    set({ solving: false, solveError: "读不到插件数据目录，无法启动 AI" });
    return;
  }

  const session = { seq, runId: "", settled: false, cancelled: false, off: null, timer: null };
  activeSolve = session;
  let text = "";
  let queued = [];

  const finish = (error, finalText) => {
    if (session.settled) return;
    session.settled = true;
    if (session.timer) clearTimeout(session.timer);
    if (session.off) {
      try {
        session.off();
      } catch {
        /* ignore */
      }
    }
    if (activeSolve === session) activeSolve = null;
    if (seq !== solveSeq) return;
    if (error) {
      set({
        solving: false,
        solveText: finalText != null ? finalText : text,
        solveError: messageOf(error),
      });
    } else {
      set({
        solving: false,
        solveText: (finalText != null ? finalText : text) || store.snap.solveText,
        solveStopped: false,
        solveError: "",
      });
    }
  };

  const handleEvent = (event) => {
    if (session.settled || !event || typeof event !== "object") return;
    if (event.kind === "delta") {
      const piece =
        typeof event.data === "object" && event.data
          ? event.data.text || event.data.delta || event.data.content || ""
          : typeof event.data === "string"
            ? event.data
            : "";
      if (!piece) return;
      text += piece;
      if (seq === solveSeq) set({ solveText: text });
      return;
    }
    if (event.kind === "done") {
      const finalText = event.data && typeof event.data.text === "string" ? event.data.text : "";
      finish(null, (finalText || text).trim());
      return;
    }
    if (event.kind === "error") {
      const detail = (event.data && (event.data.message || event.data.error)) || "模型返回了错误";
      finish(new Error(String(detail)));
    }
  };

  try {
    // 订阅必须在 start 之前：宿主可能先推 delta 再 resolve runId。
    session.off = ctx.events.on("agent://" + PLUGIN_ID, (event) => {
      if (!event || typeof event !== "object" || session.settled) return;
      if (!session.runId) {
        queued.push(event);
        if (queued.length > 500) queued.shift();
        return;
      }
      if (event.runId && event.runId !== session.runId) return;
      handleEvent(event);
    });

    session.timer = setTimeout(() => finish(new Error("AI 解题超时，已停止；可复制已生成内容")), AGENT_TIMEOUT_MS);

    const resumeId = store.snap.settings.solveSessionId || "";
    const once = (sessionId) =>
      ctx.agent.start({
        sessionId: sessionId || undefined,
        engine: entry.engine,
        model,
        workspacePath: workspace,
        prompt,
      });

    let started;
    try {
      started = resumeId ? await once(resumeId) : await once("");
    } catch {
      if (resumeId) {
        await persistSettings(ctx, { solveSessionId: "" });
        started = await once("");
      } else {
        throw new Error("启动 AI 失败");
      }
    }

    if (seq !== solveSeq || session.cancelled) {
      // **只清理这一轮自己**，不能调 cancelSolve()：那会 `solveSeq += 1`、
      // 把模块级的 activeSolve 置空并 set({solving:false})。迟到的是旧轮次时，
      // 被打断的恰好是用户刚启动的新一轮（「停止 → 立刻再解题」就能复现）。
      session.settled = true;
      session.cancelled = true;
      if (session.timer) clearTimeout(session.timer);
      if (session.off) {
        try {
          session.off();
        } catch {
          /* ignore */
        }
      }
      if (activeSolve === session) activeSolve = null;
      // start 已经真的跑起来了：宿主那侧的那一轮还在烧 token，得让它停。
      const runId = (started && started.runId) || session.runId || "";
      if (runId && ctx.agent && typeof ctx.agent.interrupt === "function") {
        try {
          ctx.agent.interrupt(runId);
        } catch {
          /* ignore */
        }
      }
      return;
    }
    session.runId = started && started.runId ? started.runId : "";
    if (started && started.sessionId) {
      await persistSettings(ctx, { solveSessionId: started.sessionId });
    }
    const buffered = queued;
    queued = [];
    for (const event of buffered) {
      if (session.runId && event.runId && event.runId !== session.runId) continue;
      handleEvent(event);
    }
  } catch (error) {
    finish(error);
  }
}

async function saveSolutionFile(ctx) {
  const snap = store.snap;
  const code = extractFirstCodeBlock(snap.solveText) || snap.solveText || "";
  if (!code.trim()) {
    showToast("没有可保存的内容", "err");
    return;
  }
  const name = solutionFileName(snap.questionSlug, snap.langSlug);
  const rel = "solutions/" + name;
  try {
    await writeDoc(ctx, rel, code);
    showToast("已写入 " + rel, "ok");
  } catch (error) {
    showToast(messageOf(error), "err");
  }
}

async function copyText(text) {
  const t = String(text || "");
  if (!t) {
    showToast("没有可复制的内容", "err");
    return;
  }
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(t);
      showToast("已复制", "ok");
      return;
    }
  } catch {
    /* fallthrough */
  }
  showToast("复制失败：宿主未提供剪贴板", "err");
}

/* ---------------- UI helpers ---------------- */

function useStore() {
  const R = appCtx.react;
  // useSyncExternalStore：每次渲染都读最新 snap，避免子视图刚挂载时
  // 错过「请求已返回」的那次 set（冒烟里 gql 是同步 mock，特别容易踩）。
  if (typeof R.useSyncExternalStore === "function") {
    return R.useSyncExternalStore(
      (onStoreChange) => store.subscribe(onStoreChange),
      () => store.snap,
    );
  }
  const state = R.useState(store.snap);
  const snap = state[0];
  const setSnap = state[1];
  R.useEffect(() => store.subscribe((s) => setSnap(s)), []);
  return snap;
}

/**
 * 自绘下拉。实现在共用包 `ccgui-plugin-shared/dropdown`，构建期内联到本文件。
 *
 * 原来这里有一份 129 行的本地实现，和 trending / worklog 各写一遍已经漂开：
 * 焦点项用 `is-focus`、选中项用 `is-active`（共用库是 `is-active` + `aria-selected`），
 * 箭头是文本 "▾" 而不是 CSS 边框，且漏了 value / label / check / empty 四条 CSS。
 */
const Dropdown = createDropdown(() => appCtx.react, { prefix: "lc" });
const Segmented = createSegmented(() => appCtx.react, { prefix: "lc" });

// 宿主在设置侧栏会把图标渲染两次，其中一个靠宿主塞进来的 className 里的
// `md:hidden` 隐藏。所以 className 必须原样透传，且**不能写内联 display**——
// 内联样式会压过 md:hidden，结果就是设置页出现两个图标。
function Icon(props) {
  const h = appCtx.react.createElement;
  const size = (props && props.size) || 18;
  const attrs = {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 2,
    strokeLinecap: "round",
    strokeLinejoin: "round",
    "aria-hidden": true,
  };
  if (props && props.className) attrs.className = props.className;
  if (props && props.style) attrs.style = props.style;
  return h(
    "svg",
    attrs,
    h("polyline", { points: "16 18 22 12 16 6" }),
    h("polyline", { points: "8 6 2 12 8 18" }),
  );
}

function ProgressBar(props) {
  const h = appCtx.react.createElement;
  const pct = Math.max(0, Math.min(100, Number(props.percent) || 0));
  return h(
    "div",
    { className: "lc-bar", role: "progressbar", "aria-valuenow": pct },
    h("div", { className: "lc-bar-fill", style: { width: pct + "%" } }),
  );
}

function ToastHost() {
  const h = appCtx.react.createElement;
  const snap = useStore();
  if (!snap.toast) return null;
  return h(
    "div",
    { className: "lc-toast lc-toast--panel" },
    h(
      "div",
      {
        className:
          "lc-toast-line" +
          (snap.toastKind === "ok" ? " lc-toast-ok" : "") +
          (snap.toastKind === "err" ? " lc-toast-err" : ""),
      },
      snap.toast,
    ),
  );
}

function PlanCard(props) {
  const h = appCtx.react.createElement;
  const item = props.item;
  const pct = progressPercent(item.finishedQuestionNum, item.questionNum);
  return h(
    "button",
    {
      type: "button",
      className: "lc-card",
      onClick: () => props.onOpen(item.slug),
    },
    h(
      "div",
      { className: "lc-card-head" },
      h("div", { className: "lc-card-title" }, item.name),
      item.premiumOnly ? h("span", { className: "lc-badge lc-badge-premium" }, "会员") : null,
    ),
    h(
      "div",
      { className: "lc-card-meta" },
      h("span", null, progressLabel(item.finishedQuestionNum, item.questionNum) + " 题"),
      h("span", { className: "lc-card-pct" }, pct + "%"),
    ),
    h(ProgressBar, { percent: pct }),
    item.nextQuestion
      ? h(
          "div",
          { className: "lc-card-next" },
          item.nextQuestion.questionFrontendId ? item.nextQuestion.questionFrontendId + ". " : "",
          item.nextQuestion.title,
        )
      : h("div", { className: "lc-card-next muted" }, "暂无下一题"),
  );
}

function LoginGate(props) {
  const h = appCtx.react.createElement;
  const snap = useStore();
  return h(
    "div",
    { className: "lc-gate" },
    h("h2", { className: "lc-h2" }, "登录力扣账号"),
    h(
      "p",
      { className: "lc-muted" },
      "会打开系统 Chrome / Edge 完成登录（滑块可用），插件只读取 cookie，不会保存密码。",
    ),
    snap.loginPhase === "waiting" || snap.loginPhase === "starting"
      ? h("p", { className: "lc-note" }, snap.loginMessage || "登录进行中…")
      : null,
    snap.loginPhase === "error" || snap.loginPhase === "cancelled"
      ? h("p", { className: "lc-error" }, snap.loginMessage)
      : null,
    h(
      "div",
      { className: "lc-row" },
      h(
        "button",
        {
          type: "button",
          className: "lc-btn lc-btn-primary",
          disabled: snap.loginPhase === "waiting" || snap.loginPhase === "starting",
          onClick: () => props.onLogin(),
        },
        snap.loginPhase === "waiting" || snap.loginPhase === "starting" ? "登录中…" : "登录力扣",
      ),
      h(
        "button",
        {
          type: "button",
          className: "lc-btn",
          onClick: () => appCtx.ui.openSettings(),
        },
        "打开设置",
      ),
    ),
  );
}

function PlansView() {
  const R = appCtx.react;
  const h = R.createElement;
  const snap = useStore();
  const ctx = appCtx;

  R.useEffect(() => {
    if (!snap.authLoaded) return;
    if (!snap.loaded && !snap.loading) void loadPlans(ctx);
  }, [snap.authLoaded]);

  if (!snap.authLoaded) {
    return h(PageFrame, null, h("p", { className: "lc-muted" }, "加载中…"));
  }

  if (!snap.signedIn && !snap.auth.session) {
    return h(
      PageFrame,
      null,
      h(LoginGate, { onLogin: () => startLogin(ctx) }),
      h(ToastHost),
    );
  }

  const list = snap.tab === "HISTORY" ? snap.history : snap.ongoing;

  return h(
    PageFrame,
    null,
    h(
      "div",
      { className: "lc-toolbar" },
      h("div", { className: "lc-title" }, "我的学习计划"),
      h(
        "div",
        { className: "lc-toolbar-right" },
        snap.username
          ? h("span", { className: "lc-user" }, snap.username)
          : h("span", { className: "lc-user muted" }, "未确认登录态"),
        h(
          "button",
          {
            type: "button",
            className: "lc-btn",
            disabled: snap.loading,
            onClick: () => void loadPlans(ctx),
          },
          snap.loading ? "刷新中…" : "刷新",
        ),
      ),
    ),
    snap.error ? h("div", { className: "lc-error-banner" }, snap.error) : null,
    h(Segmented, {
      ariaLabel: "计划类别",
      value: snap.tab,
      onChange: (v) => set({ tab: v }),
      options: [
        { value: "ON_GOING", label: "进行中（" + snap.ongoing.length + "）" },
        { value: "HISTORY", label: "历史（" + snap.history.length + "）" },
      ],
    }),
    snap.loading && !snap.loaded
      ? h("p", { className: "lc-muted" }, "正在拉取计划…")
      : list.length === 0
        ? h(
            "p",
            { className: "lc-muted" },
            snap.tab === "HISTORY" ? "暂无历史计划" : "暂无进行中的计划。可在力扣网站加入学习计划后刷新。",
          )
        : h(
            "div",
            { className: "lc-grid" },
            list.map((item) =>
              h(PlanCard, {
                key: item.id || item.slug,
                item,
                onOpen: (slug) => void loadPlanDetail(ctx, slug),
              }),
            ),
          ),
    h(ToastHost),
  );
}

function PlanDetailView() {
  const R = appCtx.react;
  const h = R.createElement;
  const snap = useStore();
  const ctx = appCtx;
  const detail = snap.planDetail;

  if (snap.planLoading) {
    return h(PageFrame, null, h("p", { className: "lc-muted" }, "加载计划详情…"));
  }
  if (!detail) {
    return h(
      PageFrame,
      null,
      h("button", { type: "button", className: "lc-link", onClick: () => set({ view: "plans" }) }, "← 返回计划列表"),
      snap.error ? h("div", { className: "lc-error-banner" }, snap.error) : h("p", { className: "lc-muted" }, "无详情"),
    );
  }

  const allQs = flattenPlanQuestions(detail);
  const counts = countByStatus(allQs);
  const filtered = filterQuestions(allQs, {
    keyword: snap.keyword,
    status: snap.statusFilter,
    difficulty: snap.difficultyFilter,
  });

  const groups = detail.planSubGroups || [];

  return h(
    PageFrame,
    null,
    h(
      "div",
      { className: "lc-toolbar" },
      h(
        "div",
        { className: "lc-crumb" },
        h(
          "button",
          { type: "button", className: "lc-link", onClick: () => set({ view: "plans", planDetail: null }) },
          "我的计划",
        ),
        h("span", { className: "lc-crumb-sep", "aria-hidden": "true" }, "/"),
        h("span", { className: "lc-crumb-now" }, detail.name || detail.slug),
      ),
    ),
    h(
      "div",
      { className: "lc-filters" },
      h("input", {
        className: "lc-input",
        placeholder: "搜索题号 / 标题",
        value: snap.keyword,
        onChange: (ev) => set({ keyword: ev.target.value }),
      }),
      h(Dropdown, {
        items: [
          { value: "ALL", label: "全部状态" },
          { value: "TO_DO", label: "未做（" + counts.TO_DO + "）" },
          { value: "PAST_SOLVED", label: "已做过（" + counts.PAST_SOLVED + "）" },
        ],
        value: snap.statusFilter,
        onChange: (v) => set({ statusFilter: v }),
      }),
      h(Dropdown, {
        items: [
          { value: "ALL", label: "全部难度" },
          { value: "EASY", label: "简单" },
          { value: "MEDIUM", label: "中等" },
          { value: "HARD", label: "困难" },
        ],
        value: snap.difficultyFilter,
        onChange: (v) => set({ difficultyFilter: v }),
      }),
      h("span", { className: "lc-filter-count" }, filtered.length + " / " + allQs.length),
    ),
    groups.length === 0
      ? h("p", { className: "lc-muted" }, "这个计划里还没有题目。")
      : null,
    groups.map((g) => {
      const qs = filterQuestions(g.questions || [], {
        keyword: snap.keyword,
        status: snap.statusFilter,
        difficulty: snap.difficultyFilter,
      });
      if (!qs.length) return null;
      return h(
        "section",
        { key: g.slug || g.name, className: "lc-group" },
        h("h3", { className: "lc-h3" }, (g.name || g.slug) + "（" + qs.length + "）"),
        h(
          "div",
          { className: "lc-qlist" },
          qs.map((q) =>
            h(
              "button",
              {
                type: "button",
                key: q.titleSlug,
                className: "lc-qrow",
                onClick: () => void loadQuestion(ctx, q.titleSlug),
              },
              h(
                "span",
                {
                  className:
                    "lc-badge " +
                    (q.status === "PAST_SOLVED" ? "lc-badge-done" : "lc-badge-todo"),
                },
                q.status === "PAST_SOLVED" ? "已做" : "未做",
              ),
              h(
                "span",
                {
                  className:
                    "lc-diff lc-diff-" + String(q.difficulty || "").toLowerCase(),
                },
                q.difficulty === "EASY" ? "简" : q.difficulty === "HARD" ? "难" : "中",
              ),
              h(
                "span",
                { className: "lc-qtitle" },
                (q.questionFrontendId ? q.questionFrontendId + ". " : "") +
                  (q.translatedTitle || q.title || q.titleSlug),
              ),
            ),
          ),
        ),
      );
    }),
    h(ToastHost),
  );
}

function QuestionView() {
  const R = appCtx.react;
  const h = R.createElement;
  const snap = useStore();
  const ctx = appCtx;
  const q = snap.question;

  if (snap.questionLoading) {
    return h(PageFrame, null, h("p", { className: "lc-muted" }, "加载题面…"));
  }
  if (!q) {
    return h(
      PageFrame,
      null,
      h(
        "button",
        {
          type: "button",
          className: "lc-link",
          onClick: () => set({ view: snap.planSlug ? "plan" : "plans" }),
        },
        "← 返回",
      ),
      snap.error ? h("div", { className: "lc-error-banner" }, snap.error) : null,
    );
  }

  const snippets = Array.isArray(q.codeSnippets) ? q.codeSnippets : [];
  const snip = snippets.find((s) => s && s.langSlug === snap.langSlug) || snippets[0];
  const activeLang = (snip && snip.langSlug) || snap.langSlug;
  const contentMd = htmlToMarkdown(q.translatedContent || q.content || "");
  const langItems = snippets.map((s) => ({
    value: s.langSlug,
    label: s.lang || langLabel(s.langSlug),
  }));
  const editable = q.enableRunCode !== false;
  const signedIn = Boolean(snap.signedIn || snap.auth.session);
  const canJudge = signedIn && editable && Boolean(snap.codeText && snap.codeText.trim()) && !snap.judgeRunning;
  const r = snap.judgeResult;

  // 两栏可以各自折叠，但**不允许同时折叠**——都折了整页只剩两条标题，
  // 既看不出这题是什么、也没法写代码。
  //
  // 互斥靠「交换」而不是「禁用」：另一栏折着时点这一栏的折叠按钮，
  // 效果是把折叠挪过去（展开对方、折起自己）。如果直接禁用按钮，
  // 用户想换栏折叠就得先展开再折，多一下；而且禁用态看起来像坏了。
  const descCollapsed = Boolean(snap.descCollapsed);
  const codeCollapsed = Boolean(snap.codeCollapsed);
  const togglePane = (key, other) => {
    const next = !snap[key];
    if (next && snap[other]) {
      set({ [key]: true, [other]: false });
      return;
    }
    set({ [key]: next });
  };
  const paneToggleTitle = (collapsed, otherCollapsed, label) => {
    if (collapsed) return "展开" + label;
    if (otherCollapsed) return "折叠" + label + "（会同时展开另一栏）";
    return "折叠" + label;
  };
  const officialUrl = "https://leetcode.cn/problems/" + (snap.questionSlug || q.titleSlug || "") + "/";

  return h(
    SplitFrame,
    null,
    // ① 工具条：面包屑 + 难度/话题标签 + 官网链接（题目页整页不滚，两栏各滚）
    h(
      "div",
      { className: "lc-toolbar lc-toolbar-flat" },
      h(
        "div",
        { className: "lc-crumb" },
        h(
          "button",
          {
            type: "button",
            className: "lc-link",
            onClick: () =>
              set({
                view: snap.planDetail ? "plan" : "plans",
                question: null,
                solveText: "",
                solveError: "",
              }),
          },
          snap.planDetail ? snap.planDetail.name || "计划" : "我的计划",
        ),
        h("span", { className: "lc-crumb-sep", "aria-hidden": "true" }, "/"),
        h(
          "span",
          { className: "lc-crumb-now" },
          (q.questionFrontendId ? q.questionFrontendId + ". " : "") +
            (q.translatedTitle || q.title || snap.questionSlug),
        ),
      ),
      h(
        "div",
        { className: "lc-qhead-tags" },
        q.difficulty
          ? h(
              "span",
              { className: "lc-tag lc-tag-" + String(q.difficulty).toLowerCase() },
              q.difficulty === "EASY" ? "简单" : q.difficulty === "HARD" ? "困难" : "中等",
            )
          : null,
        Array.isArray(q.topicTags)
          ? q.topicTags.slice(0, 3).map((t) =>
              h("span", { key: t.slug || t.name, className: "lc-tag" }, t.translatedName || t.name),
            )
          : null,
        // 官网原题页：题解、官方测试用例、提交记录都在那边，插件里看不到。
        // 用 <a> 而不是按钮 —— 与反馈区的 Issue 链接同一做法，宿主会交给系统浏览器。
        h(
          "a",
          {
            className: "lc-official",
            href: officialUrl,
            target: "_blank",
            rel: "noreferrer noopener",
            title: "在浏览器里打开力扣原题页（题解、测试用例、提交记录）",
          },
          "官网原题",
          h("span", { className: "lc-official-arrow", "aria-hidden": "true" }, "↗"),
        ),
      ),
    ),
    // ② 左右分区：左题面（含 AI 解题），右代码。
    // 折叠不是「宽度切到 44px」——那只是把内容藏起来，栏头还得留在原地。
    // 这里把折掉的那栏宽度收成 0，栏头竖排成一条贴着边的窄条（写作
    // writing-mode: vertical-rl），正文整块不渲染，另一栏自然吃满剩余宽度。
    h(
      "div",
      {
        className:
          "lc-split-body" +
          (descCollapsed ? " is-desc-collapsed" : "") +
          (codeCollapsed ? " is-code-collapsed" : ""),
      },
      h(
        "section",
        {
          className: "lc-pane lc-pane-desc" + (descCollapsed ? " is-collapsed" : ""),
          "aria-label": "题目描述",
        },
        h(
          "div",
          { className: "lc-pane-head" },
          h(
            "button",
            {
              type: "button",
              className: "lc-pane-toggle",
              "aria-expanded": descCollapsed ? "false" : "true",
              title: paneToggleTitle(descCollapsed, codeCollapsed, "题面"),
              onClick: () => togglePane("descCollapsed", "codeCollapsed"),
            },
            h("span", { className: "lc-pane-title" }, "题目描述"),
            h("span", { className: "lc-pane-caret", "aria-hidden": "true" }),
          ),
        ),
        h(
          "div",
          { className: "lc-pane-scroll" },
          h(
            "div",
            // 限宽放在这个内层容器上，一条规则同时管住题面、错误横幅和 AI 解题区。
            // 之前分别给 .lc-md-desc / .lc-solve 写 max-width + margin:auto，两块
            // 各算各的：题面那条又被后面的 .lc-md 覆盖掉，只剩题面一栏时左贴边、
            // AI 解题区居中，错开 19px。限宽只该有一处真相。
            { className: "lc-desc-inner" },
            h("div", { className: "lc-md lc-md-desc" }, renderMd(h, contentMd, "lc")),
            snap.solveError ? h("div", { className: "lc-error-banner" }, snap.solveError) : null,
          h(
            "div",
            { className: "lc-solve" },
            h(
              "div",
              { className: "lc-solve-head" },
              h(
                "div",
                { className: "lc-solve-title" },
                h("h3", { className: "lc-h3" }, "AI 解题"),
                h(
                  "p",
                  { className: "lc-solve-desc" },
                  "把题面和当前语言模板交给本机 AI 生成解法。不会自动提交，要交到力扣需自己在右栏点「提交」。",
                ),
              ),
              h(
                "div",
                { className: "lc-solve-actions" },
                h(
                  "button",
                  {
                    type: "button",
                    className: "lc-btn",
                    disabled: snap.solving,
                    onClick: () => void startSolve(ctx),
                  },
                  snap.solving ? "AI 解题中…" : "让 AI 解这道题",
                ),
                snap.solving
                  ? h(
                      "button",
                      { type: "button", className: "lc-btn", onClick: () => cancelSolve(ctx) },
                      "停止",
                    )
                  : null,
              ),
            ),
            snap.solveText || snap.solving
              ? h(
                  "div",
                  { className: "lc-solve-out" },
                  h(
                    "h4",
                    { className: "lc-solve-out-title" },
                    snap.solveStopped ? "AI 题解（已停止）" : "AI 题解",
                  ),
                  h(
                    "div",
                    { className: "lc-md" },
                    renderMd(h, snap.solveText || "…", "lc"),
                  ),
                  h(
                    "div",
                    { className: "lc-row" },
                    h(
                      "button",
                      {
                        type: "button",
                        className: "lc-btn",
                        onClick: () =>
                          void copyText(extractFirstCodeBlock(snap.solveText) || snap.solveText),
                      },
                      "复制代码",
                    ),
                    h(
                      "button",
                      {
                        type: "button",
                        className: "lc-btn",
                        onClick: () => void saveSolutionFile(ctx),
                      },
                      "写入插件目录",
                    ),
                  ),
                )
              : null,
            ),
          ),
        ),
      ),
      h(
        "section",
        {
          className: "lc-pane lc-pane-code" + (codeCollapsed ? " is-collapsed" : ""),
          "aria-label": "代码",
        },
        h(
          "div",
          { className: "lc-pane-head" },
          h(
            "button",
            {
              type: "button",
              className: "lc-pane-toggle",
              "aria-expanded": codeCollapsed ? "false" : "true",
              title: paneToggleTitle(codeCollapsed, descCollapsed, "代码"),
              onClick: () => togglePane("codeCollapsed", "descCollapsed"),
            },
            h("span", { className: "lc-pane-title" }, "代码"),
            h("span", { className: "lc-pane-caret", "aria-hidden": "true" }),
          ),
          langItems.length
            ? h(Dropdown, {
                items: langItems,
                value: activeLang,
                onChange: (v) => selectLang(snippets, v),
              })
            : null,
        ),
        h(
          "div",
          { className: "lc-pane-scroll" },
          h(CodeEditor, {
            value: snap.codeText || "",
            langSlug: activeLang,
            textareaProps: {
              spellCheck: false,
              placeholder: "在这里写代码，或先点「恢复模板」",
              "aria-label": "代码编辑器",
              onChange: (ev) => set({ codeText: ev.target.value }),
            },
          }),
          h(
            "div",
            { className: "lc-row lc-row-tight" },
            h(
              "button",
              {
                type: "button",
                className: "lc-btn",
                onClick: () => set({ codeText: snip && snip.code ? snip.code : "" }),
              },
              "恢复模板",
            ),
            h(
              "button",
              {
                type: "button",
                className: "lc-btn",
                onClick: () => void copyText(snap.codeText),
              },
              "复制代码",
            ),
            h(
              "button",
              {
                type: "button",
                className: "lc-btn lc-btn-primary",
                disabled: !canJudge,
                title: !signedIn ? "先登录力扣" : editable ? "" : "这道题不支持在线运行",
                onClick: () => void runJudge(ctx, "test"),
              },
              snap.judgeRunning && snap.judgeKind === "test"
                ? snap.judgePhase === "polling"
                  ? "判题中…"
                  : "提交中…"
                : "运行测试用例",
            ),
            h(
              "button",
              {
                type: "button",
                className: "lc-btn",
                disabled: !canJudge,
                title: !signedIn ? "先登录力扣" : editable ? "" : "这道题不支持在线提交",
                onClick: () => void runJudge(ctx, "submit"),
              },
              snap.judgeRunning && snap.judgeKind === "submit"
                ? snap.judgePhase === "polling"
                  ? "判题中…"
                  : "提交中…"
                : "提交",
            ),
            snap.judgeRunning
              ? h(
                  "button",
                  { type: "button", className: "lc-btn", onClick: () => cancelJudge() },
                  "取消",
                )
              : null,
          ),
          snap.judgeError ? h("div", { className: "lc-error-banner" }, snap.judgeError) : null,
          r ? judgeResultPanel(h, r) : null,
        ),
      ),
    ),
    h(ToastHost),
  );
}

/** 判题结果面板：状态行 + 通过数 + 运行/内存 + 出错时的对比与 stdout。 */
function judgeResultPanel(h, r) {
  const pct = (v) => (v == null ? "" : "，超过 " + v.toFixed(1) + "% 的提交");
  const rows = [];

  rows.push(
    h(
      "div",
      { className: "lc-judge-head" },
      h(
        "span",
        { className: "lc-judge-state " + (r.ok ? "is-ok" : "is-bad") },
        r.state || (r.ok ? "通过" : "未通过"),
      ),
      r.total > 0
        ? h("span", { className: "lc-judge-count" }, r.passed + " / " + r.total + " 个用例通过")
        : null,
    ),
  );

  if (r.ok && (r.runtime || r.memory)) {
    rows.push(
      h(
        "p",
        { className: "lc-judge-meta" },
        [r.runtime ? "运行 " + r.runtime + pct(r.runtimePercentile) : "", r.memory ? "内存 " + r.memory + pct(r.memoryPercentile) : ""]
          .filter(Boolean)
          .join(" · "),
      ),
    );
  }

  if (r.compileError) {
    rows.push(h("h4", { className: "lc-judge-sub" }, "编译错误"));
    rows.push(h("pre", { className: "lc-code" }, r.compileError));
  }

  if (!r.ok && r.testcase) {
    rows.push(h("h4", { className: "lc-judge-sub" }, "出错的用例"));
    rows.push(h("pre", { className: "lc-code" }, r.testcase));
  }
  if (!r.ok && r.answer) {
    rows.push(h("h4", { className: "lc-judge-sub" }, "你的输出"));
    rows.push(h("pre", { className: "lc-code" }, r.answer));
  }
  if (!r.ok && r.expected) {
    rows.push(h("h4", { className: "lc-judge-sub" }, "期望输出"));
    rows.push(h("pre", { className: "lc-code" }, r.expected));
  }
  if (r.stdout) {
    rows.push(h("h4", { className: "lc-judge-sub" }, "标准输出"));
    rows.push(h("pre", { className: "lc-code" }, r.stdout));
  }

  return h("div", { className: "lc-judge " + (r.ok ? "is-ok" : "is-bad") }, rows);
}

/**
 * 中心面板的根骨架：外层负责撑满并被裁切，内层负责滚动。
 *
 * **为什么必须有这一层**：宿主给中心面板的高度是固定的（和 trending /
 * workspace-config 一样），内容超出后不会自己滚。原来只有 `min-height: 100%`，
 * 没有任何高度约束、也没有滚动容器，结果就是**超出面板的部分直接被裁掉、无法滚动**。
 *
 * 内层滚动区的另一个作用是：`margin: 0 auto` 的限宽放在滚动内容上，
 * 而不是放在被宿主拉伸的根上——根若是 flex item，`auto` 外边距会让它
 * 按内容收缩（shrink-to-fit），宽屏下卡片反而被挤成单列。
 */
function PageFrame(props) {
  const h = appCtx.react.createElement;
  return h(
    "div",
    { className: "lc-root" },
    h("div", { className: "lc-scroll" }, h("div", { className: "lc-page" }, props.children)),
  );
}

/**
 * 题目页专用的骨架：整页不滚，两栏各自滚。
 *
 * 为什么不能复用 PageFrame：力扣官网的题面页是「左题面 / 右代码」，两栏高度
 * 独立。用外层滚动 + 内层两栏的话，读完长题面往下滑，右边的编辑器会跟着滑走，
 * 写代码时看不到题面——那就白分区了。
 *
 * 结构上仍是「撑满 + 裁切 + 内层滚动」，只是滚动容器下移到了两个 pane 里，
 * 所以 `.lc-root` / `.lc-scroll` 那两层的约束一条都不能少。工具条固定在顶部
 * 不参与滚动（`.lc-toolbar-flat` 在 split-body 之外）。
 */
function SplitFrame(props) {
  const h = appCtx.react.createElement;
  return h(
    "div",
    { className: "lc-root lc-root-split" },
    h("div", { className: "lc-page lc-page-split" }, props.children),
  );
}

/**
 * 渲染 Markdown，并把代码块换成带语法高亮的版本。
 *
 * `renderMarkdown` 没有代码块钩子（只有 `extraInline` 管纯文本节点），所以
 * 不能直接给它加高亮。但它的返回值与 `markdownBlocks()` **严格一一对应**
 * （`blocks.map` 逐项输出，非代码块也一定会产出元素），因此可以按下标对位替换：
 * 只有 `{type:"code"}` 那个位置换成我们自己的高亮 `<pre>`，其余原样复用。
 *
 * 这样既不用改共用包，也不会重复实现 Markdown 的解析与行内渲染——
 * 表格、列表、引用块的排版仍然走共用层，和另外两个插件的产物完全一致。
 */
function renderMd(h, text, prefix) {
  const nodes = renderMarkdown(h, text, { prefix });
  const blocks = markdownBlocks(text);
  if (!Array.isArray(nodes) || nodes.length !== blocks.length) return nodes;
  return nodes.map((node, i) => {
    const b = blocks[i];
    if (!b || b.type !== "code") return node;
    return h(
      "pre",
      { key: node && node.props ? node.props.key : prefix + "hl" + i, className: prefix + "-md-pre " + prefix + "-hl-block" },
      h("code", { className: "language-" + (b.lang || "") }, highlightNodes(h, b.text, b.lang, prefix)),
    );
  });
}

/** token 数组 → 带类名的节点。plain / punct 不套 span，少一层 DOM。 */
function highlightNodes(h, code, langSlug, prefix) {
  const toks = highlightTokens(code, langSlug);
  const out = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.type === "plain" || t.type === "punct") out.push(t.text);
    else out.push(h("span", { key: "t" + i, className: prefix + "-hl-" + t.type }, t.text));
  }
  return out;
}

/**
 * 光标在着色层里的像素坐标。
 *
 * 补全弹层要贴着光标出现，可浏览器没有「给我 textarea 光标的坐标」的 API。
 * 好在编辑器本来就把同一段文字渲染了一份在 `<pre>` 里（着色层），字号、行高、
 * padding、tab-size 与 textarea 逐字一致（见 .lc-code-skin），所以直接在
 * 这一层里量：按字符偏移走文本节点，用折叠的 Range 取矩形。
 *
 * 返回的坐标以 `<pre>` 左上角为原点——它 `position: absolute; inset: 0`，
 * 和 `.lc-code-body` 的盒子完全重合，可以直接拿来给弹层做绝对定位。
 * 量不出来时返回 null，调用方退回默认位置，不能因为定位失败就不弹。
 */
function caretPointInPre(pre, offset) {
  try {
    const doc = pre.ownerDocument;
    // 4 就是 NodeFilter.SHOW_TEXT；这里不能引用宿主全局（可能没有 DOM 常量）。
    const walker = doc.createTreeWalker(pre, 4, null);
    let remaining = Math.max(0, offset);
    let hit = null;
    let node = walker.nextNode();
    while (node) {
      const len = node.nodeValue ? node.nodeValue.length : 0;
      if (remaining <= len) {
        hit = { node, at: remaining };
        break;
      }
      remaining -= len;
      node = walker.nextNode();
    }
    if (!hit) return null;

    const range = doc.createRange();
    range.setStart(hit.node, hit.at);
    range.collapse(true);
    const rects = range.getClientRects ? range.getClientRects() : null;
    const r = rects && rects.length ? rects[0] : null;
    if (!r) return null;
    const base = pre.getBoundingClientRect();
    // 容器尺寸一并带出来：弹层在底部要翻到光标上方、靠右时要往左收，
    // 否则被 .lc-code-wrap 的 overflow: hidden 裁掉一截。
    const pod = pre.parentElement;
    return {
      x: r.left - base.left,
      y: r.top - base.top,
      h: r.height || 20,
      podH: pod ? pod.clientHeight : 0,
      podW: pod ? pod.clientWidth : 0,
    };
  } catch (e) {
    return null;
  }
}

/** 弹层定位。默认落在光标右下，底部放不下就翻到光标上方。 */
const COMP_W = 248;
function compPosStyle(pos, count) {
  const ITEM_H = 26;
  const CHROME = 10; // 上下 padding + 边框
  // 还没量到光标坐标：先占位但不显示。若这里返回一个兜底坐标，弹层会在
  // 左上角闪一帧再跳到光标处——用户看到的就是「弹两下」。
  if (!pos) return { left: 0, top: 0, visibility: "hidden" };
  const est = (count || 5) * ITEM_H + CHROME;
  const room = pos.podH || 0;
  const below = pos.y + pos.h + 2;
  // 右边贴边时往左收，不让弹层溢出代码区被裁掉。
  const left = pos.podW ? Math.max(0, Math.min(pos.x, pos.podW - COMP_W - 6)) : Math.max(0, pos.x);
  const top = room && below + est > room && pos.y - est - 2 >= 0
    ? Math.max(0, pos.y - est - 2)
    : below;
  return { left, top };
}

/** 候选来源的中文短标签，显示在每一行最左边。 */
function compKindLabel(kind) {
  if (kind === "function") return "内置";
  if (kind === "keyword") return "关键字";
  if (kind === "literal") return "常量";
  return "变量";
}

/**
 * 代码编辑器：行号栏 + 下层高亮 `<pre>` + 上层透明 `textarea` 叠层。
 *
 * 原生 `textarea` 不能给局部文字染色，所以**必须**叠两层：下层负责颜色，
 * 上层负责输入与光标（`color: transparent` + `caret-color` 让文字透明但光标可见）。
 *
 * 两层的以下属性必须**完全一致**，差一点就会错行（下层字比上层宽一个像素，
 * 光标就慢慢偏离文字）：
 *   font-family / font-size / line-height / padding / letter-spacing / tab-size /
 *   white-space / word-break / border-width / box-sizing
 * 这些全部落在 CSS 的 `.lc-code-skin` 上，两层共用同一个类，不各写一遍。
 *
 * 滚动也由上层 textarea 负责（它自带滚动），下层用 `position: absolute; inset: 0`
 * 并被 `overflow: hidden` 裁切。两层同步靠「上下层同尺寸 + textarea 滚动时下层
 * 跟着 translate」——见 `onScroll`。不做这一句，代码一长下层就和光标错位。
 *
 * 编辑增强（Tab 缩进、回车保持缩进、括号配对）的算法在 `src/lib/editor.mjs`，
 * 补全的候选与替换在 `src/lib/complete.mjs`；这里只做三件事：读 textarea 的
 * 选区、调纯函数、写回并复位光标。
 * 受控 textarea 每次 value 变化都会把光标甩到末尾，所以改完必须显式 setSelectionRange。
 */
function CodeEditor(props) {
  const R = appCtx.react;
  const h = R.createElement;
  const ref = R.useRef(null);
  const taRef = R.useRef(null);
  const linesRef = R.useRef(null);
  const value = String(props.value || "");
  const langSlug = props.langSlug || "";
  const tp = props.textareaProps || {};

  // 当前行（1 起），0 表示还没定位过。只用于高亮行号，不进 store：
  // 它随光标每动一下都变，放 store 会让整棵树每按一次方向键重渲染。
  const [activeLine, setActiveLine] = R.useState(0);

  /**
   * 补全弹层状态。
   *
   * `items` 为空时就是关闭。没有单独的 open 标记：空列表本身已经表达了
   * 「不显示」，少一个状态就少一处不一致。
   * `pos` 是相对 `.lc-code-body` 的像素坐标，null 时按光标下方兜底。
   * `index` 是当前高亮项，永远夹在 [0, items.length-1] 内。
   */
  const [comp, setComp] = R.useState(null);
  // 事件回调里读最新值用。`acceptCompletion` 既被键盘调、也被弹层自己的
  // mousedown 调，后者是上一轮渲染留下的闭包——不借助 ref 会拿到过期列表。
  const compRef = R.useRef(null);
  compRef.current = comp;

  const tokens = highlightTokens(value, langSlug);
  const spans = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === "plain" || t.type === "punct") spans.push(t.text);
    else spans.push(h("span", { key: "t" + i, className: "lc-hl-" + t.type }, t.text));
  }

  const lines = splitLines(value);

  const syncScroll = (ev) => {
    const pre = ref.current;
    const el = ev && ev.target;
    if (!el) return;
    if (pre) {
      pre.scrollTop = el.scrollTop;
      pre.scrollLeft = el.scrollLeft;
    }
    // 行号列跟着纵向滚，横向不滚（行号永远贴左边）。
    const ln = linesRef.current;
    if (ln) ln.style.transform = "translateY(" + -el.scrollTop + "px)";
  };

  const updateActiveLine = (el) => {
    if (!el) return;
    const pos = caretPosition(el.value, el.selectionStart);
    setActiveLine((prev) => (prev === pos.line ? prev : pos.line));
  };

  /**
   * 按当前光标重算候选。有选区时不补——用户正在选东西，弹层会挡住选区。
   *
   * `fromTextChange` 区分两种触发：改了文字 / 只挪了光标。
   * 用户按 Esc 主动关掉后（`dismissed`），只挪光标不该把它重新弹出来；
   * 一旦继续打字（onChange），就认为他想补了，恢复。
   */
  const dismissed = R.useRef(false);
  // 接受候选后会显式 setSelectionRange，浏览器会顺带派发一次 select 事件。
  // 那次不该被当成「用户挪了光标」重新开弹层——否则补完一个词，弹层又跳出来。
  const justApplied = R.useRef(false);
  const refreshCompletion = (el, fromTextChange) => {
    if (!el) {
      setComp(null);
      return;
    }
    if (fromTextChange) {
      dismissed.current = false;
      justApplied.current = false;
    } else if (dismissed.current) {
      return;
    } else if (justApplied.current) {
      justApplied.current = false;
      return;
    }
    if (el.selectionStart !== el.selectionEnd) {
      if (compRef.current) setComp(null);
      return;
    }
    const items = completions({
      text: String(el.value || ""),
      caret: el.selectionStart,
      langSlug,
      limit: 10,
    });
    if (!items.length) {
      if (compRef.current) setComp(null);
      return;
    }
    // 位置这里**不量**：此刻 React 还没把新文字写进着色层，pre 里还是上一帧
    // 的内容，按新光标偏移去量会落到旧文本外面、量出 null。位置留空，
    // 由下面的 useEffect 在渲染结束后补上。
    const caret = el.selectionStart;
    setComp((prev) => {
      // 候选没变就不重建对象，免得一次无关的按键把用户选中的项冲回第一条。
      const same = prev && prev.caret === caret && prev.items.length === items.length &&
        prev.items.every((x, i) => x.label === items[i].label && x.kind === items[i].kind);
      const index = same ? prev.index : 0;
      // pos 原样带过去：它里面存着「量这个坐标时的 caret」，渲染时对不上就
      // 先藏起来。直接清成 null 也行，但那样每敲一个字符都要等 layout
      // effect 才显示，弹层会闪一下。
      return { items, index, caret, pos: prev ? prev.pos : null };
    });
  };

  // 每次渲染后按当前光标重测位置。**必须 useLayoutEffect**：它在浏览器绘制
  // 前同步跑完，弹层第一次出现就已经在光标旁。三个细节：
  //   1. 量出的 pos 里带上 caret，渲染时 caret 对不上就先 visibility:hidden。
  //      上一帧的坐标是上一帧文字的，拿来画这一帧会「先在旧位置闪一下再跳」。
  //   2. 位置没变就不 setState，免得每帧多一次渲染。
  //   3. 不只在首次量：打字时光标在动，旧坐标立刻过期。
  const useIsoLayout = R.useLayoutEffect || R.useEffect;
  useIsoLayout(() => {
    if (!comp) return;
    const pre = ref.current;
    if (!pre) return;
    const pt = caretPointInPre(pre, comp.caret);
    if (!pt) return;
    setComp((prev) => {
      if (!prev || prev.caret !== comp.caret) return prev;
      const p = prev.pos;
      // 坐标没变就不返回新对象。这一条是防死循环的关键：layout effect 里
      // setState 会再触发一次渲染，如果每次都换新对象就会无限循环（React #185）。
      if (p && p.caret === comp.caret && p.x === pt.x && p.y === pt.y && p.h === pt.h) return prev;
      return Object.assign({}, prev, { pos: Object.assign({ caret: comp.caret }, pt) });
    });
  }, [value, comp]);

  /** 接受第 i 条候选。 */
  const acceptCompletion = (i) => {
    const cur = compRef.current;
    const el = taRef.current;
    if (!cur || !el) return false;
    const item = cur.items[i];
    if (!item) return false;
    const r = applyCompletion(String(el.value || ""), el.selectionStart, item);
    dismissed.current = false;
    justApplied.current = true;
    setComp(null);
    apply(r.text, r.caret, r.caret);
    return true;
  };

  /**
   * 把「新文本 + 目标选区」交出去，并在渲染后复位光标。
   *
   * 受控 textarea 改 value 之后，浏览器把光标甩到末尾——所以必须显式
   * `setSelectionRange`。时机选在 `useEffect` 里（依赖 value），而不是
   * 这里同步设置：React 还没把新 value 写进 DOM，同步设的选区会被下一次
   * 渲染冲掉。
   */
  const pending = R.useRef(null);
  const apply = (nextText, start, end) => {
    // 文本没变就别记 pending。受控 textarea 的父组件不会因此重渲染，
    // 下面那个 effect 也就不执行——pending 会一直留着，等用户敲下一个
    // 字符时才被触发，把光标强行拉回这里。典型触发：空行上按 Tab
    // （indentSelection 不给空行加缩进）、无缩进行按 Shift+Tab。
    if (nextText !== value) {
      pending.current = caretRange(start, end);
    } else {
      // 文本没变但光标该动（例如 Tab 在空行上），同步设一次就够了：
      // 没有渲染在途，不会被冲掉。
      const el = taRef.current;
      if (el) {
        el.setSelectionRange(start, end);
        updateActiveLine(el);
      }
      return;
    }
    if (typeof tp.onChange === "function") tp.onChange({ target: { value: nextText } });
  };
  R.useEffect(() => {
    const target = pending.current;
    const el = taRef.current;
    if (!target || !el) return;
    pending.current = null;
    el.setSelectionRange(target.start, target.end);
    updateActiveLine(el);
  }, [value]);

  const onKeyDown = (ev) => {
    const el = ev.target;
    if (!el || el !== taRef.current) return;
    // 中文输入法还在组字时，Enter / Tab / 括号这些键是「上屏」「选候选」，
    // 不是编辑动作。误当换行会凭空多插一行缩进，误当括号配对会吃掉候选。
    // 宿主的要在 Chromium 上派发合成期 keydown，所以这一条必须前置。
    if (ev.isComposing || ev.keyCode === 229) return;
    const text = String(el.value || "");
    const start = el.selectionStart;
    const end = el.selectionEnd;

    // ---- 补全弹层开着时的按键优先 ----
    // 顺序很重要：Tab / Enter 这时候是「接受候选」，不是缩进 / 换行；
    // 上下键在候选里移动，不是挪光标。Esc 先关弹层、不动光标。
    const cur = compRef.current;
    if (cur && cur.items.length) {
      if (ev.key === "Escape") {
        ev.preventDefault();
        dismissed.current = true;
        setComp(null);
        return;
      }
      if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
        ev.preventDefault();
        const step = ev.key === "ArrowDown" ? 1 : -1;
        setComp((prev) => {
          if (!prev) return prev;
          const n = prev.items.length;
          // 用 Object.assign 展开而不是重建对象：`caret` 必须留着。
          // 漏掉它的话，渲染时 `pos.caret === comp.caret` 判不过，弹层会被
          // 设成 visibility:hidden——看着就是「上下键没反应」。
          return Object.assign({}, prev, { index: (prev.index + step + n) % n });
        });
        return;
      }
      // Enter / Tab 接受；带 Shift 或 Ctrl 时不抢——Shift+Tab 是反缩进，
      // Ctrl+Enter 是别处可能绑的快捷键，都不该被补全吞掉。
      if ((ev.key === "Tab" || ev.key === "Enter") && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey) {
        ev.preventDefault();
        acceptCompletion(cur.index);
        return;
      }
    }

    // Tab / Shift+Tab：缩进或反缩进。**必须拦掉默认行为**，否则焦点会
    // 跳出编辑器——去写代码的人按 Tab 十有八九是想缩进，不是想换控件。
    if (ev.key === "Tab" && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      ev.preventDefault();
      const r = indentSelection(text, start, end, ev.shiftKey);
      apply(r.text, r.start, r.end);
      return;
    }

    // 回车：保持缩进；光标夹在 `{}` 中间时拆成三行。
    if (ev.key === "Enter" && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      ev.preventDefault();
      const r = indentOnEnter(text, start, end);
      apply(r.text, r.caret, r.caret);
      return;
    }

    // 收尾括号 / 引号：右边正好是同一个字符时直接跳过去，不再插一个。
    if (ev.key === ")" || ev.key === "]" || ev.key === "}" || ev.key === '"' || ev.key === "'" || ev.key === "`") {
      if (start === end) {
        const jump = skipOverClose(text, start, ev.key);
        if (jump != null) {
          ev.preventDefault();
          el.setSelectionRange(jump, jump);
          updateActiveLine(el);
        }
      }
      return;
    }

    // 开括号 / 引号：自动补配对。
    if (ev.key === "(" || ev.key === "[" || ev.key === "{" || ev.key === '"' || ev.key === "'" || ev.key === "`") {
      // 有选区时浏览器会用输入字符替换选区，此时不该补配对。
      if (start !== end) return;
      const r = autoPair(text, start, ev.key);
      if (r) {
        ev.preventDefault();
        apply(r.text, r.caret, r.caret);
      }
    }
  };

  return h(
    "div",
    { className: "lc-code-wrap" },
    // 行号列：与文本层同字号行高，自己纵向滚动跟随。
    h(
      "div",
      { className: "lc-gutter", "aria-hidden": "true" },
      h(
        "div",
        { className: "lc-gutter-inner", ref: linesRef },
        lines.map((_, i) =>
          h(
            "div",
            { key: "ln" + i, className: "lc-line-no" + (i + 1 === activeLine ? " is-active" : "") },
            String(i + 1),
          ),
        ),
      ),
    ),
    h(
      "div",
      { className: "lc-code-body" },
      h(
        "pre",
        { className: "lc-code-skin lc-code-view", ref, "aria-hidden": "true" },
        // 结尾补一个换行，否则最后一行在 textarea 里还有一行的高度、下层却已经到底
        h("code", null, spans, value.endsWith("\n") ? "​" : ""),
      ),
      h(
        "textarea",
        Object.assign({}, tp, {
          className: "lc-code-skin lc-code-input",
          value,
          ref: taRef,
          rows: 18,
          spellCheck: false,
          autoComplete: "off",
          // 不软换行：下层 <pre> 是 white-space: pre，长行不折。textarea 若软换行，
          // 同一段文字两层折在不同位置，颜色会一路跑偏。CSS 里同一条规则对两层
          // 都生效（共用 .lc-code-skin），这里不需要额外的 wrap 属性。
          onScroll: syncScroll,
          onKeyDown,
          onChange: (ev) => {
            if (typeof tp.onChange === "function") tp.onChange(ev);
            updateActiveLine(ev.target);
            refreshCompletion(ev.target, true);
          },
          // 光标动了但文字没变：上下左右、点选、Home/End 都走这里。
          // 不在这里重算的话，补全弹层会停在旧位置。
          onSelect: (ev) => {
            updateActiveLine(ev.target);
            refreshCompletion(ev.target, false);
          },
          onBlur: () => setComp(null),
          onKeyUp: (ev) => updateActiveLine(ev.target),
          onFocus: (ev) => updateActiveLine(ev.target),
        }),
      ),
      // 补全弹层：绝对定位在 .lc-code-body 里，坐标由 caretPointInPre 量出。
      // 用 mousedown 而不是 click，且 preventDefault：否则点下去的瞬间
      // textarea 先 blur、弹层被关掉，click 就永远收不到了。
      // pos 的 caret 得和当前 comp 对得上才显示：对不上说明它是上一帧的量测，
      // 画出来就是「先在旧位置闪一下、再跳到光标处」。这一帧由 layout effect
      // 在绘制前补量，所以用户看不到任何中间态。
      comp && comp.items.length
        ? h(
            "div",
            {
              className: "lc-comp",
              style: compPosStyle(comp.pos && comp.pos.caret === comp.caret ? comp.pos : null, comp.items.length),
              role: "listbox",
            },
            comp.items.map((item, i) =>
              h(
                "div",
                {
                  key: item.kind + ":" + item.label,
                  className: "lc-comp-item" + (i === comp.index ? " is-active" : ""),
                  role: "option",
                  "aria-selected": i === comp.index ? "true" : "false",
                  onMouseDown: (ev) => {
                    ev.preventDefault();
                    acceptCompletion(i);
                  },
                  onMouseEnter: () =>
                    setComp((prev) => (prev && prev.index !== i ? Object.assign({}, prev, { index: i }) : prev)),
                },
                h("span", { className: "lc-comp-kind lc-comp-kind-" + item.kind }, compKindLabel(item.kind)),
                h("span", { className: "lc-comp-label" }, item.label),
              ),
            ),
          )
        : null,
    ),
  );
}

function MainTab() {
  const h = appCtx.react.createElement;
  const snap = useStore();
  if (snap.view === "question") return h(QuestionView);
  if (snap.view === "plan") return h(PlanDetailView);
  return h(PlansView);
}

function FeedbackSection() {
  const R = appCtx.react;
  const h = R.createElement;
  const ctx = appCtx;
  const form = useFeedbackForm(R, {
    repo: FEEDBACK_REPO,
    pluginName: "力扣学习计划",
    pluginVersion: ctx.version,
    hostVersion: hostAppVersion(ctx),
    send: (text) => sendFeedback(ctx, text),
    quota: () => fetchQuota(ctx),
  });
  return form.render(h, {
    prefix: "lc",
    // 默认带外壳（标题 + 说明 + 外框卡片）。力扣自己也有一份 settingSection，
    // 但它的断点是 @container、间距是 26px，和共用层不是同一套数值；
    // 若在这里走 bare、由 settingSection 出壳，力扣的反馈区就会和其他五个插件
    // 在最窄的一档折叠时机上不一样（截图里能直接看出来）。
    rows: 4,
    classes: {
      input: "",          // 样式来自 lc-feedback-text（共用视觉层）
      primaryBtn: "",
      secondaryBtn: "",
      hint: "lc-set-field-hint",
      note: "lc-set-field-hint",
      linkBtn: "",
      muted: "",
    },
  });
}

/** 设置区的一个字段：标签 + 控件 + 说明，纵向排；与其余插件的左标签右面板一致。 */
function settingField(h, label, control, hint) {
  return h(
    "div",
    { className: "lc-set-field" },
    h("label", { className: "lc-set-field-label" }, label),
    control,
    hint ? h("p", { className: "lc-set-field-hint" }, hint) : null,
  );
}

/** 设置区的一节：左边写「这一节是干什么的」，右边放控件卡片。 */
function settingSection(h, title, desc, children) {
  return h(
    "section",
    { className: "lc-set-section" },
    h(
      "div",
      { className: "lc-set-label" },
      h("h2", null, title),
      desc ? h("p", null, desc) : null,
    ),
    h("div", { className: "lc-set-panel" }, children),
  );
}

function SettingsSection() {
  const R = appCtx.react;
  const h = R.createElement;
  const snap = useStore();
  const ctx = appCtx;

  R.useEffect(() => {
    if (!snap.catalogLoaded) void loadCatalog(ctx);
    if (!snap.browsersLoaded) void loadBrowsers(ctx);
  }, []);

  // 与其他插件一致：第一项是「自动」，不可用引擎保留但禁用。
  const engineItems = [{ value: "", label: "自动（第一个可用引擎）" }];
  for (const e of sortCatalog(snap.catalog)) {
    engineItems.push({
      value: e.engine,
      label: (e.label || e.engine) + (e.available === false ? "（不可用）" : ""),
      disabled: e.available === false,
    });
  }
  if (!snap.catalogLoaded) {
    engineItems.push({ value: "", label: "读取引擎目录中…", disabled: true });
  }
  const entry = pickEntry(snap.catalog, snap.settings.engine);
  const modelItems = [{ value: "", label: "自动（该引擎的第一个模型）" }];
  for (const m of (entry && entry.models) || []) {
    if (m && m.id) modelItems.push({ value: m.id, label: m.label || m.id });
  }

  const langItems = [
    { value: "python3", label: "Python3" },
    { value: "java", label: "Java" },
    { value: "cpp", label: "C++" },
    { value: "javascript", label: "JavaScript" },
    { value: "typescript", label: "TypeScript" },
    { value: "golang", label: "Go" },
    { value: "rust", label: "Rust" },
    { value: "csharp", label: "C#" },
  ];

  const signedIn = Boolean(snap.signedIn || snap.auth.session);
  const loginBusy = snap.loginPhase === "waiting" || snap.loginPhase === "starting";
  const browsers = mergeBrowsers(snap.browsers, snap.settings.browserOrder);

  /** 打开系统文件夹选择器选 AI 工作区；路径只能来自选择器（手打没有 grant）。 */
  async function chooseWorkspace() {
    if (!ctx.assets || typeof ctx.assets.grantDirectory !== "function") {
      showToast("当前宿主不支持目录选择", "err");
      return;
    }
    try {
      const grant = await ctx.assets.grantDirectory();
      const picked = grant && grant.path ? String(grant.path) : "";
      if (!picked) return;
      void persistSettings(ctx, { workspacePath: picked });
    } catch {
      /* 用户取消选择：静默 */
    }
  }

  // 没设工作区时显示插件数据目录的真实路径——只写「默认」等于没说实际 cwd。
  const ownDataDir = snap.storagePath || "";
  const workspaceShown = snap.settings.workspacePath || ownDataDir;
  const workspaceControl = h(
    "div",
    { className: "lc-path" },
    h(
      "span",
      {
        className: "lc-path-value" + (snap.settings.workspacePath ? "" : " is-default"),
        title: snap.settings.workspacePath
          ? workspaceShown
          : ownDataDir
            ? "默认值，即插件数据目录：" + ownDataDir
            : "正在读取插件数据目录…",
      },
      workspaceShown || "插件数据目录（正在读取…）",
    ),
    h(
      "button",
      {
        type: "button",
        className: "lc-btn lc-path-pick",
        onClick: () => void chooseWorkspace(),
      },
      "选择…",
    ),
    snap.settings.workspacePath
      ? h(
          "button",
          {
            type: "button",
            className: "lc-btn lc-path-pick",
            title: "改回插件数据目录",
            onClick: () => void persistSettings(ctx, { workspacePath: "" }),
          },
          "用默认",
        )
      : null,
  );

  /** 上移/下移一个浏览器，写回 browserOrder。 */
  const moveBrowser = (index, step) => {
    const list = browsers.map((b) => b.path);
    const to = index + step;
    if (to < 0 || to >= list.length) return;
    const next = list.slice();
    next[index] = list[to];
    next[to] = list[index];
    void persistSettings(ctx, { browserOrder: next });
  };

  /* ---- 浏览器：探测到的列表（可排序）+ 用户自选的额外路径 ---- */

  /**
   * 选一个目录，在里面找浏览器可执行文件。
   *
   * 为什么是选目录而不是选文件：宿主 SDK 只保证提供 `assets.grantDirectory`，
   * 没有 `grantFile`。之前写的 `grantFile` 判断恒为假，直接弹「不支持文件选择」，
   * 这就是「路径选择点不出来」的原因。选目录再扫，是宿主确实支持的做法。
   */
  async function addBrowserFromPicker() {
    if (!ctx.assets || typeof ctx.assets.grantDirectory !== "function") {
      showToast("当前宿主不支持目录选择", "err");
      return;
    }
    let grant;
    try {
      grant = await ctx.assets.grantDirectory();
    } catch {
      return; // 用户取消：静默
    }
    const dir = grant && grant.path ? String(grant.path) : "";
    if (!dir) return;
    set({ browserScanning: true });
    try {
      await ensureScripts(ctx);
      const root = await pluginDataDir(ctx);
      if (!root) return;
      const loginJs = joinPath(root, "scripts", "login.mjs");
      const res = await withTimeout(
        ctx.bridge.invoke("plugin_exec_run", {
          bin: "node",
          args: [loginJs, "--scan-dir", dir],
          timeoutMs: 20000,
        }),
        25000,
        "scan",
      );
      const out = String((res && res.stdout) || "").trim();
      let parsed = null;
      try {
        parsed = JSON.parse(out.split("\n").filter(Boolean).pop() || "");
      } catch {
        parsed = null;
      }
      const found = parsed && Array.isArray(parsed.browsers) ? parsed.browsers : [];
      if (!found.length) {
        showToast("这个目录里没找到浏览器", "err");
        return;
      }
      const known = new Set(mergeBrowsers(snap.browsers, snap.settings.browserOrder).map((b) => b.path.toLowerCase()));
      const order = sortBrowsers(snap.browsers, snap.settings.browserOrder).map((b) => b.path);
      let added = 0;
      for (const b of found) {
        if (!b || !b.path) continue;
        if (known.has(b.path.toLowerCase())) continue;
        known.add(b.path.toLowerCase());
        order.push(b.path);
        added += 1;
      }
      if (!added) {
        showToast("这些浏览器已经在列表里了", "err");
        return;
      }
      await persistSettings(ctx, { browserOrder: order });
      showToast("已添加 " + added + " 个浏览器", "ok");
    } catch (error) {
      showToast(messageOf(error), "err");
    } finally {
      set({ browserScanning: false });
    }
  }

  /** 从自定义列表里移除一条（只影响本插件记录的路径，不删文件）。 */
  function removeBrowserPath(p) {
    const order = (snap.settings.browserOrder || []).filter((x) => x !== p);
    void persistSettings(ctx, { browserOrder: order });
  }
  const browserControl = (() => {
    if (!snap.browsersLoaded) {
      return h("p", { className: "lc-field-hint" }, "正在探测本机浏览器…");
    }
    if (!snap.browsers.length) {
      return h(
        "p",
        { className: "lc-field-hint" },
        "没有找到 Chrome / Edge / Chromium。登录需要其中一个，请先安装。",
      );
    }
    return h(
      "div",
      { className: "lc-browsers" },
      browsers.map((b, i) =>
        h(
          "div",
          { className: "lc-browser", key: b.path },
          h("span", { className: "lc-browser-rank" }, String(i + 1)),
          h(
            "span",
            { className: "lc-browser-main" },
            h(
              "span",
              { className: "lc-browser-name" },
              b.name,
              b.custom ? h("span", { className: "lc-browser-tag" }, "自定义") : null,
            ),
            h("span", { className: "lc-browser-path", title: b.path }, b.path),
          ),
          h(
            "span",
            { className: "lc-browser-actions" },
            h(
              "button",
              {
                type: "button",
                className: "lc-icon-btn",
                disabled: i === 0,
                title: "提高优先级",
                "aria-label": "提高 " + b.name + " 的优先级",
                onClick: () => moveBrowser(i, -1),
              },
              "↑",
            ),
            h(
              "button",
              {
                type: "button",
                className: "lc-icon-btn",
                disabled: i === browsers.length - 1,
                title: "降低优先级",
                "aria-label": "降低 " + b.name + " 的优先级",
                onClick: () => moveBrowser(i, 1),
              },
              "↓",
            ),
            // 只有自选路径能移除；探测到的是本机真实安装，移除了下次还会扫出来
            b.custom
              ? h(
                  "button",
                  {
                    type: "button",
                    className: "lc-icon-btn",
                    title: "从列表移除",
                    "aria-label": "移除 " + b.path,
                    onClick: () => removeBrowserPath(b.path),
                  },
                  "×",
                )
              : null,
          ),
        ),
      ),
      h(
        "button",
        {
          type: "button",
          className: "lc-btn lc-add-browser",
          disabled: snap.browserScanning,
          onClick: () => void addBrowserFromPicker(),
        },
        snap.browserScanning ? "正在查找…" : "+ 选择一个文件夹…",
      ),
      h(
        "p",
        { className: "lc-field-hint", style: { margin: "6px 0 0" } },
        "选包含浏览器的文件夹（例如 C:\\Program Files\\Google\\Chrome\\Application），插件会把它加进列表。",
      ),
    );
  })();

  return h(
    "div",
    { className: "lc-settings" },
    [
      h(
        "p",
        { className: "lc-settings-intro" },
        "登录信息只保存在这台机器上；做题记录全部来自你已登录的力扣账号。",
      ),

    settingSection(
      h,
      "账号",
      "在插件里登录力扣后才能读取你的学习计划与进度。",
      [
        h(
          "div",
          { className: "lc-row", key: "acct" },
          signedIn
            ? h("span", { className: "lc-account" }, "已登录：" + (snap.username || snap.auth.username || "（未知用户名）"))
            : h("span", { className: "lc-field-hint" }, snap.loginPhase === "expired" ? "登录已失效" : "未登录"),
          h("span", { className: "lc-spacer" }),
          signedIn
            ? h("button", { type: "button", className: "lc-btn", onClick: () => void logout(ctx) }, "退出登录")
            : h(
                "button",
                {
                  type: "button",
                  className: "lc-btn lc-btn-primary",
                  disabled: loginBusy,
                  onClick: () => void startLogin(ctx),
                },
                loginBusy ? "登录中…" : "登录力扣",
              ),
        ),
        snap.loginMessage ? h("p", { className: "lc-field-hint", key: "msg" }, snap.loginMessage) : null,
      ],
    ),

    settingSection(
      h,
      "浏览器",
      "登录时会打开列表里第一个可用的浏览器。用上下箭头调整优先级，也可以添加自定义路径。",
      [browserControl],
    ),

    settingSection(
      h,
      "刷题",
      "从力扣题目里带出的代码模板默认用哪种语言。",
      [
        settingField(
          h,
          "默认语言",
          h(Dropdown, {
            items: langItems,
            value: snap.settings.defaultLang || "python3",
            onChange: (v) => void persistSettings(ctx, { defaultLang: v }),
          }),
          "AI 解题和复制模板都会用这个语言。",
        ),
      ],
    ),

    settingSection(
      h,
      "AI 解题",
      "只有点「让 AI 解题」时才会调用模型，其余时间不耗 token。",
      [
        settingField(
          h,
          "引擎",
          h(Dropdown, {
            items: engineItems,
            value: snap.settings.engine || "",
            onChange: (v) => void persistSettings(ctx, { engine: v, model: "" }),
            emptyText: "宿主没有返回引擎",
          }),
          "选项来自宿主当前可用的引擎；标「不可用」的是装了但没配置好。留「自动」则用第一个可用引擎。",
        ),
        settingField(
          h,
          "模型",
          h(Dropdown, {
            items: modelItems,
            value: snap.settings.model || "",
            onChange: (v) => void persistSettings(ctx, { model: v }),
            disabled: !entry || entry.available === false,
            emptyText: entry ? "该引擎未报告可用模型" : "先选引擎",
          }),
          "留空则用该引擎的第一个可用模型。",
        ),
        settingField(
          h,
          "工作区",
          workspaceControl,
          "AI 解题的会话在这个目录下运行。默认是插件数据目录，免得混进某个项目的会话历史。",
        ),
      ],
    ),

    // 反馈区自带外壳（section + label + panel），不再套 settingSection，
    // 否则会变成卡片里再套一张卡片。
    h(FeedbackSection, { key: "fb" }),
    h(ToastHost),
    ],
  );
}

/* ================= 中心面板（PageFrame / SplitFrame）与设置页的滚动边界 =================

   这两类面板的滚动归属**不一样**，混淆过一次，记在这里：

   | 面板 | 宿主给的容器 | 滚动归谁 |
   |---|---|---|
   | 中心面板（registerCenterTab） | 固定高度、不滚 | **插件自己** → .lc-root + .lc-scroll |
   | 设置页（registerSettingsSection） | 不限高、宿主自己滚 | **宿主** → 根节点只能是裸容器 |

   设置页原来也套了 `.lc-root{height:100%}` + `.lc-scroll{overflow-y:auto}`。
   宿主不限制高度时，`.lc-root` 的 height:100% 退化成内容高度，`.lc-scroll`
   于是「内容等于自身高度」永远滚不动；但它仍然是 `overflow: auto`，
   **照样吞掉滚轮事件**，于是正文区滚不动、只有两侧宿主自己的滚动区能滚——
   用户报的「只有在旁边滑动时才能滑动」就是这个。

   参照实现：.gt-settings（github-trending）/ .wl-settings（worklog）/
   cli 的 SettingsPanel 根节点都是裸容器。 */

const CSS = `
/* ---- 中心面板骨架 ----
   宿主给面板的高度是固定的，且面板本身是 flex 容器（trending / workspace-config
   都是这个前提）。所以根必须是「撑满 + 裁切 + 内层滚动」，否则超出部分直接
   不可见、也滚不到——用户看到的就是「界面不能滑动」。
   三层各管一件事，别合并：
     .lc-root    撑满宿主给的高度，裁掉溢出
     .lc-scroll  唯一的滚动容器
     .lc-page    内容与限宽（限宽放这里，放根上会被 flex 拉伸成收缩宽度） */
.lc-root {
  position: relative; display: flex; flex-direction: column;
  height: 100%; min-height: 0; overflow: hidden;
  box-sizing: border-box;
}
.lc-scroll {
  flex: 1 1 auto; min-height: 0;
  overflow-y: auto; overflow-x: hidden;
  /* 滚到边界时不要把滚动传给宿主外层，否则整个窗口跟着跳 */
  overscroll-behavior: contain;
}
.dark .lc-scroll { color-scheme: dark; }
.lc-page {
  position: relative; box-sizing: border-box;
  /* width:100% 不能省：.lc-page 是 .lc-root（flex column）的子项，而
     flex 项的 auto 外边距会压过 align-items: stretch，宽度于是退化成
     shrink-to-fit。折叠掉一栏后内容变少，整页就塌成内容宽度的窄条。 */
  width: 100%; max-width: 960px; margin: 0 auto;
  padding: 20px 22px 32px;
  font-size: 13px; line-height: 1.55; color: inherit;
}
/* 设置区：左标签 + 右卡片两栏，与 github-trending 等插件一致。
   颜色用自足 token，不依赖宿主 token 名（宿主改名会白底黑字）。
   token 同时挂在主界面容器上：ToastHost 有五处挂在 .lc-page 里，
   只在 .lc-settings 声明的话那边取不到 --lc-surface，底色静默回退成透明。 */
.lc-root, .lc-page, .lc-settings {
  /* 一套冷灰 + 一个品牌色。之前主界面用 rgba(127,127,127,.xx) 灰阶、
     设置页用这些 token，两套体系并存，同一个页面里灰的深浅对不上；
     强调色还同时有蓝 #1d5fbf、橙 #ffa116、橙 #f59f00 三种，按钮和进度条
     颜色互不相干。现在全部收敛到下面这几个：
       --lc-brand  力扣品牌橙，只做填充（进度条、主按钮底、选中态）
       --lc-accent 同色系的深一档，做文字与描边，保证浅底上的对比度 */
  --lc-text: #14161a; --lc-muted2: #6b7280; --lc-border2: #e5e7eb;
  --lc-surface: #ffffff; --lc-raised: #f6f7f9; --lc-control: #d7dae0;
  --lc-brand: #ffa116; --lc-accent: #c2680a;
  --lc-ok: #2f9e44; --lc-bad: #d93f3f;
  --lc-shadow: 0 1px 2px rgba(16,24,40,.05), 0 1px 3px rgba(16,24,40,.06);
  --lc-shadow-hover: 0 2px 4px rgba(16,24,40,.06), 0 4px 12px rgba(16,24,40,.08);
}
.lc-settings {
  max-width: 1080px; margin: 0 auto; display: flex; flex-direction: column;
  color: var(--lc-text); font-size: 14px; line-height: 1.6; container-type: inline-size;
}
.dark .lc-root, .dark.lc-root, .dark .lc-page, .dark.lc-page, .dark .lc-settings, .dark.lc-settings {
  --lc-text: #f2f3f5; --lc-muted2: #a3a7ad; --lc-border2: #2a2d32;
  --lc-surface: #17191c; --lc-raised: #1d2024; --lc-control: #3a3e44;
  --lc-brand: #ffa116; --lc-accent: #f2a65a;
  --lc-ok: #51cf66; --lc-bad: #ff6b6b;
  --lc-shadow: 0 1px 2px rgba(0,0,0,.4);
  --lc-shadow-hover: 0 2px 4px rgba(0,0,0,.45), 0 6px 16px rgba(0,0,0,.35);
}
@media (prefers-color-scheme: dark) {
  .lc-root, .lc-page, .lc-settings {
    --lc-text: #f2f3f5; --lc-muted2: #a3a7ad; --lc-border2: #2a2d32;
    --lc-surface: #17191c; --lc-raised: #1d2024; --lc-control: #3a3e44;
    --lc-brand: #ffa116; --lc-accent: #f2a65a;
    --lc-ok: #51cf66; --lc-bad: #ff6b6b;
    --lc-shadow: 0 1px 2px rgba(0,0,0,.4);
    --lc-shadow-hover: 0 2px 4px rgba(0,0,0,.45), 0 6px 16px rgba(0,0,0,.35);
  }
}
.lc-settings-intro { margin: 0 0 8px; font-size: 13px; color: var(--lc-muted2); }
/* 设置页骨架来自共用视觉层 settings-style。本插件的类名原本就叫 lc-set-*，
   与骨架产出的命名一致，所以只需换掉规则来源。 */
${settingsCss("lc", {
  border: "var(--lc-border2)",
  card: "var(--lc-surface)",
  text: "var(--lc-text)",
  muted: "var(--lc-muted2)",
})}
/* 散落在设置页别处的说明文字（探测中 / 未找到浏览器 / 登录状态）。
 * 设置骨架里的同名字段说明由 settingsCss 出，这里是骨架外的独立使用。 */
.lc-field-hint { margin: 0; font-size: 12px; line-height: 1.5; color: var(--lc-muted2); }
.lc-spacer { flex: 1; }
.lc-account { font-size: 13px; }
.lc-settings .lc-input {
  width: 100%; height: 36px; box-sizing: border-box; font: inherit; font-size: 13px;
  padding: 0 12px; border-radius: 6px;
  border: 1px solid var(--lc-control); background: var(--lc-surface); color: var(--lc-text);
}
.lc-settings .lc-input::placeholder { color: var(--lc-muted2); }
.lc-settings .lc-input:focus { outline: 2px solid var(--lc-accent); outline-offset: -1px; }
/* 多行输入：和 lc-input 同一套外观，只是允许垂直拉伸 */
.lc-settings .lc-textarea {
  width: 100%; box-sizing: border-box; font: inherit; font-size: 13px; line-height: 1.55;
  padding: 9px 12px; border-radius: 6px; resize: vertical;
  border: 1px solid var(--lc-control); background: var(--lc-surface); color: var(--lc-text);
}
.lc-settings .lc-textarea::placeholder { color: var(--lc-muted2); }
.lc-settings .lc-textarea:focus { outline: 2px solid var(--lc-accent); outline-offset: -1px; }
/* ---- 反馈区 ----
   feedback-ui 产出的类名是「prefix-feedback-名」，prefix 是 lc。
   这一整块曾经**没有一条 CSS**，所以输入框变成浏览器默认样式、按钮变成
   默认按钮——「样式和其他组件不同」最初就是这里。
   尺寸、hover、焦点环、成功态现在由共用视觉层生成；
   scope 把选择器限定在 .lc-settings 内，不影响同页其它区域。 */
${feedbackCss("lc", {
  // 与页面里其余 .lc-set-section 取同一批 token：边框用 --lc-border2 而不是
  // 共用层的中性兜底，否则反馈区那张卡片会比上面几节的颜色深一档。
  border: "var(--lc-border2)",
  surface: "var(--lc-surface)",
  // 外框卡片底。不传就会走兜底的 #ffffff，深色主题下变成一块白板。
  card: "var(--lc-surface)",
  raised: "var(--lc-raised)",
  text: "var(--lc-text)",
  muted: "var(--lc-muted2)",
  accent: "var(--lc-accent)",
  ok: "#2f9e44",
  bad: "#d9534f",
  radius: "6px",
  scope: ".lc-settings",
})}
.lc-settings .lc-btn {
  height: 36px; padding: 0 14px; font-size: 13px; border-radius: 6px;
  border: 1px solid var(--lc-control); background: var(--lc-surface); color: var(--lc-text);
  font-family: inherit; cursor: pointer;
}
.lc-settings .lc-btn:hover:not(:disabled) { background: var(--lc-raised); }
.lc-settings .lc-btn:disabled { opacity: .5; cursor: default; }
.lc-settings .lc-btn-primary {
  border-color: var(--lc-accent); background: var(--lc-accent); color: #fff;
}
.lc-settings .lc-btn-primary:hover:not(:disabled) { background: var(--lc-accent); opacity: .9; }
.lc-settings .lc-row { margin: 0; }
/* 路径字段：只读展示 + 选择按钮，路径只能由系统选择器产生（手打没有 grant） */
.lc-path { display: flex; align-items: center; gap: 8px; min-width: 0; flex-wrap: wrap; }
.lc-path-value {
  flex: 1 1 220px; min-width: 0; height: 36px; box-sizing: border-box;
  display: block; padding: 0 12px; line-height: 34px;
  border: 1px solid var(--lc-control); border-radius: 6px;
  background: var(--lc-raised); color: var(--lc-text); font-size: 13px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.lc-path-value.is-default { color: var(--lc-muted2); }
.lc-path-pick { flex: none; }
/* 浏览器列表：每行「序号 + 名称/路径 + 上下箭头」 */
.lc-browsers { display: flex; flex-direction: column; gap: 8px; }
.lc-browser { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border: 1px solid var(--lc-border2); border-radius: 8px; background: var(--lc-raised); }
.lc-browser-rank { flex: none; width: 20px; height: 20px; border-radius: 999px; background: var(--lc-surface); border: 1px solid var(--lc-control); font-size: 11px; line-height: 18px; text-align: center; color: var(--lc-muted2); }
.lc-browser-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.lc-browser-name { font-size: 13px; font-weight: 500; display: flex; align-items: center; gap: 6px; }
.lc-browser-tag {
  flex: none; font-size: 10px; font-weight: 400; line-height: 1.6; padding: 0 5px;
  border-radius: 4px; border: 1px solid var(--lc-control); color: var(--lc-muted2);
}
.lc-browser-path { font-size: 11px; color: var(--lc-muted2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.lc-browser-actions { flex: none; display: flex; gap: 4px; }
.lc-add-browser { align-self: flex-start; margin-top: 2px; }
.lc-icon-btn { width: 28px; height: 28px; padding: 0; font-size: 14px; line-height: 1; border-radius: 6px; border: 1px solid var(--lc-control); background: var(--lc-surface); color: var(--lc-text); cursor: pointer; }
.lc-icon-btn:hover:not(:disabled) { background: var(--lc-raised); }
.lc-icon-btn:disabled { opacity: .3; cursor: default; }
/* 窄容器退化成上下排列 */
@container (max-width: 720px) {
  .lc-set-section { grid-template-columns: 1fr; gap: 12px; }
}
/* ---- 主界面 ---- */
/* 小标题（工具条左侧的标题、分组标题、区块标题）统一用一套字重与间距，
   不再让每个视图各写一个 margin。 */
.lc-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 16px; flex-wrap: wrap; }
.lc-toolbar-right { display: flex; align-items: center; gap: 10px; }
.lc-title { font-size: 17px; font-weight: 650; letter-spacing: -.011em; color: var(--lc-text); }
.lc-h2 { font-size: 18px; font-weight: 650; letter-spacing: -.012em; margin: 0 0 10px; color: var(--lc-text); }
/* 分组标题用大写间距的小号字；但「代码」「AI 题解」这种区块标题要重一些，
   见下面 .lc-section-head .lc-h3 的覆盖。 */
.lc-h3 { font-size: 12px; font-weight: 600; letter-spacing: .04em; margin: 0 0 10px; color: var(--lc-muted2); }
/* muted 用颜色 token，不用 opacity：opacity 会把深色主题里的文字也一起压暗，
   而 muted 本来就该跟着主题换色。 */
.lc-muted, .muted { color: var(--lc-muted2); }
.lc-user { font-size: 12px; color: var(--lc-muted2); }
.lc-note { margin: 8px 0; font-size: 12px; color: var(--lc-muted2); }
/* 错误横幅：左侧一条实色竖线比整块淡底色更容易在扫读时被注意到，
   也不用依赖宿主 --color-text-error-primary（宿主改名就丢色）。
   底色用固定 rgba 而不是 color-mix()：宿主是 Electron，Chromium 版本
   不由我们决定，color-mix 要 111+，不认的浏览器会整条声明丢掉、背景变透明。 */
.lc-error, .lc-error-banner {
  margin: 10px 0 14px; padding: 9px 12px 9px 13px; border-radius: 8px;
  border-left: 3px solid var(--lc-bad);
  background: rgba(217,63,63,.08);
  color: var(--lc-bad); font-size: 12px; line-height: 1.55;
}
.lc-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 12px 0; }
/* 主界面的按钮：三档（主 / 次 / 文字）。主按钮只用在「运行」这种推进流程的
   动作上，其余一律次按钮——之前主次都用橙，页面上同时亮着两个重点。
   过渡加在 background / border-color / transform 上，按下时轻微下沉。 */
.lc-btn {
  font: inherit; font-size: 12.5px; line-height: 1.2; padding: 7px 13px;
  border: 1px solid var(--lc-control); border-radius: 7px;
  background: var(--lc-surface); color: var(--lc-text); cursor: pointer;
  transition: background-color .16s ease, border-color .16s ease, transform .08s ease, box-shadow .16s ease;
}
.lc-btn:hover:not(:disabled) { background: var(--lc-raised); border-color: var(--lc-muted2); }
.lc-btn:active:not(:disabled) { transform: translateY(1px); }
.lc-btn:focus-visible { outline: 2px solid var(--lc-accent); outline-offset: 1px; }
.lc-btn:disabled { opacity: .45; cursor: default; }
.lc-btn-primary { background: var(--lc-brand); border-color: var(--lc-brand); color: #2a1a00; font-weight: 600; }
.lc-btn-primary:hover:not(:disabled) { background: #f0940a; border-color: #f0940a; }
.lc-btn-muted { opacity: .5; pointer-events: none; }
/* 返回 / 面包屑这类导航动作不做成带框按钮——它不推进流程，做成按钮会和
   「运行测试用例」抢注意力。悬停时给一条下划线提示可点。 */
.lc-link {
  font: inherit; font-size: 12.5px; background: none; border: 0; padding: 2px 0;
  color: var(--lc-muted2); cursor: pointer; text-decoration: none;
  transition: color .16s ease;
}
.lc-link:hover { color: var(--lc-text); }
.lc-link:focus-visible { outline: 2px solid var(--lc-accent); outline-offset: 2px; border-radius: 3px; }
.lc-input {
  font: inherit; font-size: 13px; width: 100%; max-width: 320px; box-sizing: border-box;
  height: 32px; padding: 0 11px; border: 1px solid var(--lc-control); border-radius: 7px;
  background: var(--lc-surface); color: var(--lc-text);
  transition: border-color .16s ease, box-shadow .16s ease;
}
.lc-input::placeholder { color: var(--lc-muted2); }
.lc-input:hover { border-color: var(--lc-muted2); }
.lc-input:focus { outline: 2px solid var(--lc-accent); outline-offset: 1px; border-color: var(--lc-accent); }
/* 分段控件：底槽用 raised，选中项用 surface + 阴影浮起来，
   而不是靠一层更深的灰——深灰在深色主题里会糊成一片。 */
.lc-seg { display: inline-flex; gap: 2px; padding: 3px; border-radius: 9px; background: var(--lc-raised); margin-bottom: 16px; }
.lc-seg-item {
  font: inherit; font-size: 12.5px; padding: 5px 12px; border: 0; border-radius: 7px;
  background: transparent; color: var(--lc-muted2); cursor: pointer;
  transition: background-color .16s ease, color .16s ease, box-shadow .16s ease;
}
.lc-seg-item:hover { color: var(--lc-text); }
.lc-seg-item.is-on { background: var(--lc-surface); color: var(--lc-text); font-weight: 600; box-shadow: var(--lc-shadow); }
.lc-seg-item:focus-visible { outline: 2px solid var(--lc-accent); outline-offset: 1px; }
/* ---- 计划卡片 ---- */
.lc-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 14px; }
/* 卡片：之前是透明底 + 一圈淡边，跟页面底几乎同一层，看不出是「可点的块」。
   现在给实底 + 极轻的投影：只在需要表达「浮在页面上」时才用投影。 */
.lc-card {
  display: flex; flex-direction: column; gap: 0;
  text-align: left; font: inherit; padding: 15px 16px 14px;
  border: 1px solid var(--lc-border2); border-radius: 12px;
  background: var(--lc-surface); color: var(--lc-text); cursor: pointer;
  box-shadow: var(--lc-shadow);
  transition: border-color .16s ease, box-shadow .16s ease, transform .16s ease;
}
.lc-card:hover { border-color: var(--lc-brand); box-shadow: var(--lc-shadow-hover); transform: translateY(-1px); }
.lc-card:active { transform: translateY(0); box-shadow: var(--lc-shadow); }
.lc-card:focus-visible { outline: 2px solid var(--lc-accent); outline-offset: 2px; }
.lc-card-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; margin-bottom: 3px; }
.lc-card-head .lc-card-title { margin-bottom: 0; }
.lc-badge-premium { flex: none; border-color: rgba(255,161,22,.45); color: var(--lc-accent); }
.lc-card-title { font-size: 14px; font-weight: 600; letter-spacing: -.006em; margin-bottom: 3px; }
/* 进度数字用等宽数字，三张卡片并排时百分位不会左右跳 */
.lc-card-meta { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; font-size: 12px; color: var(--lc-muted2); margin-bottom: 9px; font-variant-numeric: tabular-nums; }
.lc-card-pct { font-weight: 600; color: var(--lc-text); }
/* 「下一题」区块贴底：三张卡片高度由 grid 拉齐，内容长短不一时
   底部的这一行要落在同一条线上，否则第三张卡片下方会空出一块。 */
.lc-card-next {
  margin-top: auto; padding-top: 11px; border-top: 1px solid var(--lc-border2);
  font-size: 12px; color: var(--lc-muted2); line-height: 1.45;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.lc-card-next::before { content: "下一题"; display: block; font-size: 11px; letter-spacing: .03em; opacity: .75; margin-bottom: 2px; }
.lc-card-next.muted { color: var(--lc-muted2); opacity: .55; }
.lc-card-next.muted::before { content: none; }
.lc-bar { height: 5px; border-radius: 999px; background: var(--lc-raised); overflow: hidden; }
.lc-bar-fill { height: 100%; background: var(--lc-brand); border-radius: 999px; transition: width .3s ease; }
/* ---- 计划详情 ---- */
.lc-filters { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; align-items: center; }
.lc-filters .lc-input { flex: 1 1 200px; max-width: none; }
.lc-filters .lc-dd { flex: none; }
.lc-filters .lc-dd-trigger { height: 32px; font-size: 12.5px; padding: 0 11px; border-radius: 7px; }
/* 筛选结果的计数贴在右侧，不占一行：一行「共 5 题，当前显示 5 题」的说明
   在窄屏会折成两行，而且和上面的筛选器是同一句话的两半。 */
.lc-filter-count { margin-left: auto; font-size: 12px; color: var(--lc-muted2); font-variant-numeric: tabular-nums; }
/* 面包屑：返回动作 + 当前标题在同一行，当前项加粗，用 / 分隔。 */
.lc-crumb { display: flex; align-items: center; gap: 8px; min-width: 0; }
.lc-crumb-sep { color: var(--lc-muted2); opacity: .6; font-size: 12px; }
.lc-crumb-now { font-size: 15px; font-weight: 650; letter-spacing: -.011em; color: var(--lc-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 题目元信息标签（难度 + 话题）。放工具条右侧，与标题同一行。 */
.lc-qhead-tags { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.lc-tag {
  flex: none; font-size: 11px; line-height: 1.5; padding: 1px 7px; border-radius: 4px;
  border: 1px solid var(--lc-border2); background: var(--lc-raised); color: var(--lc-muted2);
}
.lc-tag-easy { border-color: rgba(47,158,68,.4); color: var(--lc-ok); background: rgba(47,158,68,.08); }
.lc-tag-medium { border-color: rgba(179,116,0,.4); color: #a36a00; background: rgba(255,161,22,.1); }
.lc-tag-hard { border-color: rgba(217,63,63,.4); color: var(--lc-bad); background: rgba(217,63,63,.08); }
.dark .lc-tag-medium, .dark.lc-page .lc-tag-medium { border-color: rgba(224,160,48,.4); color: #e0a030; }
/* 分组做成「一个容器里一串行」，而不是每行一条下划线：下划线一路画到
   最后一个元素下面，收尾处会多出一条悬空的线。 */
.lc-group { margin: 0 0 18px; }
.lc-qlist {
  display: flex; flex-direction: column;
  border: 1px solid var(--lc-border2); border-radius: 10px; overflow: hidden;
  background: var(--lc-surface);
}
.lc-qrow {
  display: flex; align-items: center; gap: 10px; text-align: left; font: inherit;
  padding: 9px 12px; border: 0; border-bottom: 1px solid var(--lc-border2);
  background: transparent; color: var(--lc-text); cursor: pointer;
  transition: background-color .13s ease;
}
.lc-qrow:last-child { border-bottom: 0; }
.lc-qrow:hover { background: var(--lc-raised); }
.lc-qrow:focus-visible { outline: 2px solid var(--lc-accent); outline-offset: -2px; }
.lc-qtitle { flex: 1; min-width: 0; font-size: 13px; }
/* 状态徽标：方形小标签，圆角只留 4px。之前做成胶囊，和分段控件的圆角
   在同一屏里打架。已做的用绿色描边而不是绿底，扫读时不会比标题更抢眼。 */
.lc-badge {
  flex: none; font-size: 10.5px; line-height: 1.5; padding: 1px 6px;
  border-radius: 4px; border: 1px solid var(--lc-control); color: var(--lc-muted2);
  background: transparent;
}
.lc-badge-done { border-color: rgba(47,158,68,.45); color: var(--lc-ok); background: rgba(47,158,68,.08); }
.lc-badge-todo { border-color: var(--lc-control); color: var(--lc-muted2); }
/* 难度：用一个等宽字宽的色点 + 单字，比三色文字更克制，也不会和后面的标题抢色 */
.lc-diff {
  flex: none; width: 1.4em; text-align: center; font-size: 11px; font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.lc-diff-easy { color: var(--lc-ok); }
.lc-diff-medium { color: #b37400; }
.dark .lc-diff-medium, .dark.lc-page .lc-diff-medium { color: #e0a030; }
.lc-diff-hard { color: var(--lc-bad); }
/* ---- 题面与代码 ---- */
.lc-section { margin-top: 22px; padding-top: 18px; border-top: 1px solid var(--lc-border2); }
/* 紧接题面的第一个区块（代码区）不要分隔线：正文和代码之间已经有留白，
   再加一条线会把「题面」切成孤立的一块。 */
.lc-section-first { margin-top: 18px; padding-top: 0; border-top: 0; }
.lc-section-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 10px; }
.lc-section-head .lc-h3 { margin: 0; font-size: 13px; font-weight: 600; letter-spacing: 0; color: var(--lc-text); }
.lc-section-head .lc-dd-trigger { height: 30px; font-size: 12px; padding: 0 10px; border-radius: 7px; }
.lc-code {
  margin: 0; padding: 13px 14px; border-radius: 10px;
  border: 1px solid var(--lc-border2); background: var(--lc-raised);
  overflow: auto; white-space: pre-wrap; word-break: break-word;
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  font-size: 12px; line-height: 1.6;
}
/* 代码编辑器：等宽 + 行高 1.65（12.5px 下约 20.6px 行高）。
   焦点态用品牌色描边而不是硬编码 #ffa116，深色主题下同一句就能用。 */
/* ---- 代码高亮 ---- */
/* 语法着色只用一个色系，别搞彩虹：关键字用品牌橙、字符串用绿、注释用灰。
   深色主题里同样的三个 token 会一起变亮，不需要第二套规则。
   不要用 color-mix()——宿主 Chromium 版本不确定，不支持时整条声明被丢。 */
.lc-hl-keyword { color: var(--lc-hl-kw); }
.lc-hl-literal { color: var(--lc-hl-lit); }
.lc-hl-builtin { color: var(--lc-hl-fn); }
.lc-hl-string { color: var(--lc-hl-str); }
.lc-hl-comment { color: var(--lc-hl-cmt); font-style: italic; }
.lc-hl-number { color: var(--lc-hl-num); }
/* 高亮 token。与三条 token 定义块一起声明，深色主题只换值。 */
.lc-root, .lc-page, .lc-settings {
  --lc-hl-kw: #b45309;
  --lc-hl-lit: #0b7285;
  --lc-hl-fn: #6741d9;
  --lc-hl-str: #2f9e44;
  --lc-hl-cmt: #868e96;
  --lc-hl-num: #c2410c;
  --lc-hl-shadow: inset 0 0 0 1px var(--lc-control);
}
.dark .lc-root, .dark.lc-root, .dark .lc-page, .dark.lc-page, .dark .lc-settings, .dark.lc-settings {
  --lc-hl-kw: #ffb86c;
  --lc-hl-lit: #56cfe1;
  --lc-hl-fn: #b197fc;
  --lc-hl-str: #69db7c;
  --lc-hl-cmt: #7d8590;
  --lc-hl-num: #ffa94d;
}
@media (prefers-color-scheme: dark) {
  .lc-root, .lc-page, .lc-settings {
    --lc-hl-kw: #ffb86c;
    --lc-hl-lit: #56cfe1;
    --lc-hl-fn: #b197fc;
    --lc-hl-str: #69db7c;
    --lc-hl-cmt: #7d8590;
    --lc-hl-num: #ffa94d;
  }
}
/* Markdown 代码块里的高亮：行内背景沿用 markdownCss 的 pre 规则，
   这里只补等宽字号，别的别动——那是共用层的排版。 */
.lc-hl-block { position: relative; }
.lc-hl-block code {
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  font-size: 12.5px;
}
/* ---- 叠层代码编辑器 ----
   上层 textarea 负责输入 / 光标 / 滚动，下层 pre 只负责颜色。
   凡是影响「文字落在哪」的属性，两层必须逐字一致——字号、行高、padding、
   letter-spacing、tab-size、white-space、word-break、边框宽度、box-sizing。
   所以共用同一个 .lc-code-skin，不各写一遍：任何一侧改了都会立刻错行。

   字号与行高提成变量放在 .lc-code-wrap 上：行号列是文本层的**兄弟**，
   不是后代，写在 .lc-code-skin 上它继承不到。 */
.lc-code-wrap {
  position: relative; display: flex; flex-direction: row;
  --lc-code-fs: 12.5px;
  --lc-code-lh: 1.65;
  border: 1px solid var(--lc-control); border-radius: 10px;
  background: var(--lc-raised); overflow: hidden;
  transition: border-color .16s ease, box-shadow .16s ease;
}
.lc-code-wrap:hover { border-color: var(--lc-muted2); }
.lc-code-wrap:focus-within { border-color: var(--lc-accent); box-shadow: 0 0 0 1px var(--lc-accent); }
/* 行号列：宽度固定、自己不滚，内部随 textarea 纵向平移（见 syncScroll）。
   行号必须和代码同字号同行高，差一点就从第一行开始越错越多。
   padding-top 要和 .lc-code-skin 的上 padding 对齐，否则行号整体偏上。 */
.lc-gutter {
  flex: none; width: 46px; overflow: hidden; position: relative;
  border-right: 1px solid var(--lc-border2);
  background: var(--lc-raised);
  user-select: none;
}
.lc-gutter-inner {
  padding: 12px 0;
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  font-size: var(--lc-code-fs, 12.5px);
  line-height: var(--lc-code-lh, 1.65);
  will-change: transform;
}
.lc-line-no {
  /* 高度钉死成行高。让浏览器按内容撑高会取整成 21px，而父级行高是
     20.625px，每行差 0.375px——一百行就偏出 37px，行号和代码彻底错位。
     calc 里不能写行高数字（1.65 是倍数不是长度），所以直接算出来。 */
  height: calc(var(--lc-code-fs, 12.5px) * var(--lc-code-lh, 1.65));
  padding: 0 10px 0 0; text-align: right;
  color: var(--lc-muted2); opacity: .62;
  font-variant-numeric: tabular-nums;
}
/* 当前行号加深，给「我在第几行」一个落点——官方网站也有。 */
.lc-line-no.is-active { color: var(--lc-text); opacity: 1; font-weight: 600; }
.lc-code-body { position: relative; flex: 1 1 auto; min-width: 0; height: 100%; }
.lc-code-skin {
  margin: 0; border: 0; padding: 12px 13px; box-sizing: border-box;
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  font-size: var(--lc-code-fs); line-height: var(--lc-code-lh);
  letter-spacing: 0; tab-size: 4;
  white-space: pre; word-break: normal; overflow-wrap: normal;
}
/* 下层：被裁切的着色层。宽度必须和 textarea 的滚动内容一致，否则
   横向滚动时下层不动、颜色和文字分离。 */
.lc-code-view {
  position: absolute; inset: 0; overflow: hidden; pointer-events: none;
  color: var(--lc-text); background: transparent;
}
.lc-code-view code { font: inherit; display: block; }
/* 上层：文字透明，只留光标与选区。-webkit-text-fill-color 在部分
   Electron 版本里比 color: transparent 更稳，两个都写。
   高度不用写死：容器 .lc-code-wrap 已经被代码栏的 flex 拉满，
   这里跟着 100% 走。min-height 也交给容器，textarea 上再设一次
   会让它在矮面板里溢出容器。 */
.lc-code-input {
  display: block; position: relative; z-index: 1;
  width: 100%; height: 100%; resize: none;
  overflow: auto; background: transparent;
  color: transparent; -webkit-text-fill-color: transparent; caret-color: var(--lc-text);
  outline: none;
}
.lc-code-input::selection { background: rgba(255,161,22,.28); }
.lc-code-input::placeholder { color: var(--lc-muted2); -webkit-text-fill-color: var(--lc-muted2); }
/* ---- 补全弹层 ----
   绝对定位在 .lc-code-body 里，坐标由 caretPointInPre 量出（见 JS）。
   z-index 必须高过 .lc-code-input（那是 1）：textarea 在上面接着输入，
   但弹层不能被它盖住。
   宽度写死 248px，是为了和 JS 里 COMP_W 的避让计算对上——改一处要改两处。
   行高 26px 同理对应 COMP_ITEM_H；用 padding 撑高会随字体放大，估算就失效了。 */
.lc-comp {
  position: absolute; z-index: 6;
  width: 248px; max-height: 264px; overflow-y: auto;
  padding: 4px 0; box-sizing: border-box;
  border: 1px solid var(--lc-control); border-radius: 8px;
  background: var(--lc-surface); box-shadow: var(--lc-shadow-hover);
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  font-size: 12px;
}
.lc-comp-item {
  display: flex; align-items: center; gap: 8px;
  height: 26px; padding: 0 10px; box-sizing: border-box;
  cursor: pointer; white-space: nowrap; overflow: hidden;
}
.lc-comp-item.is-active { background: var(--lc-raised); }
.lc-comp-kind {
  flex: none; width: 34px; text-align: center;
  font-size: 10px; font-family: inherit; line-height: 16px;
  border-radius: 4px; color: var(--lc-muted2);
  background: var(--lc-raised);
}
.lc-comp-item.is-active .lc-comp-kind { color: var(--lc-text); }
.lc-comp-label { flex: none; color: var(--lc-text); }
/* ---- 左右分区（题目页）----
   整页不滚，两栏各自滚：读长题面时右边编辑器不能跟着滑走。
   滚动容器下移到了 .lc-pane-scroll，所以 .lc-root 那层的
   「撑满 + 裁切」约束一条都不能少。 */
.lc-root-split { height: 100%; }
.lc-page-split {
  display: flex; flex-direction: column;
  height: 100%; min-height: 0; max-width: 1440px;
  padding: 0;
}
.lc-page-split .lc-toolbar-flat {
  flex: none; margin: 0; padding: 14px 22px 12px;
  border-bottom: 1px solid var(--lc-border2);
}
.lc-split-body {
  flex: 1 1 auto; min-height: 0;
  display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  transition: grid-template-columns .18s ease;
}
.lc-pane {
  display: flex; flex-direction: column; min-height: 0; min-width: 0;
  background: transparent;
}
.lc-pane-desc { border-right: 1px solid var(--lc-border2); }
/* 栏头高度**写死**，不靠内边距撑：左栏只有一个 12px 标题（约 36px），
   右栏还多一个 36px 的语言下拉（约 58px），两栏标题会差出 22px，
   并排时一眼就看出来歪。定高 48px 后两栏完全对齐，下拉在栏头里
   压到 28px（见 .lc-pane-head .lc-dd-trigger）。 */
.lc-pane-head {
  flex: none; display: flex; align-items: center; justify-content: space-between; gap: 10px;
  height: 48px; box-sizing: border-box; padding: 0 22px;
  border-bottom: 1px solid var(--lc-border2);
  background: var(--lc-surface);
}
.lc-pane-head .lc-dd-trigger { height: 28px; font-size: 12px; padding: 0 9px; border-radius: 6px; }
.lc-pane-title { margin: 0; font-size: 12px; font-weight: 600; letter-spacing: .04em; color: var(--lc-muted2); }
.lc-pane-scroll {
  flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden;
  overscroll-behavior: contain;
  padding: 16px 22px 22px;
}

/* ---- 两栏折叠 ----
   任一栏可单独收起；两栏不能同时收起——折另一栏时自动展开当前栏。
   收起的那栏宽度压到一条 44px 的竖条，正文整块不渲染，另一栏吃满。
   grid-template-columns 过渡在旧 Chromium 上可能不生效——那也只是没有
   动画，布局仍然正确，不会出现「宽度改了但内容还在」。 */
.lc-split-body.is-desc-collapsed { grid-template-columns: 44px minmax(0, 1fr); }
.lc-split-body.is-code-collapsed { grid-template-columns: minmax(0, 1fr) 44px; }
.lc-pane.is-collapsed { overflow: hidden; }
.lc-pane.is-collapsed .lc-pane-scroll { display: none; }
.lc-pane.is-collapsed .lc-pane-head {
  flex: 1 1 auto;
  flex-direction: column; align-items: center; justify-content: flex-start;
  height: 100%; padding: 14px 0;
  border-bottom: 0; background: transparent;
}
/* 折叠后语言下拉没地方放，直接藏起来——展开时它自然回来。 */
.lc-pane.is-collapsed .lc-pane-head > .lc-dd { display: none; }

/* 栏头标题做成按钮：整块可点，比单独一个小箭头好按。 */
.lc-pane-toggle {
  display: inline-flex; align-items: center; gap: 7px;
  margin: 0; padding: 0; border: 0; background: transparent;
  font: inherit; color: var(--lc-muted2); cursor: pointer; text-align: left;
  transition: color .13s ease;
}
.lc-pane-toggle:hover { color: var(--lc-text); }
.lc-pane-toggle:focus-visible { outline: 2px solid var(--lc-accent); outline-offset: 2px; border-radius: 4px; }
/* 三角一律指向「收起的方向」：左栏朝左、右栏朝右；折叠后翻转 180 度，
   变成指向「展开」。两栏对称，不需要记哪个是哪个。 */
.lc-pane-caret {
  flex: none; width: 0; height: 0;
  border-top: 4px solid transparent; border-bottom: 4px solid transparent;
  border-left: 5px solid currentColor;
  transition: transform .15s ease;
}
.lc-pane-desc .lc-pane-caret { border-left: 0; border-right: 5px solid currentColor; }
.lc-pane-toggle[aria-expanded="false"] .lc-pane-caret { transform: rotate(180deg); }
/* 折叠后竖排：窄条里只有竖着的「题目描述 / 代码」，转 90 度读起来比
   横向截断成「题目…」清楚。 */
.lc-pane.is-collapsed .lc-pane-toggle { writing-mode: vertical-rl; letter-spacing: .12em; }

/* 官网原题链接：排在标签末尾。它是动作不是元信息，所以用强调色描边，
   免得被当成第三个话题标签。 */
.lc-official {
  flex: none; display: inline-flex; align-items: center; gap: 3px;
  margin-left: 2px; padding: 1px 8px; border-radius: 4px;
  border: 1px solid var(--lc-border2); background: transparent;
  font-size: 11px; line-height: 1.5; color: var(--lc-accent);
  text-decoration: none; white-space: nowrap;
  transition: background-color .13s ease, border-color .13s ease;
}
.lc-official:hover { background: var(--lc-raised); border-color: var(--lc-accent); }
.lc-official:focus-visible { outline: 2px solid var(--lc-accent); outline-offset: 2px; }
.lc-official-arrow { font-size: 10px; opacity: .75; }
/* 题面栏的行宽：限宽写在 .lc-desc-inner 这个共同父容器上，题面、错误横幅、
   AI 解题区一起受同一条约束——各写一份必然对不齐。
   之前的坑：.lc-md-desc 上的 margin: 0 auto 被后面同特异性的
   .lc-md { margin: 8px 0 12px } 整条覆盖，题面左贴边、AI 解题区居中，
   错开 19px。父容器没有 .lc-md 类，不会被那条规则波及。
   力扣官网正文行宽偏窄，55~65 字符最舒服（约 46em）。 */
.lc-desc-inner { width: 100%; max-width: 46em; margin: 0 auto; }
/* 只剩题面一栏时放宽行宽：46em 在满屏宽度下窄得像一条竖带。 */
.lc-split-body.is-code-collapsed .lc-desc-inner { max-width: 58em; }
.lc-md-desc > *:first-child { margin-top: 0; }
/* ---- 代码栏随面板高度自适应 ----
   编辑器原来写死 400px。折叠后代码栏独占整屏，仍然只有 400px 高、
   下面一大片空白。改成由栏目高度决定：代码栏的滚动容器排成纵向 flex，
   编辑器吃掉「按钮行 / 判题结果」之外的全部高度。
   只对代码栏启用，题面栏保持普通流式布局（文字高度天然不定）。 */
.lc-pane-code .lc-pane-scroll { display: flex; flex-direction: column; }
/* 只有编辑器需要长大；按钮行明确 flex: none，否则面板一矮它会被压扁。
   其余子元素（错误横幅、判题结果）用 flex 默认值 0 1 auto 即可——空间
   不够时它们先让位，编辑器有 min-height 兜底。 */
.lc-pane-code .lc-code-wrap { flex: 1 1 auto; min-height: 180px; }
.lc-pane-code .lc-code-input { height: 100%; }
.lc-pane-code .lc-pane-scroll > .lc-row { flex: none; }
/* 窄面板：两栏折成上下堆叠。宿主中心面板宽度不定，800px 以下
   左右并排会每栏只有 380px，题面和代码都挤得读不动。 */
@media (max-width: 820px) {
  .lc-split-body { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr) minmax(0, 1fr); }
  .lc-pane-desc { border-right: 0; border-bottom: 1px solid var(--lc-border2); }
  /* 窄屏是上下堆叠，折叠的那栏收成一条 40px 横条，不是竖条。 */
  .lc-split-body.is-desc-collapsed { grid-template-columns: minmax(0, 1fr); grid-template-rows: 40px minmax(0, 1fr); }
  .lc-split-body.is-code-collapsed { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr) 40px; }
  .lc-pane.is-collapsed .lc-pane-head {
    flex-direction: row; align-items: center; justify-content: flex-start;
    height: auto; padding: 0 22px;
    border-bottom: 1px solid var(--lc-border2);
  }
  .lc-pane.is-collapsed .lc-pane-toggle { writing-mode: horizontal-tb; letter-spacing: .12em; }
  /* 横条里的三角统一朝下：左右朝向在堆叠布局里没有意义。 */
  .lc-pane.is-collapsed .lc-pane-caret {
    border-left: 4px solid transparent; border-right: 4px solid transparent;
    border-top: 5px solid currentColor; border-bottom: 0;
    transform: none;
  }
}
/* AI 解题区：在左栏底部，与题面用一条细线隔开。 */
.lc-solve { margin-top: 18px; padding-top: 16px; border-top: 1px solid var(--lc-border2); }
.lc-solve-out { margin-top: 14px; }
.lc-solve-out-title { margin: 0 0 8px; font-size: 12px; font-weight: 600; letter-spacing: .03em; color: var(--lc-muted2); }
/* 代码区按钮行：紧贴编辑器，不要 .lc-row 的 12px 上下外边距。 */
.lc-row-tight { margin: 10px 0 0; }
/* AI 解题区：左标题右按钮，两行说明压在标题下。
   之前只有一个孤零零的按钮，读不出这一区是干什么的。 */
.lc-solve-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.lc-solve-title { flex: 1 1 320px; min-width: 0; }
.lc-solve-title .lc-h3 { margin-bottom: 4px; font-size: 13px; font-weight: 600; letter-spacing: 0; color: var(--lc-text); }
.lc-solve-desc { margin: 0; font-size: 12px; line-height: 1.6; color: var(--lc-muted2); max-width: 52em; }
.lc-solve-actions { flex: none; display: flex; gap: 8px; align-items: center; }
/* 判题结果：按状态换左侧竖线颜色，和错误横幅用同一套表达方式 */
.lc-judge {
  margin-top: 14px; padding: 13px 15px; border-radius: 10px;
  border: 1px solid var(--lc-border2); border-left-width: 3px;
  background: var(--lc-surface);
}
.lc-judge.is-ok { border-left-color: var(--lc-ok); }
.lc-judge.is-bad { border-left-color: var(--lc-bad); }
.lc-judge-head { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
.lc-judge-state { font-size: 15px; font-weight: 650; letter-spacing: -.01em; }
.lc-judge-state.is-ok { color: var(--lc-ok); }
.lc-judge-state.is-bad { color: var(--lc-bad); }
.lc-judge-count { font-size: 12px; color: var(--lc-muted2); font-variant-numeric: tabular-nums; }
.lc-judge-meta { margin: 7px 0 0; font-size: 12px; color: var(--lc-muted2); font-variant-numeric: tabular-nums; }
.lc-judge-sub { margin: 14px 0 7px; font-size: 11px; font-weight: 600; letter-spacing: .03em; color: var(--lc-muted2); }
.lc-md { margin: 8px 0 12px; }
/* 题目正文的 Markdown 排版来自共用层。此前只写了 h1~h3，h4~h6、表格、
 * 引用块、分隔线都没有规则——同一份 renderMarkdown 在三个插件里长得不一样。 */
${markdownCss("lc", {
  border: "var(--lc-border2)",
  raised: "rgba(127,127,127,.08)",
  muted: "var(--lc-muted2)",
  accent: "var(--lc-accent)",
  fontSize: "13px",
})}
.lc-gate { max-width: 440px; margin: 28px auto 0; padding: 26px 26px 22px; border: 1px solid var(--lc-border2); border-radius: 14px; background: var(--lc-surface); box-shadow: var(--lc-shadow); }
/* 下拉：触发器和菜单都用设置区自己的 token。
   之前菜单用 var(--color-background-primary-default, #232326)，兜底值是深色，
   浅色主题下菜单是一块黑底，字也几乎看不见。 */
.lc-dd { position: relative; display: inline-flex; }
.lc-settings .lc-dd, .lc-settings .lc-dd-trigger { width: 100%; }
.lc-dd-trigger {
  height: 36px; box-sizing: border-box; padding: 0 12px;
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  font: inherit; font-size: 13px; text-align: left; cursor: pointer;
  border: 1px solid var(--lc-control); border-radius: 6px;
  background: var(--lc-surface); color: var(--lc-text);
}
.lc-dd-trigger:hover:not(:disabled) { border-color: var(--lc-muted2); }
.lc-dd-trigger:focus-visible { outline: 2px solid var(--lc-accent); outline-offset: -1px; }
.lc-dd-trigger:disabled { opacity: .55; cursor: not-allowed; }
.lc-dd.is-open .lc-dd-trigger { border-color: var(--lc-accent); }
/* 值不截断就会把触发器撑开：选项里有「未做（1234）」这种长文案 */
.lc-dd-value { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.lc-dd-value.is-empty { color: var(--lc-muted2); }
/* 箭头用 CSS 画，不用文本 "▾"：文本字号随字体走，跟 12px 的正文对不齐 */
.lc-dd-caret {
  flex: none; width: 6px; height: 6px; margin-top: -3px;
  border-right: 1.5px solid currentColor;
  border-bottom: 1.5px solid currentColor;
  transform: rotate(45deg); opacity: .55;
}
.lc-dd.is-open .lc-dd-caret { transform: rotate(-135deg); margin-top: 3px; }
.lc-dd-scrim { position: fixed; inset: 0; z-index: 40; }
/* 菜单宽度不能跟触发器绑死。
   原来写 left: 0 + right: 0，绝对定位的宽度就等于 .lc-dd（触发器）的宽度，
   而 .lc-dd-label 又是 nowrap + ellipsis——比触发器长的选项（「已做过（12）」
   对「全部状态」）必然被截断。用户报「下拉很多都看不见每一项的全部文字」就是这个。

   为什么用 inline-flex + column 而不是给子项 width: 100%：
   width: max-content 的容器里子项再写百分比宽度，是标准的循环依赖，
   浏览器只能退化成按包含块（触发器）宽度算——**看起来跟没改一样**。
   inline-flex 的 max-content 由子项内容宽度决定，子项 width: auto 即可。 */
.lc-dd-menu {
  position: absolute; z-index: 50; top: calc(100% + 6px); left: 0;
  display: inline-flex; flex-direction: column;
  min-width: 100%; max-width: min(360px, calc(100vw - 48px));
  max-height: 260px; overflow-y: auto; padding: 4px;
  border-radius: 8px; border: 1px solid var(--lc-border2);
  background: var(--lc-surface); color: var(--lc-text);
  box-shadow: var(--lc-shadow-hover);
}
/* 靠容器右端的下拉（题目页语言选择、筛选栏）要向左展开，
   否则 width: max-content 会越过 .lc-page 右边界，被 .lc-scroll 的
   overflow-x: hidden 直接裁掉。 */
.lc-section-head .lc-dd-menu, .lc-filters .lc-dd-menu { left: auto; right: 0; }
.lc-dd.is-up .lc-dd-menu { top: auto; bottom: calc(100% + 6px); }
/* 子项不能写 width: 100%：菜单宽度本身由 max-content（= 子项宽度）决定，
   子项再取百分比就是循环依赖。用 align-self: stretch 让它在容器定宽后铺满。 */
.lc-dd-item {
  display: flex; align-items: center; gap: 8px; align-self: stretch; box-sizing: border-box;
  text-align: left; font: inherit; font-size: 13px;
  padding: 7px 10px; border: 0; border-radius: 5px; background: transparent;
  color: inherit; cursor: pointer; outline: none;
}
.lc-dd-item.is-active { background: var(--lc-raised); }
.lc-dd-item.is-disabled { opacity: .45; cursor: default; }
.lc-dd-item.is-disabled.is-active { background: transparent; }
/* 正常情况不截断（菜单会撑开）。只在 max-width 封顶时才有 ellipsis 兜底。 */
.lc-dd-label { flex: 0 1 auto; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.lc-dd-check { flex: none; font-size: 12px; color: var(--lc-accent); opacity: 0; }
.lc-dd-item[aria-selected="true"] .lc-dd-check { opacity: 1; }
.lc-dd-group { padding: 6px 10px 2px; font-size: 11px; color: var(--lc-muted2); user-select: none; }
.lc-dd-empty { padding: 8px 10px; font-size: 12px; color: var(--lc-muted2); }
/* Toast：必须不透明实底，半透明叠在列表文字上根本看不清。 */
/* 操作反馈：盒子与两态来自共用层。原来两态的描边色是写死的 rgba，
 * 且没有深色主题下的底色覆盖。 */
${toastCss("lc", {
  border: "var(--lc-border2)",
  surface: "var(--lc-surface)",
  darkSurface: "#17191c",
  text: "var(--lc-text)",
  ok: "#2f9e44",
  bad: "#d9534f",
  fontSize: "12px",
  zIndex: "60",
  names: { ok: "lc-toast-ok", err: "lc-toast-err" },
})}
`;

export default function activate(ctx) {
  appCtx = ctx;
  const mySeq = ++activateSeq;

  const cssDisposer = ctx.theme.injectCss(CSS);

  // 所有注册都存下返回的 disposer：重复 activate / 卸载时逐个撤销。
  // 四个插件（worklog / workspace-config / slash-palette / cli-install-audit）
  // 一直是这么写的；这俩入口漏了之后，二次激活会在设置侧栏出现重复入口。
  const uiDisposers = [];

  uiDisposers.push(ctx.ui.registerCommand({
    key: "open",
    title: () => "力扣：打开学习计划",
    keywords: () => ["leetcode", "力扣", "学习计划", "刷题"],
    run: () => ctx.ui.openCenterTab("main"),
  }));

  uiDisposers.push(ctx.ui.registerCommand({
    key: "login",
    title: () => "力扣：登录账号",
    keywords: () => ["leetcode", "登录", "login"],
    run: () => {
      ctx.ui.openSettings("main");
      void startLogin(ctx);
    },
  }));

  uiDisposers.push(ctx.ui.registerCenterTab({
    key: "main",
    title: () => "力扣",
    icon: Icon,
    component: MainTab,
  }));

  // 没有侧栏入口时用户根本找不到刷题页——只有命令面板能打开，等于藏起来了。
  uiDisposers.push(ctx.ui.registerSidebarNav({
    key: "main",
    label: () => "力扣学习计划",
    icon: Icon,
    order: 46,
    badge: () => {
      const snap = store.snap;
      if (!snap.signedIn || !snap.ongoing.length) return null;
      // 徽标显示「还没开始的计划有几道下一题待做」，比单纯的计划数更有用。
      const todo = snap.ongoing.filter((p) => p.nextQuestion).length;
      return todo > 0 ? String(todo) : null;
    },
    onOpen: () => ctx.ui.openCenterTab("main"),
  }));

  uiDisposers.push(ctx.ui.registerSettingsSection({
    key: "main",
    label: () => "力扣学习计划",
    icon: Icon,
    component: SettingsSection,
  }));

  void (async () => {
    try {
      const savedAuth = await ctx.storage.get("auth");
      if (mySeq !== activateSeq) return;
      if (isAuthShape(savedAuth)) {
        // 旧版本可能存过完整 cookieHeader：这里改成按 session + csrf 重新派生，
        // 存进 store 的就不再是整份域内 cookie。
        const session = savedAuth.session;
        const csrf = savedAuth.csrf || "";
        set({
          auth: {
            session,
            csrf,
            cookieHeader: buildCookieHeader({ session, csrf }),
            username: savedAuth.username || "",
          },
          signedIn: true,
          username: savedAuth.username || "",
        });
      }
      const savedSettings = await ctx.storage.get("settings");
      if (mySeq !== activateSeq) return;
      if (savedSettings && typeof savedSettings === "object") {
        const merged = { ...DEFAULT_SETTINGS };
        for (const key of Object.keys(DEFAULT_SETTINGS)) {
          if (savedSettings[key] !== undefined && savedSettings[key] !== null) merged[key] = savedSettings[key];
        }
        set({ settings: merged, langSlug: merged.defaultLang || "python3" });
      }
    } catch {
      /* defaults */
    } finally {
      if (mySeq === activateSeq) set({ authLoaded: true });
    }
    void pluginDataDir(ctx);
    void verifySavedAuth(ctx);
  })();

  return () => {
    activateSeq += 1;
    fetchSeq += 1;
    detailSeq += 1;
    solveSeq += 1;
    stopLoginPoll();
    if (toastTimer) clearTimeout(toastTimer);
    cancelSolve(ctx);
    for (const d of uiDisposers) {
      try {
        if (typeof d === "function") d();
      } catch {
        /* ignore */
      }
    }
    try {
      cssDisposer();
    } catch {
      /* ignore */
    }
    set({ ...DEFAULT_STATE, authLoaded: false });
  };
}
