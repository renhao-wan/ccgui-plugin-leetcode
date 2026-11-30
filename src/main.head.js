/**
 * 力扣学习计划（CC GUI 插件）。
 *
 * 登录：落盘 scripts/login.mjs + mini-ws.mjs → exec:node 起 Chrome CDP 取 cookie。
 * 数据：plugin_http_request → https://leetcode.cn/graphql/
 * AI：ctx.agent.start 生成题解；不做自动提交。
 */

/*__LIB_SOURCE__*/

/*__LIB_SOURCE_END__*/

/*__MINI_WS_SOURCE__*/
/*__LOGIN_SOURCE__*/

const PLUGIN_ID = "leetcode";
const GQL_URL = "https://leetcode.cn/graphql/";
const FEEDBACK_ENDPOINT = "https://ccgui-feedback.2653990378.workers.dev";
const FEEDBACK_REPO = "renhao-wan/ccgui-plugin-leetcode";
const REQUEST_TIMEOUT_MS = 20000;
const FEEDBACK_TIMEOUT_MS = 15000;
const AGENT_TIMEOUT_MS = 180000;
const LOGIN_POLL_MS = 1200;
const DEFAULT_CDP_PORT = 9411;

let appCtx = null;
let activateSeq = 0;
let fetchSeq = 0;
/**
 * 题面/计划详情的代际号。两者都写「当前正在看什么」那组键
 * （question / questionSlug / planDetail / planSlug），而网络是乱序的：
 * 快速点 A 再点 B，B 先回、A 后回时，页面会显示 A 的题面配 B 的链接，
 * 判题请求的 slug 与 questionId 也会来自两道不同的题。
 */
let detailSeq = 0;
let solveSeq = 0;
let judgeSeq = 0;
let loginPollTimer = null;
let toastTimer = null;
let feedbackNet = null;
let activeSolve = null;

const DEFAULT_SETTINGS = {
  defaultLang: "python3",
  browserOrder: [],   // 浏览器优先级 + 自定义路径清单（探测不到的那部分）
  engine: "",
  model: "",
  workspacePath: "",  // AI 解题的工作目录；空 = 用插件数据目录
  solveSessionId: "",
};

const DEFAULT_AUTH = {
  session: "",
  csrf: "",
  cookieHeader: "",
  username: "",
};

const DEFAULT_STATE = {
  settings: { ...DEFAULT_SETTINGS },
  auth: { ...DEFAULT_AUTH },
  authLoaded: false,
  signedIn: false,
  username: "",
  view: "plans", // plans | plan | question
  tab: "ON_GOING", // ON_GOING | HISTORY
  ongoing: [],
  history: [],
  loading: false,
  loaded: false,
  error: "",
  errorKind: "",
  loginPhase: "", // "" | starting | waiting | done | error | cancelled
  loginMessage: "",
  planSlug: "",
  planDetail: null,
  planLoading: false,
  statusFilter: "ALL",
  difficultyFilter: "ALL",
  keyword: "",
  questionSlug: "",
  question: null,
  questionLoading: false,
  langSlug: "python3",
  // 判题（运行测试 / 提交）。代码是用户可编辑的，不是只读模板。
  codeText: "",
  judgeRunning: false,
  judgeKind: "",        // "" | test | submit
  judgePhase: "",       // "" | sending | polling
  // 题目页两栏折叠态。放在 store 而不是组件内 state：题目页在判题刷新、
  // 语言切换时都会重渲染，组件内 state 本身能活，但切题时我们希望它复位，
  // 复位就得有 ready 的落点——统一收在这里。
  descCollapsed: false,
  codeCollapsed: false,
  judgeResult: null,    // normalizeJudgeResult 的返回值
  judgeError: "",
  solving: false,
  solveText: "",
  solveError: "",
  solveStopped: false,
  toast: "",
  toastKind: "",
  catalog: [],
  catalogLoaded: false,
  storagePath: "",
  browsers: [],       // [{ name, path }]，本机探测到的 Chromium 系浏览器
  browsersLoaded: false,
  browserScanning: false,
};

function createStore(initial) {
  let snap = { ...initial };
  const listeners = new Set();
  return {
    get snap() {
      return snap;
    },
    set(patch) {
      snap = { ...snap, ...patch };
      for (const fn of listeners) fn(snap);
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

const store = createStore({ ...DEFAULT_STATE });
function set(patch) {
  store.set(patch);
}

function showToast(msg, kind) {
  set({ toast: String(msg || ""), toastKind: kind || "" });
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => set({ toast: "", toastKind: "" }), 2800);
}

function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error((label || "op") + " timeout")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function joinPath(root, ...parts) {
  const base = String(root || "").replace(/[\\/]+$/, "");
  const sep = base.includes("\\") ? "\\" : "/";
  let out = base;
  for (const p of parts) {
    const bit = String(p || "")
      .replace(/^[/\\]+/, "")
      .replace(/[/\\]+/g, sep);
    if (bit) out += sep + bit;
  }
  return out;
}

function hostAppVersion(ctx) {
  try {
    return ctx && ctx.host && typeof ctx.host.appVersion === "string" ? ctx.host.appVersion : "";
  } catch {
    return "";
  }
}

function getFeedbackNet() {
  if (!feedbackNet) {
    feedbackNet = createFeedbackNet(appCtx, {
      endpoint: FEEDBACK_ENDPOINT,
      pluginId: PLUGIN_ID,
      timeoutMs: FEEDBACK_TIMEOUT_MS,
    });
  }
  return feedbackNet;
}

async function sendFeedback(ctx, text) {
  return getFeedbackNet().send(text);
}
async function fetchQuota(ctx) {
  return getFeedbackNet().quota();
}

async function pluginDataDir(ctx) {
  if (store.snap.storagePath) return store.snap.storagePath;
  const ds = ctx && ctx.documentStorage;
  if (!ds || typeof ds.getLocation !== "function") return "";
  try {
    const loc = await ds.getLocation();
    const p = String(loc && loc.path ? loc.path : "").replace(/[\\/]+$/, "");
    if (p) set({ storagePath: p });
    return p;
  } catch {
    return "";
  }
}

async function writeDoc(ctx, rel, content) {
  const ds = ctx.documentStorage;
  const existing = await ds.readText(rel);
  if (existing && existing.version) {
    return ds.writeTextAtomic(rel, content, existing.version);
  }
  try {
    return await ds.writeTextAtomic(rel, content, null);
  } catch {
    const again = await ds.readText(rel);
    return ds.writeTextAtomic(rel, content, again && again.version ? again.version : null);
  }
}

async function readDocText(ctx, rel) {
  try {
    const r = await ctx.documentStorage.readText(rel);
    return r && typeof r.content === "string" ? r.content : "";
  } catch {
    return "";
  }
}

/** 删掉一个中转文件（读完就删，别把凭据留在磁盘上）。失败无妨。 */
async function removeDoc(ctx, rel) {
  const ds = ctx && ctx.documentStorage;
  if (!ds || typeof ds.remove !== "function") return;
  try {
    const doc = await ds.readText(rel);
    if (doc && doc.version) await ds.remove(rel, doc.version);
  } catch {
    /* ignore */
  }
}

const TRANSIENT_NET =
  /error sending request|econnreset|econnrefused|connection reset|connection closed|socket hang up|dns|tls|certificate|unexpected eof/i;

function messageOf(error) {
  const raw = error && error.message ? String(error.message) : String(error || "");
  if (/network:|no declared network|missing permission|without declaring/i.test(raw)) {
    return "网络授权未生效，请重新安装插件";
  }
  if (/timed?\s*out|timeout/i.test(raw)) return "请求超时，请稍后重试";
  if (TRANSIENT_NET.test(raw)) return "连不上力扣：检查本机网络或系统代理后重试";
  return raw || "请求失败";
}

async function httpRequestOnce(method, url, headers, body) {
  const res = await withTimeout(
    appCtx.bridge.invoke("plugin_http_request", {
      method,
      url,
      headers: headers || {},
      body: body == null ? null : body,
    }),
    REQUEST_TIMEOUT_MS,
    "http",
  );
  return { status: Number(res && res.status) || 0, body: res && typeof res.body === "string" ? res.body : "" };
}

async function httpRequest(method, url, headers, body) {
  try {
    return await httpRequestOnce(method, url, headers, body);
  } catch (error) {
    const raw = error && error.message ? String(error.message) : String(error || "");
    if (!TRANSIENT_NET.test(raw) || /timed?\s*out|timeout|permission|network:/i.test(raw)) throw error;
    await new Promise((r) => setTimeout(r, 400));
    return httpRequestOnce(method, url, headers, body);
  }
}

function authHeaders() {
  const auth = store.snap.auth;
  const cookie = buildCookieHeader(auth);
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
    Referer: "https://leetcode.cn/",
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  };
  if (cookie) headers.Cookie = cookie;
  if (auth && auth.csrf) headers["x-csrftoken"] = auth.csrf;
  return headers;
}

async function gql(body) {
  const res = await httpRequest("POST", GQL_URL, authHeaders(), JSON.stringify(body));
  if (res.status < 200 || res.status >= 300) {
    const hint = (res.body || "").replace(/\s+/g, " ").slice(0, 90);
    return {
      ok: false,
      kind: "http",
      message: "力扣返回 HTTP " + res.status + (hint ? "：" + hint : "") + "。如长期失败请反馈。",
    };
  }
  return parseGraphqlJson(res.body);
}

async function ensureScripts(ctx) {
  await writeDoc(ctx, "scripts/mini-ws.mjs", MINI_WS_SOURCE);
  await writeDoc(ctx, "scripts/login.mjs", LOGIN_SOURCE);
}

/* ---------- 判题：运行测试用例 / 提交 ---------- */

function judgeHeaders() {
  const auth = store.snap.auth;
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
    Referer: "https://leetcode.cn/",
    Origin: "https://leetcode.cn",
    "X-Requested-With": "XMLHttpRequest",
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  };
  const cookie = buildCookieHeader(auth);
  if (cookie) headers.Cookie = cookie;
  if (auth && auth.csrf) headers["x-csrftoken"] = auth.csrf;
  return headers;
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/** 发一次判题请求，处理「too soon」的线性退避；返回任务 id 列表或 null。 */
async function sendJudge(kind, slug, body) {
  const url = judgeUrl(kind, slug);
  let delay = 1;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const res = await httpRequest("POST", url, judgeHeaders(), JSON.stringify(body));
    if (res.status === 403 || res.status === 401) {
      throw new Error("登录已失效，请重新登录");
    }
    if (res.status < 200 || res.status >= 300) {
      const hint = String(res.body || "").replace(/\s+/g, " ").slice(0, 90);
      throw new Error("力扣返回 HTTP " + res.status + (hint ? "：" + hint : ""));
    }
    let payload = null;
    try {
      payload = JSON.parse(res.body);
    } catch {
      throw new Error("力扣返回了无法解析的判题任务");
    }
    if (isTooSoon(payload)) {
      // 「运行代码太快了」不是失败：等一会儿再发。
      await sleepMs(delay * 1000);
      delay += 1;
      continue;
    }
    if (payload && payload.error) throw new Error(String(payload.error));
    return parseJudgeTask(kind, payload);
  }
  throw new Error("力扣提示操作过于频繁，请稍后再试");
}

/** 轮询一个判题任务直到 SUCCESS 或超时。 */
async function waitJudge(taskId) {
  const url = judgeUrl("check", "", taskId);
  for (let i = 0; i < CHECK_MAX_TRIES; i += 1) {
    await sleepMs(CHECK_INTERVAL_MS);
    const res = await httpRequest("GET", url, judgeHeaders(), null);
    if (res.status === 403 || res.status === 401) throw new Error("登录已失效，请重新登录");
    if (res.status < 200 || res.status >= 300) continue;
    let payload = null;
    try {
      payload = JSON.parse(res.body);
    } catch {
      continue;
    }
    const tick = judgeTick(payload);
    if (tick === "done") return payload;
    if (tick === "fail") {
      // 力扣偶尔在还没排上队时给出非预期 state，别立刻失败，给它一次机会。
      if (i < 3) continue;
      throw new Error("判题失败：" + String((payload && payload.state) || "未知状态"));
    }
  }
  throw new Error("判题超时，请稍后重试");
}

/**
 * 运行测试用例 / 提交。
 *
 * 与 vsc-leetcode-cli 一致：先发一次拿到任务 id，再轮询 check 端点。
 * 运行测试会返回两个 id（你的输出 + 期望输出），两个都要等到才有完整结果。
 */
async function runJudge(ctx, kind) {
  const snap = store.snap;
  if (snap.judgeRunning) return;
  const q = snap.question;
  if (!q) return;
  const slug = snap.questionSlug;
  if (!slug) return;

  // questionId 与 questionFrontendId 在绝大多数题上相同，但前端展示用的
  // questionFrontendId 是字符串、且少数题两者不一致。判题接口要的是前者。
  const questionId = q.questionId;
  const lang = JUDGE_LANG_SLUGS[snap.langSlug] || snap.langSlug;
  const dataInput = kind === "test" ? String(q.sampleTestCase || q.exampleTestcases || "") : undefined;

  let body;
  try {
    body = buildJudgeBody(kind, {
      questionId,
      lang,
      code: snap.codeText,
      dataInput,
    });
  } catch (error) {
    set({ judgeError: messageOf(error), judgeResult: null });
    return;
  }

  set({
    judgeRunning: true,
    judgeKind: kind,
    judgePhase: "sending",
    judgeResult: null,
    judgeError: "",
  });

  const mySeq = ++judgeSeq;
  try {
    const tasks = await sendJudge(kind, slug, body);
    if (!tasks || !tasks.length) throw new Error("力扣没有返回判题任务 id");
    if (mySeq !== judgeSeq) return;
    set({ judgePhase: "polling" });

    const payloads = await Promise.all(tasks.map((t) => waitJudge(t.id)));
    if (mySeq !== judgeSeq) return;

    // Actual 那条是主结果；Expected 只用于展示期望输出。
    const actual = payloads[0];
    const result = normalizeJudgeResult(actual);
    const expected = payloads.find((p, i) => tasks[i] && tasks[i].type === "Expected");
    if (expected && !result.expected) {
      const e = normalizeJudgeResult(expected);
      result.expected = e.answer || e.stdout || "";
    }
    if (kind === "test" && result.ok) result.state = "通过（测试用例全部正确）";

    set({ judgeRunning: false, judgePhase: "", judgeResult: result });
    // 提交通过了就顺手刷新计划进度，用户能立刻看到「已做」的变化。
    if (kind === "submit" && result.ok) void refreshAfterSubmit(ctx);
  } catch (error) {
    if (mySeq !== judgeSeq) return;
    set({ judgeRunning: false, judgePhase: "", judgeError: messageOf(error) });
  }
}

function cancelJudge() {
  judgeSeq += 1;
  set({ judgeRunning: false, judgePhase: "", judgeKind: "" });
}

/**
 * 提交通过后刷新当前计划，让题目的「已做」状态与进度条跟上。
 *
 * 两个都不能做：
 *   - 不能切视图。`loadPlanDetail` 默认会 `view: "plan"`，用户正看着判题结果，
 *     一刷新就被踢回计划页——「提交成功后不需要返回界面」。
 *   - 不能弹提示。判题结果面板本身已经写明了「通过 / 通过数」，
 *     再叠一个 Toast 是重复告知，还会盖住结果。
 * 刷新是纯后台动作：成功了界面自然更新，失败了也只是下次进计划页看到旧数据。
 */
async function refreshAfterSubmit(ctx) {
  const slug = store.snap.planSlug;
  await loadPlans(ctx);
  if (slug) await loadPlanDetail(ctx, slug, { keepView: true });
}

function stopLoginPoll() {
  if (loginPollTimer) {
    clearInterval(loginPollTimer);
    loginPollTimer = null;
  }
}

async function applyAuth(ctx, auth) {
  const session = auth.session || "";
  const csrf = auth.csrf || "";
  // 只派生 session + csrf 两个 cookie。完整 cookieHeader 里是 leetcode.cn 域下
  // 的全部 cookie，请求侧用不到，存下来只是把凭据面放大。
  const next = {
    session,
    csrf,
    cookieHeader: buildCookieHeader({ session, csrf }),
    username: auth.username || "",
  };
  set({
    auth: next,
    signedIn: Boolean(next.session),
    username: next.username || "",
  });
  try {
    await ctx.storage.set("auth", next);
  } catch {
    /* ignore */
  }
}

async function clearAuth(ctx, opts) {
  const keepData = !(opts && opts.clearData);
  set({
    auth: { ...DEFAULT_AUTH },
    signedIn: false,
    username: "",
    loginPhase: "",
    loginMessage: keepData ? "登录已失效，请重新登录" : "",
  });
  try {
    await ctx.storage.delete("auth");
  } catch {
    /* ignore */
  }
}

async function checkUserStatus(ctx) {
  const parsed = await gql(buildUserStatusBody());
  if (!parsed.ok) return { ok: false, message: parsed.message, kind: parsed.kind };
  const st = parsed.data && parsed.data.userStatus;
  if (!st || !st.isSignedIn) {
    return { ok: true, signedIn: false, username: "" };
  }
  return { ok: true, signedIn: true, username: String(st.username || "") };
}

async function loadPlans(ctx) {
  const seq = ++fetchSeq;
  set({ loading: true, error: "", errorKind: "" });
  try {
    if (!store.snap.auth.session) {
      if (seq === fetchSeq) {
        set({
          loading: false,
          loaded: true,
          ongoing: [],
          history: [],
          signedIn: false,
        });
      }
      return;
    }

    const status = await checkUserStatus(ctx);
    if (seq !== fetchSeq) return;
    if (!status.ok) {
      set({ loading: false, loaded: true, error: status.message, errorKind: status.kind || "http" });
      return;
    }
    if (!status.signedIn) {
      // cookie 过期：提示重新登录，不清计划缓存以外的本地偏好
      set({
        signedIn: false,
        username: "",
        loginMessage: "登录已过期，请重新登录",
        loading: false,
        loaded: true,
        ongoing: [],
        history: [],
        error: "登录已过期，请到设置页重新登录力扣",
        errorKind: "auth",
      });
      return;
    }
    set({ signedIn: true, username: status.username });
    if (status.username && status.username !== store.snap.auth.username) {
      await applyAuth(ctx, { ...store.snap.auth, username: status.username });
    }

    const [ong, his] = await Promise.all([
      gql(buildMyPlansBody("ON_GOING", 0, 20)),
      gql(buildMyPlansBody("HISTORY", 0, 20)),
    ]);
    if (seq !== fetchSeq) return;

    if (!ong.ok) {
      set({ loading: false, loaded: true, error: ong.message, errorKind: ong.kind });
      return;
    }
    if (!his.ok) {
      set({ loading: false, loaded: true, error: his.message, errorKind: his.kind });
      return;
    }

    const ongoingPayload = ong.data.studyPlanV2UserProgresses;
    const historyPayload = his.data.studyPlanV2UserProgresses;
    if (ongoingPayload == null && historyPayload == null) {
      set({
        loading: false,
        loaded: true,
        signedIn: false,
        error: "登录已过期，请重新登录",
        errorKind: "auth",
        ongoing: [],
        history: [],
      });
      return;
    }

    const ongoing = normalisePlanList(ongoingPayload).items;
    const history = normalisePlanList(historyPayload).items;
    set({
      loading: false,
      loaded: true,
      ongoing,
      history,
      error: "",
      errorKind: "",
    });
  } catch (error) {
    if (seq !== fetchSeq) return;
    set({ loading: false, loaded: true, error: messageOf(error), errorKind: "net" });
  }
}

