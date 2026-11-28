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

export function langLabel(slug) {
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
export function buildSolvePrompt(opts) {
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
export function extractFirstCodeBlock(text) {
  const src = String(text || "");
  const m = src.match(/```[a-zA-Z0-9_+-]*\r?\n([\s\S]*?)```/);
  return m ? m[1].replace(/\s+$/, "") : "";
}

export function solutionFileName(titleSlug, langSlug) {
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
