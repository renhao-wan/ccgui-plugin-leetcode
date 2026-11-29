/** GraphQL 查询与变量校验（纯函数，可单测）。 */

export const PROGRESS_TYPES = Object.freeze(["ON_GOING", "HISTORY"]);

export const Q_USER_STATUS = `query{userStatus{isSignedIn username isPremium isVerified avatar}}`;

export const Q_MY_PLANS = `query GetMyStudyPlan($progressType: PlanUserProgressTypeEnum!, $offset: Int!, $limit: Int!) {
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
export const Q_PLAN_DETAIL = `query($planSlug: String!) {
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

export const Q_QUESTION = `query getQuestionDetail($titleSlug: String!) {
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

export function assertProgressType(progressType) {
  if (!PROGRESS_TYPES.includes(progressType)) {
    throw new Error("invalid progressType: " + progressType + "（仅 ON_GOING / HISTORY）");
  }
  return progressType;
}

export function buildMyPlansBody(progressType, offset = 0, limit = 20) {
  return {
    query: Q_MY_PLANS,
    variables: {
      progressType: assertProgressType(progressType),
      offset: Math.max(0, Number(offset) || 0),
      limit: Math.min(50, Math.max(1, Number(limit) || 20)),
    },
  };
}

export function buildPlanDetailBody(planSlug) {
  const slug = String(planSlug || "").trim();
  if (!slug) throw new Error("planSlug 不能为空");
  return { query: Q_PLAN_DETAIL, variables: { planSlug: slug } };
}

export function buildQuestionBody(titleSlug) {
  const slug = String(titleSlug || "").trim();
  if (!slug) throw new Error("titleSlug 不能为空");
  return { query: Q_QUESTION, variables: { titleSlug: slug } };
}

export function buildUserStatusBody() {
  return { query: Q_USER_STATUS };
}

/**
 * 解析 GraphQL 响应；接口变更时给出明确文案。
 * @returns {{ ok: true, data: object } | { ok: false, kind: string, message: string }}
 */
export function parseGraphqlJson(raw) {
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