/**
 * 拉计划详情。
 *
 * @param {boolean} [opts.keepView] 不切视图。默认会切到 `view: "plan"`——
 *   从计划列表点进来时这是对的，但判题通过后的刷新不能切：用户正看着题面
 *   和判题结果，一刷新被踢回计划页，等于把刚提交完的结果吞了
 *   （用户报「提交成功后不需要返回界面」）。
 */
async function loadPlanDetail(ctx, planSlug, opts) {
  const slug = String(planSlug || "").trim();
  if (!slug) return;
  const mySeq = ++detailSeq;
  // 保持视图时完全不碰 planLoading / planDetail / view：
  //   - planDetail 置空会让题目页的面包屑和题目列表消失；
  //   - planLoading 置真会让计划页闪一下「加载中」，而用户根本不在那儿。
  // 刷新失败也只报 error，不回滚这三个键。
  const keepView = Boolean(opts && opts.keepView);
  if (!keepView) set({ planLoading: true, planSlug: slug, planDetail: null, error: "", view: "plan" });
  try {
    const parsed = await gql(buildPlanDetailBody(slug));
    if (mySeq !== detailSeq) return;
    if (!parsed.ok) {
      set(Object.assign({ error: parsed.message, errorKind: parsed.kind }, keepView ? null : { planLoading: false }));
      return;
    }
    const detail = parsed.data && parsed.data.studyPlanV2Detail;
    if (!detail) {
      set(
        Object.assign(
          { error: "接口可能已变更：未返回计划详情", errorKind: "schema" },
          keepView ? null : { planLoading: false },
        ),
      );
      return;
    }
    set(Object.assign({ planDetail: detail }, keepView ? null : { planLoading: false }));
  } catch (error) {
    if (mySeq !== detailSeq) return;
    set(Object.assign({ error: messageOf(error), errorKind: "net" }, keepView ? null : { planLoading: false }));
  }
}

async function loadQuestion(ctx, titleSlug) {
  const slug = String(titleSlug || "").trim();
  if (!slug) return;
  // 切题就把在途的两条流水线作废。不做的话：旧题的判题结果会画进新题的判题面板
  // （runJudge 的 mySeq 守卫判不过），旧题的 AI 题解会一行行写进新题的解题区，
  // 而新题因为 solving 还是 true 连「解题」按钮都点不了。dispose 里就是这么作废的。
  cancelJudge();
  cancelSolve(ctx);
  // 题面链路的代际号。快速点 A 再点 B 时网络会乱序：B 先回、A 后回，
  // A 的题面会覆盖 B 的，而 questionSlug 已经是 B —— 页面显示 A 的题、
  // 官方链接指向 B、判题请求里 slug 与 questionId 来自两道不同的题。
  const mySeq = ++detailSeq;
  const lang = store.snap.settings.defaultLang || "python3";
  set({
    questionLoading: true,
    questionSlug: slug,
    question: null,
    view: "question",
    langSlug: lang,
    solveText: "",
    solveError: "",
    solveStopped: false,
    error: "",
    // 换题时把两栏折叠态复位：上一题折了代码栏，下一题一进来就只剩半个页面，
    // 用户会以为加载坏了。
    descCollapsed: false,
    codeCollapsed: false,
  });
  try {
    const parsed = await gql(buildQuestionBody(slug));
    if (mySeq !== detailSeq) return;
    if (!parsed.ok) {
      set({ questionLoading: false, error: parsed.message, errorKind: parsed.kind });
      return;
    }
    const q = parsed.data && parsed.data.question;
    if (!q) {
      set({ questionLoading: false, error: "接口可能已变更：未返回题面", errorKind: "schema" });
      return;
    }
    const snippets = Array.isArray(q.codeSnippets) ? q.codeSnippets : [];
    let langSlug = store.snap.langSlug || lang;
    if (!snippets.some((s) => s && s.langSlug === langSlug) && snippets[0]) {
      langSlug = snippets[0].langSlug;
    }
    const snip = snippets.find((s) => s && s.langSlug === langSlug) || snippets[0];
    set({
      questionLoading: false,
      question: q,
      langSlug,
      // 每次进新题都重置判题态；代码初始值是该语言的模板。
      codeText: snip && snip.code ? snip.code : "",
      judgeResult: null,
      judgeError: "",
      judgeKind: "",
      judgePhase: "",
      judgeRunning: false,
    });
  } catch (error) {
    if (mySeq !== detailSeq) return;
    set({ questionLoading: false, error: messageOf(error), errorKind: "net" });
  }
}

/** 切换语言时同步换模板，但只在用户没改过代码（等于旧模板）时才换，免得吃掉手写内容。 */
function selectLang(snippets, nextLang) {
  const snap = store.snap;
  const prev = snippets.find((s) => s && s.langSlug === snap.langSlug) || snippets[0];
  const next = snippets.find((s) => s && s.langSlug === nextLang) || snippets[0];
  const prevCode = prev && prev.code ? prev.code : "";
  const untouched = !snap.codeText || snap.codeText === prevCode;
  set({ langSlug: nextLang, codeText: untouched && next && next.code ? next.code : snap.codeText });
}

/**
 * 激活时用已存的 cookie 快速验证一次登录态，只为把用户名补齐。
 * **不要在这里清 auth**：清空会让 loadPlans 拿着空 cookie 去拉数据、
 * 又把「登录已过期」再写一遍，状态互相打架。过期判定统一交给 loadPlans。
 */
async function verifySavedAuth(ctx) {
  if (!store.snap.auth.session) return;
  const mySeq = activateSeq;
  try {
    const status = await checkUserStatus(ctx);
    if (mySeq !== activateSeq) return;
    if (!status.ok) return; // 网络问题：不当作登录失效
    if (status.signedIn && status.username && status.username !== store.snap.username) {
      set({ username: status.username, auth: { ...store.snap.auth, username: status.username } });
    }
  } catch {
    /* 静默：loadPlans 会给明确错误 */
  }
}

/**
 * 探测本机浏览器列表。设置页要展示「实际装了什么」并允许排序，
 * 而不是让用户手打一个路径——手打路径没有校验，填错了只能等登录失败才发现。
 */
async function loadBrowsers(ctx) {
  const mySeq = activateSeq;
  try {
    await ensureScripts(ctx);
    const root = await pluginDataDir(ctx);
    if (!root || mySeq !== activateSeq) return;
    const loginJs = joinPath(root, "scripts", "login.mjs");
    const res = await withTimeout(
      ctx.bridge.invoke("plugin_exec_run", {
        bin: "node",
        args: [loginJs, "--list-browsers"],
        timeoutMs: 15000,
      }),
      20000,
      "browsers",
    );
    if (mySeq !== activateSeq) return;
    const out = String((res && res.stdout) || "").trim();
    let parsed = null;
    try {
      parsed = JSON.parse(out.split("\n").filter(Boolean).pop() || "");
    } catch {
      parsed = null;
    }
    const list = parsed && Array.isArray(parsed.browsers) ? parsed.browsers : [];
    set({ browsers: list, browsersLoaded: true });
  } catch {
    // 旧一代探测失败时不能把新实例标成「已探测过、没有浏览器」：
    // browsersLoaded 一旦置真就会挡住再次探测，用户只能手动静默等到重扫。
    if (mySeq !== activateSeq) return;
    set({ browsers: [], browsersLoaded: true });
  }
}

/**
 * 合并「探测到的浏览器」和「用户自选的额外路径」，按 browserOrder 排序。
 * 自选路径也要参与排序，否则用户加进去的那条永远排在最后、优先级改不了。
 */
function mergeBrowsers(detected, order) {
  const list = (Array.isArray(detected) ? detected : []).map((b) => ({
    name: b.name || "浏览器",
    path: b.path,
    custom: false,
  }));
  const known = new Set(list.map((b) => b.path.toLowerCase()));
  for (const p of Array.isArray(order) ? order : []) {
    if (typeof p !== "string" || !p) continue;
    if (known.has(p.toLowerCase())) continue;
    known.add(p.toLowerCase());
    list.push({ name: "自定义", path: p, custom: true });
  }
  return sortBrowsers(list, order);
}

/** 按用户的排序偏好排好浏览器列表；偏好里没提到的追加在后面。 */
function sortBrowsers(list, order) {
  const rank = new Map();
  (Array.isArray(order) ? order : []).forEach((p, i) => rank.set(String(p).toLowerCase(), i));
  return list.slice().sort((a, b) => {
    const ra = rank.has(a.path.toLowerCase()) ? rank.get(a.path.toLowerCase()) : 1e6;
    const rb = rank.has(b.path.toLowerCase()) ? rank.get(b.path.toLowerCase()) : 1e6;
    return ra - rb;
  });
}

async function startLogin(ctx) {
  stopLoginPoll();
  set({
    loginPhase: "starting",
    loginMessage: "正在准备登录…",
    error: "",
  });
  try {
    await ensureScripts(ctx);
    const root = await pluginDataDir(ctx);
    if (!root) {
      set({ loginPhase: "error", loginMessage: "读不到插件数据目录" });
      return;
    }
    await writeDoc(ctx, "login-status.json", JSON.stringify({ phase: "starting", message: "starting" }));

    const loginJs = joinPath(root, "scripts", "login.mjs");
    const profile = joinPath(root, "browser-profile");
    const statusFile = joinPath(root, "login-status.json");
    const args = [
      loginJs,
      "--profile",
      profile,
      "--status",
      statusFile,
      "--port",
      String(DEFAULT_CDP_PORT),
      "--timeout",
      "300000",
    ];
    // 用户排好序的浏览器优先级（含自定义路径）；脚本挑第一个存在的。
    const order = mergeBrowsers(store.snap.browsers, store.snap.settings.browserOrder).map((b) => b.path);
    if (order.length) {
      args.push("--prefer", order.join(";"));
    }

    // 浏览器由脚本自己负责在登录成功/超时后关闭；这里用 plugin 生命周期，
    // 万一脚本异常退出、浏览器还挂着，宿主会在插件卸载时一并回收。
    await ctx.bridge.invoke("plugin_exec_spawn", {
      bin: "node",
      args,
      lifecycle: "plugin",
    });

    set({ loginPhase: "waiting", loginMessage: "请在打开的浏览器中登录力扣" });

    const myActivate = activateSeq;
    loginPollTimer = setInterval(() => {
      void (async () => {
        if (myActivate !== activateSeq) {
          stopLoginPoll();
          return;
        }
        const raw = await readDocText(ctx, "login-status.json");
        if (!raw) return;
        let st;
        try {
          st = JSON.parse(raw);
        } catch {
          return;
        }
        const phase = st && st.phase;
        if (phase === "waiting" || phase === "starting") {
          set({
            loginPhase: phase,
            loginMessage: st.message || (phase === "waiting" ? "请在浏览器中完成登录" : "正在启动…"),
          });
          return;
        }
        stopLoginPoll();
        if (phase === "done" && st.ok) {
          const auth = authFromStatus(st);
          if (!auth) {
            set({ loginPhase: "error", loginMessage: "登录结果缺少 session" });
            return;
          }
          // 凭据已经进内存与 storage：这个中转文件没有留着的理由。
          await removeDoc(ctx, "login-status.json");
          await applyAuth(ctx, auth);
          set({
            loginPhase: "done",
            loginMessage: "已登录：" + (auth.username || ""),
            signedIn: true,
            username: auth.username || "",
            error: "",
          });
          showToast("登录成功" + (auth.username ? "：" + auth.username : ""), "ok");
          void loadPlans(ctx);
          return;
        }
        const msg = (st && st.message) || (phase === "cancelled" ? "登录已取消" : "登录失败");
        // 失败/取消也把中转文件清掉：里面可能已经写过半截 session。
        await removeDoc(ctx, "login-status.json");
        set({ loginPhase: phase || "error", loginMessage: msg });
        showToast(msg, "err");
      })();
    }, LOGIN_POLL_MS);
  } catch (error) {
    stopLoginPoll();
    const msg = messageOf(error);
    set({ loginPhase: "error", loginMessage: msg });
    showToast(msg, "err");
  }
}

async function logout(ctx) {
  stopLoginPoll();
  try {
    await ctx.bridge.invoke("plugin_exec_kill", {});
  } catch {
    /* ignore */
  }
  // 中转文件里是登录凭据（session/csrf），读它的轮询可能已经停了，
  // 不能指望别人来删。
  await removeDoc(ctx, "login-status.json");
  // 浏览器 profile 里是 Chrome 的 Cookies 库。不删的话下次登录
  // readAuth() 会直接从残留 cookie 里取回登录态——「退出」是假的。
  try {
    const root = await pluginDataDir(ctx);
    if (root) {
      await withTimeout(
        ctx.bridge.invoke("plugin_exec_run", {
          bin: "node",
          args: [joinPath(root, "scripts", "login.mjs"), "--clean", "--profile", joinPath(root, "browser-profile")],
          timeoutMs: 15000,
        }),
        20000,
        "clean profile",
      );
    }
  } catch {
    /* 删不掉也不能挡住退出：auth 已经从内存与 storage 清掉了 */
  }
  await clearAuth(ctx, { clearData: true });
  set({ ongoing: [], history: [], planDetail: null, question: null, view: "plans" });
  showToast("已退出登录", "ok");
}

async function persistSettings(ctx, patch) {
  const next = { ...store.snap.settings, ...patch };
  set({ settings: next });
  try {
    await ctx.storage.set("settings", next);
  } catch {
    /* ignore */
  }
}

async function loadCatalog(ctx) {
  try {
    if (!ctx.agent || typeof ctx.agent.catalog !== "function") {
      set({ catalog: [], catalogLoaded: true });
      return;
    }
    const cat = await ctx.agent.catalog();
    const engines = Array.isArray(cat && cat.engines) ? cat.engines : Array.isArray(cat) ? cat : [];
    set({ catalog: engines, catalogLoaded: true });
  } catch (error) {
    set({ catalog: [], catalogLoaded: true, solveError: messageOf(error) });
  }
}

function pickEntry(catalog, engineId) {
  const list = Array.isArray(catalog) ? catalog : [];
  if (engineId) {
    const hit = list.find((e) => e && e.engine === engineId);
    if (hit) return hit;
  }
  return list.find((e) => e && e.available !== false) || list[0] || null;
}

/** 可用的排前面，其余按显示名排序；下拉里不会一半禁用项挤在最前。 */
function sortCatalog(list) {
  return (Array.isArray(list) ? list.slice() : []).sort((a, b) => {
    const ai = a && a.available === false ? 1 : 0;
    const bi = b && b.available === false ? 1 : 0;
    if (ai !== bi) return ai - bi;
    return String((a && (a.label || a.engine)) || "").localeCompare(
      String((b && (b.label || b.engine)) || ""),
      "en",
    );
  });
}

function cancelSolve(ctx) {
  const session = activeSolve;
  activeSolve = null;
  solveSeq += 1;
  if (session) {
    session.cancelled = true;
    session.settled = true;
    if (session.timer) clearTimeout(session.timer);
    if (session.off) {
      try {
        session.off();
      } catch {
        /* ignore */
      }
    }
    if (session.runId && ctx && ctx.agent && typeof ctx.agent.interrupt === "function") {
      try {
        ctx.agent.interrupt(session.runId);
      } catch {
        /* ignore */
      }
    }
  }
  set({ solving: false, solveStopped: true });
}

async function startSolve(ctx) {
  const snap = store.snap;
  const q = snap.question;
  if (!q || snap.solving) return;

  const seq = ++solveSeq;
  set({ solving: true, solveText: "", solveError: "", solveStopped: false });

  const contentHtml = q.translatedContent || q.content || "";
  const contentMd = htmlToMarkdown(contentHtml);
  const snippets = Array.isArray(q.codeSnippets) ? q.codeSnippets : [];
  const snip = snippets.find((s) => s && s.langSlug === snap.langSlug) || snippets[0];
  const prompt = buildSolvePrompt({
    title: q.translatedTitle || q.title || snap.questionSlug,
    titleSlug: snap.questionSlug,
    difficulty: q.difficulty,
    contentMd,
    langSlug: snap.langSlug,
    template: snip ? snip.code : "",
    sampleTestCase: q.sampleTestCase || q.exampleTestcases || "",
  });

  if (!snap.catalogLoaded) await loadCatalog(ctx);
  if (seq !== solveSeq) return;

  const entry = pickEntry(store.snap.catalog, store.snap.settings.engine);
  if (!entry) {
    set({ solving: false, solveError: "没有可用引擎，请先在设置里选择" });
    return;
  }
  if (entry.available === false) {
    set({ solving: false, solveError: "所选引擎当前不可用" });
    return;
  }

  const models = (entry.models || []).filter((m) => m && typeof m.id === "string" && m.id.trim());
  const model =
    (store.snap.settings.model && models.some((m) => m.id === store.snap.settings.model)
      ? store.snap.settings.model
      : models[0] && models[0].id) || "";

  const workspace = await pluginDataDir(ctx);
  if (!workspace) {
    set({ solving: false, solveError: "读不到插件数据目录，无法启动 AI" });
    return;
  }

  const session = { seq, runId: "", settled: false, cancelled: false, off: null, timer: null };
  activeSolve = session;
  let text = "";
  let queued = [];

  const finish = (error, finalText) => {
    if (session.settled) return;
    session.settled = true;
    if (session.timer) clearTimeout(session.timer);
    if (session.off) {
      try {
        session.off();
      } catch {
        /* ignore */
      }
    }
    if (activeSolve === session) activeSolve = null;
    if (seq !== solveSeq) return;
    if (error) {
      set({
        solving: false,
        solveText: finalText != null ? finalText : text,
        solveError: messageOf(error),
      });
    } else {
      set({
        solving: false,
        solveText: (finalText != null ? finalText : text) || store.snap.solveText,
        solveStopped: false,
        solveError: "",
      });
    }
  };

  const handleEvent = (event) => {
    if (session.settled || !event || typeof event !== "object") return;
    if (event.kind === "delta") {
      const piece =
        typeof event.data === "object" && event.data
          ? event.data.text || event.data.delta || event.data.content || ""
          : typeof event.data === "string"
            ? event.data
            : "";
      if (!piece) return;
      text += piece;
      if (seq === solveSeq) set({ solveText: text });
      return;
    }
    if (event.kind === "done") {
      const finalText = event.data && typeof event.data.text === "string" ? event.data.text : "";
      finish(null, (finalText || text).trim());
      return;
    }
    if (event.kind === "error") {
      const detail = (event.data && (event.data.message || event.data.error)) || "模型返回了错误";
      finish(new Error(String(detail)));
    }
  };

  try {
    // 订阅必须在 start 之前：宿主可能先推 delta 再 resolve runId。
    session.off = ctx.events.on("agent://" + PLUGIN_ID, (event) => {
      if (!event || typeof event !== "object" || session.settled) return;
      if (!session.runId) {
        queued.push(event);
        if (queued.length > 500) queued.shift();
        return;
      }
      if (event.runId && event.runId !== session.runId) return;
      handleEvent(event);
    });

    session.timer = setTimeout(() => finish(new Error("AI 解题超时，已停止；可复制已生成内容")), AGENT_TIMEOUT_MS);

    const resumeId = store.snap.settings.solveSessionId || "";
    const once = (sessionId) =>
      ctx.agent.start({
        sessionId: sessionId || undefined,
        engine: entry.engine,
        model,
        workspacePath: workspace,
        prompt,
      });

    let started;
    try {
      started = resumeId ? await once(resumeId) : await once("");
    } catch {
      if (resumeId) {
        await persistSettings(ctx, { solveSessionId: "" });
        started = await once("");
      } else {
        throw new Error("启动 AI 失败");
      }
    }

    if (seq !== solveSeq || session.cancelled) {
      // **只清理这一轮自己**，不能调 cancelSolve()：那会 `solveSeq += 1`、
      // 把模块级的 activeSolve 置空并 set({solving:false})。迟到的是旧轮次时，
      // 被打断的恰好是用户刚启动的新一轮（「停止 → 立刻再解题」就能复现）。
      session.settled = true;
      session.cancelled = true;
      if (session.timer) clearTimeout(session.timer);
      if (session.off) {
        try {
          session.off();
        } catch {
          /* ignore */
        }
      }
      if (activeSolve === session) activeSolve = null;
      // start 已经真的跑起来了：宿主那侧的那一轮还在烧 token，得让它停。
      const runId = (started && started.runId) || session.runId || "";
      if (runId && ctx.agent && typeof ctx.agent.interrupt === "function") {
        try {
          ctx.agent.interrupt(runId);
        } catch {
          /* ignore */
        }
      }
      return;
    }
    session.runId = started && started.runId ? started.runId : "";
    if (started && started.sessionId) {
      await persistSettings(ctx, { solveSessionId: started.sessionId });
    }
    const buffered = queued;
    queued = [];
    for (const event of buffered) {
      if (session.runId && event.runId && event.runId !== session.runId) continue;
      handleEvent(event);
    }
  } catch (error) {
    finish(error);
  }
}

