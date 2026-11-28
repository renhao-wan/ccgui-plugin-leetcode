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

export const JUDGE_LANG_SLUGS = Object.freeze({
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
export const CHECK_INTERVAL_MS = 1200;
export const CHECK_MAX_TRIES = 30;

export function judgeUrl(kind, slug, id) {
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
export function buildJudgeBody(kind, opts) {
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
export function parseJudgeTask(kind, payload) {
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
export function normalizeJudgeResult(raw) {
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
export function judgeTick(payload) {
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
export function isTooSoon(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  const err = p.error != null ? String(p.error) : "";
  return /too soon/i.test(err);
}
