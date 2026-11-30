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
    // PageFrame 自己内部那一处是唯一允许出现的 lc-page。
    const head = fs.readFileSync(path.join(ROOT, "src", "main.head.js"), "utf8");
    const pageUses = (head.match(/className:\s*"lc-page"/g) || []).length;
    assert.equal(pageUses, 1, "不要直接写 className: 'lc-page'，用 PageFrame 包一层滚动骨架");
    dispose();
  }

  process.stdout.write("smoke ok\n");
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