async function saveSolutionFile(ctx) {
  const snap = store.snap;
  const code = extractFirstCodeBlock(snap.solveText) || snap.solveText || "";
  if (!code.trim()) {
    showToast("没有可保存的内容", "err");
    return;
  }
  const name = solutionFileName(snap.questionSlug, snap.langSlug);
  const rel = "solutions/" + name;
  try {
    await writeDoc(ctx, rel, code);
    showToast("已写入 " + rel, "ok");
  } catch (error) {
    showToast(messageOf(error), "err");
  }
}

async function copyText(text) {
  const t = String(text || "");
  if (!t) {
    showToast("没有可复制的内容", "err");
    return;
  }
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(t);
      showToast("已复制", "ok");
      return;
    }
  } catch {
    /* fallthrough */
  }
  showToast("复制失败：宿主未提供剪贴板", "err");
}

/* ---------------- UI helpers ---------------- */

function useStore() {
  const R = appCtx.react;
  // useSyncExternalStore：每次渲染都读最新 snap，避免子视图刚挂载时
  // 错过「请求已返回」的那次 set（冒烟里 gql 是同步 mock，特别容易踩）。
  if (typeof R.useSyncExternalStore === "function") {
    return R.useSyncExternalStore(
      (onStoreChange) => store.subscribe(onStoreChange),
      () => store.snap,
    );
  }
  const state = R.useState(store.snap);
  const snap = state[0];
  const setSnap = state[1];
  R.useEffect(() => store.subscribe((s) => setSnap(s)), []);
  return snap;
}

/**
 * 自绘下拉。实现在共用包 `ccgui-plugin-shared/dropdown`，构建期内联到本文件。
 *
 * 原来这里有一份 129 行的本地实现，和 trending / worklog 各写一遍已经漂开：
 * 焦点项用 `is-focus`、选中项用 `is-active`（共用库是 `is-active` + `aria-selected`），
 * 箭头是文本 "▾" 而不是 CSS 边框，且漏了 value / label / check / empty 四条 CSS。
 */
const Dropdown = createDropdown(() => appCtx.react, { prefix: "lc" });
const Segmented = createSegmented(() => appCtx.react, { prefix: "lc" });

// 宿主在设置侧栏会把图标渲染两次，其中一个靠宿主塞进来的 className 里的
// `md:hidden` 隐藏。所以 className 必须原样透传，且**不能写内联 display**——
// 内联样式会压过 md:hidden，结果就是设置页出现两个图标。
function Icon(props) {
  const h = appCtx.react.createElement;
  const size = (props && props.size) || 18;
  const attrs = {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 2,
    strokeLinecap: "round",
    strokeLinejoin: "round",
    "aria-hidden": true,
  };
  if (props && props.className) attrs.className = props.className;
  if (props && props.style) attrs.style = props.style;
  return h(
    "svg",
    attrs,
    h("polyline", { points: "16 18 22 12 16 6" }),
    h("polyline", { points: "8 6 2 12 8 18" }),
  );
}

function ProgressBar(props) {
  const h = appCtx.react.createElement;
  const pct = Math.max(0, Math.min(100, Number(props.percent) || 0));
  return h(
    "div",
    { className: "lc-bar", role: "progressbar", "aria-valuenow": pct },
    h("div", { className: "lc-bar-fill", style: { width: pct + "%" } }),
  );
}

function ToastHost() {
  const h = appCtx.react.createElement;
  const snap = useStore();
  if (!snap.toast) return null;
  return h(
    "div",
    { className: "lc-toast lc-toast--panel" },
    h(
      "div",
      {
        className:
          "lc-toast-line" +
          (snap.toastKind === "ok" ? " lc-toast-ok" : "") +
          (snap.toastKind === "err" ? " lc-toast-err" : ""),
      },
      snap.toast,
    ),
  );
}

function PlanCard(props) {
  const h = appCtx.react.createElement;
  const item = props.item;
  const pct = progressPercent(item.finishedQuestionNum, item.questionNum);
  return h(
    "button",
    {
      type: "button",
      className: "lc-card",
      onClick: () => props.onOpen(item.slug),
    },
    h(
      "div",
      { className: "lc-card-head" },
      h("div", { className: "lc-card-title" }, item.name),
      item.premiumOnly ? h("span", { className: "lc-badge lc-badge-premium" }, "会员") : null,
    ),
    h(
      "div",
      { className: "lc-card-meta" },
      h("span", null, progressLabel(item.finishedQuestionNum, item.questionNum) + " 题"),
      h("span", { className: "lc-card-pct" }, pct + "%"),
    ),
    h(ProgressBar, { percent: pct }),
    item.nextQuestion
      ? h(
          "div",
          { className: "lc-card-next" },
          item.nextQuestion.questionFrontendId ? item.nextQuestion.questionFrontendId + ". " : "",
          item.nextQuestion.title,
        )
      : h("div", { className: "lc-card-next muted" }, "暂无下一题"),
  );
}

function LoginGate(props) {
  const h = appCtx.react.createElement;
  const snap = useStore();
  return h(
    "div",
    { className: "lc-gate" },
    h("h2", { className: "lc-h2" }, "登录力扣账号"),
    h(
      "p",
      { className: "lc-muted" },
      "会打开系统 Chrome / Edge 完成登录（滑块可用），插件只读取 cookie，不会保存密码。",
    ),
    snap.loginPhase === "waiting" || snap.loginPhase === "starting"
      ? h("p", { className: "lc-note" }, snap.loginMessage || "登录进行中…")
      : null,
    snap.loginPhase === "error" || snap.loginPhase === "cancelled"
      ? h("p", { className: "lc-error" }, snap.loginMessage)
      : null,
    h(
      "div",
      { className: "lc-row" },
      h(
        "button",
        {
          type: "button",
          className: "lc-btn lc-btn-primary",
          disabled: snap.loginPhase === "waiting" || snap.loginPhase === "starting",
          onClick: () => props.onLogin(),
        },
        snap.loginPhase === "waiting" || snap.loginPhase === "starting" ? "登录中…" : "登录力扣",
      ),
      h(
        "button",
        {
          type: "button",
          className: "lc-btn",
          onClick: () => appCtx.ui.openSettings(),
        },
        "打开设置",
      ),
    ),
  );
}

function PlansView() {
  const R = appCtx.react;
  const h = R.createElement;
  const snap = useStore();
  const ctx = appCtx;

  R.useEffect(() => {
    if (!snap.authLoaded) return;
    if (!snap.loaded && !snap.loading) void loadPlans(ctx);
  }, [snap.authLoaded]);

  if (!snap.authLoaded) {
    return h(PageFrame, null, h("p", { className: "lc-muted" }, "加载中…"));
  }

  if (!snap.signedIn && !snap.auth.session) {
    return h(
      PageFrame,
      null,
      h(LoginGate, { onLogin: () => startLogin(ctx) }),
      h(ToastHost),
    );
  }

  const list = snap.tab === "HISTORY" ? snap.history : snap.ongoing;

  return h(
    PageFrame,
    null,
    h(
      "div",
      { className: "lc-toolbar" },
      h("div", { className: "lc-title" }, "我的学习计划"),
      h(
        "div",
        { className: "lc-toolbar-right" },
        snap.username
          ? h("span", { className: "lc-user" }, snap.username)
          : h("span", { className: "lc-user muted" }, "未确认登录态"),
        h(
          "button",
          {
            type: "button",
            className: "lc-btn",
            disabled: snap.loading,
            onClick: () => void loadPlans(ctx),
          },
          snap.loading ? "刷新中…" : "刷新",
        ),
      ),
    ),
    snap.error ? h("div", { className: "lc-error-banner" }, snap.error) : null,
    h(Segmented, {
      ariaLabel: "计划类别",
      value: snap.tab,
      onChange: (v) => set({ tab: v }),
      options: [
        { value: "ON_GOING", label: "进行中（" + snap.ongoing.length + "）" },
        { value: "HISTORY", label: "历史（" + snap.history.length + "）" },
      ],
    }),
    snap.loading && !snap.loaded
      ? h("p", { className: "lc-muted" }, "正在拉取计划…")
      : list.length === 0
        ? h(
            "p",
            { className: "lc-muted" },
            snap.tab === "HISTORY" ? "暂无历史计划" : "暂无进行中的计划。可在力扣网站加入学习计划后刷新。",
          )
        : h(
            "div",
            { className: "lc-grid" },
            list.map((item) =>
              h(PlanCard, {
                key: item.id || item.slug,
                item,
                onOpen: (slug) => void loadPlanDetail(ctx, slug),
              }),
            ),
          ),
    h(ToastHost),
  );
}

function PlanDetailView() {
  const R = appCtx.react;
  const h = R.createElement;
  const snap = useStore();
  const ctx = appCtx;
  const detail = snap.planDetail;

  if (snap.planLoading) {
    return h(PageFrame, null, h("p", { className: "lc-muted" }, "加载计划详情…"));
  }
  if (!detail) {
    return h(
      PageFrame,
      null,
      h("button", { type: "button", className: "lc-link", onClick: () => set({ view: "plans" }) }, "← 返回计划列表"),
      snap.error ? h("div", { className: "lc-error-banner" }, snap.error) : h("p", { className: "lc-muted" }, "无详情"),
    );
  }

  const allQs = flattenPlanQuestions(detail);
  const counts = countByStatus(allQs);
  const filtered = filterQuestions(allQs, {
    keyword: snap.keyword,
    status: snap.statusFilter,
    difficulty: snap.difficultyFilter,
  });

  const groups = detail.planSubGroups || [];

  return h(
    PageFrame,
    null,
    h(
      "div",
      { className: "lc-toolbar" },
      h(
        "div",
        { className: "lc-crumb" },
        h(
          "button",
          { type: "button", className: "lc-link", onClick: () => set({ view: "plans", planDetail: null }) },
          "我的计划",
        ),
        h("span", { className: "lc-crumb-sep", "aria-hidden": "true" }, "/"),
        h("span", { className: "lc-crumb-now" }, detail.name || detail.slug),
      ),
    ),
    h(
      "div",
      { className: "lc-filters" },
      h("input", {
        className: "lc-input",
        placeholder: "搜索题号 / 标题",
        value: snap.keyword,
        onChange: (ev) => set({ keyword: ev.target.value }),
      }),
      h(Dropdown, {
        items: [
          { value: "ALL", label: "全部状态" },
          { value: "TO_DO", label: "未做（" + counts.TO_DO + "）" },
          { value: "PAST_SOLVED", label: "已做过（" + counts.PAST_SOLVED + "）" },
        ],
        value: snap.statusFilter,
        onChange: (v) => set({ statusFilter: v }),
      }),
      h(Dropdown, {
        items: [
          { value: "ALL", label: "全部难度" },
          { value: "EASY", label: "简单" },
          { value: "MEDIUM", label: "中等" },
          { value: "HARD", label: "困难" },
        ],
        value: snap.difficultyFilter,
        onChange: (v) => set({ difficultyFilter: v }),
      }),
      h("span", { className: "lc-filter-count" }, filtered.length + " / " + allQs.length),
    ),
    groups.length === 0
      ? h("p", { className: "lc-muted" }, "这个计划里还没有题目。")
      : null,
    groups.map((g) => {
      const qs = filterQuestions(g.questions || [], {
        keyword: snap.keyword,
        status: snap.statusFilter,
        difficulty: snap.difficultyFilter,
      });
      if (!qs.length) return null;
      return h(
        "section",
        { key: g.slug || g.name, className: "lc-group" },
        h("h3", { className: "lc-h3" }, (g.name || g.slug) + "（" + qs.length + "）"),
        h(
          "div",
          { className: "lc-qlist" },
          qs.map((q) =>
            h(
              "button",
              {
                type: "button",
                key: q.titleSlug,
                className: "lc-qrow",
                onClick: () => void loadQuestion(ctx, q.titleSlug),
              },
              h(
                "span",
                {
                  className:
                    "lc-badge " +
                    (q.status === "PAST_SOLVED" ? "lc-badge-done" : "lc-badge-todo"),
                },
                q.status === "PAST_SOLVED" ? "已做" : "未做",
              ),
              h(
                "span",
                {
                  className:
                    "lc-diff lc-diff-" + String(q.difficulty || "").toLowerCase(),
                },
                q.difficulty === "EASY" ? "简" : q.difficulty === "HARD" ? "难" : "中",
              ),
              h(
                "span",
                { className: "lc-qtitle" },
                (q.questionFrontendId ? q.questionFrontendId + ". " : "") +
                  (q.translatedTitle || q.title || q.titleSlug),
              ),
            ),
          ),
        ),
      );
    }),
    h(ToastHost),
  );
}

function QuestionView() {
  const R = appCtx.react;
  const h = R.createElement;
  const snap = useStore();
  const ctx = appCtx;
  const q = snap.question;

  if (snap.questionLoading) {
    return h(PageFrame, null, h("p", { className: "lc-muted" }, "加载题面…"));
  }
  if (!q) {
    return h(
      PageFrame,
      null,
      h(
        "button",
        {
          type: "button",
          className: "lc-link",
          onClick: () => set({ view: snap.planSlug ? "plan" : "plans" }),
        },
        "← 返回",
      ),
      snap.error ? h("div", { className: "lc-error-banner" }, snap.error) : null,
    );
  }

  const snippets = Array.isArray(q.codeSnippets) ? q.codeSnippets : [];
  const snip = snippets.find((s) => s && s.langSlug === snap.langSlug) || snippets[0];
  const activeLang = (snip && snip.langSlug) || snap.langSlug;
  const contentMd = htmlToMarkdown(q.translatedContent || q.content || "");
  const langItems = snippets.map((s) => ({
    value: s.langSlug,
    label: s.lang || langLabel(s.langSlug),
  }));
  const editable = q.enableRunCode !== false;
  const signedIn = Boolean(snap.signedIn || snap.auth.session);
  const canJudge = signedIn && editable && Boolean(snap.codeText && snap.codeText.trim()) && !snap.judgeRunning;
  const r = snap.judgeResult;

  // 两栏可以各自折叠，但**不允许同时折叠**——都折了整页只剩两条标题，
  // 既看不出这题是什么、也没法写代码。
  //
  // 互斥靠「交换」而不是「禁用」：另一栏折着时点这一栏的折叠按钮，
  // 效果是把折叠挪过去（展开对方、折起自己）。如果直接禁用按钮，
  // 用户想换栏折叠就得先展开再折，多一下；而且禁用态看起来像坏了。
  const descCollapsed = Boolean(snap.descCollapsed);
  const codeCollapsed = Boolean(snap.codeCollapsed);
  const togglePane = (key, other) => {
    const next = !snap[key];
    if (next && snap[other]) {
      set({ [key]: true, [other]: false });
      return;
    }
    set({ [key]: next });
  };
  const paneToggleTitle = (collapsed, otherCollapsed, label) => {
    if (collapsed) return "展开" + label;
    if (otherCollapsed) return "折叠" + label + "（会同时展开另一栏）";
    return "折叠" + label;
  };
  const officialUrl = "https://leetcode.cn/problems/" + (snap.questionSlug || q.titleSlug || "") + "/";

  return h(
    SplitFrame,
    null,
    // ① 工具条：面包屑 + 难度/话题标签 + 官网链接（题目页整页不滚，两栏各滚）
    h(
      "div",
      { className: "lc-toolbar lc-toolbar-flat" },
      h(
        "div",
        { className: "lc-crumb" },
        h(
          "button",
          {
            type: "button",
            className: "lc-link",
            onClick: () =>
              set({
                view: snap.planDetail ? "plan" : "plans",
                question: null,
                solveText: "",
                solveError: "",
              }),
          },
          snap.planDetail ? snap.planDetail.name || "计划" : "我的计划",
        ),
        h("span", { className: "lc-crumb-sep", "aria-hidden": "true" }, "/"),
        h(
          "span",
          { className: "lc-crumb-now" },
          (q.questionFrontendId ? q.questionFrontendId + ". " : "") +
            (q.translatedTitle || q.title || snap.questionSlug),
        ),
      ),
      h(
        "div",
        { className: "lc-qhead-tags" },
        q.difficulty
          ? h(
              "span",
              { className: "lc-tag lc-tag-" + String(q.difficulty).toLowerCase() },
              q.difficulty === "EASY" ? "简单" : q.difficulty === "HARD" ? "困难" : "中等",
            )
          : null,
        Array.isArray(q.topicTags)
          ? q.topicTags.slice(0, 3).map((t) =>
              h("span", { key: t.slug || t.name, className: "lc-tag" }, t.translatedName || t.name),
            )
          : null,
        // 官网原题页：题解、官方测试用例、提交记录都在那边，插件里看不到。
        // 用 <a> 而不是按钮 —— 与反馈区的 Issue 链接同一做法，宿主会交给系统浏览器。
        h(
          "a",
          {
            className: "lc-official",
            href: officialUrl,
            target: "_blank",
            rel: "noreferrer noopener",
            title: "在浏览器里打开力扣原题页（题解、测试用例、提交记录）",
          },
          "官网原题",
          h("span", { className: "lc-official-arrow", "aria-hidden": "true" }, "↗"),
        ),
      ),
    ),
    // ② 左右分区：左题面（含 AI 解题），右代码。
    // 折叠不是「宽度切到 44px」——那只是把内容藏起来，栏头还得留在原地。
    // 这里把折掉的那栏宽度收成 0，栏头竖排成一条贴着边的窄条（写作
    // writing-mode: vertical-rl），正文整块不渲染，另一栏自然吃满剩余宽度。
    h(
      "div",
      {
        className:
          "lc-split-body" +
          (descCollapsed ? " is-desc-collapsed" : "") +
          (codeCollapsed ? " is-code-collapsed" : ""),
      },
      h(
        "section",
        {
          className: "lc-pane lc-pane-desc" + (descCollapsed ? " is-collapsed" : ""),
          "aria-label": "题目描述",
        },
        h(
          "div",
          { className: "lc-pane-head" },
          h(
            "button",
            {
              type: "button",
              className: "lc-pane-toggle",
              "aria-expanded": descCollapsed ? "false" : "true",
              title: paneToggleTitle(descCollapsed, codeCollapsed, "题面"),
              onClick: () => togglePane("descCollapsed", "codeCollapsed"),
            },
            h("span", { className: "lc-pane-title" }, "题目描述"),
            h("span", { className: "lc-pane-caret", "aria-hidden": "true" }),
          ),
        ),
        h(
          "div",
          { className: "lc-pane-scroll" },
          h(
            "div",
            // 限宽放在这个内层容器上，一条规则同时管住题面、错误横幅和 AI 解题区。
            // 之前分别给 .lc-md-desc / .lc-solve 写 max-width + margin:auto，两块
            // 各算各的：题面那条又被后面的 .lc-md 覆盖掉，只剩题面一栏时左贴边、
            // AI 解题区居中，错开 19px。限宽只该有一处真相。
            { className: "lc-desc-inner" },
            h("div", { className: "lc-md lc-md-desc" }, renderMd(h, contentMd, "lc")),
            snap.solveError ? h("div", { className: "lc-error-banner" }, snap.solveError) : null,
          h(
            "div",
            { className: "lc-solve" },
            h(
              "div",
              { className: "lc-solve-head" },
              h(
                "div",
                { className: "lc-solve-title" },
                h("h3", { className: "lc-h3" }, "AI 解题"),
                h(
                  "p",
                  { className: "lc-solve-desc" },
                  "把题面和当前语言模板交给本机 AI 生成解法。不会自动提交，要交到力扣需自己在右栏点「提交」。",
                ),
              ),
              h(
                "div",
                { className: "lc-solve-actions" },
                h(
                  "button",
                  {
                    type: "button",
                    className: "lc-btn",
                    disabled: snap.solving,
                    onClick: () => void startSolve(ctx),
                  },
                  snap.solving ? "AI 解题中…" : "让 AI 解这道题",
                ),
                snap.solving
                  ? h(
                      "button",
                      { type: "button", className: "lc-btn", onClick: () => cancelSolve(ctx) },
                      "停止",
                    )
                  : null,
              ),
            ),
            snap.solveText || snap.solving
              ? h(
                  "div",
                  { className: "lc-solve-out" },
                  h(
                    "h4",
                    { className: "lc-solve-out-title" },
                    snap.solveStopped ? "AI 题解（已停止）" : "AI 题解",
                  ),
                  h(
                    "div",
                    { className: "lc-md" },
                    renderMd(h, snap.solveText || "…", "lc"),
                  ),
                  h(
                    "div",
                    { className: "lc-row" },
                    h(
                      "button",
                      {
                        type: "button",
                        className: "lc-btn",
                        onClick: () =>
                          void copyText(extractFirstCodeBlock(snap.solveText) || snap.solveText),
                      },
                      "复制代码",
                    ),
                    h(
                      "button",
                      {
                        type: "button",
                        className: "lc-btn",
                        onClick: () => void saveSolutionFile(ctx),
                      },
                      "写入插件目录",
                    ),
                  ),
                )
              : null,
            ),
          ),
        ),
      ),
      h(
        "section",
        {
          className: "lc-pane lc-pane-code" + (codeCollapsed ? " is-collapsed" : ""),
          "aria-label": "代码",
        },
        h(
          "div",
          { className: "lc-pane-head" },
          h(
            "button",
            {
              type: "button",
              className: "lc-pane-toggle",
              "aria-expanded": codeCollapsed ? "false" : "true",
              title: paneToggleTitle(codeCollapsed, descCollapsed, "代码"),
              onClick: () => togglePane("codeCollapsed", "descCollapsed"),
            },
            h("span", { className: "lc-pane-title" }, "代码"),
            h("span", { className: "lc-pane-caret", "aria-hidden": "true" }),
          ),
          langItems.length
            ? h(Dropdown, {
                items: langItems,
                value: activeLang,
                onChange: (v) => selectLang(snippets, v),
              })
            : null,
        ),
        h(
          "div",
          { className: "lc-pane-scroll" },
          h(CodeEditor, {
            value: snap.codeText || "",
            langSlug: activeLang,
            textareaProps: {
              spellCheck: false,
              placeholder: "在这里写代码，或先点「恢复模板」",
              "aria-label": "代码编辑器",
              onChange: (ev) => set({ codeText: ev.target.value }),
            },
          }),
          h(
            "div",
            { className: "lc-row lc-row-tight" },
            h(
              "button",
              {
                type: "button",
                className: "lc-btn",
                onClick: () => set({ codeText: snip && snip.code ? snip.code : "" }),
              },
              "恢复模板",
            ),
            h(
              "button",
              {
                type: "button",
                className: "lc-btn",
                onClick: () => void copyText(snap.codeText),
              },
              "复制代码",
            ),
            h(
              "button",
              {
                type: "button",
                className: "lc-btn lc-btn-primary",
                disabled: !canJudge,
                title: !signedIn ? "先登录力扣" : editable ? "" : "这道题不支持在线运行",
                onClick: () => void runJudge(ctx, "test"),
              },
              snap.judgeRunning && snap.judgeKind === "test"
                ? snap.judgePhase === "polling"
                  ? "判题中…"
                  : "提交中…"
                : "运行测试用例",
            ),
            h(
              "button",
              {
                type: "button",
                className: "lc-btn",
                disabled: !canJudge,
                title: !signedIn ? "先登录力扣" : editable ? "" : "这道题不支持在线提交",
                onClick: () => void runJudge(ctx, "submit"),
              },
              snap.judgeRunning && snap.judgeKind === "submit"
                ? snap.judgePhase === "polling"
                  ? "判题中…"
                  : "提交中…"
                : "提交",
            ),
            snap.judgeRunning
              ? h(
                  "button",
                  { type: "button", className: "lc-btn", onClick: () => cancelJudge() },
                  "取消",
                )
              : null,
          ),
          snap.judgeError ? h("div", { className: "lc-error-banner" }, snap.judgeError) : null,
          r ? judgeResultPanel(h, r) : null,
        ),
      ),
    ),
    h(ToastHost),
  );
}

