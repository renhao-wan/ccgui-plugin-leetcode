import assert from "node:assert/strict";
import test from "node:test";
import {
  buildJudgeBody,
  isTooSoon,
  judgeTick,
  judgeUrl,
  normalizeJudgeResult,
  parseJudgeTask,
} from "../src/lib/judge.mjs";

test("judgeUrl 三个端点与 vsc-leetcode-cli 一致", () => {
  assert.equal(
    judgeUrl("test", "two-sum"),
    "https://leetcode.cn/problems/two-sum/interpret_solution/",
  );
  assert.equal(judgeUrl("submit", "two-sum"), "https://leetcode.cn/problems/two-sum/submit/");
  assert.equal(
    judgeUrl("check", "", "123"),
    "https://leetcode.cn/submissions/detail/123/check/",
  );
  assert.throws(() => judgeUrl("test", "  "), /slug/);
  assert.throws(() => judgeUrl("check", "x", ""), /id/);
  assert.throws(() => judgeUrl("nope", "x"), /未知判题类型/);
});

test("buildJudgeBody：测试带 data_input，提交带 judge_type=large", () => {
  const test = buildJudgeBody("test", {
    questionId: 1,
    lang: "python3",
    code: "def f(): pass",
    dataInput: "[2,7,11,15]\n9",
  });
  assert.equal(test.question_id, 1);
  assert.equal(test.lang, "python3");
  assert.equal(test.typed_code, "def f(): pass");
  assert.equal(test.data_input, "[2,7,11,15]\n9");
  assert.equal(test.test_mode, false);

  const submit = buildJudgeBody("submit", { questionId: 1, lang: "cpp", code: "int main(){}" });
  assert.equal(submit.judge_type, "large");
  assert.equal(submit.data_input, undefined);
  assert.equal(submit.test_mode, false);
});

test("buildJudgeBody 拒绝无效输入", () => {
  assert.throws(() => buildJudgeBody("test", { questionId: 0, lang: "python3", code: "x" }), /questionId/);
  assert.throws(() => buildJudgeBody("test", { questionId: "abc", lang: "python3", code: "x" }), /questionId/);
  assert.throws(() => buildJudgeBody("test", { questionId: 1, lang: "", code: "x" }), /lang/);
  assert.throws(() => buildJudgeBody("test", { questionId: 1, lang: "python3", code: "   " }), /代码/);
});

test("parseJudgeTask：运行测试可能给两个 id，提交只给一个", () => {
  const test = parseJudgeTask("test", { interpret_id: "a1", interpret_expected_id: "b1" });
  assert.deepEqual(test, [
    { type: "Actual", id: "a1" },
    { type: "Expected", id: "b1" },
  ]);

  const one = parseJudgeTask("test", { interpret_id: "a1" });
  assert.deepEqual(one, [{ type: "Actual", id: "a1" }]);

  const submit = parseJudgeTask("submit", { submission_id: "s9" });
  assert.deepEqual(submit, [{ type: "Actual", id: "s9" }]);

  assert.equal(parseJudgeTask("test", {}), null);
  assert.equal(parseJudgeTask("submit", null), null);
});

test("judgeTick 区分等待 / 完成 / 失败", () => {
  assert.equal(judgeTick({ state: "PENDING" }), "wait");
  assert.equal(judgeTick({ state: "STARTED" }), "wait");
  assert.equal(judgeTick({}), "wait");
  assert.equal(judgeTick({ state: "SUCCESS" }), "done");
  assert.equal(judgeTick({ state: "sUcCeSs" }), "done");
  assert.equal(judgeTick({ state: "WEIRD" }), "fail");
  assert.equal(judgeTick(null), "fail");
});

test("isTooSoon 识别力扣的频率限制（HTTP 200 但 body.error）", () => {
  assert.equal(isTooSoon({ error: "You have submitted too soon, try again in 5 seconds." }), true);
  assert.equal(isTooSoon({ error: "Too Soon" }), true);
  assert.equal(isTooSoon({ error: "some other error" }), false);
  assert.equal(isTooSoon({}), false);
  assert.equal(isTooSoon(null), false);
});

test("normalizeJudgeResult：通过", () => {
  const r = normalizeJudgeResult({
    run_success: true,
    status_msg: "Accepted",
    status_runtime: "52 ms",
    status_memory: "15.9 MB",
    runtime_percentile: 91.2,
    memory_percentile: 80.5,
    total_correct: 60,
    total_testcases: 60,
    submission_id: "123456",
    code_output: "[0,1]",
    expected_output: "[0,1]",
  });
  assert.equal(r.ok, true);
  assert.equal(r.state, "Accepted");
  assert.equal(r.passed, 60);
  assert.equal(r.total, 60);
  assert.equal(r.runtimePercentile, 91.2);
  assert.equal(r.compileError, "");
});

test("normalizeJudgeResult：答案是错的，即使 run_success 也不能算 ok", () => {
  const r = normalizeJudgeResult({
    run_success: true,
    status_msg: "Wrong Answer",
    total_correct: 10,
    total_testcases: 60,
    submission_id: "123",
  });
  assert.equal(r.ok, false);
  assert.equal(r.state, "Wrong Answer");
});

test("normalizeJudgeResult：只要有 _error 字段就不算 ok", () => {
  const r = normalizeJudgeResult({
    run_success: true,
    status_msg: "Accepted",
    total_correct: 1,
    total_testcases: 1,
    runtime_error: "IndexError: list index out of range",
  });
  assert.equal(r.ok, false);
  assert.match(r.compileError, /IndexError/);
});

test("normalizeJudgeResult：运行测试用 code_answer / expected_code_answer", () => {
  const r = normalizeJudgeResult({
    run_success: true,
    status_msg: "Accepted",
    total_correct: 1,
    total_testcases: 1,
    submission_id: "runcode-abc",
    code_answer: ["[0,1]", "[2,3]"],
    expected_code_answer: ["[0,1]", "[2,3]"],
  });
  assert.equal(r.answer, "[0,1]\n[2,3]");
  assert.equal(r.expected, "[0,1]\n[2,3]");
});

test("normalizeJudgeResult 容忍空 / 脏输入", () => {
  const r = normalizeJudgeResult(null);
  assert.equal(r.ok, false);
  assert.equal(r.passed, 0);
  assert.equal(r.total, 0);
  assert.equal(r.runtimePercentile, null);
});
