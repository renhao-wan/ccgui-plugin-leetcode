// 冒烟：假宿主加载 main.js，覆盖未登录 / 已登录 / cookie 过期 / 网络失败。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createFakeReact, walk, textOf, findByText } from "ccgui-plugin-shared/fake-react";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const PLUGIN = pathToFileURL(path.join(ROOT, "main.js")).href;
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(pred, ms = 3000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await sleep(20);
  }
  return pred();
}

const fake = createFakeReact({ componentName: "anon" });
const fakeReact = fake.api;

function renderFresh(comp, props, opts) {
  // fake-react 认的是 { effects: true }，不是 runEffects。
  const renderOpts = opts && opts.runEffects ? { effects: true } : opts;
  return fake.renderFresh(comp, props, renderOpts);
}
function renderKeep(comp, props) {
  return fake.renderKeep(comp, props);
}
function flushEffects() {
  fake.flushEffects();
}

function hasText(node, re) {
  return re.test(textOf(node));
}

function findByType(node, type) {
  let hit = null;
  walk(node, (x) => {
    if (hit) return;
    if (x && x.type === type) hit = x;
  });
  return hit;
}

function clickText(node, re) {
  let hit = null;
  walk(node, (x) => {
    if (hit) return;
    if (x && x.props && typeof x.props.onClick === "function") {
      const t = textOf(x);
      if (re.test(t)) hit = x;
    }
  });
  assert.ok(hit, "找不到可点元素：" + re);
  hit.props.onClick({ preventDefault() {}, stopPropagation() {} });
}

const FIX_ONGOING = {
  data: {
    studyPlanV2UserProgresses: {
      hasMore: false,
      total: 3,
      planUserProgresses: [
        {
          id: "1",
          finishedQuestionNum: 53,
          plan: { slug: "top-100-liked", name: "LeetCode 热题 100", questionNum: 100 },
          nextQuestionInfo: {
            nextQuestion: {
              titleSlug: "minimum-window-substring",
              title: "Minimum Window Substring",
              translatedTitle: "最小覆盖子串",
              questionFrontendId: "76",
            },
          },
        },
        {
          id: "2",
          finishedQuestionNum: 127,
          plan: { slug: "top-interview-150", name: "面试经典 150 题", questionNum: 150 },
          nextQuestionInfo: { nextQuestion: null },
        },
        {
          id: "3",
          finishedQuestionNum: 5,
          plan: { slug: "sql-free-50", name: "高频 SQL 50 题（基础版）", questionNum: 50 },
          nextQuestionInfo: { nextQuestion: null },
        },
      ],
    },
  },
};

const FIX_HISTORY = {
  data: {
    studyPlanV2UserProgresses: {
      hasMore: false,
      total: 0,
      planUserProgresses: [],
    },
  },
};

const FIX_PLAN = {
  data: {
    studyPlanV2Detail: {
      slug: "top-100-liked",
      name: "LeetCode 热题 100",
      planSubGroups: [
        {
          slug: "hash",
          name: "哈希",
          questions: [
            {
              titleSlug: "two-sum",
              title: "Two Sum",
              translatedTitle: "两数之和",
              questionFrontendId: "1",
              difficulty: "EASY",
              status: "PAST_SOLVED",
            },
            {
              titleSlug: "minimum-window-substring",
              title: "Minimum Window Substring",
              translatedTitle: "最小覆盖子串",
              questionFrontendId: "76",
              difficulty: "HARD",
              status: "TO_DO",
            },
          ],
        },
      ],
    },
  },
};

const FIX_QUESTION = {
  data: {
    question: {
      questionId: "1",
      title: "Two Sum",
      translatedTitle: "两数之和",
      difficulty: "EASY",
      content: "<p>Given an array of integers <code>nums</code>.</p>",
      translatedContent: "<p>给定一个整数数组 <code>nums</code>。</p>",
      codeSnippets: [
        { lang: "Python3", langSlug: "python3", code: "class Solution:\n    def twoSum(self, nums, target):\n        pass" },
        { lang: "Java", langSlug: "java", code: "class Solution {\n}" },
      ],
      sampleTestCase: "[2,7,11,15]\n9",
      exampleTestcases: "[2,7,11,15]\n9",
      metaData: "{}",
      topicTags: [],
    },
  },
};