/** 判题结果面板：状态行 + 通过数 + 运行/内存 + 出错时的对比与 stdout。 */
function judgeResultPanel(h, r) {
  const pct = (v) => (v == null ? "" : "，超过 " + v.toFixed(1) + "% 的提交");
  const rows = [];

  rows.push(
    h(
      "div",
      { className: "lc-judge-head" },
      h(
        "span",
        { className: "lc-judge-state " + (r.ok ? "is-ok" : "is-bad") },
        r.state || (r.ok ? "通过" : "未通过"),
      ),
      r.total > 0
        ? h("span", { className: "lc-judge-count" }, r.passed + " / " + r.total + " 个用例通过")
        : null,
    ),
  );

  if (r.ok && (r.runtime || r.memory)) {
    rows.push(
      h(
        "p",
        { className: "lc-judge-meta" },
        [r.runtime ? "运行 " + r.runtime + pct(r.runtimePercentile) : "", r.memory ? "内存 " + r.memory + pct(r.memoryPercentile) : ""]
          .filter(Boolean)
          .join(" · "),
      ),
    );
  }

  if (r.compileError) {
    rows.push(h("h4", { className: "lc-judge-sub" }, "编译错误"));
    rows.push(h("pre", { className: "lc-code" }, r.compileError));
  }

  if (!r.ok && r.testcase) {
    rows.push(h("h4", { className: "lc-judge-sub" }, "出错的用例"));
    rows.push(h("pre", { className: "lc-code" }, r.testcase));
  }
  if (!r.ok && r.answer) {
    rows.push(h("h4", { className: "lc-judge-sub" }, "你的输出"));
    rows.push(h("pre", { className: "lc-code" }, r.answer));
  }
  if (!r.ok && r.expected) {
    rows.push(h("h4", { className: "lc-judge-sub" }, "期望输出"));
    rows.push(h("pre", { className: "lc-code" }, r.expected));
  }
  if (r.stdout) {
    rows.push(h("h4", { className: "lc-judge-sub" }, "标准输出"));
    rows.push(h("pre", { className: "lc-code" }, r.stdout));
  }

  return h("div", { className: "lc-judge " + (r.ok ? "is-ok" : "is-bad") }, rows);
}

/**
 * 中心面板的根骨架：外层负责撑满并被裁切，内层负责滚动。
 *
 * **为什么必须有这一层**：宿主给中心面板的高度是固定的（和 trending /
 * workspace-config 一样），内容超出后不会自己滚。原来只有 `min-height: 100%`，
 * 没有任何高度约束、也没有滚动容器，结果就是**超出面板的部分直接被裁掉、无法滚动**。
 *
 * 内层滚动区的另一个作用是：`margin: 0 auto` 的限宽放在滚动内容上，
 * 而不是放在被宿主拉伸的根上——根若是 flex item，`auto` 外边距会让它
 * 按内容收缩（shrink-to-fit），宽屏下卡片反而被挤成单列。
 */
function PageFrame(props) {
  const h = appCtx.react.createElement;
  return h(
    "div",
    { className: "lc-root" },
    h("div", { className: "lc-scroll" }, h("div", { className: "lc-page" }, props.children)),
  );
}

/**
 * 题目页专用的骨架：整页不滚，两栏各自滚。
 *
 * 为什么不能复用 PageFrame：力扣官网的题面页是「左题面 / 右代码」，两栏高度
 * 独立。用外层滚动 + 内层两栏的话，读完长题面往下滑，右边的编辑器会跟着滑走，
 * 写代码时看不到题面——那就白分区了。
 *
 * 结构上仍是「撑满 + 裁切 + 内层滚动」，只是滚动容器下移到了两个 pane 里，
 * 所以 `.lc-root` / `.lc-scroll` 那两层的约束一条都不能少。工具条固定在顶部
 * 不参与滚动（`.lc-toolbar-flat` 在 split-body 之外）。
 */
function SplitFrame(props) {
  const h = appCtx.react.createElement;
  return h(
    "div",
    { className: "lc-root lc-root-split" },
    h("div", { className: "lc-page lc-page-split" }, props.children),
  );
}

/**
 * 渲染 Markdown，并把代码块换成带语法高亮的版本。
 *
 * `renderMarkdown` 没有代码块钩子（只有 `extraInline` 管纯文本节点），所以
 * 不能直接给它加高亮。但它的返回值与 `markdownBlocks()` **严格一一对应**
 * （`blocks.map` 逐项输出，非代码块也一定会产出元素），因此可以按下标对位替换：
 * 只有 `{type:"code"}` 那个位置换成我们自己的高亮 `<pre>`，其余原样复用。
 *
 * 这样既不用改共用包，也不会重复实现 Markdown 的解析与行内渲染——
 * 表格、列表、引用块的排版仍然走共用层，和另外两个插件的产物完全一致。
 */
function renderMd(h, text, prefix) {
  const nodes = renderMarkdown(h, text, { prefix });
  const blocks = markdownBlocks(text);
  if (!Array.isArray(nodes) || nodes.length !== blocks.length) return nodes;
  return nodes.map((node, i) => {
    const b = blocks[i];
    if (!b || b.type !== "code") return node;
    return h(
      "pre",
      { key: node && node.props ? node.props.key : prefix + "hl" + i, className: prefix + "-md-pre " + prefix + "-hl-block" },
      h("code", { className: "language-" + (b.lang || "") }, highlightNodes(h, b.text, b.lang, prefix)),
    );
  });
}

/** token 数组 → 带类名的节点。plain / punct 不套 span，少一层 DOM。 */
function highlightNodes(h, code, langSlug, prefix) {
  const toks = highlightTokens(code, langSlug);
  const out = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.type === "plain" || t.type === "punct") out.push(t.text);
    else out.push(h("span", { key: "t" + i, className: prefix + "-hl-" + t.type }, t.text));
  }
  return out;
}

/**
 * 光标在着色层里的像素坐标。
 *
 * 补全弹层要贴着光标出现，可浏览器没有「给我 textarea 光标的坐标」的 API。
 * 好在编辑器本来就把同一段文字渲染了一份在 `<pre>` 里（着色层），字号、行高、
 * padding、tab-size 与 textarea 逐字一致（见 .lc-code-skin），所以直接在
 * 这一层里量：按字符偏移走文本节点，用折叠的 Range 取矩形。
 *
 * 返回的坐标以 `<pre>` 左上角为原点——它 `position: absolute; inset: 0`，
 * 和 `.lc-code-body` 的盒子完全重合，可以直接拿来给弹层做绝对定位。
 * 量不出来时返回 null，调用方退回默认位置，不能因为定位失败就不弹。
 */
function caretPointInPre(pre, offset) {
  try {
    const doc = pre.ownerDocument;
    // 4 就是 NodeFilter.SHOW_TEXT；这里不能引用宿主全局（可能没有 DOM 常量）。
    const walker = doc.createTreeWalker(pre, 4, null);
    let remaining = Math.max(0, offset);
    let hit = null;
    let node = walker.nextNode();
    while (node) {
      const len = node.nodeValue ? node.nodeValue.length : 0;
      if (remaining <= len) {
        hit = { node, at: remaining };
        break;
      }
      remaining -= len;
      node = walker.nextNode();
    }
    if (!hit) return null;

    const range = doc.createRange();
    range.setStart(hit.node, hit.at);
    range.collapse(true);
    const rects = range.getClientRects ? range.getClientRects() : null;
    const r = rects && rects.length ? rects[0] : null;
    if (!r) return null;
    const base = pre.getBoundingClientRect();
    // 容器尺寸一并带出来：弹层在底部要翻到光标上方、靠右时要往左收，
    // 否则被 .lc-code-wrap 的 overflow: hidden 裁掉一截。
    const pod = pre.parentElement;
    return {
      x: r.left - base.left,
      y: r.top - base.top,
      h: r.height || 20,
      podH: pod ? pod.clientHeight : 0,
      podW: pod ? pod.clientWidth : 0,
    };
  } catch (e) {
    return null;
  }
}

/** 弹层定位。默认落在光标右下，底部放不下就翻到光标上方。 */
const COMP_W = 248;
function compPosStyle(pos, count) {
  const ITEM_H = 26;
  const CHROME = 10; // 上下 padding + 边框
  // 还没量到光标坐标：先占位但不显示。若这里返回一个兜底坐标，弹层会在
  // 左上角闪一帧再跳到光标处——用户看到的就是「弹两下」。
  if (!pos) return { left: 0, top: 0, visibility: "hidden" };
  const est = (count || 5) * ITEM_H + CHROME;
  const room = pos.podH || 0;
  const below = pos.y + pos.h + 2;
  // 右边贴边时往左收，不让弹层溢出代码区被裁掉。
  const left = pos.podW ? Math.max(0, Math.min(pos.x, pos.podW - COMP_W - 6)) : Math.max(0, pos.x);
  const top = room && below + est > room && pos.y - est - 2 >= 0
    ? Math.max(0, pos.y - est - 2)
    : below;
  return { left, top };
}

/** 候选来源的中文短标签，显示在每一行最左边。 */
function compKindLabel(kind) {
  if (kind === "function") return "内置";
  if (kind === "keyword") return "关键字";
  if (kind === "literal") return "常量";
  return "变量";
}

/**
 * 代码编辑器：行号栏 + 下层高亮 `<pre>` + 上层透明 `textarea` 叠层。
 *
 * 原生 `textarea` 不能给局部文字染色，所以**必须**叠两层：下层负责颜色，
 * 上层负责输入与光标（`color: transparent` + `caret-color` 让文字透明但光标可见）。
 *
 * 两层的以下属性必须**完全一致**，差一点就会错行（下层字比上层宽一个像素，
 * 光标就慢慢偏离文字）：
 *   font-family / font-size / line-height / padding / letter-spacing / tab-size /
 *   white-space / word-break / border-width / box-sizing
 * 这些全部落在 CSS 的 `.lc-code-skin` 上，两层共用同一个类，不各写一遍。
 *
 * 滚动也由上层 textarea 负责（它自带滚动），下层用 `position: absolute; inset: 0`
 * 并被 `overflow: hidden` 裁切。两层同步靠「上下层同尺寸 + textarea 滚动时下层
 * 跟着 translate」——见 `onScroll`。不做这一句，代码一长下层就和光标错位。
 *
 * 编辑增强（Tab 缩进、回车保持缩进、括号配对）的算法在 `src/lib/editor.mjs`，
 * 补全的候选与替换在 `src/lib/complete.mjs`；这里只做三件事：读 textarea 的
 * 选区、调纯函数、写回并复位光标。
 * 受控 textarea 每次 value 变化都会把光标甩到末尾，所以改完必须显式 setSelectionRange。
 */
