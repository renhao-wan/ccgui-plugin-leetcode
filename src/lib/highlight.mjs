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

export function langConfig(langSlug) {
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
export function tokenize(code, langSlug) {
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
export function highlightSpans(code, langSlug, prefix = "lc") {
  return tokenize(code, langSlug)
    .filter((t) => t.type !== "plain" && t.type !== "punct")
    .map((t) => ({ text: t.text, cls: prefix + "-hl-" + t.type, type: t.type }));
}

/**
 * 整段 token 拆分（含 plain/punct），渲染层按顺序输出。
 * 与 highlightSpans 的区别：这个不丢 plain，用于需要保留完整文本的叠层高亮。
 */
export function highlightTokens(code, langSlug) {
  return tokenize(code, langSlug);
}

export const SUPPORTED_LANGS = Object.keys(LANGS);
