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

/** 提交通过后刷新当前计划，让题目的「已做」状态与进度条跟上。 */
async function refreshAfterSubmit(ctx) {
  const slug = store.snap.planSlug;
  showToast("已通过，正在刷新进度…", "ok");
  await loadPlans(ctx);
  if (slug) await loadPlanDetail(ctx, slug);
}

function stopLoginPoll() {
  if (loginPollTimer) {
    clearInterval(loginPollTimer);
    loginPollTimer = null;
  }
}

async function applyAuth(ctx, auth) {
  const next = {
    session: auth.session || "",
    csrf: auth.csrf || "",
    cookieHeader: auth.cookieHeader || buildCookieHeader(auth),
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

async function loadPlanDetail(ctx, planSlug) {
  const slug = String(planSlug || "").trim();
  if (!slug) return;
  set({ planLoading: true, planSlug: slug, planDetail: null, error: "", view: "plan" });
  try {
    const parsed = await gql(buildPlanDetailBody(slug));
    if (!parsed.ok) {
      set({ planLoading: false, error: parsed.message, errorKind: parsed.kind });
      return;
    }
    const detail = parsed.data && parsed.data.studyPlanV2Detail;
    if (!detail) {
      set({ planLoading: false, error: "接口可能已变更：未返回计划详情", errorKind: "schema" });
      return;
    }
    set({ planLoading: false, planDetail: detail });
  } catch (error) {
    set({ planLoading: false, error: messageOf(error), errorKind: "net" });
  }
}

async function loadQuestion(ctx, titleSlug) {
  const slug = String(titleSlug || "").trim();
  if (!slug) return;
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
  });
  try {
    const parsed = await gql(buildQuestionBody(slug));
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
      cancelSolve(ctx);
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
  const contentMd = htmlToMarkdown(q.translatedContent || q.content || "");
  const langItems = snippets.map((s) => ({
    value: s.langSlug,
    label: s.lang || langLabel(s.langSlug),
  }));
  const editable = q.enableRunCode !== false;
  const signedIn = Boolean(snap.signedIn || snap.auth.session);
  const canJudge = signedIn && editable && Boolean(snap.codeText && snap.codeText.trim()) && !snap.judgeRunning;
  const r = snap.judgeResult;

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
          snap.planDetail ? (snap.planDetail.name || "计划") : "我的计划",
        ),
        h("span", { className: "lc-crumb-sep", "aria-hidden": "true" }, "/"),
        h(
          "span",
          { className: "lc-crumb-now" },
          (q.questionFrontendId ? q.questionFrontendId + ". " : "") +
            (q.translatedTitle || q.title || snap.questionSlug),
        ),      ),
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
      ),
    ),
    h("div", { className: "lc-md" }, renderMarkdown(h, contentMd, { prefix: "lc" })),
    h(
      "div",
      { className: "lc-section lc-section-first" },
      h(
        "div",
        { className: "lc-section-head" },
        h("h3", { className: "lc-h3" }, "代码"),
        langItems.length
          ? h(Dropdown, {
              items: langItems,
              value: snap.langSlug,
              onChange: (v) => selectLang(snippets, v),
            })
          : null,
      ),
      h("textarea", {
        className: "lc-code-editor",
        value: snap.codeText,
        spellCheck: false,
        rows: 14,
        placeholder: "在这里写代码，或先点「恢复模板」",
        "aria-label": "代码编辑器",
        onChange: (ev) => set({ codeText: ev.target.value }),
      }),
      h(
        "div",
        { className: "lc-row" },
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
    snap.solveError ? h("div", { className: "lc-error-banner" }, snap.solveError) : null,
    h(
      "div",
      { className: "lc-section" },
      h(
        "div",
        { className: "lc-solve-head" },
        h(
          "div",
          { className: "lc-solve-title" },
          h("h3", { className: "lc-h3" }, "AI 解题"),
          h("p", { className: "lc-solve-desc" }, "把题面和当前语言模板交给本机 AI 生成解法。不会自动提交，要交到力扣需自己点上面的「提交」。"),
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
    ),
    snap.solveText || snap.solving
      ? h(
          "div",
          { className: "lc-section" },
          h("h3", { className: "lc-h3" }, snap.solveStopped ? "AI 题解（已停止）" : "AI 题解"),
          h("div", { className: "lc-md" }, renderMarkdown(h, snap.solveText || "…", { prefix: "lc" })),
          h(
            "div",
            { className: "lc-row" },
            h(
              "button",
              {
                type: "button",
                className: "lc-btn",
                onClick: () => void copyText(extractFirstCodeBlock(snap.solveText) || snap.solveText),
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
    { className: "lc-root" },
    h("div", { className: "lc-scroll" }, h("div", { className: "lc-settings" }, [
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
    ])),
  );
}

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
  max-width: 960px; margin: 0 auto;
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
/* 代码编辑器：等宽 + 行高 1.65（12px 下 20px 行高，密集但能读）。
   焦点态用品牌色描边而不是硬编码 #ffa116，深色主题下同一句就能用。 */
.lc-code-editor {
  display: block; width: 100%; box-sizing: border-box; min-height: 200px; resize: vertical;
  margin: 0; padding: 13px 14px; border-radius: 10px;
  border: 1px solid var(--lc-control); background: var(--lc-raised);
  color: var(--lc-text);
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  font-size: 12.5px; line-height: 1.65; tab-size: 4;
  transition: border-color .16s ease, box-shadow .16s ease;
}
.lc-code-editor:hover { border-color: var(--lc-muted2); }
.lc-code-editor:focus { outline: 2px solid var(--lc-accent); outline-offset: 1px; border-color: var(--lc-accent); }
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
.lc-dd-menu {
  position: absolute; z-index: 50; top: calc(100% + 6px); left: 0; right: 0;
  max-height: 260px; overflow-y: auto; padding: 4px;
  border-radius: 8px; border: 1px solid var(--lc-border2);
  background: var(--lc-surface); color: var(--lc-text);
}
.lc-dd.is-up .lc-dd-menu { top: auto; bottom: calc(100% + 6px); }
.lc-dd-item {
  display: flex; align-items: center; gap: 8px; width: 100%; box-sizing: border-box;
  text-align: left; font: inherit; font-size: 13px;
  padding: 7px 10px; border: 0; border-radius: 5px; background: transparent;
  color: inherit; cursor: pointer; outline: none;
}
.lc-dd-item.is-active { background: var(--lc-raised); }
.lc-dd-item.is-disabled { opacity: .45; cursor: default; }
.lc-dd-item.is-disabled.is-active { background: transparent; }
.lc-dd-label { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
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

  ctx.ui.registerCommand({
    key: "open",
    title: () => "力扣：打开学习计划",
    keywords: () => ["leetcode", "力扣", "学习计划", "刷题"],
    run: () => ctx.ui.openCenterTab("main"),
  });

  ctx.ui.registerCommand({
    key: "login",
    title: () => "力扣：登录账号",
    keywords: () => ["leetcode", "登录", "login"],
    run: () => {
      ctx.ui.openSettings("main");
      void startLogin(ctx);
    },
  });

  ctx.ui.registerCenterTab({
    key: "main",
    title: () => "力扣",
    icon: Icon,
    component: MainTab,
  });

  // 没有侧栏入口时用户根本找不到刷题页——只有命令面板能打开，等于藏起来了。
  ctx.ui.registerSidebarNav({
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
  });

  ctx.ui.registerSettingsSection({
    key: "main",
    label: () => "力扣学习计划",
    icon: Icon,
    component: SettingsSection,
  });

  void (async () => {
    try {
      const savedAuth = await ctx.storage.get("auth");
      if (mySeq !== activateSeq) return;
      if (isAuthShape(savedAuth)) {
        set({
          auth: {
            session: savedAuth.session,
            csrf: savedAuth.csrf || "",
            cookieHeader: savedAuth.cookieHeader || buildCookieHeader(savedAuth),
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
    solveSeq += 1;
    stopLoginPoll();
    if (toastTimer) clearTimeout(toastTimer);
    cancelSolve(ctx);
    try {
      cssDisposer();
    } catch {
      /* ignore */
    }
    set({ ...DEFAULT_STATE, authLoaded: false });
  };
}