function CodeEditor(props) {
  const R = appCtx.react;
  const h = R.createElement;
  const ref = R.useRef(null);
  const taRef = R.useRef(null);
  const linesRef = R.useRef(null);
  const value = String(props.value || "");
  const langSlug = props.langSlug || "";
  const tp = props.textareaProps || {};

  // 当前行（1 起），0 表示还没定位过。只用于高亮行号，不进 store：
  // 它随光标每动一下都变，放 store 会让整棵树每按一次方向键重渲染。
  const [activeLine, setActiveLine] = R.useState(0);

  /**
   * 补全弹层状态。
   *
   * `items` 为空时就是关闭。没有单独的 open 标记：空列表本身已经表达了
   * 「不显示」，少一个状态就少一处不一致。
   * `pos` 是相对 `.lc-code-body` 的像素坐标，null 时按光标下方兜底。
   * `index` 是当前高亮项，永远夹在 [0, items.length-1] 内。
   */
  const [comp, setComp] = R.useState(null);
  // 事件回调里读最新值用。`acceptCompletion` 既被键盘调、也被弹层自己的
  // mousedown 调，后者是上一轮渲染留下的闭包——不借助 ref 会拿到过期列表。
  const compRef = R.useRef(null);
  compRef.current = comp;

  const tokens = highlightTokens(value, langSlug);
  const spans = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === "plain" || t.type === "punct") spans.push(t.text);
    else spans.push(h("span", { key: "t" + i, className: "lc-hl-" + t.type }, t.text));
  }

  const lines = splitLines(value);

  const syncScroll = (ev) => {
    const pre = ref.current;
    const el = ev && ev.target;
    if (!el) return;
    if (pre) {
      pre.scrollTop = el.scrollTop;
      pre.scrollLeft = el.scrollLeft;
    }
    // 行号列跟着纵向滚，横向不滚（行号永远贴左边）。
    const ln = linesRef.current;
    if (ln) ln.style.transform = "translateY(" + -el.scrollTop + "px)";
  };

  const updateActiveLine = (el) => {
    if (!el) return;
    const pos = caretPosition(el.value, el.selectionStart);
    setActiveLine((prev) => (prev === pos.line ? prev : pos.line));
  };

  /**
   * 按当前光标重算候选。有选区时不补——用户正在选东西，弹层会挡住选区。
   *
   * `fromTextChange` 区分两种触发：改了文字 / 只挪了光标。
   * 用户按 Esc 主动关掉后（`dismissed`），只挪光标不该把它重新弹出来；
   * 一旦继续打字（onChange），就认为他想补了，恢复。
   */
  const dismissed = R.useRef(false);
  // 接受候选后会显式 setSelectionRange，浏览器会顺带派发一次 select 事件。
  // 那次不该被当成「用户挪了光标」重新开弹层——否则补完一个词，弹层又跳出来。
  const justApplied = R.useRef(false);
  const refreshCompletion = (el, fromTextChange) => {
    if (!el) {
      setComp(null);
      return;
    }
    if (fromTextChange) {
      dismissed.current = false;
      justApplied.current = false;
    } else if (dismissed.current) {
      return;
    } else if (justApplied.current) {
      justApplied.current = false;
      return;
    }
    if (el.selectionStart !== el.selectionEnd) {
      if (compRef.current) setComp(null);
      return;
    }
    const items = completions({
      text: String(el.value || ""),
      caret: el.selectionStart,
      langSlug,
      limit: 10,
    });
    if (!items.length) {
      if (compRef.current) setComp(null);
      return;
    }
    // 位置这里**不量**：此刻 React 还没把新文字写进着色层，pre 里还是上一帧
    // 的内容，按新光标偏移去量会落到旧文本外面、量出 null。位置留空，
    // 由下面的 useEffect 在渲染结束后补上。
    const caret = el.selectionStart;
    setComp((prev) => {
      // 候选没变就不重建对象，免得一次无关的按键把用户选中的项冲回第一条。
      const same = prev && prev.caret === caret && prev.items.length === items.length &&
        prev.items.every((x, i) => x.label === items[i].label && x.kind === items[i].kind);
      const index = same ? prev.index : 0;
      // pos 原样带过去：它里面存着「量这个坐标时的 caret」，渲染时对不上就
      // 先藏起来。直接清成 null 也行，但那样每敲一个字符都要等 layout
      // effect 才显示，弹层会闪一下。
      return { items, index, caret, pos: prev ? prev.pos : null };
    });
  };

  // 每次渲染后按当前光标重测位置。**必须 useLayoutEffect**：它在浏览器绘制
  // 前同步跑完，弹层第一次出现就已经在光标旁。三个细节：
  //   1. 量出的 pos 里带上 caret，渲染时 caret 对不上就先 visibility:hidden。
  //      上一帧的坐标是上一帧文字的，拿来画这一帧会「先在旧位置闪一下再跳」。
  //   2. 位置没变就不 setState，免得每帧多一次渲染。
  //   3. 不只在首次量：打字时光标在动，旧坐标立刻过期。
  const useIsoLayout = R.useLayoutEffect || R.useEffect;
  useIsoLayout(() => {
    if (!comp) return;
    const pre = ref.current;
    if (!pre) return;
    const pt = caretPointInPre(pre, comp.caret);
    if (!pt) return;
    setComp((prev) => {
      if (!prev || prev.caret !== comp.caret) return prev;
      const p = prev.pos;
      // 坐标没变就不返回新对象。这一条是防死循环的关键：layout effect 里
      // setState 会再触发一次渲染，如果每次都换新对象就会无限循环（React #185）。
      if (p && p.caret === comp.caret && p.x === pt.x && p.y === pt.y && p.h === pt.h) return prev;
      return Object.assign({}, prev, { pos: Object.assign({ caret: comp.caret }, pt) });
    });
  }, [value, comp]);

  /** 接受第 i 条候选。 */
  const acceptCompletion = (i) => {
    const cur = compRef.current;
    const el = taRef.current;
    if (!cur || !el) return false;
    const item = cur.items[i];
    if (!item) return false;
    const r = applyCompletion(String(el.value || ""), el.selectionStart, item);
    dismissed.current = false;
    justApplied.current = true;
    setComp(null);
    apply(r.text, r.caret, r.caret);
    return true;
  };

  /**
   * 把「新文本 + 目标选区」交出去，并在渲染后复位光标。
   *
   * 受控 textarea 改 value 之后，浏览器把光标甩到末尾——所以必须显式
   * `setSelectionRange`。时机选在 `useEffect` 里（依赖 value），而不是
   * 这里同步设置：React 还没把新 value 写进 DOM，同步设的选区会被下一次
   * 渲染冲掉。
   */
  const pending = R.useRef(null);
  const apply = (nextText, start, end) => {
    // 文本没变就别记 pending。受控 textarea 的父组件不会因此重渲染，
    // 下面那个 effect 也就不执行——pending 会一直留着，等用户敲下一个
    // 字符时才被触发，把光标强行拉回这里。典型触发：空行上按 Tab
    // （indentSelection 不给空行加缩进）、无缩进行按 Shift+Tab。
    if (nextText !== value) {
      pending.current = caretRange(start, end);
    } else {
      // 文本没变但光标该动（例如 Tab 在空行上），同步设一次就够了：
      // 没有渲染在途，不会被冲掉。
      const el = taRef.current;
      if (el) {
        el.setSelectionRange(start, end);
        updateActiveLine(el);
      }
      return;
    }
    if (typeof tp.onChange === "function") tp.onChange({ target: { value: nextText } });
  };
  R.useEffect(() => {
    const target = pending.current;
    const el = taRef.current;
    if (!target || !el) return;
    pending.current = null;
    el.setSelectionRange(target.start, target.end);
    updateActiveLine(el);
  }, [value]);

  const onKeyDown = (ev) => {
    const el = ev.target;
    if (!el || el !== taRef.current) return;
    // 中文输入法还在组字时，Enter / Tab / 括号这些键是「上屏」「选候选」，
    // 不是编辑动作。误当换行会凭空多插一行缩进，误当括号配对会吃掉候选。
    // 宿主的要在 Chromium 上派发合成期 keydown，所以这一条必须前置。
    if (ev.isComposing || ev.keyCode === 229) return;
    const text = String(el.value || "");
    const start = el.selectionStart;
    const end = el.selectionEnd;

    // ---- 补全弹层开着时的按键优先 ----
    // 顺序很重要：Tab / Enter 这时候是「接受候选」，不是缩进 / 换行；
    // 上下键在候选里移动，不是挪光标。Esc 先关弹层、不动光标。
    const cur = compRef.current;
    if (cur && cur.items.length) {
      if (ev.key === "Escape") {
        ev.preventDefault();
        dismissed.current = true;
        setComp(null);
        return;
      }
      if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
        ev.preventDefault();
        const step = ev.key === "ArrowDown" ? 1 : -1;
        setComp((prev) => {
          if (!prev) return prev;
          const n = prev.items.length;
          // 用 Object.assign 展开而不是重建对象：`caret` 必须留着。
          // 漏掉它的话，渲染时 `pos.caret === comp.caret` 判不过，弹层会被
          // 设成 visibility:hidden——看着就是「上下键没反应」。
          return Object.assign({}, prev, { index: (prev.index + step + n) % n });
        });
        return;
      }
      // Enter / Tab 接受；带 Shift 或 Ctrl 时不抢——Shift+Tab 是反缩进，
      // Ctrl+Enter 是别处可能绑的快捷键，都不该被补全吞掉。
      if ((ev.key === "Tab" || ev.key === "Enter") && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey) {
        ev.preventDefault();
        acceptCompletion(cur.index);
        return;
      }
    }

    // Tab / Shift+Tab：缩进或反缩进。**必须拦掉默认行为**，否则焦点会
    // 跳出编辑器——去写代码的人按 Tab 十有八九是想缩进，不是想换控件。
    if (ev.key === "Tab" && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      ev.preventDefault();
      const r = indentSelection(text, start, end, ev.shiftKey);
      apply(r.text, r.start, r.end);
      return;
    }

    // 回车：保持缩进；光标夹在 `{}` 中间时拆成三行。
    if (ev.key === "Enter" && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      ev.preventDefault();
      const r = indentOnEnter(text, start, end);
      apply(r.text, r.caret, r.caret);
      return;
    }

    // 收尾括号 / 引号：右边正好是同一个字符时直接跳过去，不再插一个。
    if (ev.key === ")" || ev.key === "]" || ev.key === "}" || ev.key === '"' || ev.key === "'" || ev.key === "`") {
      if (start === end) {
        const jump = skipOverClose(text, start, ev.key);
        if (jump != null) {
          ev.preventDefault();
          el.setSelectionRange(jump, jump);
          updateActiveLine(el);
        }
      }
      return;
    }

    // 开括号 / 引号：自动补配对。
    if (ev.key === "(" || ev.key === "[" || ev.key === "{" || ev.key === '"' || ev.key === "'" || ev.key === "`") {
      // 有选区时浏览器会用输入字符替换选区，此时不该补配对。
      if (start !== end) return;
      const r = autoPair(text, start, ev.key);
      if (r) {
        ev.preventDefault();
        apply(r.text, r.caret, r.caret);
      }
    }
  };

  return h(
    "div",
    { className: "lc-code-wrap" },
    // 行号列：与文本层同字号行高，自己纵向滚动跟随。
    h(
      "div",
      { className: "lc-gutter", "aria-hidden": "true" },
      h(
        "div",
        { className: "lc-gutter-inner", ref: linesRef },
        lines.map((_, i) =>
          h(
            "div",
            { key: "ln" + i, className: "lc-line-no" + (i + 1 === activeLine ? " is-active" : "") },
            String(i + 1),
          ),
        ),
      ),
    ),
    h(
      "div",
      { className: "lc-code-body" },
      h(
        "pre",
        { className: "lc-code-skin lc-code-view", ref, "aria-hidden": "true" },
        // 结尾补一个换行，否则最后一行在 textarea 里还有一行的高度、下层却已经到底
        h("code", null, spans, value.endsWith("\n") ? "​" : ""),
      ),
      h(
        "textarea",
        Object.assign({}, tp, {
          className: "lc-code-skin lc-code-input",
          value,
          ref: taRef,
          rows: 18,
          spellCheck: false,
          autoComplete: "off",
          // 不软换行：下层 <pre> 是 white-space: pre，长行不折。textarea 若软换行，
          // 同一段文字两层折在不同位置，颜色会一路跑偏。CSS 里同一条规则对两层
          // 都生效（共用 .lc-code-skin），这里不需要额外的 wrap 属性。
          onScroll: syncScroll,
          onKeyDown,
          onChange: (ev) => {
            if (typeof tp.onChange === "function") tp.onChange(ev);
            updateActiveLine(ev.target);
            refreshCompletion(ev.target, true);
          },
          // 光标动了但文字没变：上下左右、点选、Home/End 都走这里。
          // 不在这里重算的话，补全弹层会停在旧位置。
          onSelect: (ev) => {
            updateActiveLine(ev.target);
            refreshCompletion(ev.target, false);
          },
          onBlur: () => setComp(null),
          onKeyUp: (ev) => updateActiveLine(ev.target),
          onFocus: (ev) => updateActiveLine(ev.target),
        }),
      ),
      // 补全弹层：绝对定位在 .lc-code-body 里，坐标由 caretPointInPre 量出。
      // 用 mousedown 而不是 click，且 preventDefault：否则点下去的瞬间
      // textarea 先 blur、弹层被关掉，click 就永远收不到了。
      // pos 的 caret 得和当前 comp 对得上才显示：对不上说明它是上一帧的量测，
      // 画出来就是「先在旧位置闪一下、再跳到光标处」。这一帧由 layout effect
      // 在绘制前补量，所以用户看不到任何中间态。
      comp && comp.items.length
        ? h(
            "div",
            {
              className: "lc-comp",
              style: compPosStyle(comp.pos && comp.pos.caret === comp.caret ? comp.pos : null, comp.items.length),
              role: "listbox",
            },
            comp.items.map((item, i) =>
              h(
                "div",
                {
                  key: item.kind + ":" + item.label,
                  className: "lc-comp-item" + (i === comp.index ? " is-active" : ""),
                  role: "option",
                  "aria-selected": i === comp.index ? "true" : "false",
                  onMouseDown: (ev) => {
                    ev.preventDefault();
                    acceptCompletion(i);
                  },
                  onMouseEnter: () =>
                    setComp((prev) => (prev && prev.index !== i ? Object.assign({}, prev, { index: i }) : prev)),
                },
                h("span", { className: "lc-comp-kind lc-comp-kind-" + item.kind }, compKindLabel(item.kind)),
                h("span", { className: "lc-comp-label" }, item.label),
              ),
            ),
          )
        : null,
    ),
  );
}

function MainTab() {
  const h = appCtx.react.createElement;
  const snap = useStore();
  if (snap.view === "question") return h(QuestionView);
  if (snap.view === "plan") return h(PlanDetailView);
  return h(PlansView);
}

function FeedbackSection() {
  const R = appCtx.react;
  const h = R.createElement;
  const ctx = appCtx;
  const form = useFeedbackForm(R, {
    repo: FEEDBACK_REPO,
    pluginName: "力扣学习计划",
    pluginVersion: ctx.version,
    hostVersion: hostAppVersion(ctx),
    send: (text) => sendFeedback(ctx, text),
    quota: () => fetchQuota(ctx),
  });
  return form.render(h, {
    prefix: "lc",
    // 默认带外壳（标题 + 说明 + 外框卡片）。力扣自己也有一份 settingSection，
    // 但它的断点是 @container、间距是 26px，和共用层不是同一套数值；
    // 若在这里走 bare、由 settingSection 出壳，力扣的反馈区就会和其他五个插件
    // 在最窄的一档折叠时机上不一样（截图里能直接看出来）。
    rows: 4,
    classes: {
      input: "",          // 样式来自 lc-feedback-text（共用视觉层）
      primaryBtn: "",
      secondaryBtn: "",
      hint: "lc-set-field-hint",
      note: "lc-set-field-hint",
      linkBtn: "",
      muted: "",
    },
  });
}

/** 设置区的一个字段：标签 + 控件 + 说明，纵向排；与其余插件的左标签右面板一致。 */
function settingField(h, label, control, hint) {
  return h(
    "div",
    { className: "lc-set-field" },
    h("label", { className: "lc-set-field-label" }, label),
    control,
    hint ? h("p", { className: "lc-set-field-hint" }, hint) : null,
  );
}

/** 设置区的一节：左边写「这一节是干什么的」，右边放控件卡片。 */
function settingSection(h, title, desc, children) {
  return h(
    "section",
    { className: "lc-set-section" },
    h(
      "div",
      { className: "lc-set-label" },
      h("h2", null, title),
      desc ? h("p", null, desc) : null,
    ),
    h("div", { className: "lc-set-panel" }, children),
  );
}

function SettingsSection() {
  const R = appCtx.react;
  const h = R.createElement;
  const snap = useStore();
  const ctx = appCtx;

  R.useEffect(() => {
    if (!snap.catalogLoaded) void loadCatalog(ctx);
    if (!snap.browsersLoaded) void loadBrowsers(ctx);
  }, []);

  // 与其他插件一致：第一项是「自动」，不可用引擎保留但禁用。
  const engineItems = [{ value: "", label: "自动（第一个可用引擎）" }];
  for (const e of sortCatalog(snap.catalog)) {
    engineItems.push({
      value: e.engine,
      label: (e.label || e.engine) + (e.available === false ? "（不可用）" : ""),
      disabled: e.available === false,
    });
  }
  if (!snap.catalogLoaded) {
    engineItems.push({ value: "", label: "读取引擎目录中…", disabled: true });
  }
  const entry = pickEntry(snap.catalog, snap.settings.engine);
  const modelItems = [{ value: "", label: "自动（该引擎的第一个模型）" }];
  for (const m of (entry && entry.models) || []) {
    if (m && m.id) modelItems.push({ value: m.id, label: m.label || m.id });
  }

  const langItems = [
    { value: "python3", label: "Python3" },
    { value: "java", label: "Java" },
    { value: "cpp", label: "C++" },
    { value: "javascript", label: "JavaScript" },
    { value: "typescript", label: "TypeScript" },
    { value: "golang", label: "Go" },
    { value: "rust", label: "Rust" },
    { value: "csharp", label: "C#" },
  ];

  const signedIn = Boolean(snap.signedIn || snap.auth.session);
  const loginBusy = snap.loginPhase === "waiting" || snap.loginPhase === "starting";
  const browsers = mergeBrowsers(snap.browsers, snap.settings.browserOrder);

  /** 打开系统文件夹选择器选 AI 工作区；路径只能来自选择器（手打没有 grant）。 */
  async function chooseWorkspace() {
    if (!ctx.assets || typeof ctx.assets.grantDirectory !== "function") {
      showToast("当前宿主不支持目录选择", "err");
      return;
    }
    try {
      const grant = await ctx.assets.grantDirectory();
      const picked = grant && grant.path ? String(grant.path) : "";
      if (!picked) return;
      void persistSettings(ctx, { workspacePath: picked });
    } catch {
      /* 用户取消选择：静默 */
    }
  }

  // 没设工作区时显示插件数据目录的真实路径——只写「默认」等于没说实际 cwd。
  const ownDataDir = snap.storagePath || "";
  const workspaceShown = snap.settings.workspacePath || ownDataDir;
  const workspaceControl = h(
    "div",
    { className: "lc-path" },
    h(
      "span",
      {
        className: "lc-path-value" + (snap.settings.workspacePath ? "" : " is-default"),
        title: snap.settings.workspacePath
          ? workspaceShown
          : ownDataDir
            ? "默认值，即插件数据目录：" + ownDataDir
            : "正在读取插件数据目录…",
      },
      workspaceShown || "插件数据目录（正在读取…）",
    ),
    h(
      "button",
      {
        type: "button",
        className: "lc-btn lc-path-pick",
        onClick: () => void chooseWorkspace(),
      },
      "选择…",
    ),
    snap.settings.workspacePath
      ? h(
          "button",
          {
            type: "button",
            className: "lc-btn lc-path-pick",
            title: "改回插件数据目录",
            onClick: () => void persistSettings(ctx, { workspacePath: "" }),
          },
          "用默认",
        )
      : null,
  );

  /** 上移/下移一个浏览器，写回 browserOrder。 */
  const moveBrowser = (index, step) => {
    const list = browsers.map((b) => b.path);
    const to = index + step;
    if (to < 0 || to >= list.length) return;
    const next = list.slice();
    next[index] = list[to];
    next[to] = list[index];
    void persistSettings(ctx, { browserOrder: next });
  };

  /* ---- 浏览器：探测到的列表（可排序）+ 用户自选的额外路径 ---- */

  /**
   * 选一个目录，在里面找浏览器可执行文件。
   *
   * 为什么是选目录而不是选文件：宿主 SDK 只保证提供 `assets.grantDirectory`，
   * 没有 `grantFile`。之前写的 `grantFile` 判断恒为假，直接弹「不支持文件选择」，
   * 这就是「路径选择点不出来」的原因。选目录再扫，是宿主确实支持的做法。
   */
  async function addBrowserFromPicker() {
    if (!ctx.assets || typeof ctx.assets.grantDirectory !== "function") {
      showToast("当前宿主不支持目录选择", "err");
      return;
    }
    let grant;
    try {
      grant = await ctx.assets.grantDirectory();
    } catch {
      return; // 用户取消：静默
    }
    const dir = grant && grant.path ? String(grant.path) : "";
    if (!dir) return;
    set({ browserScanning: true });
    try {
      await ensureScripts(ctx);
      const root = await pluginDataDir(ctx);
      if (!root) return;
      const loginJs = joinPath(root, "scripts", "login.mjs");
      const res = await withTimeout(
        ctx.bridge.invoke("plugin_exec_run", {
          bin: "node",
          args: [loginJs, "--scan-dir", dir],
          timeoutMs: 20000,
        }),
        25000,
        "scan",
      );
      const out = String((res && res.stdout) || "").trim();
      let parsed = null;
      try {
        parsed = JSON.parse(out.split("\n").filter(Boolean).pop() || "");
      } catch {
        parsed = null;
      }
      const found = parsed && Array.isArray(parsed.browsers) ? parsed.browsers : [];
      if (!found.length) {
        showToast("这个目录里没找到浏览器", "err");
        return;
      }
      const known = new Set(mergeBrowsers(snap.browsers, snap.settings.browserOrder).map((b) => b.path.toLowerCase()));
      const order = sortBrowsers(snap.browsers, snap.settings.browserOrder).map((b) => b.path);
      let added = 0;
      for (const b of found) {
        if (!b || !b.path) continue;
        if (known.has(b.path.toLowerCase())) continue;
        known.add(b.path.toLowerCase());
        order.push(b.path);
        added += 1;
      }
      if (!added) {
        showToast("这些浏览器已经在列表里了", "err");
        return;
      }
      await persistSettings(ctx, { browserOrder: order });
      showToast("已添加 " + added + " 个浏览器", "ok");
    } catch (error) {
      showToast(messageOf(error), "err");
    } finally {
      set({ browserScanning: false });
    }
  }

  /** 从自定义列表里移除一条（只影响本插件记录的路径，不删文件）。 */
  function removeBrowserPath(p) {
    const order = (snap.settings.browserOrder || []).filter((x) => x !== p);
    void persistSettings(ctx, { browserOrder: order });
  }
  const browserControl = (() => {
    if (!snap.browsersLoaded) {
      return h("p", { className: "lc-field-hint" }, "正在探测本机浏览器…");
    }
    if (!snap.browsers.length) {
      return h(
        "p",
        { className: "lc-field-hint" },
        "没有找到 Chrome / Edge / Chromium。登录需要其中一个，请先安装。",
      );
    }
    return h(
      "div",
      { className: "lc-browsers" },
      browsers.map((b, i) =>
        h(
          "div",
          { className: "lc-browser", key: b.path },
          h("span", { className: "lc-browser-rank" }, String(i + 1)),
          h(
            "span",
            { className: "lc-browser-main" },
            h(
              "span",
              { className: "lc-browser-name" },
              b.name,
              b.custom ? h("span", { className: "lc-browser-tag" }, "自定义") : null,
            ),
            h("span", { className: "lc-browser-path", title: b.path }, b.path),
          ),
          h(
            "span",
            { className: "lc-browser-actions" },
            h(
              "button",
              {
                type: "button",
                className: "lc-icon-btn",
                disabled: i === 0,
                title: "提高优先级",
                "aria-label": "提高 " + b.name + " 的优先级",
                onClick: () => moveBrowser(i, -1),
              },
              "↑",
            ),
            h(
              "button",
              {
                type: "button",
                className: "lc-icon-btn",
                disabled: i === browsers.length - 1,
                title: "降低优先级",
                "aria-label": "降低 " + b.name + " 的优先级",
                onClick: () => moveBrowser(i, 1),
              },
              "↓",
            ),
            // 只有自选路径能移除；探测到的是本机真实安装，移除了下次还会扫出来
            b.custom
              ? h(
                  "button",
                  {
                    type: "button",
                    className: "lc-icon-btn",
                    title: "从列表移除",
                    "aria-label": "移除 " + b.path,
                    onClick: () => removeBrowserPath(b.path),
                  },
                  "×",
                )
              : null,
          ),
        ),
      ),
      h(
        "button",
        {
          type: "button",
          className: "lc-btn lc-add-browser",
          disabled: snap.browserScanning,
          onClick: () => void addBrowserFromPicker(),
        },
        snap.browserScanning ? "正在查找…" : "+ 选择一个文件夹…",
      ),
      h(
        "p",
        { className: "lc-field-hint", style: { margin: "6px 0 0" } },
        "选包含浏览器的文件夹（例如 C:\\Program Files\\Google\\Chrome\\Application），插件会把它加进列表。",
      ),
    );
  })();

  return h(
    "div",
    { className: "lc-settings" },
    [
      h(
        "p",
        { className: "lc-settings-intro" },
        "登录信息只保存在这台机器上；做题记录全部来自你已登录的力扣账号。",
      ),

    settingSection(
      h,
      "账号",
      "在插件里登录力扣后才能读取你的学习计划与进度。",
      [
        h(
          "div",
          { className: "lc-row", key: "acct" },
          signedIn
            ? h("span", { className: "lc-account" }, "已登录：" + (snap.username || snap.auth.username || "（未知用户名）"))
            : h("span", { className: "lc-field-hint" }, snap.loginPhase === "expired" ? "登录已失效" : "未登录"),
          h("span", { className: "lc-spacer" }),
          signedIn
            ? h("button", { type: "button", className: "lc-btn", onClick: () => void logout(ctx) }, "退出登录")
            : h(
                "button",
                {
                  type: "button",
                  className: "lc-btn lc-btn-primary",
                  disabled: loginBusy,
                  onClick: () => void startLogin(ctx),
                },
                loginBusy ? "登录中…" : "登录力扣",
              ),
        ),
        snap.loginMessage ? h("p", { className: "lc-field-hint", key: "msg" }, snap.loginMessage) : null,
      ],
    ),

    settingSection(
      h,
      "浏览器",
      "登录时会打开列表里第一个可用的浏览器。用上下箭头调整优先级，也可以添加自定义路径。",
      [browserControl],
    ),

    settingSection(
      h,
      "刷题",
      "从力扣题目里带出的代码模板默认用哪种语言。",
      [
        settingField(
          h,
          "默认语言",
          h(Dropdown, {
            items: langItems,
            value: snap.settings.defaultLang || "python3",
            onChange: (v) => void persistSettings(ctx, { defaultLang: v }),
          }),
          "AI 解题和复制模板都会用这个语言。",
        ),
      ],
    ),

    settingSection(
      h,
      "AI 解题",
      "只有点「让 AI 解题」时才会调用模型，其余时间不耗 token。",
      [
        settingField(
          h,
          "引擎",
          h(Dropdown, {
            items: engineItems,
            value: snap.settings.engine || "",
            onChange: (v) => void persistSettings(ctx, { engine: v, model: "" }),
            emptyText: "宿主没有返回引擎",
          }),
          "选项来自宿主当前可用的引擎；标「不可用」的是装了但没配置好。留「自动」则用第一个可用引擎。",
        ),
        settingField(
          h,
          "模型",
          h(Dropdown, {
            items: modelItems,
            value: snap.settings.model || "",
            onChange: (v) => void persistSettings(ctx, { model: v }),
            disabled: !entry || entry.available === false,
            emptyText: entry ? "该引擎未报告可用模型" : "先选引擎",
          }),
          "留空则用该引擎的第一个可用模型。",
        ),
        settingField(
          h,
          "工作区",
          workspaceControl,
          "AI 解题的会话在这个目录下运行。默认是插件数据目录，免得混进某个项目的会话历史。",
        ),
      ],
    ),

    // 反馈区自带外壳（section + label + panel），不再套 settingSection，
    // 否则会变成卡片里再套一张卡片。
    h(FeedbackSection, { key: "fb" }),
    h(ToastHost),
    ],
  );
}

