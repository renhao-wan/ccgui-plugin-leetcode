/** 学习计划进度计算与列表归一化。 */

export function progressPercent(finished, total) {
  const f = Math.max(0, Number(finished) || 0);
  const t = Math.max(0, Number(total) || 0);
  if (t <= 0) return 0;
  return Math.min(100, Math.round((f / t) * 100));
}

export function progressLabel(finished, total) {
  const f = Math.max(0, Number(finished) || 0);
  const t = Math.max(0, Number(total) || 0);
  return f + "/" + t;
}

/**
 * 归一化 studyPlanV2UserProgresses 一项。
 */
export function normalisePlanProgress(row) {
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

export function normalisePlanList(payload) {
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

export function countByStatus(questions) {
  const out = { TO_DO: 0, PAST_SOLVED: 0, other: 0 };
  for (const q of questions || []) {
    const s = q && q.status;
    if (s === "TO_DO") out.TO_DO += 1;
    else if (s === "PAST_SOLVED") out.PAST_SOLVED += 1;
    else out.other += 1;
  }
  return out;
}

export function filterQuestions(questions, opts) {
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

export function flattenPlanQuestions(detail) {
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
