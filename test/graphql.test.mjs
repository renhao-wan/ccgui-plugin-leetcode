import assert from "node:assert/strict";
import test from "node:test";
import {
  assertProgressType,
  buildMyPlansBody,
  buildPlanDetailBody,
  buildQuestionBody,
  parseGraphqlJson,
  PROGRESS_TYPES,
  Q_MY_PLANS,
  Q_PLAN_DETAIL,
  Q_QUESTION,
  Q_USER_STATUS,
} from "../src/lib/graphql.mjs";

test("progressType 白名单只接受 ON_GOING / HISTORY", () => {
  assert.deepEqual(PROGRESS_TYPES, ["ON_GOING", "HISTORY"]);
  assert.equal(assertProgressType("ON_GOING"), "ON_GOING");
  assert.equal(assertProgressType("HISTORY"), "HISTORY");
  for (const bad of ["OnGoing", "ONGOING", "Ongoing", "history", ""]) {
    assert.throws(() => assertProgressType(bad), /invalid progressType/);
  }
});

test("buildMyPlansBody 带上正确枚举与分页", () => {
  const body = buildMyPlansBody("ON_GOING", 0, 20);
  assert.equal(body.variables.progressType, "ON_GOING");
  assert.equal(body.variables.offset, 0);
  assert.equal(body.variables.limit, 20);
  assert.match(body.query, /studyPlanV2UserProgresses/);
});

test("buildPlanDetailBody / buildQuestionBody 拒绝空 slug", () => {
  assert.throws(() => buildPlanDetailBody(""), /planSlug/);
  assert.throws(() => buildQuestionBody("  "), /titleSlug/);
  assert.equal(buildPlanDetailBody("top-100-liked").variables.planSlug, "top-100-liked");
  assert.equal(buildQuestionBody("two-sum").variables.titleSlug, "two-sum");
});

test("parseGraphqlJson 识别 schema 变更与正常 data", () => {
  const ok = parseGraphqlJson(JSON.stringify({ data: { userStatus: { isSignedIn: true } } }));
  assert.equal(ok.ok, true);
  assert.equal(ok.data.userStatus.isSignedIn, true);

  const schema = parseGraphqlJson({
    errors: [{ message: "Cannot query field \"studyPlanV2UserProgresses\" on type \"Query\"." }],
  });
  assert.equal(schema.ok, false);
  assert.equal(schema.kind, "schema");
  assert.match(schema.message, /接口可能已变更/);

  const bad = parseGraphqlJson("not-json");
  assert.equal(bad.ok, false);
  assert.equal(bad.kind, "parse");
});

test("计划详情不查询 award —— 它是对象类型，裸写字段会 400", () => {
  // 线上真实报错：Field "award" of type "MedalNode" must have a sub selection
  // 这条一旦回归，整个计划拉取直接失败，用户看到的是 HTTP 400。
  const body = buildPlanDetailBody("top-interview-150");
  assert.doesNotMatch(body.query, /(^|[\s{])award([\s}]|$)/, "award 必须去掉或改成带子选择的形式");
  assert.match(body.query, /studyPlanV2Detail/);
  assert.match(body.query, /planSubGroups/);
  assert.equal(body.variables.planSlug, "top-interview-150");
});

test("GraphQL 查询里不能出现 // 注释 —— 注释符是 #，// 会 400", () => {
  // 线上真实报错：
  //   Syntax Error GraphQL (3:5) Unexpected character "/".
  //   {"2: studyP...}
  // 原因是在查询模板里写了 // 中文注释。GraphQL 只认 #，
  // 而且模板字符串里的 // 会被原样发给服务器，不是 JS 注释。
  const queries = [Q_MY_PLANS, Q_PLAN_DETAIL, Q_QUESTION, Q_USER_STATUS];
  for (const q of queries) {
    assert.doesNotMatch(q, /\/\//, "查询里出现了 //：" + q.slice(0, 60));
  }
});

test("GraphQL 查询引用的字段都带子选择（不能裸写对象字段）", () => {
  // 这条是 award 那次 400 的通用化：对象类型字段不带 { } 会 400。
  // 只检查已知的几种对象类型字段名，避免过度限制。
  const objectFields = ["award", "planSubGroups", "questions", "codeSnippets", "topicTags", "nextQuestion"];
  for (const f of objectFields) {
    const re = new RegExp("(^|[\\s{])" + f + "(\\s*})", "m");
    assert.doesNotMatch(Q_PLAN_DETAIL + Q_MY_PLANS + Q_QUESTION, re, f + " 是对象字段，必须带子选择");
  }
});

test("topicTags 的中文字段名按节点类型分开 —— 两种节点字段名正好相反", () => {
  // 线上真实报错：
  //   Cannot query field "nameTranslated" on type "TopicTagNode".
  // 根因是两个 topicTags 不是同一个类型，中文字段名也不一样：
  //   question.topicTags          → TopicTagNode，字段是 translatedName
  //   plan.questions[].topicTags  → CommonTagNode，字段是 nameTranslated
  // 写反哪一个都直接 400，整个查询挂掉。用真实接口逐条验证过（2026-11-29）。
  assert.match(Q_QUESTION, /topicTags\s*\{[^}]*\btranslatedName\b/,
    "题目详情的 topicTags 是 TopicTagNode，必须用 translatedName");
  assert.doesNotMatch(Q_QUESTION, /\bnameTranslated\b/,
    "TopicTagNode 上没有 nameTranslated，写了就 400");

  assert.match(Q_PLAN_DETAIL, /topicTags\s*\{[^}]*\bnameTranslated\b/,
    "计划详情的 topicTags 是 CommonTagNode，必须用 nameTranslated");
  assert.doesNotMatch(Q_PLAN_DETAIL, /\btranslatedName\b/,
    "CommonTagNode 上没有 translatedName，写了就 400");
});