/* ================= 中心面板（PageFrame / SplitFrame）与设置页的滚动边界 =================

   这两类面板的滚动归属**不一样**，混淆过一次，记在这里：

   | 面板 | 宿主给的容器 | 滚动归谁 |
   |---|---|---|
   | 中心面板（registerCenterTab） | 固定高度、不滚 | **插件自己** → .lc-root + .lc-scroll |
   | 设置页（registerSettingsSection） | 不限高、宿主自己滚 | **宿主** → 根节点只能是裸容器 |

   设置页原来也套了 `.lc-root{height:100%}` + `.lc-scroll{overflow-y:auto}`。
   宿主不限制高度时，`.lc-root` 的 height:100% 退化成内容高度，`.lc-scroll`
   于是「内容等于自身高度」永远滚不动；但它仍然是 `overflow: auto`，
   **照样吞掉滚轮事件**，于是正文区滚不动、只有两侧宿主自己的滚动区能滚——
   用户报的「只有在旁边滑动时才能滑动」就是这个。

   参照实现：.gt-settings（github-trending）/ .wl-settings（worklog）/
   cli 的 SettingsPanel 根节点都是裸容器。 */

const CSS = `
/* ---- 中心面板骨架 ----
   宿主给面板的高度是固定的，且面板本身是 flex 容器（trending / workspace-config
   都是这个前提）。所以根必须是「撑满 + 裁切 + 内层滚动」，否则超出部分直接
   不可见、也滚不到——用户看到的就是「界面不能滑动」。
   三层各管一件事，别合并：
     .lc-root    撑满宿主给的高度，裁掉溢出
     .lc-scroll  唯一的滚动容器
     .lc-page    内容与限宽（限宽放这里，放根上会被 flex 拉伸成收缩宽度） */
.lc-root {
  position: relative; display: flex; flex-direction: column;
  height: 100%; min-height: 0; overflow: hidden;
  box-sizing: border-box;
}
.lc-scroll {
  flex: 1 1 auto; min-height: 0;
  overflow-y: auto; overflow-x: hidden;
  /* 滚到边界时不要把滚动传给宿主外层，否则整个窗口跟着跳 */
  overscroll-behavior: contain;
}
.dark .lc-scroll { color-scheme: dark; }
.lc-page {
  position: relative; box-sizing: border-box;
  /* width:100% 不能省：.lc-page 是 .lc-root（flex column）的子项，而
     flex 项的 auto 外边距会压过 align-items: stretch，宽度于是退化成
     shrink-to-fit。折叠掉一栏后内容变少，整页就塌成内容宽度的窄条。 */
  width: 100%; max-width: 960px; margin: 0 auto;
  padding: 20px 22px 32px;
  font-size: 13px; line-height: 1.55; color: inherit;
}
/* 设置区：左标签 + 右卡片两栏，与 github-trending 等插件一致。
   颜色用自足 token，不依赖宿主 token 名（宿主改名会白底黑字）。
   token 同时挂在主界面容器上：ToastHost 有五处挂在 .lc-page 里，
   只在 .lc-settings 声明的话那边取不到 --lc-surface，底色静默回退成透明。 */
.lc-root, .lc-page, .lc-settings {
  /* 一套冷灰 + 一个品牌色。之前主界面用 rgba(127,127,127,.xx) 灰阶、
     设置页用这些 token，两套体系并存，同一个页面里灰的深浅对不上；
     强调色还同时有蓝 #1d5fbf、橙 #ffa116、橙 #f59f00 三种，按钮和进度条
     颜色互不相干。现在全部收敛到下面这几个：
       --lc-brand  力扣品牌橙，只做填充（进度条、主按钮底、选中态）
       --lc-accent 同色系的深一档，做文字与描边，保证浅底上的对比度 */
  --lc-text: #14161a; --lc-muted2: #6b7280; --lc-border2: #e5e7eb;
  --lc-surface: #ffffff; --lc-raised: #f6f7f9; --lc-control: #d7dae0;
  --lc-brand: #ffa116; --lc-accent: #c2680a;
  --lc-ok: #2f9e44; --lc-bad: #d93f3f;
  --lc-shadow: 0 1px 2px rgba(16,24,40,.05), 0 1px 3px rgba(16,24,40,.06);
  --lc-shadow-hover: 0 2px 4px rgba(16,24,40,.06), 0 4px 12px rgba(16,24,40,.08);
}
.lc-settings {
  max-width: 1080px; margin: 0 auto; display: flex; flex-direction: column;
  color: var(--lc-text); font-size: 14px; line-height: 1.6; container-type: inline-size;
}
.dark .lc-root, .dark.lc-root, .dark .lc-page, .dark.lc-page, .dark .lc-settings, .dark.lc-settings {
  --lc-text: #f2f3f5; --lc-muted2: #a3a7ad; --lc-border2: #2a2d32;
  --lc-surface: #17191c; --lc-raised: #1d2024; --lc-control: #3a3e44;
  --lc-brand: #ffa116; --lc-accent: #f2a65a;
  --lc-ok: #51cf66; --lc-bad: #ff6b6b;
  --lc-shadow: 0 1px 2px rgba(0,0,0,.4);
  --lc-shadow-hover: 0 2px 4px rgba(0,0,0,.45), 0 6px 16px rgba(0,0,0,.35);
}
@media (prefers-color-scheme: dark) {
  .lc-root, .lc-page, .lc-settings {
    --lc-text: #f2f3f5; --lc-muted2: #a3a7ad; --lc-border2: #2a2d32;
    --lc-surface: #17191c; --lc-raised: #1d2024; --lc-control: #3a3e44;
    --lc-brand: #ffa116; --lc-accent: #f2a65a;
    --lc-ok: #51cf66; --lc-bad: #ff6b6b;
    --lc-shadow: 0 1px 2px rgba(0,0,0,.4);
    --lc-shadow-hover: 0 2px 4px rgba(0,0,0,.45), 0 6px 16px rgba(0,0,0,.35);
  }
}
.lc-settings-intro { margin: 0 0 8px; font-size: 13px; color: var(--lc-muted2); }
/* 设置页骨架来自共用视觉层 settings-style。本插件的类名原本就叫 lc-set-*，
   与骨架产出的命名一致，所以只需换掉规则来源。 */
${settingsCss("lc", {
  border: "var(--lc-border2)",
  card: "var(--lc-surface)",
  text: "var(--lc-text)",
  muted: "var(--lc-muted2)",
})}
/* 散落在设置页别处的说明文字（探测中 / 未找到浏览器 / 登录状态）。
 * 设置骨架里的同名字段说明由 settingsCss 出，这里是骨架外的独立使用。 */
.lc-field-hint { margin: 0; font-size: 12px; line-height: 1.5; color: var(--lc-muted2); }
.lc-spacer { flex: 1; }
.lc-account { font-size: 13px; }
.lc-settings .lc-input {
  width: 100%; height: 36px; box-sizing: border-box; font: inherit; font-size: 13px;
  padding: 0 12px; border-radius: 6px;
  border: 1px solid var(--lc-control); background: var(--lc-surface); color: var(--lc-text);
}
.lc-settings .lc-input::placeholder { color: var(--lc-muted2); }
.lc-settings .lc-input:focus { outline: 2px solid var(--lc-accent); outline-offset: -1px; }
/* 多行输入：和 lc-input 同一套外观，只是允许垂直拉伸 */
.lc-settings .lc-textarea {
  width: 100%; box-sizing: border-box; font: inherit; font-size: 13px; line-height: 1.55;
  padding: 9px 12px; border-radius: 6px; resize: vertical;
  border: 1px solid var(--lc-control); background: var(--lc-surface); color: var(--lc-text);
}
.lc-settings .lc-textarea::placeholder { color: var(--lc-muted2); }
.lc-settings .lc-textarea:focus { outline: 2px solid var(--lc-accent); outline-offset: -1px; }
/* ---- 反馈区 ----
   feedback-ui 产出的类名是「prefix-feedback-名」，prefix 是 lc。
   这一整块曾经**没有一条 CSS**，所以输入框变成浏览器默认样式、按钮变成
   默认按钮——「样式和其他组件不同」最初就是这里。
   尺寸、hover、焦点环、成功态现在由共用视觉层生成；
   scope 把选择器限定在 .lc-settings 内，不影响同页其它区域。 */
${feedbackCss("lc", {
  // 与页面里其余 .lc-set-section 取同一批 token：边框用 --lc-border2 而不是
  // 共用层的中性兜底，否则反馈区那张卡片会比上面几节的颜色深一档。
  border: "var(--lc-border2)",
  surface: "var(--lc-surface)",
  // 外框卡片底。不传就会走兜底的 #ffffff，深色主题下变成一块白板。
  card: "var(--lc-surface)",
  raised: "var(--lc-raised)",
  text: "var(--lc-text)",
  muted: "var(--lc-muted2)",
  accent: "var(--lc-accent)",
  ok: "#2f9e44",
  bad: "#d9534f",
  radius: "6px",
  scope: ".lc-settings",
})}
.lc-settings .lc-btn {
  height: 36px; padding: 0 14px; font-size: 13px; border-radius: 6px;
  border: 1px solid var(--lc-control); background: var(--lc-surface); color: var(--lc-text);
  font-family: inherit; cursor: pointer;
}
.lc-settings .lc-btn:hover:not(:disabled) { background: var(--lc-raised); }
.lc-settings .lc-btn:disabled { opacity: .5; cursor: default; }
.lc-settings .lc-btn-primary {
  border-color: var(--lc-accent); background: var(--lc-accent); color: #fff;
}
.lc-settings .lc-btn-primary:hover:not(:disabled) { background: var(--lc-accent); opacity: .9; }
.lc-settings .lc-row { margin: 0; }
/* 路径字段：只读展示 + 选择按钮，路径只能由系统选择器产生（手打没有 grant） */
.lc-path { display: flex; align-items: center; gap: 8px; min-width: 0; flex-wrap: wrap; }
.lc-path-value {
  flex: 1 1 220px; min-width: 0; height: 36px; box-sizing: border-box;
  display: block; padding: 0 12px; line-height: 34px;
  border: 1px solid var(--lc-control); border-radius: 6px;
  background: var(--lc-raised); color: var(--lc-text); font-size: 13px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.lc-path-value.is-default { color: var(--lc-muted2); }
.lc-path-pick { flex: none; }
/* 浏览器列表：每行「序号 + 名称/路径 + 上下箭头」 */
.lc-browsers { display: flex; flex-direction: column; gap: 8px; }
.lc-browser { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border: 1px solid var(--lc-border2); border-radius: 8px; background: var(--lc-raised); }
.lc-browser-rank { flex: none; width: 20px; height: 20px; border-radius: 999px; background: var(--lc-surface); border: 1px solid var(--lc-control); font-size: 11px; line-height: 18px; text-align: center; color: var(--lc-muted2); }
.lc-browser-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.lc-browser-name { font-size: 13px; font-weight: 500; display: flex; align-items: center; gap: 6px; }
.lc-browser-tag {
  flex: none; font-size: 10px; font-weight: 400; line-height: 1.6; padding: 0 5px;
  border-radius: 4px; border: 1px solid var(--lc-control); color: var(--lc-muted2);
}
.lc-browser-path { font-size: 11px; color: var(--lc-muted2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.lc-browser-actions { flex: none; display: flex; gap: 4px; }
.lc-add-browser { align-self: flex-start; margin-top: 2px; }
.lc-icon-btn { width: 28px; height: 28px; padding: 0; font-size: 14px; line-height: 1; border-radius: 6px; border: 1px solid var(--lc-control); background: var(--lc-surface); color: var(--lc-text); cursor: pointer; }
.lc-icon-btn:hover:not(:disabled) { background: var(--lc-raised); }
.lc-icon-btn:disabled { opacity: .3; cursor: default; }
/* 窄容器退化成上下排列 */
@container (max-width: 720px) {
  .lc-set-section { grid-template-columns: 1fr; gap: 12px; }
}
/* ---- 主界面 ---- */
/* 小标题（工具条左侧的标题、分组标题、区块标题）统一用一套字重与间距，
   不再让每个视图各写一个 margin。 */
.lc-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 16px; flex-wrap: wrap; }
.lc-toolbar-right { display: flex; align-items: center; gap: 10px; }
.lc-title { font-size: 17px; font-weight: 650; letter-spacing: -.011em; color: var(--lc-text); }
.lc-h2 { font-size: 18px; font-weight: 650; letter-spacing: -.012em; margin: 0 0 10px; color: var(--lc-text); }
/* 分组标题用大写间距的小号字；但「代码」「AI 题解」这种区块标题要重一些，
   见下面 .lc-section-head .lc-h3 的覆盖。 */
.lc-h3 { font-size: 12px; font-weight: 600; letter-spacing: .04em; margin: 0 0 10px; color: var(--lc-muted2); }
/* muted 用颜色 token，不用 opacity：opacity 会把深色主题里的文字也一起压暗，
   而 muted 本来就该跟着主题换色。 */
.lc-muted, .muted { color: var(--lc-muted2); }
.lc-user { font-size: 12px; color: var(--lc-muted2); }
.lc-note { margin: 8px 0; font-size: 12px; color: var(--lc-muted2); }
/* 错误横幅：左侧一条实色竖线比整块淡底色更容易在扫读时被注意到，
   也不用依赖宿主 --color-text-error-primary（宿主改名就丢色）。
   底色用固定 rgba 而不是 color-mix()：宿主是 Electron，Chromium 版本
   不由我们决定，color-mix 要 111+，不认的浏览器会整条声明丢掉、背景变透明。 */
.lc-error, .lc-error-banner {
  margin: 10px 0 14px; padding: 9px 12px 9px 13px; border-radius: 8px;
  border-left: 3px solid var(--lc-bad);
  background: rgba(217,63,63,.08);
  color: var(--lc-bad); font-size: 12px; line-height: 1.55;
}
.lc-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 12px 0; }
/* 主界面的按钮：三档（主 / 次 / 文字）。主按钮只用在「运行」这种推进流程的
   动作上，其余一律次按钮——之前主次都用橙，页面上同时亮着两个重点。
   过渡加在 background / border-color / transform 上，按下时轻微下沉。 */
.lc-btn {
  font: inherit; font-size: 12.5px; line-height: 1.2; padding: 7px 13px;
  border: 1px solid var(--lc-control); border-radius: 7px;
  background: var(--lc-surface); color: var(--lc-text); cursor: pointer;
  transition: background-color .16s ease, border-color .16s ease, transform .08s ease, box-shadow .16s ease;
}
.lc-btn:hover:not(:disabled) { background: var(--lc-raised); border-color: var(--lc-muted2); }
.lc-btn:active:not(:disabled) { transform: translateY(1px); }
.lc-btn:focus-visible { outline: 2px solid var(--lc-accent); outline-offset: 1px; }
.lc-btn:disabled { opacity: .45; cursor: default; }
.lc-btn-primary { background: var(--lc-brand); border-color: var(--lc-brand); color: #2a1a00; font-weight: 600; }
.lc-btn-primary:hover:not(:disabled) { background: #f0940a; border-color: #f0940a; }
.lc-btn-muted { opacity: .5; pointer-events: none; }
/* 返回 / 面包屑这类导航动作不做成带框按钮——它不推进流程，做成按钮会和
   「运行测试用例」抢注意力。悬停时给一条下划线提示可点。 */
.lc-link {
  font: inherit; font-size: 12.5px; background: none; border: 0; padding: 2px 0;
  color: var(--lc-muted2); cursor: pointer; text-decoration: none;
  transition: color .16s ease;
}
.lc-link:hover { color: var(--lc-text); }
.lc-link:focus-visible { outline: 2px solid var(--lc-accent); outline-offset: 2px; border-radius: 3px; }
.lc-input {
  font: inherit; font-size: 13px; width: 100%; max-width: 320px; box-sizing: border-box;
  height: 32px; padding: 0 11px; border: 1px solid var(--lc-control); border-radius: 7px;
  background: var(--lc-surface); color: var(--lc-text);
  transition: border-color .16s ease, box-shadow .16s ease;
}
.lc-input::placeholder { color: var(--lc-muted2); }
.lc-input:hover { border-color: var(--lc-muted2); }
.lc-input:focus { outline: 2px solid var(--lc-accent); outline-offset: 1px; border-color: var(--lc-accent); }
/* 分段控件：底槽用 raised，选中项用 surface + 阴影浮起来，
   而不是靠一层更深的灰——深灰在深色主题里会糊成一片。 */
.lc-seg { display: inline-flex; gap: 2px; padding: 3px; border-radius: 9px; background: var(--lc-raised); margin-bottom: 16px; }
.lc-seg-item {
  font: inherit; font-size: 12.5px; padding: 5px 12px; border: 0; border-radius: 7px;
  background: transparent; color: var(--lc-muted2); cursor: pointer;
  transition: background-color .16s ease, color .16s ease, box-shadow .16s ease;
}
.lc-seg-item:hover { color: var(--lc-text); }
.lc-seg-item.is-on { background: var(--lc-surface); color: var(--lc-text); font-weight: 600; box-shadow: var(--lc-shadow); }
.lc-seg-item:focus-visible { outline: 2px solid var(--lc-accent); outline-offset: 1px; }
/* ---- 计划卡片 ---- */
.lc-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 14px; }
/* 卡片：之前是透明底 + 一圈淡边，跟页面底几乎同一层，看不出是「可点的块」。
   现在给实底 + 极轻的投影：只在需要表达「浮在页面上」时才用投影。 */
.lc-card {
  display: flex; flex-direction: column; gap: 0;
  text-align: left; font: inherit; padding: 15px 16px 14px;
  border: 1px solid var(--lc-border2); border-radius: 12px;
  background: var(--lc-surface); color: var(--lc-text); cursor: pointer;
  box-shadow: var(--lc-shadow);
  transition: border-color .16s ease, box-shadow .16s ease, transform .16s ease;
}
.lc-card:hover { border-color: var(--lc-brand); box-shadow: var(--lc-shadow-hover); transform: translateY(-1px); }
.lc-card:active { transform: translateY(0); box-shadow: var(--lc-shadow); }
.lc-card:focus-visible { outline: 2px solid var(--lc-accent); outline-offset: 2px; }
.lc-card-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; margin-bottom: 3px; }
.lc-card-head .lc-card-title { margin-bottom: 0; }
.lc-badge-premium { flex: none; border-color: rgba(255,161,22,.45); color: var(--lc-accent); }
.lc-card-title { font-size: 14px; font-weight: 600; letter-spacing: -.006em; margin-bottom: 3px; }
/* 进度数字用等宽数字，三张卡片并排时百分位不会左右跳 */
.lc-card-meta { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; font-size: 12px; color: var(--lc-muted2); margin-bottom: 9px; font-variant-numeric: tabular-nums; }
.lc-card-pct { font-weight: 600; color: var(--lc-text); }
/* 「下一题」区块贴底：三张卡片高度由 grid 拉齐，内容长短不一时
   底部的这一行要落在同一条线上，否则第三张卡片下方会空出一块。 */
.lc-card-next {
  margin-top: auto; padding-top: 11px; border-top: 1px solid var(--lc-border2);
  font-size: 12px; color: var(--lc-muted2); line-height: 1.45;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.lc-card-next::before { content: "下一题"; display: block; font-size: 11px; letter-spacing: .03em; opacity: .75; margin-bottom: 2px; }
.lc-card-next.muted { color: var(--lc-muted2); opacity: .55; }
.lc-card-next.muted::before { content: none; }
.lc-bar { height: 5px; border-radius: 999px; background: var(--lc-raised); overflow: hidden; }
.lc-bar-fill { height: 100%; background: var(--lc-brand); border-radius: 999px; transition: width .3s ease; }
/* ---- 计划详情 ---- */
.lc-filters { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; align-items: center; }
.lc-filters .lc-input { flex: 1 1 200px; max-width: none; }
.lc-filters .lc-dd { flex: none; }
.lc-filters .lc-dd-trigger { height: 32px; font-size: 12.5px; padding: 0 11px; border-radius: 7px; }
/* 筛选结果的计数贴在右侧，不占一行：一行「共 5 题，当前显示 5 题」的说明
   在窄屏会折成两行，而且和上面的筛选器是同一句话的两半。 */
.lc-filter-count { margin-left: auto; font-size: 12px; color: var(--lc-muted2); font-variant-numeric: tabular-nums; }
/* 面包屑：返回动作 + 当前标题在同一行，当前项加粗，用 / 分隔。 */
.lc-crumb { display: flex; align-items: center; gap: 8px; min-width: 0; }
.lc-crumb-sep { color: var(--lc-muted2); opacity: .6; font-size: 12px; }
.lc-crumb-now { font-size: 15px; font-weight: 650; letter-spacing: -.011em; color: var(--lc-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 题目元信息标签（难度 + 话题）。放工具条右侧，与标题同一行。 */
.lc-qhead-tags { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.lc-tag {
  flex: none; font-size: 11px; line-height: 1.5; padding: 1px 7px; border-radius: 4px;
  border: 1px solid var(--lc-border2); background: var(--lc-raised); color: var(--lc-muted2);
}
.lc-tag-easy { border-color: rgba(47,158,68,.4); color: var(--lc-ok); background: rgba(47,158,68,.08); }
.lc-tag-medium { border-color: rgba(179,116,0,.4); color: #a36a00; background: rgba(255,161,22,.1); }
.lc-tag-hard { border-color: rgba(217,63,63,.4); color: var(--lc-bad); background: rgba(217,63,63,.08); }
.dark .lc-tag-medium, .dark.lc-page .lc-tag-medium { border-color: rgba(224,160,48,.4); color: #e0a030; }
/* 分组做成「一个容器里一串行」，而不是每行一条下划线：下划线一路画到
   最后一个元素下面，收尾处会多出一条悬空的线。 */
.lc-group { margin: 0 0 18px; }
.lc-qlist {
  display: flex; flex-direction: column;
  border: 1px solid var(--lc-border2); border-radius: 10px; overflow: hidden;
  background: var(--lc-surface);
}
.lc-qrow {
  display: flex; align-items: center; gap: 10px; text-align: left; font: inherit;
  padding: 9px 12px; border: 0; border-bottom: 1px solid var(--lc-border2);
  background: transparent; color: var(--lc-text); cursor: pointer;
  transition: background-color .13s ease;
}
.lc-qrow:last-child { border-bottom: 0; }
.lc-qrow:hover { background: var(--lc-raised); }
.lc-qrow:focus-visible { outline: 2px solid var(--lc-accent); outline-offset: -2px; }
.lc-qtitle { flex: 1; min-width: 0; font-size: 13px; }
/* 状态徽标：方形小标签，圆角只留 4px。之前做成胶囊，和分段控件的圆角
   在同一屏里打架。已做的用绿色描边而不是绿底，扫读时不会比标题更抢眼。 */
.lc-badge {
  flex: none; font-size: 10.5px; line-height: 1.5; padding: 1px 6px;
  border-radius: 4px; border: 1px solid var(--lc-control); color: var(--lc-muted2);
  background: transparent;
}
.lc-badge-done { border-color: rgba(47,158,68,.45); color: var(--lc-ok); background: rgba(47,158,68,.08); }
.lc-badge-todo { border-color: var(--lc-control); color: var(--lc-muted2); }
/* 难度：用一个等宽字宽的色点 + 单字，比三色文字更克制，也不会和后面的标题抢色 */
.lc-diff {
  flex: none; width: 1.4em; text-align: center; font-size: 11px; font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.lc-diff-easy { color: var(--lc-ok); }
.lc-diff-medium { color: #b37400; }
.dark .lc-diff-medium, .dark.lc-page .lc-diff-medium { color: #e0a030; }
.lc-diff-hard { color: var(--lc-bad); }
/* ---- 题面与代码 ---- */
.lc-section { margin-top: 22px; padding-top: 18px; border-top: 1px solid var(--lc-border2); }
/* 紧接题面的第一个区块（代码区）不要分隔线：正文和代码之间已经有留白，
   再加一条线会把「题面」切成孤立的一块。 */
.lc-section-first { margin-top: 18px; padding-top: 0; border-top: 0; }
.lc-section-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 10px; }
.lc-section-head .lc-h3 { margin: 0; font-size: 13px; font-weight: 600; letter-spacing: 0; color: var(--lc-text); }
.lc-section-head .lc-dd-trigger { height: 30px; font-size: 12px; padding: 0 10px; border-radius: 7px; }
.lc-code {
  margin: 0; padding: 13px 14px; border-radius: 10px;
  border: 1px solid var(--lc-border2); background: var(--lc-raised);
  overflow: auto; white-space: pre-wrap; word-break: break-word;
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  font-size: 12px; line-height: 1.6;
}
/* 代码编辑器：等宽 + 行高 1.65（12.5px 下约 20.6px 行高）。
   焦点态用品牌色描边而不是硬编码 #ffa116，深色主题下同一句就能用。 */
/* ---- 代码高亮 ---- */
/* 语法着色只用一个色系，别搞彩虹：关键字用品牌橙、字符串用绿、注释用灰。
   深色主题里同样的三个 token 会一起变亮，不需要第二套规则。
   不要用 color-mix()——宿主 Chromium 版本不确定，不支持时整条声明被丢。 */
.lc-hl-keyword { color: var(--lc-hl-kw); }
.lc-hl-literal { color: var(--lc-hl-lit); }
.lc-hl-builtin { color: var(--lc-hl-fn); }
.lc-hl-string { color: var(--lc-hl-str); }
.lc-hl-comment { color: var(--lc-hl-cmt); font-style: italic; }
.lc-hl-number { color: var(--lc-hl-num); }
/* 高亮 token。与三条 token 定义块一起声明，深色主题只换值。 */
.lc-root, .lc-page, .lc-settings {
  --lc-hl-kw: #b45309;
  --lc-hl-lit: #0b7285;
  --lc-hl-fn: #6741d9;
  --lc-hl-str: #2f9e44;
  --lc-hl-cmt: #868e96;
  --lc-hl-num: #c2410c;
  --lc-hl-shadow: inset 0 0 0 1px var(--lc-control);
}
.dark .lc-root, .dark.lc-root, .dark .lc-page, .dark.lc-page, .dark .lc-settings, .dark.lc-settings {
  --lc-hl-kw: #ffb86c;
  --lc-hl-lit: #56cfe1;
  --lc-hl-fn: #b197fc;
  --lc-hl-str: #69db7c;
  --lc-hl-cmt: #7d8590;
  --lc-hl-num: #ffa94d;
}
@media (prefers-color-scheme: dark) {
  .lc-root, .lc-page, .lc-settings {
    --lc-hl-kw: #ffb86c;
    --lc-hl-lit: #56cfe1;
    --lc-hl-fn: #b197fc;
    --lc-hl-str: #69db7c;
    --lc-hl-cmt: #7d8590;
    --lc-hl-num: #ffa94d;
  }
}
/* Markdown 代码块里的高亮：行内背景沿用 markdownCss 的 pre 规则，
   这里只补等宽字号，别的别动——那是共用层的排版。 */
.lc-hl-block { position: relative; }
.lc-hl-block code {
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  font-size: 12.5px;
}
/* ---- 叠层代码编辑器 ----
   上层 textarea 负责输入 / 光标 / 滚动，下层 pre 只负责颜色。
   凡是影响「文字落在哪」的属性，两层必须逐字一致——字号、行高、padding、
   letter-spacing、tab-size、white-space、word-break、边框宽度、box-sizing。
   所以共用同一个 .lc-code-skin，不各写一遍：任何一侧改了都会立刻错行。

   字号与行高提成变量放在 .lc-code-wrap 上：行号列是文本层的**兄弟**，
   不是后代，写在 .lc-code-skin 上它继承不到。 */
.lc-code-wrap {
  position: relative; display: flex; flex-direction: row;
  --lc-code-fs: 12.5px;
  --lc-code-lh: 1.65;
  border: 1px solid var(--lc-control); border-radius: 10px;
  background: var(--lc-raised); overflow: hidden;
  transition: border-color .16s ease, box-shadow .16s ease;
}
.lc-code-wrap:hover { border-color: var(--lc-muted2); }
.lc-code-wrap:focus-within { border-color: var(--lc-accent); box-shadow: 0 0 0 1px var(--lc-accent); }
/* 行号列：宽度固定、自己不滚，内部随 textarea 纵向平移（见 syncScroll）。
   行号必须和代码同字号同行高，差一点就从第一行开始越错越多。
   padding-top 要和 .lc-code-skin 的上 padding 对齐，否则行号整体偏上。 */
.lc-gutter {
  flex: none; width: 46px; overflow: hidden; position: relative;
  border-right: 1px solid var(--lc-border2);
  background: var(--lc-raised);
  user-select: none;
}
.lc-gutter-inner {
  padding: 12px 0;
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  font-size: var(--lc-code-fs, 12.5px);
  line-height: var(--lc-code-lh, 1.65);
  will-change: transform;
}
.lc-line-no {
  /* 高度钉死成行高。让浏览器按内容撑高会取整成 21px，而父级行高是
     20.625px，每行差 0.375px——一百行就偏出 37px，行号和代码彻底错位。
     calc 里不能写行高数字（1.65 是倍数不是长度），所以直接算出来。 */
  height: calc(var(--lc-code-fs, 12.5px) * var(--lc-code-lh, 1.65));
  padding: 0 10px 0 0; text-align: right;
  color: var(--lc-muted2); opacity: .62;
  font-variant-numeric: tabular-nums;
}
/* 当前行号加深，给「我在第几行」一个落点——官方网站也有。 */
.lc-line-no.is-active { color: var(--lc-text); opacity: 1; font-weight: 600; }
.lc-code-body { position: relative; flex: 1 1 auto; min-width: 0; height: 100%; }
.lc-code-skin {
  margin: 0; border: 0; padding: 12px 13px; box-sizing: border-box;
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  font-size: var(--lc-code-fs); line-height: var(--lc-code-lh);
  letter-spacing: 0; tab-size: 4;
  white-space: pre; word-break: normal; overflow-wrap: normal;
}
/* 下层：被裁切的着色层。宽度必须和 textarea 的滚动内容一致，否则
   横向滚动时下层不动、颜色和文字分离。 */
.lc-code-view {
  position: absolute; inset: 0; overflow: hidden; pointer-events: none;
  color: var(--lc-text); background: transparent;
}
.lc-code-view code { font: inherit; display: block; }
/* 上层：文字透明，只留光标与选区。-webkit-text-fill-color 在部分
   Electron 版本里比 color: transparent 更稳，两个都写。
   高度不用写死：容器 .lc-code-wrap 已经被代码栏的 flex 拉满，
   这里跟着 100% 走。min-height 也交给容器，textarea 上再设一次
   会让它在矮面板里溢出容器。 */
.lc-code-input {
  display: block; position: relative; z-index: 1;
  width: 100%; height: 100%; resize: none;
  overflow: auto; background: transparent;
  color: transparent; -webkit-text-fill-color: transparent; caret-color: var(--lc-text);
  outline: none;
}
.lc-code-input::selection { background: rgba(255,161,22,.28); }
.lc-code-input::placeholder { color: var(--lc-muted2); -webkit-text-fill-color: var(--lc-muted2); }
/* ---- 补全弹层 ----
   绝对定位在 .lc-code-body 里，坐标由 caretPointInPre 量出（见 JS）。
   z-index 必须高过 .lc-code-input（那是 1）：textarea 在上面接着输入，
   但弹层不能被它盖住。
   宽度写死 248px，是为了和 JS 里 COMP_W 的避让计算对上——改一处要改两处。
   行高 26px 同理对应 COMP_ITEM_H；用 padding 撑高会随字体放大，估算就失效了。 */
.lc-comp {
  position: absolute; z-index: 6;
  width: 248px; max-height: 264px; overflow-y: auto;
  padding: 4px 0; box-sizing: border-box;
  border: 1px solid var(--lc-control); border-radius: 8px;
  background: var(--lc-surface); box-shadow: var(--lc-shadow-hover);
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  font-size: 12px;
}
.lc-comp-item {
  display: flex; align-items: center; gap: 8px;
  height: 26px; padding: 0 10px; box-sizing: border-box;
  cursor: pointer; white-space: nowrap; overflow: hidden;
}
.lc-comp-item.is-active { background: var(--lc-raised); }
.lc-comp-kind {
  flex: none; width: 34px; text-align: center;
  font-size: 10px; font-family: inherit; line-height: 16px;
  border-radius: 4px; color: var(--lc-muted2);
  background: var(--lc-raised);
}
.lc-comp-item.is-active .lc-comp-kind { color: var(--lc-text); }
.lc-comp-label { flex: none; color: var(--lc-text); }
/* ---- 左右分区（题目页）----
   整页不滚，两栏各自滚：读长题面时右边编辑器不能跟着滑走。
   滚动容器下移到了 .lc-pane-scroll，所以 .lc-root 那层的
   「撑满 + 裁切」约束一条都不能少。 */
.lc-root-split { height: 100%; }
.lc-page-split {
  display: flex; flex-direction: column;
  height: 100%; min-height: 0; max-width: 1440px;
  padding: 0;
}
.lc-page-split .lc-toolbar-flat {
  flex: none; margin: 0; padding: 14px 22px 12px;
  border-bottom: 1px solid var(--lc-border2);
}
.lc-split-body {
  flex: 1 1 auto; min-height: 0;
  display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  transition: grid-template-columns .18s ease;
}
.lc-pane {
  display: flex; flex-direction: column; min-height: 0; min-width: 0;
  background: transparent;
}
.lc-pane-desc { border-right: 1px solid var(--lc-border2); }
/* 栏头高度**写死**，不靠内边距撑：左栏只有一个 12px 标题（约 36px），
   右栏还多一个 36px 的语言下拉（约 58px），两栏标题会差出 22px，
   并排时一眼就看出来歪。定高 48px 后两栏完全对齐，下拉在栏头里
   压到 28px（见 .lc-pane-head .lc-dd-trigger）。 */
.lc-pane-head {
  flex: none; display: flex; align-items: center; justify-content: space-between; gap: 10px;
  height: 48px; box-sizing: border-box; padding: 0 22px;
  border-bottom: 1px solid var(--lc-border2);
  background: var(--lc-surface);
}
.lc-pane-head .lc-dd-trigger { height: 28px; font-size: 12px; padding: 0 9px; border-radius: 6px; }
.lc-pane-title { margin: 0; font-size: 12px; font-weight: 600; letter-spacing: .04em; color: var(--lc-muted2); }
.lc-pane-scroll {
  flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden;
  overscroll-behavior: contain;
  padding: 16px 22px 22px;
}

/* ---- 两栏折叠 ----
   任一栏可单独收起；两栏不能同时收起——折另一栏时自动展开当前栏。
   收起的那栏宽度压到一条 44px 的竖条，正文整块不渲染，另一栏吃满。
   grid-template-columns 过渡在旧 Chromium 上可能不生效——那也只是没有
   动画，布局仍然正确，不会出现「宽度改了但内容还在」。 */
.lc-split-body.is-desc-collapsed { grid-template-columns: 44px minmax(0, 1fr); }
.lc-split-body.is-code-collapsed { grid-template-columns: minmax(0, 1fr) 44px; }
.lc-pane.is-collapsed { overflow: hidden; }
.lc-pane.is-collapsed .lc-pane-scroll { display: none; }
.lc-pane.is-collapsed .lc-pane-head {
  flex: 1 1 auto;
  flex-direction: column; align-items: center; justify-content: flex-start;
  height: 100%; padding: 14px 0;
  border-bottom: 0; background: transparent;
}
/* 折叠后语言下拉没地方放，直接藏起来——展开时它自然回来。 */
.lc-pane.is-collapsed .lc-pane-head > .lc-dd { display: none; }

/* 栏头标题做成按钮：整块可点，比单独一个小箭头好按。 */
.lc-pane-toggle {
  display: inline-flex; align-items: center; gap: 7px;
  margin: 0; padding: 0; border: 0; background: transparent;
  font: inherit; color: var(--lc-muted2); cursor: pointer; text-align: left;
  transition: color .13s ease;
}
.lc-pane-toggle:hover { color: var(--lc-text); }
.lc-pane-toggle:focus-visible { outline: 2px solid var(--lc-accent); outline-offset: 2px; border-radius: 4px; }
/* 三角一律指向「收起的方向」：左栏朝左、右栏朝右；折叠后翻转 180 度，
   变成指向「展开」。两栏对称，不需要记哪个是哪个。 */
.lc-pane-caret {
  flex: none; width: 0; height: 0;
  border-top: 4px solid transparent; border-bottom: 4px solid transparent;
  border-left: 5px solid currentColor;
  transition: transform .15s ease;
}
.lc-pane-desc .lc-pane-caret { border-left: 0; border-right: 5px solid currentColor; }
.lc-pane-toggle[aria-expanded="false"] .lc-pane-caret { transform: rotate(180deg); }
/* 折叠后竖排：窄条里只有竖着的「题目描述 / 代码」，转 90 度读起来比
   横向截断成「题目…」清楚。 */
.lc-pane.is-collapsed .lc-pane-toggle { writing-mode: vertical-rl; letter-spacing: .12em; }

/* 官网原题链接：排在标签末尾。它是动作不是元信息，所以用强调色描边，
   免得被当成第三个话题标签。 */
.lc-official {
  flex: none; display: inline-flex; align-items: center; gap: 3px;
  margin-left: 2px; padding: 1px 8px; border-radius: 4px;
  border: 1px solid var(--lc-border2); background: transparent;
  font-size: 11px; line-height: 1.5; color: var(--lc-accent);
  text-decoration: none; white-space: nowrap;
  transition: background-color .13s ease, border-color .13s ease;
}
.lc-official:hover { background: var(--lc-raised); border-color: var(--lc-accent); }
.lc-official:focus-visible { outline: 2px solid var(--lc-accent); outline-offset: 2px; }
.lc-official-arrow { font-size: 10px; opacity: .75; }
/* 题面栏的行宽：限宽写在 .lc-desc-inner 这个共同父容器上，题面、错误横幅、
   AI 解题区一起受同一条约束——各写一份必然对不齐。
   之前的坑：.lc-md-desc 上的 margin: 0 auto 被后面同特异性的
   .lc-md { margin: 8px 0 12px } 整条覆盖，题面左贴边、AI 解题区居中，
   错开 19px。父容器没有 .lc-md 类，不会被那条规则波及。
   力扣官网正文行宽偏窄，55~65 字符最舒服（约 46em）。 */
.lc-desc-inner { width: 100%; max-width: 46em; margin: 0 auto; }
/* 只剩题面一栏时放宽行宽：46em 在满屏宽度下窄得像一条竖带。 */
.lc-split-body.is-code-collapsed .lc-desc-inner { max-width: 58em; }
.lc-md-desc > *:first-child { margin-top: 0; }
/* ---- 代码栏随面板高度自适应 ----
   编辑器原来写死 400px。折叠后代码栏独占整屏，仍然只有 400px 高、
   下面一大片空白。改成由栏目高度决定：代码栏的滚动容器排成纵向 flex，
   编辑器吃掉「按钮行 / 判题结果」之外的全部高度。
   只对代码栏启用，题面栏保持普通流式布局（文字高度天然不定）。 */
.lc-pane-code .lc-pane-scroll { display: flex; flex-direction: column; }
/* 只有编辑器需要长大；按钮行明确 flex: none，否则面板一矮它会被压扁。
   其余子元素（错误横幅、判题结果）用 flex 默认值 0 1 auto 即可——空间
   不够时它们先让位，编辑器有 min-height 兜底。 */
.lc-pane-code .lc-code-wrap { flex: 1 1 auto; min-height: 180px; }
.lc-pane-code .lc-code-input { height: 100%; }
.lc-pane-code .lc-pane-scroll > .lc-row { flex: none; }
/* 窄面板：两栏折成上下堆叠。宿主中心面板宽度不定，800px 以下
   左右并排会每栏只有 380px，题面和代码都挤得读不动。 */
@media (max-width: 820px) {
  .lc-split-body { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr) minmax(0, 1fr); }
  .lc-pane-desc { border-right: 0; border-bottom: 1px solid var(--lc-border2); }
  /* 窄屏是上下堆叠，折叠的那栏收成一条 40px 横条，不是竖条。 */
  .lc-split-body.is-desc-collapsed { grid-template-columns: minmax(0, 1fr); grid-template-rows: 40px minmax(0, 1fr); }
  .lc-split-body.is-code-collapsed { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr) 40px; }
  .lc-pane.is-collapsed .lc-pane-head {
    flex-direction: row; align-items: center; justify-content: flex-start;
    height: auto; padding: 0 22px;
    border-bottom: 1px solid var(--lc-border2);
  }
  .lc-pane.is-collapsed .lc-pane-toggle { writing-mode: horizontal-tb; letter-spacing: .12em; }
  /* 横条里的三角统一朝下：左右朝向在堆叠布局里没有意义。 */
  .lc-pane.is-collapsed .lc-pane-caret {
    border-left: 4px solid transparent; border-right: 4px solid transparent;
    border-top: 5px solid currentColor; border-bottom: 0;
    transform: none;
  }
}
/* AI 解题区：在左栏底部，与题面用一条细线隔开。 */
.lc-solve { margin-top: 18px; padding-top: 16px; border-top: 1px solid var(--lc-border2); }
.lc-solve-out { margin-top: 14px; }
.lc-solve-out-title { margin: 0 0 8px; font-size: 12px; font-weight: 600; letter-spacing: .03em; color: var(--lc-muted2); }
/* 代码区按钮行：紧贴编辑器，不要 .lc-row 的 12px 上下外边距。 */
.lc-row-tight { margin: 10px 0 0; }
/* AI 解题区：左标题右按钮，两行说明压在标题下。
   之前只有一个孤零零的按钮，读不出这一区是干什么的。 */
.lc-solve-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.lc-solve-title { flex: 1 1 320px; min-width: 0; }
.lc-solve-title .lc-h3 { margin-bottom: 4px; font-size: 13px; font-weight: 600; letter-spacing: 0; color: var(--lc-text); }
.lc-solve-desc { margin: 0; font-size: 12px; line-height: 1.6; color: var(--lc-muted2); max-width: 52em; }
.lc-solve-actions { flex: none; display: flex; gap: 8px; align-items: center; }
/* 判题结果：按状态换左侧竖线颜色，和错误横幅用同一套表达方式 */
.lc-judge {
  margin-top: 14px; padding: 13px 15px; border-radius: 10px;
  border: 1px solid var(--lc-border2); border-left-width: 3px;
  background: var(--lc-surface);
}
.lc-judge.is-ok { border-left-color: var(--lc-ok); }
.lc-judge.is-bad { border-left-color: var(--lc-bad); }
.lc-judge-head { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
.lc-judge-state { font-size: 15px; font-weight: 650; letter-spacing: -.01em; }
.lc-judge-state.is-ok { color: var(--lc-ok); }
.lc-judge-state.is-bad { color: var(--lc-bad); }
.lc-judge-count { font-size: 12px; color: var(--lc-muted2); font-variant-numeric: tabular-nums; }
.lc-judge-meta { margin: 7px 0 0; font-size: 12px; color: var(--lc-muted2); font-variant-numeric: tabular-nums; }
.lc-judge-sub { margin: 14px 0 7px; font-size: 11px; font-weight: 600; letter-spacing: .03em; color: var(--lc-muted2); }
.lc-md { margin: 8px 0 12px; }
/* 题目正文的 Markdown 排版来自共用层。此前只写了 h1~h3，h4~h6、表格、
 * 引用块、分隔线都没有规则——同一份 renderMarkdown 在三个插件里长得不一样。 */
${markdownCss("lc", {
  border: "var(--lc-border2)",
  raised: "rgba(127,127,127,.08)",
  muted: "var(--lc-muted2)",
  accent: "var(--lc-accent)",
  fontSize: "13px",
})}
.lc-gate { max-width: 440px; margin: 28px auto 0; padding: 26px 26px 22px; border: 1px solid var(--lc-border2); border-radius: 14px; background: var(--lc-surface); box-shadow: var(--lc-shadow); }
/* 下拉：触发器和菜单都用设置区自己的 token。
   之前菜单用 var(--color-background-primary-default, #232326)，兜底值是深色，
   浅色主题下菜单是一块黑底，字也几乎看不见。 */
.lc-dd { position: relative; display: inline-flex; }
.lc-settings .lc-dd, .lc-settings .lc-dd-trigger { width: 100%; }
.lc-dd-trigger {
  height: 36px; box-sizing: border-box; padding: 0 12px;
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  font: inherit; font-size: 13px; text-align: left; cursor: pointer;
  border: 1px solid var(--lc-control); border-radius: 6px;
  background: var(--lc-surface); color: var(--lc-text);
}
.lc-dd-trigger:hover:not(:disabled) { border-color: var(--lc-muted2); }
.lc-dd-trigger:focus-visible { outline: 2px solid var(--lc-accent); outline-offset: -1px; }
.lc-dd-trigger:disabled { opacity: .55; cursor: not-allowed; }
.lc-dd.is-open .lc-dd-trigger { border-color: var(--lc-accent); }
/* 值不截断就会把触发器撑开：选项里有「未做（1234）」这种长文案 */
.lc-dd-value { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.lc-dd-value.is-empty { color: var(--lc-muted2); }
/* 箭头用 CSS 画，不用文本 "▾"：文本字号随字体走，跟 12px 的正文对不齐 */
.lc-dd-caret {
  flex: none; width: 6px; height: 6px; margin-top: -3px;
  border-right: 1.5px solid currentColor;
  border-bottom: 1.5px solid currentColor;
  transform: rotate(45deg); opacity: .55;
}
.lc-dd.is-open .lc-dd-caret { transform: rotate(-135deg); margin-top: 3px; }
.lc-dd-scrim { position: fixed; inset: 0; z-index: 40; }
/* 菜单宽度不能跟触发器绑死。
   原来写 left: 0 + right: 0，绝对定位的宽度就等于 .lc-dd（触发器）的宽度，
   而 .lc-dd-label 又是 nowrap + ellipsis——比触发器长的选项（「已做过（12）」
   对「全部状态」）必然被截断。用户报「下拉很多都看不见每一项的全部文字」就是这个。

   为什么用 inline-flex + column 而不是给子项 width: 100%：
   width: max-content 的容器里子项再写百分比宽度，是标准的循环依赖，
   浏览器只能退化成按包含块（触发器）宽度算——**看起来跟没改一样**。
   inline-flex 的 max-content 由子项内容宽度决定，子项 width: auto 即可。 */
.lc-dd-menu {
  position: absolute; z-index: 50; top: calc(100% + 6px); left: 0;
  display: inline-flex; flex-direction: column;
  min-width: 100%; max-width: min(360px, calc(100vw - 48px));
  max-height: 260px; overflow-y: auto; padding: 4px;
  border-radius: 8px; border: 1px solid var(--lc-border2);
  background: var(--lc-surface); color: var(--lc-text);
  box-shadow: var(--lc-shadow-hover);
}
/* 靠容器右端的下拉（题目页语言选择、筛选栏）要向左展开，
   否则 width: max-content 会越过 .lc-page 右边界，被 .lc-scroll 的
   overflow-x: hidden 直接裁掉。 */
.lc-section-head .lc-dd-menu, .lc-filters .lc-dd-menu { left: auto; right: 0; }
.lc-dd.is-up .lc-dd-menu { top: auto; bottom: calc(100% + 6px); }
/* 子项不能写 width: 100%：菜单宽度本身由 max-content（= 子项宽度）决定，
   子项再取百分比就是循环依赖。用 align-self: stretch 让它在容器定宽后铺满。 */
.lc-dd-item {
  display: flex; align-items: center; gap: 8px; align-self: stretch; box-sizing: border-box;
  text-align: left; font: inherit; font-size: 13px;
  padding: 7px 10px; border: 0; border-radius: 5px; background: transparent;
  color: inherit; cursor: pointer; outline: none;
}
.lc-dd-item.is-active { background: var(--lc-raised); }
.lc-dd-item.is-disabled { opacity: .45; cursor: default; }
.lc-dd-item.is-disabled.is-active { background: transparent; }
/* 正常情况不截断（菜单会撑开）。只在 max-width 封顶时才有 ellipsis 兜底。 */
.lc-dd-label { flex: 0 1 auto; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.lc-dd-check { flex: none; font-size: 12px; color: var(--lc-accent); opacity: 0; }
.lc-dd-item[aria-selected="true"] .lc-dd-check { opacity: 1; }
.lc-dd-group { padding: 6px 10px 2px; font-size: 11px; color: var(--lc-muted2); user-select: none; }
.lc-dd-empty { padding: 8px 10px; font-size: 12px; color: var(--lc-muted2); }
/* Toast：必须不透明实底，半透明叠在列表文字上根本看不清。 */
/* 操作反馈：盒子与两态来自共用层。原来两态的描边色是写死的 rgba，
 * 且没有深色主题下的底色覆盖。 */
${toastCss("lc", {
  border: "var(--lc-border2)",
  surface: "var(--lc-surface)",
  darkSurface: "#17191c",
  text: "var(--lc-text)",
  ok: "#2f9e44",
  bad: "#d9534f",
  fontSize: "12px",
  zIndex: "60",
  names: { ok: "lc-toast-ok", err: "lc-toast-err" },
})}
`;