function createHost(opts) {
  const o = opts || {};
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lc-smoke-"));
  const docs = new Map();
  const storage = new Map();
  const listeners = new Map();

  if (o.auth) storage.set("auth", o.auth);
  if (o.settings) storage.set("settings", o.settings);

  let httpMode = o.httpMode || "ok"; // ok | unsigned | netfail | http500
  let spawnCalls = 0;

  const ctx = {
    version: MANIFEST.version,
    react: fakeReact,
    host: { appVersion: "1.2.4", sdkVersion: "0.3.26" },
    // 让用例能断言持久化结果（冒烟里没有真 storage）
    __storage: storage,
    bridge: {
      async invoke(cmd, payload) {
        if (cmd === "plugin_http_request") {
          if (httpMode === "netfail") throw new Error("error sending request");
          if (httpMode === "http500") return { status: 500, body: "boom-server-error-body-for-hint" };
          const body = typeof payload.body === "string" ? JSON.parse(payload.body) : {};
          const q = String(body.query || "");
          if (q.includes("userStatus")) {
            if (httpMode === "unsigned") {
              return { status: 200, body: JSON.stringify({ data: { userStatus: { isSignedIn: false } } }) };
            }
            return {
              status: 200,
              body: JSON.stringify({ data: { userStatus: { isSignedIn: true, username: "renhao" } } }),
            };
          }
          if (q.includes("studyPlanV2UserProgresses")) {
            if (httpMode === "unsigned") {
              return { status: 200, body: JSON.stringify({ data: { studyPlanV2UserProgresses: null } }) };
            }
            const t = body.variables && body.variables.progressType;
            return {
              status: 200,
              body: JSON.stringify(t === "HISTORY" ? FIX_HISTORY : FIX_ONGOING),
            };
          }
          if (q.includes("studyPlanV2Detail")) {
            return { status: 200, body: JSON.stringify(FIX_PLAN) };
          }
          if (q.includes("getQuestionDetail") || q.includes("question(titleSlug")) {
            return { status: 200, body: JSON.stringify(FIX_QUESTION) };
          }
          return { status: 200, body: JSON.stringify({ data: {} }) };
        }
        if (cmd === "plugin_exec_spawn") {
          spawnCalls += 1;
          // 模拟登录脚本很快写回成功状态
          const statusRel = "login-status.json";
          docs.set(statusRel, {
            content: JSON.stringify({
              phase: "done",
              ok: true,
              username: "renhao",
              session: "sess-smoke",
              csrf: "csrf-smoke",
              cookieHeader: "LEETCODE_SESSION=sess-smoke; csrftoken=csrf-smoke",
            }),
            version: "1",
          });
          return;
        }
        if (cmd === "plugin_exec_kill") return { killed: 0 };
        if (cmd === "plugin_exec_run") {
          const args = (payload && payload.args) || [];
          if (args.includes("--list-browsers")) {
            return {
              code: 0,
              stdout: JSON.stringify({
                ok: true,
                browsers: [
                  { name: "Google Chrome", path: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" },
                  { name: "Microsoft Edge", path: "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" },
                ],
              }),
              stderr: "",
            };
          }
          // 「选择文件夹找浏览器」走 --scan-dir
          if (args.includes("--scan-dir")) {
            return {
              code: 0,
              stdout: JSON.stringify({
                ok: true,
                browsers: [{ name: "Brave", path: "D:\\Custom\\Brave\\brave.exe" }],
              }),
              stderr: "",
            };
          }
          return { code: 0, stdout: "", stderr: "" };
        }
        throw new Error("unexpected bridge cmd: " + cmd);
      },
    },
    storage: {
      async get(k) {
        return storage.has(k) ? storage.get(k) : null;
      },
      async set(k, v) {
        storage.set(k, v);
      },
      async delete(k) {
        storage.delete(k);
      },
    },
    // 宿主只保证有 grantDirectory，没有 grantFile。
    // 之前插件用 grantFile 判断，恒为假 → 直接弹「不支持文件选择」。
    assets: {
      async grantDirectory() {
        return { grantId: "g1", path: "D:\\Custom\\Brave" };
      },
    },
    documentStorage: {
      async getLocation() {
        return { kind: "data", path: tmp };
      },
      async readText(rel) {
        return docs.has(rel) ? docs.get(rel) : null;
      },
      async writeTextAtomic(rel, content, expectedVersion) {
        const cur = docs.get(rel);
        if (expectedVersion == null && cur) throw new Error("exists");
        if (expectedVersion != null && (!cur || cur.version !== expectedVersion)) throw new Error("conflict");
        const version = String((cur && Number(cur.version) + 1) || 1);
        docs.set(rel, { content, version });
        return { version };
      },
      async remove(rel) {
        docs.delete(rel);
      },
      async list() {
        return [...docs.keys()];
      },
    },
    theme: {
      injectCss(css) {
        ctx.__css = String(css || "");
        return () => {};
      },
    },
    ui: {
      registerCenterTab(def) {
        ctx.__tab = def;
        return () => {};
      },
      registerSidebarNav(def) {
        ctx.__sidebar = def;
        return () => {};
      },
      registerSettingsSection(def) {
        ctx.__settings = def;
        return () => {};
      },
      registerCommand() {
        return () => {};
      },
      openCenterTab() {},
      openSettings() {},
    },
    events: {
      on(topic, fn) {
        if (!listeners.has(topic)) listeners.set(topic, new Set());
        listeners.get(topic).add(fn);
        return () => listeners.get(topic).delete(fn);
      },
      emit(topic, ev) {
        for (const fn of listeners.get(topic) || []) fn(ev);
      },
    },
    agent: {
      async catalog() {
        return {
          engines: [{ engine: "claude", label: "Claude Code", available: true, models: [{ id: "default", label: "Default" }] }],
        };
      },
      async start() {
        return { runId: "run-1", sessionId: "sess-1" };
      },
      interrupt() {},
    },
    __setHttpMode(m) {
      httpMode = m;
    },
    __spawnCalls() {
      return spawnCalls;
    },
    __storage: storage,
    __docs: docs,
  };
  return ctx;
}

async function boot(opts) {
  const mod = await import(PLUGIN + "?t=" + Date.now() + Math.random());
  const ctx = createHost(opts);
  const dispose = mod.default(ctx);
  assert.equal(typeof ctx.__tab.component, "function");
  // 等 storage 恢复
  await waitFor(() => true, 30);
  await sleep(30);
  return { ctx, dispose, Main: ctx.__tab.component, Settings: ctx.__settings.component };
}

async function run() {
  // ---- 未登录引导 ----
  {
    const { Main, dispose } = await boot({});
    let tree = renderFresh(Main, {}, { runEffects: true });
    flushEffects();
    await waitFor(() => hasText(renderKeep(Main, {}), /登录力扣/));
    tree = renderKeep(Main, {});
    assert.match(textOf(tree), /登录力扣/);
    assert.doesNotMatch(textOf(tree), /热题 100/);
    dispose();
  }

  // ---- 已登录显示三个计划 ----
  {
    const { ctx, Main, dispose } = await boot({
      auth: {
        session: "sess",
        csrf: "csrf",
        cookieHeader: "LEETCODE_SESSION=sess; csrftoken=csrf",
        username: "renhao",
      },
    });
    renderFresh(Main, {}, { runEffects: true });
    flushEffects();
    const ok = await waitFor(() => hasText(renderKeep(Main, {}), /热题 100/));
    assert.equal(ok, true, "应显示热题 100");
    const tree = renderKeep(Main, {});
    const all = textOf(tree);
    assert.match(all, /面试经典 150/);
    assert.match(all, /SQL 50/);
    assert.match(all, /53\/100/);
    assert.match(all, /renhao/);

    // 分段控件：进行中 / 历史。原来这两个是裸 button，没有 role、没有 aria。
    const segs = [];
    walk(tree, (n) => {
      const c = n.props && n.props.className;
      if (typeof c === "string" && c.split(/\s+/).includes("lc-seg-item")) segs.push(n);
    });
    assert.equal(segs.length, 2, "计划列表应有「进行中 / 历史」两个分段项");
    assert.deepEqual(segs.map(textOf), ["进行中（3）", "历史（0）"], "计数要落在选项文字里");
    let box = null;
    walk(tree, (n) => {
      const c = n.props && n.props.className;
      if (typeof c === "string" && c.split(/\s+/).includes("lc-seg")) box = n;
    });
    assert.ok(box, "分段控件应有容器 .lc-seg");
    assert.equal(box.props.role, "group", "分段控件要有 role=group");
    assert.ok(box.props["aria-label"], "组名不能留空");
    assert.equal(segs[0].props["aria-pressed"], "true", "默认选中「进行中」");
    assert.equal(segs[1].props["aria-pressed"], "false");

    // 点进计划详情
    clickText(tree, /热题 100/);
    flushEffects();
    await waitFor(() => hasText(renderKeep(Main, {}), /两数之和|哈希/));
    const planTree = renderKeep(Main, {});
    assert.match(textOf(planTree), /最小覆盖子串|两数之和/);

    // 点题
    clickText(planTree, /两数之和/);
    flushEffects();
    await waitFor(() => hasText(renderKeep(Main, {}), /代码|让 AI/));
    const qTree = renderKeep(Main, {});
    assert.match(textOf(qTree), /给定一个整数数组|nums/);
    // 模板现在在可编辑的 textarea 里，不在 <pre> 的文本里，
    // 所以要按 value 找，不能按 textOf 找。
    const editor = findByType(qTree, "textarea");
    assert.ok(editor, "应该有代码编辑器 textarea");
    assert.match(String(editor.props.value || ""), /class Solution/);
    assert.match(textOf(qTree), /运行测试用例/);
    assert.match(textOf(qTree), /提交/);
    dispose();
    void ctx;
  }

  // ---- cookie 过期 ----
  {
    const { ctx, Main, dispose } = await boot({
      auth: {
        session: "expired",
        csrf: "x",
        cookieHeader: "LEETCODE_SESSION=expired; csrftoken=x",
        username: "old",
      },
    });
    ctx.__setHttpMode("unsigned");
    renderFresh(Main, {}, { runEffects: true });
    flushEffects();
    await waitFor(() => hasText(renderKeep(Main, {}), /过期|重新登录/));
    const tree = renderKeep(Main, {});
    assert.match(textOf(tree), /过期|重新登录/);
    // 不应崩成空白
    assert.ok(textOf(tree).length > 10);
    dispose();
  }

  // ---- 网络失败 ----
  {
    const { ctx, Main, dispose } = await boot({
      auth: {
        session: "sess",
        csrf: "csrf",
        cookieHeader: "LEETCODE_SESSION=sess; csrftoken=csrf",
        username: "renhao",
      },
    });
    ctx.__setHttpMode("netfail");
    renderFresh(Main, {}, { runEffects: true });
    flushEffects();
    await waitFor(() => hasText(renderKeep(Main, {}), /连不上力扣|请求失败|error sending/i));
    const tree = renderKeep(Main, {});
    assert.match(textOf(tree), /连不上力扣|网络|失败/);
    dispose();
  }

  // ---- 设置页登录按钮能 spawn ----
  {
    const { ctx, Settings, dispose } = await boot({});
    let tree = renderFresh(Settings, {}, { runEffects: true });
    flushEffects();
    await sleep(40);
    tree = renderKeep(Settings, {});
    assert.match(textOf(tree), /登录力扣|未登录/);
    clickText(tree, /登录力扣/);
    await waitFor(() => ctx.__spawnCalls() >= 1);
    assert.ok(ctx.__spawnCalls() >= 1, "应调用 plugin_exec_spawn");
    await waitFor(() => ctx.__storage.get("auth") && ctx.__storage.get("auth").session === "sess-smoke");
    assert.equal(ctx.__storage.get("auth").username, "renhao");
    dispose();
  }

  // ---- 侧栏入口 ----
  {
    const { ctx, dispose } = await boot({});
    assert.ok(ctx.__sidebar, "必须注册侧栏入口，否则用户找不到刷题页");
    assert.equal(typeof ctx.__sidebar.onOpen, "function");
    assert.match(ctx.__sidebar.label(), /力扣/);
    assert.equal(typeof ctx.__sidebar.icon, "function", "侧栏入口要带图标");
    // 未登录时不应有徽标数字
    assert.equal(ctx.__sidebar.badge(), null);
    dispose();
  }

  // ---- 设置页：浏览器列表与优先级 ----
  {
    const { ctx, Settings, dispose } = await boot({});
    renderFresh(Settings, {}, { runEffects: true });
    flushEffects();
    await waitFor(() => /Google Chrome/.test(textOf(renderKeep(Settings, {}))));
    let tree = renderKeep(Settings, {});
    let text = textOf(tree);
    assert.match(text, /Google Chrome/, "应列出探测到的浏览器");
    assert.match(text, /Microsoft Edge/);
    assert.match(text, /浏览器/, "应有浏览器设置节");
    // 探测顺序里 Chrome 在前
    assert.ok(text.indexOf("Google Chrome") < text.indexOf("Microsoft Edge"));

    // 点 Edge 那一行的上移（第一个 ↑ 是 Chrome 的，且已禁用）
    const ups = [];
    walk(tree, (x) => {
      if (x && x.props && x.props.onClick && textOf(x).trim() === "↑") ups.push(x);
    });
    assert.ok(ups.length >= 2, "每个浏览器行都应有一个上移按钮，实际 " + ups.length);
    assert.ok(ups[0].props.disabled, "第一行的上移按钮该是禁用的");
    ups[1].props.onClick({ preventDefault() {}, stopPropagation() {} });
    await sleep(30);
    tree = renderKeep(Settings, {});
    text = textOf(tree);
    assert.ok(
      text.indexOf("Microsoft Edge") < text.indexOf("Google Chrome"),
      "上移后 Edge 应排在 Chrome 前，实际：" + text.slice(0, 200),
    );
    dispose();
  }

  // ---- 设置页：图标透传 className（防设置侧栏出现两个图标） ----
  {
    const { ctx, dispose } = await boot({});
    const IconComp = ctx.__settings.icon;
    assert.equal(typeof IconComp, "function");
    const tree = IconComp({ className: "md:hidden" });
    assert.equal(tree.props.className, "md:hidden", "Icon 必须原样透传 className");
    assert.ok(
      !tree.props.style || !tree.props.style.display,
      "Icon 不能写内联 display——会压过宿主的 md:hidden，导致两个图标",
    );
    dispose();
  }

  // ---- 浏览器：选文件夹后能加进列表（对应「路径选择点不出来」） ----
  {
    const { ctx, Main, dispose } = await boot({ signedIn: true });
    const Settings = ctx.__settings.component;
    renderFresh(Settings, {}, { runEffects: true });
    flushEffects();
    await waitFor(() => hasText(renderKeep(Settings, {}), /Google Chrome|正在探测/));
    let tree = renderKeep(Settings, {});
    // 等探测结果落盘
    await new Promise((r) => setTimeout(r, 30));
    flushEffects();
    tree = renderKeep(Settings, {});

    assert.match(textOf(tree), /选择一个文件夹|正在查找/);

    // 点「选择一个文件夹…」→ 走 grantDirectory → --scan-dir
    clickText(tree, /选择一个文件夹|正在查找/);
    flushEffects();
    await new Promise((r) => setTimeout(r, 50));
    flushEffects();
    tree = renderKeep(Settings, {});
    // 扫描回来的 Brave 应该出现在列表里，且标记为自定义
    assert.match(textOf(tree), /Brave/, "扫描到的浏览器要进列表");
    const saved = ctx.__storage.get("settings") || {};
    assert.ok(
      (saved.browserOrder || []).some((p) => /brave\.exe/i.test(p)),
      "扫描到的路径要写进 browserOrder",
    );
    dispose();
    void Main;
  }

  // ---- 下拉：菜单样式用自建 token，不能用会兜底成深色的宿主 token ----
  {
    const { ctx, dispose } = await boot({ signedIn: true });
    const css = ctx.__css || "";
    // 这条是「下拉还有问题」的真因：--color-background-primary-default 的
    // 兜底值 #232326 是深色，浅色主题下菜单是一块黑底。
    assert.doesNotMatch(
      css,
      /\.lc-dd-menu[^}]*--color-background-primary-default/,
      "下拉菜单不能用宿主 token（兜底值是深色）",
    );
    assert.match(css, /\.lc-dd-menu[^{]*\{[^}]*var\(--lc-surface\)/, "下拉菜单要有自建底色");
    dispose();
  }

  // ---- 反馈区：feedback-ui 产出的类必须有 CSS，否则就是浏览器默认样式 ----
  {
    const { ctx, dispose } = await boot({ signedIn: true });
    const css = ctx.__css || "";
    const required = [
      "lc-feedback-text",
      "lc-feedback-row",
      "lc-feedback-count",
      "lc-feedback-actions",
      "lc-feedback-issue",
      "lc-feedback-send",
      "lc-feedback-status",
    ];
    const missing = required.filter((c) => !new RegExp("\\." + c + "[\\s{,:]").test(css));
    assert.deepEqual(missing, [], "这些反馈类没写 CSS：" + missing.join(", "));
    dispose();
  }

  // ---- 路径字段：三件套都要有 CSS，否则「自定义工作区展现方式不对」 ----
  {
    const { ctx, dispose } = await boot({ signedIn: true });
    const css = ctx.__css || "";
    for (const c of ["lc-path", "lc-path-value", "lc-path-pick"]) {
      assert.ok(new RegExp("\\." + c + "[\\s{,:]").test(css), c + " 没有 CSS");
    }
    dispose();
  }

  // ---- 主题变量：主界面必须用自足 token，且不依赖 color-mix() ----
  // 宿主是 Electron，Chromium 版本不由我们决定。color-mix() 要 Chromium 111+，
  // 不支持的版本会把整条声明丢掉——底色静默变透明、边框消失，而构建与单测全绿。
  // 用固定 rgba 是等价的，且没有版本下限。
  {
    const { ctx, dispose } = await boot({ signedIn: true });
    const css = ctx.__css || "";
    // 剥掉注释再看，否则注释里提到 color-mix 会误报。
    const code = css.replace(/\/\*[\s\S]*?\*\//g, "");
    assert.ok(!/color-mix\s*\(/.test(code), "CSS 里不能用 color-mix()：宿主 Chromium 版本不确定，改用固定 rgba");
    // 深色主题必须重定义，否则 token 缺失时浅色值会漏到深色底上。
    assert.match(code, /\.dark[^{]*\.lc-page[^{]*\{[^}]*--lc-surface/, "深色主题没有重定义 lc-page 的 token");
    // 裸品牌色只允许出现在 token 定义里（--lc-brand: #ffa116），其余一律走 var()。
    const nakedOrange = (code.match(/:\s*#ffa116/g) || []).length;
    const brandDecls = (code.match(/--lc-brand\s*:\s*#ffa116/g) || []).length;
    assert.equal(nakedOrange, brandDecls, "主界面样式里有硬编码 #ffa116，应该用 var(--lc-brand)");
    dispose();
  }

  // ---- 滚动骨架：宿主给的高度固定，必须自己撑满 + 内层滚动 ----
  // 用户报的「界面不能滑动」就是这个：原来根容器只有 min-height: 100%，
  // 没有高度约束也没有 overflow，宿主把面板高度固定后，超出的部分直接
  // 不可见、也滚不到。构建、单测、冒烟当时全绿——纯 CSS 布局缺陷抓不到。
  {
    const { ctx, dispose } = await boot({ signedIn: true });
    const code = (ctx.__css || "").replace(/\/\*[\s\S]*?\*\//g, "");
    const rootRule = /\.lc-root\s*\{([^}]*)\}/.exec(code);
    assert.ok(rootRule, "缺少 .lc-root 规则：中心面板没有撑满并裁切，超出内容会不可见");
    assert.match(rootRule[1], /height:\s*100%/, ".lc-root 必须 height: 100%");
    assert.match(rootRule[1], /min-height:\s*0/, ".lc-root 必须 min-height: 0（否则 flex 子项撑破容器）");
    assert.match(rootRule[1], /overflow:\s*hidden/, ".lc-root 必须 overflow: hidden");

    const scrollRule = /\.lc-scroll\s*\{([^}]*)\}/.exec(code);
    assert.ok(scrollRule, "缺少 .lc-scroll 规则：没有滚动容器，界面滚不动");
    assert.match(scrollRule[1], /overflow-y:\s*auto/, ".lc-scroll 必须 overflow-y: auto");
    assert.match(scrollRule[1], /min-height:\s*0/, ".lc-scroll 必须 min-height: 0");
    assert.match(scrollRule[1], /overscroll-behavior:\s*contain/, ".lc-scroll 要 overscroll-behavior: contain");

    // 限宽必须落在滚动内容上。若放在被宿主拉伸的根上，根作为 flex item
    // 会按内容收缩（shrink-to-fit），宽屏下卡片反而被挤成单列——预览里复现过。
    assert.match(
      code,
      /\.lc-page\s*\{[^}]*max-width/s,
      ".lc-page 必须自己 max-width：放到 .lc-root 上会被 flex 拉伸成收缩宽度",
    );

    // 三个视图都必须走 PageFrame，漏一个那页就又不能滚。
    // PageFrame / SplitFrame 内部各一处 lc-page，是唯一允许出现的两处。
    const head = fs.readFileSync(path.join(ROOT, "src", "main.head.js"), "utf8");
    const pageUses = (head.match(/className:\s*"lc-page/g) || []).length;
    assert.equal(pageUses, 2, "不要直接写 className: 'lc-page'，用 PageFrame / SplitFrame 包滚动骨架");
    dispose();
  }

  // ---- 下拉菜单宽度不能绑死在触发器上 ----
  // 用户报「下拉很多都看不见每一项的全部文字」。根因是 left: 0 + right: 0，
  // 绝对定位后宽度等于 .lc-dd 宽度，而 label 是 nowrap + ellipsis。
  // 收起态永远看不出这个问题，只有展开才暴露——所以下面这几条必须钉住。
  {
    const { ctx, dispose } = await boot({ signedIn: true });
    const code = (ctx.__css || "").replace(/\/\*[\s\S]*?\*\//g, "");
    const menuRule = /\.lc-dd-menu\s*\{([^}]*)\}/.exec(code);
    assert.ok(menuRule, "缺少 .lc-dd-menu 规则");
    assert.ok(
      !/\bright\s*:\s*0\b/.test(menuRule[1]),
      ".lc-dd-menu 不能写 right: 0（宽度会被绑死到触发器上，长选项被截断）",
    );
    assert.match(
      menuRule[1],
      /display:\s*inline-flex/,
      ".lc-dd-menu 要 inline-flex：max-content 容器里子项用百分比宽度是循环依赖，浏览器会退回触发器宽度",
    );
    // 子项不能取百分比宽度——同理。它该由 align-self: stretch 铺满。
    const itemRule = /\.lc-dd-item\s*\{([^}]*)\}/.exec(code);
    assert.ok(itemRule, "缺少 .lc-dd-item 规则");
    assert.ok(
      !/width:\s*100%/.test(itemRule[1]),
      ".lc-dd-item 不能写 width: 100%（菜单宽度由它决定，百分比是循环依赖）",
    );
    dispose();
  }

  // ---- 代码高亮：编辑器叠层两层必须共用同一套排版 ----
  // 原生 textarea 不能局部染色，只能「下层 pre 着色 + 上层透明 textarea」。
  // 两层字号/行高/内边距差一点，颜色就和光标错位——而这种错位在截图里
  // 只是「有点歪」，很容易被当成渲染噪声放过。
  {
    const { ctx, dispose } = await boot({ signedIn: true });
    const code = (ctx.__css || "").replace(/\/\*[\s\S]*?\*\//g, "");
    const skinRule = /\.lc-code-skin\s*\{([^}]*)\}/.exec(code);
    assert.ok(skinRule, "缺少 .lc-code-skin：编辑器两层必须共用同一套排版");
    for (const prop of ["font-size", "line-height", "padding", "letter-spacing", "tab-size"]) {
      assert.match(skinRule[1], new RegExp(prop + "\\s*:"), ".lc-code-skin 缺 " + prop + "（两层会错行）");
    }
    assert.match(skinRule[1], /white-space:\s*pre/, "编码器不能软换行：上下层折行位置必须一致");
    // 上层文字透明、光标可见。
    const inputRule = /\.lc-code-input\s*\{([^}]*)\}/.exec(code);
    assert.ok(inputRule, "缺少 .lc-code-input 规则");
    assert.match(inputRule[1], /color:\s*transparent/, ".lc-code-input 的文字要透明");
    assert.match(inputRule[1], /caret-color:/, ".lc-code-input 必须给 caret-color，否则看不见光标");
    assert.match(inputRule[1], /-webkit-text-fill-color:\s*transparent/, "补 -webkit-text-fill-color，部分 Electron 只认这个");
    // 七种 token 类都得有样式，漏一个那类代码就是黑字。
    for (const t of ["keyword", "literal", "builtin", "string", "comment", "number"]) {
      assert.match(code, new RegExp("\\.lc-hl-" + t + "\\s*\\{"), "缺少 .lc-hl-" + t + " 的样式");
    }
    // 高亮 token 在深色主题下要换值，否则浅色主题的深蓝/深绿在深底上糊成一片。
    assert.match(
      code,
      /\.dark[^{]*\{[^}]*--lc-hl-kw/,
      "深色主题没有重定义高亮 token（--lc-hl-*）",
    );

    // ---- 行号列：必须和文本层逐行对齐 ----
    // 最容易错的不是字号，是**行高**：让行号按内容撑高，浏览器会取整
    // （20.625px → 21px），每行差 0.375px，200 行就偏出 75px。
    // 所以行号必须显式 height，且这个 height 和文本层行高同源。
    const lineNo = /\.lc-line-no\s*\{([^}]*)\}/.exec(code);
    assert.ok(lineNo, "缺少 .lc-line-no：编辑器没有行号");
    assert.match(lineNo[1], /height:\s*calc\(/, "行号必须显式定高，否则逐行取整会累积漂移");
    assert.match(lineNo[1], /text-align:\s*right/, "行号要右对齐，否则个位数和三位数错开");
    assert.match(lineNo[1], /tabular-nums/, "行号要用等宽数字，否则每行宽度不同");
    // 字号行高必须是变量，行号列和文本层各写一份必然漂。
    assert.match(
      /\.lc-code-wrap\s*\{([^}]*)\}/.exec(code)[1],
      /--lc-code-fs:\s*[\d.]+px/,
      "字号变量要定义在 .lc-code-wrap 上：行号列是文本层的兄弟节点，定义在 .lc-code-skin 上继承不到",
    );
    assert.match(
      /\.lc-code-wrap\s*\{([^}]*)\}/.exec(code)[1],
      /--lc-code-lh:/,
      "行高变量要定义在 .lc-code-wrap 上",
    );
    // 行号列要能跟着纵向滚动：syncScroll 里写的是 .lc-gutter-inner 的 transform。
    assert.match(code, /\.lc-gutter-inner\s*\{[^}]*will-change:\s*transform/, ".lc-gutter-inner 要预留 transform");
    dispose();
  }

  // ---- 编辑器交互：Tab / 回车 / 括号配对 ----
  // 这些都在 src/lib/editor.mjs 里，单测覆盖了边界；这里只确认组件真的
  // 接上了它们——否则逻辑写得再好，用户按 Tab 还是跳焦点。
  {
    const head = fs.readFileSync(path.join(ROOT, "src", "main.head.js"), "utf8");
    const start = head.indexOf("function CodeEditor");
    assert.ok(start > 0, "找不到 CodeEditor");
    const rest = head.slice(start);
    const end = rest.indexOf("\nfunction MainTab");
    const body = end > 0 ? rest.slice(0, end) : rest;

    // 行号列必须渲染出来
    assert.match(body, /className:\s*"lc-gutter"/, "编辑器没有行号列");
    assert.match(body, /className:\s*"lc-line-no/, "行号列里没有逐行节点");
    // 当前行高亮
    assert.match(body, /is-active/, "行号没有当前行标记");
    // 键盘处理：这三个键少一个，体验就退化成裸 textarea
    assert.match(body, /onKeyDown/, "编辑器没挂 onKeyDown");
    assert.match(body, /ev\.key === "Tab"/, "没处理 Tab：不拦的话焦点会跳出编辑器");
    assert.match(body, /ev\.key === "Enter"/, "没处理回车：不能自动保持缩进");
    // preventDefault 必须有，否则 Tab 还是切焦点、回车还是插裸换行
    assert.match(body, /ev\.preventDefault\(\)/, "编辑器没有 preventDefault：默认行为会和新逻辑打架");
    // 光标复位：受控 textarea 改值后光标会跳到末尾，不显式设回去就白改
    assert.match(body, /setSelectionRange/, "编辑后没有复位光标：受控 textarea 会把光标甩到末尾");
    // 滚动同步要带上行号列，否则滚到后面行号不动
    assert.match(body, /lc-gutter-inner|linesRef/, "滚动时行号列没跟着走");
  }

  // ---- 代码补全 ----
  // 补全的候选与替换逻辑在 src/lib/complete.mjs（单测覆盖），这里只确认
  // 组件真的接上了：否则逻辑写得再好，打字时弹层也不会出现。
  {
    const head = fs.readFileSync(path.join(ROOT, "src", "main.head.js"), "utf8");
    const start = head.indexOf("function CodeEditor");
    assert.ok(start > 0, "找不到 CodeEditor");
    const rest = head.slice(start);
    const end = rest.indexOf("\nfunction MainTab");
    const body = end > 0 ? rest.slice(0, end) : rest;

    assert.match(body, /completions\(\{/, "编辑器没调 completions()：打字不会弹候选");
    assert.match(body, /applyCompletion\(/, "接受候选时没调 applyCompletion()");
    assert.match(body, /className:\s*"lc-comp"/, "没有补全弹层的容器");
    assert.match(body, /lc-comp-item/, "补全弹层里没有候选项");
    // 输入与光标移动都要重算：只在 onChange 里算的话，上下键挪了光标弹层会停在旧位置
    assert.match(body, /refreshCompletion\(ev\.target, true\)/, "输入后没重算候选");
    assert.match(body, /refreshCompletion\(ev\.target, false\)/, "光标移动后没重算候选");
    // 有弹层时 Tab 必须先接受候选，不然它会被缩进分支吃掉
    const tabIdx = body.indexOf('ev.key === "Tab"');
    const compIdx = body.indexOf("cur.items.length");
    assert.ok(compIdx > 0 && compIdx < tabIdx, "补全的按键处理必须排在 Tab 缩进之前");
    // mousedown + preventDefault：用 click 的话 textarea 先 blur、弹层已经关了
    assert.match(body, /onMouseDown:/, "候选项没用 mousedown：点选会被 blur 抢先关掉弹层");
    // 弹层位置要在渲染后量，事件里量拿到的是上一帧的 pre
    assert.match(body, /caretPointInPre/, "没有把光标坐标换算成弹层位置");
    // 定位必须走 useLayoutEffect：用 useEffect 会先画一帧旧坐标/隐藏态，
    // 用户看到的就是弹层「弹两下」。这是实测到过的 bug，钉死。
    assert.match(body, /R\.useLayoutEffect \|\| R\.useEffect/, "量光标必须用 useLayoutEffect：useEffect 会先画一帧旧位置");
    // 量出的 pos 要带上量测时的 caret，渲染时对不上就先藏起来。
    // 少了这个戳，候选变化时会拿上一帧的坐标画这一帧的文字。
    assert.match(body, /pos\.caret === comp\.caret/, "弹层没校验 pos 是否属于当前光标：会先在旧位置闪一下");
    // 方向键只改 index，**不能重建 comp 对象**：重建时漏掉 caret 会让上面的
    // 校验判不过，弹层被 visibility:hidden——候选项的高亮是对的，只看高亮
    // 永远测不出「按上下键没反应」。必须用 Object.assign 展开旧对象。
    const arrow = body.slice(body.indexOf('ev.key === "ArrowDown"'), body.indexOf("acceptCompletion(cur.index)"));
    assert.match(arrow, /Object\.assign\(\{\}, prev, \{ index:/, "方向键必须展开旧 comp 再改 index，不能重建对象");
    assert.ok(!/setComp\(\{\s*items:?\s*cur\.items/.test(arrow), "方向键重建了 comp 对象：caret 会丢，弹层被隐藏");
    // 键盘接受必须用当前高亮项，不能写死第一条：上下键选完却被忽略，
    // 用户会以为方向键坏了。这条静态检查抓的就是这种「接线错」的 bug。
    assert.match(body, /acceptCompletion\(cur\.index\)/, "Tab/Enter 应接受 cur.index，写死索引会忽略方向键");
    // 点选候选项要传被点的那个下标，不能统一用高亮项
    assert.match(body, /acceptCompletion\(i\)/, "点选候选项没按下标接受");
    // 中文输入法组字时，Enter/Tab/括号 是「上屏」「选候选」，不是编辑动作。
    // 宿主的 WebView 在 Chromium 上会派发合成期 keydown：不拦的话写中文注释
    // 按回车会凭空多一行缩进，按括号会吃掉候选。单测与截图都测不到。
    const kd = body.slice(body.indexOf("const onKeyDown ="), body.indexOf("const onKeyDown =") + 500);
    assert.match(kd, /if \(ev\.isComposing \|\| ev\.keyCode === 229\) return/, "编辑器按键处理没拦输入法合成期事件");
    // apply() 记下的 pending 只能由「值真的变了」的渲染来消费。文本没变时必须
    // 不记——否则空行上按 Tab 之后，下一次普通输入会把光标强行拉回旧位置（丢字）。
    const applyBody = body.slice(body.indexOf("const apply ="), body.indexOf("R.useEffect(() => {\n    const target = pending.current"));
    assert.match(
      applyBody,
      /if \(nextText !== value\) \{\s*pending\.current = caretRange/,
      "apply() 在文本没变时也记了 pending：空行按 Tab 后下一次输入光标会被拉回",
    );
    // start 迟到 resolve 时只能清理自己那一轮。调全局 cancelSolve() 会
    // solveSeq+1、置空 activeSolve 并 set({solving:false})——「停掉 → 立刻
    // 再解题」时被打断的恰好是刚启动的新一轮。
    const solveStart = head.indexOf("async function startSolve");
    const solveBody = head.slice(solveStart, head.indexOf("async function saveSolutionFile", solveStart));
    const lateAt = solveBody.indexOf("if (seq !== solveSeq || session.cancelled)");
    assert.ok(lateAt > 0, "找不到 startSolve 的迟到分支");
    const lateBranch = solveBody.slice(lateAt, lateAt + 400);
    assert.ok(
      !/cancelSolve\(ctx\)/.test(lateBranch),
      "startSolve 迟到分支调了全局 cancelSolve：会打断刚启动的新一轮",
    );
    assert.match(lateBranch, /session\.settled = true;/, "startSolve 迟到分支没有清理自己那一轮");
    // 题面/计划详情两条链路共用 detailSeq。没有它，快速点 A 再点 B 时
    // 网络的乱序回包会让页面显示 A 的题面配 B 的链接，判题请求里
    // slug 与 questionId 来自两道不同的题。
    assert.match(head, /let detailSeq = 0;/, "没有 detailSeq：题面与 slug 会错位");
    assert.match(
      head,
      /async function loadQuestion[\s\S]{0,900}?const mySeq = \+\+detailSeq;[\s\S]{0,900}?if \(mySeq !== detailSeq\) return;/,
      "loadQuestion 没有代际守卫：乱序回包会覆盖当前题面",
    );
    assert.match(
      head,
      /async function loadPlanDetail[\s\S]{0,600}?const mySeq = \+\+detailSeq;[\s\S]{0,600}?if \(mySeq !== detailSeq\) return;/,
      "loadPlanDetail 没有代际守卫",
    );
    assert.match(head, /detailSeq \+= 1;/, "dispose 没有作废在途的题面请求");

    const code = (await boot({ signedIn: true })).ctx.__css;
    const css = code.replace(/\/\*[\s\S]*?\*\//g, "");
    assert.match(css, /\.lc-comp\s*\{[^}]*position:\s*absolute/, "补全弹层要绝对定位在光标处");
    assert.match(css, /\.lc-comp\s*\{[^}]*z-index:\s*[1-9]/, "补全弹层会被 textarea 盖住");
  }

  // ---- 补全模块本身 ----
  // 这几条纯逻辑由 test/complete.test.mjs 覆盖；这里只钉住「模块被真的内联
  // 进产物」——库清单少写一项时，构建不会报错，运行时才 ReferenceError。
  {
    const main = fs.readFileSync(path.join(ROOT, "main.js"), "utf8");
    assert.match(main, /function insideCommentOrString\(/, "insideCommentOrString 没被内联进产物");
    assert.match(main, /function completions\(/, "completions 没被内联进产物");
    assert.match(main, /function applyCompletion\(/, "applyCompletion 没被内联进产物");
    // 方法名表和片段表已经删掉：候选只来自文中标识符与语言词表。
    // 留一条反向断言，免得哪天又被谁加回来——这两类没有类型推断撑着就是噪声。
    assert.ok(!/const METHODS = /.test(main), "METHODS 不该再进产物");
    assert.ok(!/const SNIPPETS = /.test(main), "SNIPPETS 不该再进产物");
    const libs = (await import("../plugin.libs.mjs")).default;
    assert.ok(libs.includes("complete"), "plugin.libs.mjs 少了 complete");
    // 依赖顺序：complete 用到 highlight 的 langConfig/tokenize，必须排在它后面
    assert.ok(libs.indexOf("highlight") < libs.indexOf("complete"), "complete 必须排在 highlight 之后");
  }

  // ---- 题目页左右分区 ----
  {
    const { ctx, dispose } = await boot({ signedIn: true });
    const code = (ctx.__css || "").replace(/\/\*[\s\S]*?\*\//g, "");
    const body = /\.lc-split-body\s*\{([^}]*)\}/.exec(code);
    assert.ok(body, "缺少 .lc-split-body：题目页没有左右分区");
    assert.match(body[1], /grid-template-columns/, ".lc-split-body 要用 grid 分两栏");
    // 两栏各自滚：滚动容器下移，整页不滚。少了这条读完题面编辑器就跟走了。
    const paneScroll = /\.lc-pane-scroll\s*\{([^}]*)\}/.exec(code);
    assert.ok(paneScroll, "缺少 .lc-pane-scroll：两栏不能各自滚动");
    assert.match(paneScroll[1], /overflow-y:\s*auto/, ".lc-pane-scroll 必须 overflow-y: auto");
    assert.match(paneScroll[1], /min-height:\s*0/, ".lc-pane-scroll 必须 min-height: 0");
    // 窄面板要折成上下堆叠，否则每栏只剩 380px。
    assert.match(
      code,
      /@media\s*\(max-width:\s*820px\)\s*\{[^}]*lc-split-body/,
      "缺窄屏折叠规则：800px 以下两栏会挤得读不动",
    );

    // ---- 两栏折叠：互斥靠「交换」，不是禁用按钮 ----
    // 用户要求「可以任意一栏折叠，但不能两栏同时折叠」。实现方式是单一
    // 折叠态 + 折另一栏时自动展开当前栏。如果哪天改成两个独立布尔，
    // 这里的两条 CSS 会同时命中，两栏都收成 44px，整页只剩两条竖条。
    assert.match(
      code,
      /\.lc-split-body\.is-desc-collapsed\s*\{[^}]*grid-template-columns/,
      "缺 .is-desc-collapsed 的列宽规则：折起来的题面栏没被收窄",
    );
    assert.match(
      code,
      /\.lc-split-body\.is-code-collapsed\s*\{[^}]*grid-template-columns/,
      "缺 .is-code-collapsed 的列宽规则：折起来的代码栏没被收窄",
    );
    // 收起的栏正文必须真的不显示。只收窄宽度会留下一条被裁掉一半的文字。
    assert.match(
      code,
      /\.lc-pane\.is-collapsed\s+\.lc-pane-scroll\s*\{[^}]*display:\s*none/,
      "折叠态必须隐藏 .lc-pane-scroll，否则收窄后还留着被裁半的文字",
    );
    // 竖排：44px 窄条里横排标题会被截断成「题目…」。
    assert.match(
      code,
      /\.lc-pane\.is-collapsed\s+\.lc-pane-toggle\s*\{[^}]*writing-mode:\s*vertical-rl/,
      "折叠后的栏头要竖排，否则 44px 宽放不下标题",
    );

    // ---- 栏头定高：两栏标题必须落在同一条水平线上 ----
    // 用户报「代码和题目描述顶部导航栏的高度不一样，看起来违和」。
    // 根因是栏头靠内边距撑高：左栏只有一个 12px 标题（约 36px），
    // 右栏多一个 36px 的下拉（约 58px），差 22px。
    // 改法是栏头写死 height，下拉在同一栏头里压到 28px。
    // 如果哪天把 height 换回 padding，左右两栏立刻又歪开。
    {
      const head = /\.lc-pane-head\s*\{([^}]*)\}/.exec(code);
      assert.ok(head, "缺少 .lc-pane-head：题目页没有栏头");
      assert.match(head[1], /height:\s*48px/, ".lc-pane-head 必须定高，否则两栏标题高度不齐");
      // 定高时必须配 box-sizing，否则 padding 会叠加到 height 上。
      assert.match(head[1], /box-sizing:\s*border-box/, ".lc-pane-head 定高必须配 box-sizing: border-box");
      assert.ok(
        !/padding:\s*12px\s+22px\s+10px/.test(head[1]),
        ".lc-pane-head 不能再用上下 padding 撑高：那正是两栏高度不一致的原因",
      );
      assert.match(
        code,
        /\.lc-pane-head\s+\.lc-dd-trigger\s*\{[^}]*height:\s*28px/,
        "栏头里的语言下拉要压到 28px，否则会把 48px 的栏头撑开",
      );
    }

    // ---- 单栏折叠后要自适应铺满 ----
    // 用户报「只剩代码或题目页时应该屏幕自适应」。两个具体的坑：
    //   1. .lc-page 是 flex 子项，margin:0 auto 会让 auto 外边距压过
    //      align-items:stretch，宽度退化成 shrink-to-fit——折叠掉一栏后
    //      整页塌成 471px 的窄条。必须显式 width:100%。
    //   2. 编辑器原来写死 height:400px，折叠后独占整屏仍只有 400px 高。
    {
      const page = /\.lc-page\s*\{([^}]*)\}/.exec(code);
      assert.ok(page, "缺少 .lc-page");
      assert.match(
        page[1],
        /width:\s*100%/,
        ".lc-page 必须 width:100%：flex 子项的 auto 外边距会压过 stretch，折叠后会塌成窄条",
      );
      assert.match(
        code,
        /\.lc-pane-code\s+\.lc-code-wrap\s*\{[^}]*flex:\s*1 1 auto/,
        "代码栏编辑器要吃满剩余高度（flex: 1 1 auto）",
      );
      const input = /\.lc-code-input\s*\{([^}]*)\}/.exec(code);
      assert.ok(input, "缺少 .lc-code-input");
      assert.match(input[1], /height:\s*100%/, ".lc-code-input 高度跟着容器走");
      assert.ok(
        !/height:\s*400px/.test(input[1]),
        ".lc-code-input 不能写死 400px：折叠后独占整屏还是只有 400px 高",
      );
      // 只剩题面一栏时放宽行宽，46em 在满屏宽度下窄得像一条竖带。
      // 限宽写在 .lc-desc-inner 这层共同父容器上，题面 / 错误横幅 / AI 解题区
      // 一起受约束。分开写在 .lc-md-desc 和 .lc-solve 上会各算各的：
      // 实测 .lc-md-desc 的 margin:0 auto 被后面同特异性的
      // .lc-md { margin: 8px 0 12px } 覆盖，题面左贴边而 AI 解题区居中，
      // 错开 19px（用户报「只有题目描述展开时 AI 解题没有自适应」）。
      assert.match(
        code,
        /\.lc-desc-inner\s*\{[^}]*max-width:\s*46em/,
        "题面栏限宽必须落在 .lc-desc-inner 上：分开写给 .lc-md-desc 会被 .lc-md 覆盖",
      );
      assert.match(
        code,
        /\.lc-desc-inner\s*\{[^}]*margin:\s*0 auto/,
        ".lc-desc-inner 要居中，否则满宽时内容全挤左边",
      );
      assert.match(
        code,
        /\.lc-split-body\.is-code-collapsed\s+\.lc-desc-inner\s*\{[^}]*max-width:\s*58em/,
        "只剩题面一栏时要放宽正文行宽",
      );
      // 限宽不能再单独挂在 .lc-solve 上：那正是两块对不齐的来源。
      assert.ok(
        !/\.lc-solve\s*\{[^}]*max-width/.test(code),
        ".lc-solve 不该单独限宽：它和题面各算各的，必然对不齐；统一交给 .lc-desc-inner",
      );
    }
    {
      const head = fs.readFileSync(path.join(ROOT, "src", "main.head.js"), "utf8");
      // 两条折叠规则都在 CSS 里，关键在于同一时刻只有一个类名会被加上。
      // 组件里只允许出现互斥的 set：折 A 时把 B 置 false。
      assert.match(
        head,
        /if\s*\(next\s*&&\s*snap\[other\]\)\s*\{\s*set\(\{\s*\[key\]:\s*true,\s*\[other\]:\s*false\s*\}\)/,
        "两栏折叠必须互斥：折这一栏时要显式把另一栏置 false",
      );
      assert.match(
        head,
        /function loadBrowsers[\s\S]{0,1400}?catch \{\s*(?:\/\/[^\n]*\n\s*)*if \(mySeq !== activateSeq\) return;\s*set\(\{ browsers: \[\], browsersLoaded: true \}\)/,
        "loadBrowsers 的 catch 绕过 activateSeq：旧探测失败会把新实例标成「已探测、无浏览器」",
      );
      // 所有 register* 的返回值都要存下来并在卸载时调用。另外四个插件一直
      // 是这么写的；这里漏了的话，重复 activate 会在设置侧栏出现重复入口。
      assert.match(head, /const uiDisposers = \[\];/, "没有收集 register* 的 disposer");
      const regs = head.match(/ctx\.ui\.register(?:Command|CenterTab|SidebarNav|SettingsSection)\(/g) || [];
      const pushed = head.match(/uiDisposers\.push\(ctx\.ui\.register/g) || [];
      assert.equal(
        pushed.length,
        regs.length,
        "有 register* 没把返回值推进 uiDisposers：" + regs.length + " 次注册、" + pushed.length + " 次收集",
      );
      assert.match(
        head,
        /for \(const d of uiDisposers\) \{[\s\S]{0,200}?typeof d === "function"[\s\S]{0,200}?d\(\);/,
        "卸载时没有逐个调用 register* 的 disposer",
      );
      // 换题复位：不复位的话上一题折了代码栏，下一题一进来就是半个页面。
      assert.match(
        head,
        /function loadQuestion[\s\S]{0,1400}?descCollapsed:\s*false,\s*codeCollapsed:\s*false/,
        "换题时必须把两栏折叠态复位",
      );
      // 切题必须作废在途的判题与 AI 解题。漏了这条，旧题的判题结果会画进
      // 新题的判题面板、旧题的题解会一行行写进新题，而新题因为 solving 仍是
      // true 连「解题」按钮都点不了——只在人连续切题时才暴露，单测测不到。
      assert.match(
        head,
        /function loadQuestion[\s\S]{0,400}?cancelJudge\(\);\s*cancelSolve\(ctx\);/,
        "切题时必须作废在途的判题与 AI 解题（cancelJudge + cancelSolve）",
      );
      // 官网原题链接：题解/测试用例只在官网有，插件里必须给出入口。
      assert.match(
        head,
        /href:\s*officialUrl,\s*target:\s*"_blank",\s*rel:\s*"noreferrer noopener"/,
        "题目页缺官网原题链接（要 <a target=_blank rel=noreferrer noopener>）",
      );
      assert.match(
        head,
        /officialUrl\s*=\s*"https:\/\/leetcode\.cn\/problems\/"/,
        "官网链接要指向 leetcode.cn 的题面地址",
      );
    }
    dispose();
  }

  // ---- 设置页的滚动**归宿主**，根节点不能套滚动骨架 ----
  // 用户报「设置页只有在旁边滑动时才能滑动」。根因是把中心面板那套
  // .lc-root{height:100%} + .lc-scroll{overflow-y:auto} 也套到了设置页上：
  // 宿主不限制设置面板高度，.lc-root 的 height:100% 退化成内容高度，
  // .lc-scroll 于是永远滚不动；但它仍是 overflow:auto，照样吞掉正文区的
  // 滚轮事件，只有两侧宿主自己的滚动区能滚。
  // 参照实现：.gt-settings / .wl-settings / cli 的 SettingsPanel 都是裸容器。
  {
    const head = fs.readFileSync(path.join(ROOT, "src", "main.head.js"), "utf8");
    const start = head.indexOf("function SettingsSection");
    assert.ok(start > 0, "找不到 SettingsSection");
    // 函数体到下一个顶层 function 为止
    const rest = head.slice(start);
    const end = rest.indexOf("\nfunction ", 1);
    const body = end > 0 ? rest.slice(0, end) : rest;
    assert.ok(
      !/className:\s*"lc-root"/.test(body),
      "设置页不能套 .lc-root 滚动骨架：宿主不限高，height:100% 会让内层 overflow 吞掉滚轮、却永远滚不动",
    );
    assert.ok(
      !/className:\s*"lc-scroll"/.test(body),
      "设置页不能套 .lc-scroll：设置面板的滚动归宿主",
    );
    assert.match(body, /className:\s*"lc-settings"/, "设置页根节点应该是 .lc-settings");
  }

  process.stdout.write("smoke ok\n");
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
