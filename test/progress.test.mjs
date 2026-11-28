import assert from "node:assert/strict";
import test from "node:test";
import {
  countByStatus,
  filterQuestions,
  flattenPlanQuestions,
  normalisePlanList,
  progressLabel,
  progressPercent,
} from "../src/lib/progress.mjs";

test("进度百分比与标签", () => {
  assert.equal(progressPercent(53, 100), 53);
  assert.equal(progressPercent(0, 0), 0);
  assert.equal(progressPercent(5, 3), 100);
  assert.equal(progressLabel(5, 50), "5/50");
});

test("未登录 null payload 降级", () => {
  const empty = normalisePlanList(null);
  assert.equal(empty.signedOut, true);
  assert.deepEqual(empty.items, []);
});

test("归一化真实结构", () => {
  const list = normalisePlanList({
    total: 1,
    hasMore: false,
    planUserProgresses: [
      {
        id: "1",
        finishedQuestionNum: 53,
        plan: { slug: "top-100-liked", name: "LeetCode 热题 100", questionNum: 100 },
        nextQuestionInfo: {
          nextQuestion: { titleSlug: "minimum-window-substring", title: "Minimum Window Substring" },
        },
      },
    ],
  });
  assert.equal(list.signedOut, false);
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].slug, "top-100-liked");
  assert.equal(list.items[0].nextQuestion.titleSlug, "minimum-window-substring");
});

test("筛选与计数", () => {
  const qs = [
    { titleSlug: "a", title: "Two Sum", difficulty: "EASY", status: "PAST_SOLVED", questionFrontendId: "1" },
    { titleSlug: "b", translatedTitle: "窗口", difficulty: "HARD", status: "TO_DO", questionFrontendId: "76" },
  ];
  assert.deepEqual(countByStatus(qs), { TO_DO: 1, PAST_SOLVED: 1, other: 0 });
  assert.equal(filterQuestions(qs, { status: "TO_DO" }).length, 1);
  assert.equal(filterQuestions(qs, { difficulty: "EASY" }).length, 1);
  assert.equal(filterQuestions(qs, { keyword: "窗口" }).length, 1);

  const flat = flattenPlanQuestions({
    planSubGroups: [{ slug: "g1", name: "数组", questions: qs }],
  });
  assert.equal(flat.length, 2);
  assert.equal(flat[0].groupName, "数组");
});