export default function activate(ctx) {
  appCtx = ctx;
  const mySeq = ++activateSeq;

  const cssDisposer = ctx.theme.injectCss(CSS);

  // 所有注册都存下返回的 disposer：重复 activate / 卸载时逐个撤销。
  // 四个插件（worklog / workspace-config / slash-palette / cli-install-audit）
  // 一直是这么写的；这俩入口漏了之后，二次激活会在设置侧栏出现重复入口。
  const uiDisposers = [];

  uiDisposers.push(ctx.ui.registerCommand({
    key: "open",
    title: () => "力扣：打开学习计划",
    keywords: () => ["leetcode", "力扣", "学习计划", "刷题"],
    run: () => ctx.ui.openCenterTab("main"),
  }));

  uiDisposers.push(ctx.ui.registerCommand({
    key: "login",
    title: () => "力扣：登录账号",
    keywords: () => ["leetcode", "登录", "login"],
    run: () => {
      ctx.ui.openSettings("main");
      void startLogin(ctx);
    },
  }));

  uiDisposers.push(ctx.ui.registerCenterTab({
    key: "main",
    title: () => "力扣",
    icon: Icon,
    component: MainTab,
  }));

  // 没有侧栏入口时用户根本找不到刷题页——只有命令面板能打开，等于藏起来了。
  uiDisposers.push(ctx.ui.registerSidebarNav({
    key: "main",
    label: () => "力扣学习计划",
    icon: Icon,
    order: 46,
    badge: () => {
      const snap = store.snap;
      if (!snap.signedIn || !snap.ongoing.length) return null;
      // 徽标显示「还没开始的计划有几道下一题待做」，比单纯的计划数更有用。
      const todo = snap.ongoing.filter((p) => p.nextQuestion).length;
      return todo > 0 ? String(todo) : null;
    },
    onOpen: () => ctx.ui.openCenterTab("main"),
  }));

  uiDisposers.push(ctx.ui.registerSettingsSection({
    key: "main",
    label: () => "力扣学习计划",
    icon: Icon,
    component: SettingsSection,
  }));

  void (async () => {
    try {
      const savedAuth = await ctx.storage.get("auth");
      if (mySeq !== activateSeq) return;
      if (isAuthShape(savedAuth)) {
        // 旧版本可能存过完整 cookieHeader：这里改成按 session + csrf 重新派生，
        // 存进 store 的就不再是整份域内 cookie。
        const session = savedAuth.session;
        const csrf = savedAuth.csrf || "";
        set({
          auth: {
            session,
            csrf,
            cookieHeader: buildCookieHeader({ session, csrf }),
            username: savedAuth.username || "",
          },
          signedIn: true,
          username: savedAuth.username || "",
        });
      }
      const savedSettings = await ctx.storage.get("settings");
      if (mySeq !== activateSeq) return;
      if (savedSettings && typeof savedSettings === "object") {
        const merged = { ...DEFAULT_SETTINGS };
        for (const key of Object.keys(DEFAULT_SETTINGS)) {
          if (savedSettings[key] !== undefined && savedSettings[key] !== null) merged[key] = savedSettings[key];
        }
        set({ settings: merged, langSlug: merged.defaultLang || "python3" });
      }
    } catch {
      /* defaults */
    } finally {
      if (mySeq === activateSeq) set({ authLoaded: true });
    }
    void pluginDataDir(ctx);
    void verifySavedAuth(ctx);
  })();

  return () => {
    activateSeq += 1;
    fetchSeq += 1;
    detailSeq += 1;
    solveSeq += 1;
    stopLoginPoll();
    if (toastTimer) clearTimeout(toastTimer);
    cancelSolve(ctx);
    for (const d of uiDisposers) {
      try {
        if (typeof d === "function") d();
      } catch {
        /* ignore */
      }
    }
    try {
      cssDisposer();
    } catch {
      /* ignore */
    }
    set({ ...DEFAULT_STATE, authLoaded: false });
  };
}
