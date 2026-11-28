/**
 * 题面 HTML → Markdown（轻量），以及安全链接校验。
 * 不用 DOM / innerHTML：只做字符串变换，再交给共用包 markdown 渲染。
 */

const BLOCK_TAGS = /^(p|div|section|article|h[1-6]|li|tr|blockquote|pre|ul|ol|table|br|hr)$/i;

export function safeHref(href) {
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
export function htmlToMarkdown(html) {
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
export function looksLikeRawHtml(s) {
  return /<\s*(script|iframe|object|embed)\b/i.test(String(s || ""));
}

export { BLOCK_TAGS };
