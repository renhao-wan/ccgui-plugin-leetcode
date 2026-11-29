#!/usr/bin/env node
/**
 * 真实接口探针：用已保存的登录态把四条 GraphQL 查询与判题链路各打一遍。
 *
 * 存在的理由：GraphQL 字段名变更**不会**在单测里暴露——单测只校验我们写了什么，
 * 校验不了服务端认不认。2026-11-29 的 400 就是这样漏过去的：
 *   Cannot query field "nameTranslated" on type "TopicTagNode".
 * 那次跑一下这个脚本就能定位到具体是哪个查询、哪个字段。
 *
 * 用法：
 *   node scripts/live-check.mjs [--plan <slug>] [--question <slug>] [--json]
 *
 * 登录态来源（按顺序尝试）：
 *   1. --cookie <file>  显式指定
 *   2. 插件数据目录里的 login-status.json（默认路径见 DEFAULT_STATUS）
 *
 * **不进 check 流水线**：它依赖真实登录态与网络，CI 里必然不可用。
 * 手工在发版前或用户报接口错误时跑。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** 插件运行时的数据目录（宿主 macOS/Windows 同一套布局）。 */
const DEFAULT_STATUS = path.join(
  os.homedir(),
  process.platform === "win32" ? ".ccgui-next" : ".ccgui-next",
  "plugin-data",
  "leetcode",
  "login-status.json",
);

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

function parseArgs(argv) {
  const out = {
    cookie: "",
    plan: "top-100-liked",
    question: "two-sum",
    json: false,
    skipJudge: false,
  };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    const next = argv[i + 1];
    if (a === "--cookie" && next) {
      out.cookie = next;
      i += 1;
    } else if (a === "--plan" && next) {
      out.plan = next;
      i += 1;
    } else if (a === "--question" && next) {
      out.question = next;
      i += 1;
    } else if (a === "--json") {
      out.json = true;
    } else if (a === "--skip-judge") {
      out.skipJudge = true;
    }
  }
  return out;
}

function loadAuth(file) {
  const auth = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!auth || !auth.cookieHeader) {
    throw new Error("登录态里没有 cookieHeader：" + file);
  }
  return auth;
}

function headers(auth) {
  return {
    "Content-Type": "application/json",
    Cookie: auth.cookieHeader,
    Referer: "https://leetcode.cn/",
    "User-Agent": UA,
    ...(auth.csrf ? { "x-csrftoken": auth.csrf } : {}),
  };
}

async function gql(auth, query, variables) {
  const res = await fetch("https://leetcode.cn/graphql/", {
    method: "POST",
    headers: headers(auth),
    body: JSON.stringify({ query, variables }),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    return { status: res.status, ok: false, message: "非 JSON 响应：" + text.slice(0, 200) };
  }
  const errors = Array.isArray(json.errors) ? json.errors : [];
  if (errors.length) {
    return { status: res.status, ok: false, message: errors.map((e) => e.message).join(" ; ") };
  }
  if (res.status !== 200) return { status: res.status, ok: false, message: "HTTP " + res.status };
  return { status: res.status, ok: true, data: json.data || {} };
}

async function main() {
  const args = parseArgs(process.argv);
  const lib = await import("../src/lib/graphql.mjs");
  const judge = await import("../src/lib/judge.mjs");

  const authFile = args.cookie || DEFAULT_STATUS;
  if (!fs.existsSync(authFile)) {
    console.error("找不到登录态文件：" + authFile + "\n先跑一次插件登录，或用 --cookie 指定。");
    process.exit(2);
  }
  const auth = loadAuth(authFile);

  const results = [];
  const record = (name, r, detail) => {
    results.push({ name, ok: r.ok, status: r.status, message: r.message || "", detail: detail || "" });
    if (!args.json) {
      const mark = r.ok ? "ok  " : "FAIL";
      console.log(`${mark} ${name}  ${r.ok ? detail || "" : r.message}`);
    }
  };

  // 1. 登录态
  {
    const r = await gql(auth, lib.Q_USER_STATUS);
    record("userStatus", r, r.ok ? "用户 " + r.data.userStatus.username : "");
  }

  // 2. 我的计划（两种状态都查，枚举值写错会在这里暴露）
  for (const progressType of lib.PROGRESS_TYPES) {
    const r = await gql(auth, lib.buildMyPlansBody(progressType, 0, 20).query,
      lib.buildMyPlansBody(progressType, 0, 20).variables);
    const n = r.ok ? r.data.studyPlanV2UserProgresses.total : "";
    record("myPlans(" + progressType + ")", r, r.ok ? "共 " + n + " 个计划" : "");
  }

  // 3. 计划详情 —— 这条含 CommonTagNode 的 topicTags
  {
    const body = lib.buildPlanDetailBody(args.plan);
    const r = await gql(auth, body.query, body.variables);
    const n = r.ok
      ? (r.data.studyPlanV2Detail.planSubGroups || []).reduce((a, g) => a + (g.questions || []).length, 0)
      : "";
    record("planDetail(" + args.plan + ")", r, r.ok ? n + " 道题" : "");
  }

  // 4. 题目详情 —— 这条含 TopicTagNode 的 topicTags，就是 2026-11-29 那次 400 的现场
  let question = null;
  {
    const body = lib.buildQuestionBody(args.question);
    const r = await gql(auth, body.query, body.variables);
    question = r.ok ? r.data.question : null;
    record("question(" + args.question + ")", r, r.ok ? question.translatedTitle || question.title : "");
  }

  // 5. 判题链路：先跑一次真实运行，再轮询到出结果。
  if (!args.skipJudge && question) {
    const snippet = (question.codeSnippets || []).find((s) => s.langSlug === "python3");
    if (!snippet) {
      record("judge", { ok: false, message: "题目没有 python3 模板" });
    } else {
      const body = judge.buildJudgeBody("test", {
        questionId: question.questionId,
        lang: "python3",
        code: snippet.code,
        dataInput: question.sampleTestCase || question.exampleTestcases || "",
      });
      const res = await fetch(judge.judgeUrl("test", args.question), {
        method: "POST",
        headers: headers(auth),
        body: JSON.stringify(body),
      });
      const payload = await res.json().catch(() => ({}));
      const tasks = judge.parseJudgeTask("test", payload);
      if (!tasks) {
        record("judge", { ok: false, status: res.status, message: JSON.stringify(payload).slice(0, 200) });
      } else {
        let result = null;
        for (let i = 0; i < judge.CHECK_MAX_TRIES; i += 1) {
          const cr = await fetch(judge.judgeUrl("check", "", tasks[0].id), { headers: headers(auth) });
          const cj = await cr.json().catch(() => ({}));
          if (cj.state === "SUCCESS") {
            result = judge.normalizeJudgeResult(cj);
            break;
          }
          await new Promise((r) => setTimeout(r, judge.CHECK_INTERVAL_MS));
        }
        if (!result) record("judge", { ok: false, message: "轮询超时，未拿到判题结果" });
        else record("judge", { ok: true }, result.state + " " + result.passed + "/" + result.total);
      }
    }
  }

  // 6. 报告
  const failed = results.filter((r) => !r.ok);
  if (args.json) {
    process.stdout.write(JSON.stringify({ ok: failed.length === 0, results }, null, 2) + "\n");
  } else {
    console.log("\n" + (failed.length ? "FAILED " + failed.length + "/" + results.length : "LIVE_OK 全部 " + results.length + " 项通过"));
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err && err.message ? err.message : String(err));
  process.exit(1);
});
