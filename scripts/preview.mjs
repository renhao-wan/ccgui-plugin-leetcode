// 力扣中心面板预览：把三个视图用真实组件 + 真实 CSS 渲染成静态 HTML，供肉眼核对。
// 不连网、不依赖宿主，只在开发时用。
//
//   node scripts/preview.mjs          # 生成 .preview/index.html
//   node scripts/preview.mjs --shot   # 顺便用 headless Chrome 截图
//
// 数据全部走 ctx.bridge.invoke 的 mock，形状照抄线上真实响应
// （用 scripts/live-check.mjs 打出来的那些）。
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const OUT_DIR = path.join(ROOT, ".preview");
const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";

// CSS 不能从 main.js 里正则抠文本——那是一段模板字符串，运行时才插值：
//   ${settingsCss("lc", …)} / ${markdownCss(…)} / ${toastCss(…)}
// 抠出来的仍然是这些占位符本身，预览就少了设置骨架、Markdown、Toast 三层样式。
// 正确做法是让 activate() 调 ctx.theme.injectCss，把求值后的字符串接住。
let css = "";

/* ---------------- 极简 React 替身 ---------------- */

function esc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function render(node) {
  if (node == null || node === false) return "";
  if (typeof node === "string" || typeof node === "number") return esc(node);
  if (Array.isArray(node)) return node.map(render).join("");
  let { type, props, children } = node;
  props = props || {};
  children = children || [];
  if (typeof type === "function") return render(type(Object.assign({}, props, { children })));
  const kids = children.map(render).join("");
  if (type === "input") {
    return `<input class="${esc(props.className || "")}" value="${esc(props.value ?? "")}" placeholder="${esc(props.placeholder || "")}" ${props.type ? `type="${esc(props.type)}"` : ""} />`;
  }
  if (type === "textarea") {
    return `<textarea class="${esc(props.className || "")}" placeholder="${esc(props.placeholder || "")}" aria-label="${esc(props["aria-label"] || "")}">${esc(props.value ?? "")}</textarea>`;
  }
  if (type === "style") return "";
  const attrs = [];
  if (props.className) attrs.push(`class="${esc(props.className)}"`);
  if (props.title) attrs.push(`title="${esc(props.title)}"`);
  if (props.disabled) attrs.push("disabled");
  if (props.role) attrs.push(`role="${esc(props.role)}"`);
  if (props["aria-label"]) attrs.push(`aria-label="${esc(props["aria-label"])}"`);
  if (props["aria-pressed"] != null) attrs.push(`aria-pressed="${esc(props["aria-pressed"])}"`);
  return `<${type}${attrs.length ? " " + attrs.join(" ") : ""}>${kids}</${type}>`;
}

const pendingEffects = [];
const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (init) => [typeof init === "function" ? init() : init, () => {}],
  useEffect: (fn) => { pendingEffects.push(fn); },
  useMemo: (fn) => fn(),
  useCallback: (fn) => fn(),
  useRef: (init) => ({ current: init === undefined ? null : init }),
  useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
};

/* ---------------- 真实形状的假数据 ---------------- */

const USER_STATUS = { isSignedIn: true, username: "wanrenhao", isPremium: false, isVerified: true, avatar: "" };

const PLANS = [
  { id: "x84ldy3c", plan: { slug: "top-100-liked", name: "LeetCode 热题 100", questionNum: 100, premiumOnly: false, onGoing: true },
    finishedQuestionNum: 53, nextQuestionInfo: { nextQuestion: { questionFrontendId: "76", title: "Minimum Window Substring" } } },
  { id: "y92kdm4e", plan: { slug: "top-interview-150", name: "面试经典 150 题", questionNum: 150, premiumOnly: false, onGoing: true },
    finishedQuestionNum: 47, nextQuestionInfo: { nextQuestion: { questionFrontendId: "88", title: "Merge Sorted Array" } } },
  { id: "z11pqr7t", plan: { slug: "java-interview", name: "Java 面试突击计划", questionNum: 60, premiumOnly: true, onGoing: true },
    finishedQuestionNum: 12, nextQuestionInfo: null },
];

const PLAN_DETAIL = {
  slug: "top-100-liked", name: "LeetCode 热题 100", highlight: "力扣最受刷题发烧友欢迎的 100 道题", premiumOnly: false,
  planSubGroups: [
    { slug: "g1", name: "哈希", questionNum: 3, questions: [
      { titleSlug: "two-sum", title: "Two Sum", translatedTitle: "两数之和", questionFrontendId: "1", difficulty: "EASY", status: "PAST_SOLVED" },
      { titleSlug: "group-anagrams", title: "Group Anagrams", translatedTitle: "字母异位词分组", questionFrontendId: "49", difficulty: "MEDIUM", status: "TO_DO" },
      { titleSlug: "longest-consecutive-sequence", title: "Longest Consecutive Sequence", translatedTitle: "最长连续序列", questionFrontendId: "128", difficulty: "MEDIUM", status: "TO_DO" },
    ]},
    { slug: "g2", name: "双指针", questionNum: 2, questions: [
      { titleSlug: "move-zeroes", title: "Move Zeroes", translatedTitle: "移动零", questionFrontendId: "283", difficulty: "EASY", status: "TO_DO" },
      { titleSlug: "trapping-rain-water", title: "Trapping Rain Water", translatedTitle: "接雨水", questionFrontendId: "42", difficulty: "HARD", status: "TO_DO" },
    ]},
  ],
};

const QUESTION = {
  questionId: 1, questionFrontendId: "1", title: "Two Sum", translatedTitle: "两数之和", difficulty: "EASY",
  content: "<p>Given an array of integers nums and an integer target, return indices of the two numbers such that they add up to target.</p>",
  translatedContent: "<p>给定一个整数数组 <code>nums</code> 和一个整数目标值 <code>target</code>，请你在该数组中找出和为目标值 <code>target</code> 的那两个整数，并返回它们的数组下标。</p><p>你可以假设每种输入只会对应一个答案，但是数组中同一个元素在答案里不能重复出现。</p><p>你可以按任意顺序返回答案。</p>",
  codeSnippets: [
    { lang: "Python3", langSlug: "python3", code: "class Solution:\n    def twoSum(self, nums: List[int], target: int) -> List[int]:\n        pass" },
    { lang: "Java", langSlug: "java", code: "class Solution {\n\n}" },
  ],
  sampleTestCase: "[2,7,11,15]\n9",
  exampleTestcases: "[2,7,11,15]\n9",
  metaData: "{}",
  enableRunCode: true, stats: "{}", likes: 21561, dislikes: 800,
  topicTags: [{ name: "Array", translatedName: "数组", slug: "array" }, { name: "Hash Table", translatedName: "哈希表", slug: "hash-table" }],
};

function gqlMock(body) {
  const q = String((body && body.query) || "");
  if (/userStatus/.test(q)) return { data: { userStatus: USER_STATUS } };
  if (/studyPlanV2UserProgresses/.test(q)) {
    return { data: { studyPlanV2UserProgresses: { hasMore: false, total: PLANS.length, planUserProgresses: PLANS } } };
  }
  if (/studyPlanV2Detail/.test(q)) return { data: { studyPlanV2Detail: PLAN_DETAIL } };
  if (/getQuestionDetail/.test(q)) return { data: { question: QUESTION } };
  return { data: {} };
}

/* ---------------- 宿主替身 ---------------- */

const listeners = new Map();
const host = { sdkVersion: "0.3.26", appVersion: "1.2.5", locale: "zh-CN", isWeb: false };

function makeCtx() {
  return {
    react: fakeReact,
    pluginId: "leetcode",
    version: "0.1.0",
    host,
    theme: { injectCss: (text) => { css = text; return () => {}; }, setTokens: () => () => {} },
    storage: {
      get: async (k) => (k === "auth" ? { session: "s", csrf: "c", cookieHeader: "x=y", username: "wanrenhao" } : null),
      set: async () => {}, delete: async () => {},
    },
    documentStorage: {
      getLocation: async () => ({ kind: "data", path: "C:/Users/you/.ccgui-next/plugin-data/leetcode" }),
      readText: async () => null, writeTextAtomic: async () => ({ version: "1" }),
      remove: async () => {}, list: async () => [],
    },
    bridge: {
      invoke: async (name, payload) => {
        if (name !== "plugin_http_request") return { status: 200, body: "{}" };
        const url = String(payload && payload.url || "");
        if (/\/graphql/.test(url)) {
          const body = JSON.parse(payload.body || "{}");
          return { status: 200, body: JSON.stringify(gqlMock(body)) };
        }
        return { status: 200, body: "{}" };
      },
    },
    ui: {
      registerCenterTab: (d) => { registered.tab = d; return () => {}; },
      registerSidebarNav: (d) => { registered.nav = d; return () => {}; },
      registerSettingsSection: (d) => { registered.settings = d; return () => {}; },
      registerCommand: () => () => {},
      openCenterTab: () => {}, openSettings: () => {},
    },
    events: { on: (ch, fn) => { if (!listeners.has(ch)) listeners.set(ch, new Set()); listeners.get(ch).add(fn); return () => {}; }, emit: () => {} },
    agent: { start: () => ({}) },
    assets: { directory: async () => "" },
    workspace: { getMetadata: async () => ({}) },
    exec: { spawn: async () => ({}) },
    log: { info: () => {}, warn: () => {}, error: () => {} },
  };
}

const registered = {};
const MODULE_URL = "file:///" + path.join(ROOT, "main.js").replace(/\\/g, "/");

// 用 query 串复用一个模块的新实例：登录门要的是「没有登录态」的 store，
// 而 store 是模块私有的，改不了。重新 import 一次最干净。
async function boot(ctx, tag) {
  pendingEffects.splice(0);
  const mod = await import(tag ? MODULE_URL + "?" + tag : MODULE_URL);
  const activate = mod.default || mod.activate;
  await activate(ctx);
  await new Promise((r) => setTimeout(r, 1500));
  if (!registered.tab) throw new Error("没有注册中心面板");
  return registered.tab.component;
}

const Component = await boot(makeCtx());

function expand(node) {
  if (Array.isArray(node)) return node.map(expand);
  if (!node || typeof node !== "object") return node;
  if (typeof node.type === "function") {
    const props = Object.assign({}, node.props || {}, { children: node.children || [] });
    return expand(node.type(props));
  }
  return Object.assign({}, node, { children: (node.children || []).map(expand) });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 真实 React 里 view 切换靠 set()，我们的假 store 每次 render 都读最新快照，
// 所以「多渲染几轮 + 每轮之间留时间给异步请求」就能让数据自然流进来。
async function renderOnce(settleMs = 600) {
  pendingEffects.splice(0);
  expand(fakeReact.createElement(Component, {}));
  const fx = pendingEffects.splice(0);
  for (const fn of fx) fn();
  await sleep(settleMs);
  // 数据落进 store 后，effect 可能还要再跑一轮（比如详情页首次拿到数据后算分组）
  pendingEffects.splice(0);
  expand(fakeReact.createElement(Component, {}));
  for (const fn of pendingEffects.splice(0)) fn();
  await sleep(120);
  return render(expand(fakeReact.createElement(Component, {})));
}

fs.mkdirSync(OUT_DIR, { recursive: true });

// 三个视图：视图切换靠 set()，但 set 是模块内的。用点击真实按钮的方式切换最稳：
// 计划列表 → 点第一张卡片进详情，详情 → 点第一行题目进题面。
function findAll(node, pred, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) { for (const n of node) findAll(n, pred, out); return out; }
  if (pred(node)) out.push(node);
  for (const c of node.children || []) findAll(c, pred, out);
  return out;
}

const htmlParts = [];
let tree = await renderOnce();
htmlParts.push({ name: "计划列表", html: tree });

// 进计划详情：点第一张 lc-card
{
  const cards = findAll(expand(fakeReact.createElement(Component, {})), (n) => n.props && String(n.props.className || "").includes("lc-card"));
  if (cards[0] && cards[0].props.onClick) {
    cards[0].props.onClick();
    tree = await renderOnce();
    htmlParts.push({ name: "计划详情", html: tree });
  }
}

// 进题面：点第一行 lc-qrow
{
  const rows = findAll(expand(fakeReact.createElement(Component, {})), (n) => n.props && String(n.props.className || "").includes("lc-qrow"));
  if (rows[0] && rows[0].props.onClick) {
    rows[0].props.onClick();
    tree = await renderOnce();
    htmlParts.push({ name: "题目详情", html: tree });
  }
}

// 登录门：另起一个模块实例，storage 里没有 auth。
let gateHtml = "";
{
  const noAuthCtx = makeCtx();
  noAuthCtx.storage.get = async () => null;
  const GateComponent = await boot(noAuthCtx, "noauth");
  pendingEffects.splice(0);
  expand(fakeReact.createElement(GateComponent, {}));
  for (const fn of pendingEffects.splice(0)) fn();
  await sleep(300);
  gateHtml = render(expand(fakeReact.createElement(GateComponent, {})));
}

const page = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>力扣中心面板预览</title>
<style>
html, body { margin: 0; padding: 0; }
body { background: #eef0f3; font-family: -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
${css}
.frame { max-width: 880px; margin: 24px auto; border: 1px solid #dcdee2; border-radius: 12px; background: #fff; overflow: hidden; box-shadow: 0 1px 3px rgba(0,0,0,.06); }
.frame-label { padding: 9px 16px; font-size: 12px; color: #6b7280; border-bottom: 1px solid #ececf0; background: #f7f8fa; letter-spacing: .02em; }
/* 宿主给中心面板的高度是固定的（trending / workspace-config 都靠
   .xx-root 自己 height:100% + overflow:hidden + 内层滚动区）。
   预览里把这一层模拟出来——否则本机看着完整、装进宿主就被裁掉。
   data-h 让每一帧可以用不同高度：矮的那一帧专门验滚动是否真的生效。 */
.frame-body { padding: 0; height: 760px; display: flex; flex-direction: column; overflow: hidden; }
.frame-body > * { flex: 1; min-height: 0; }
.frame-body[data-h="short"] { height: 300px; }
/* 深色主题：宿主会在根节点挂 .dark，这里照样复现一遍 */
.frame.is-dark { background: #17191c; border-color: #2a2d32; }
.frame.is-dark .frame-label { background: #1d2024; color: #a3a7ad; border-bottom-color: #2a2d32; }
.dark { color: #f2f3f5; background: #17191c; }
</style></head>
<body>
${htmlParts.map((v) => `<div class="frame"><div class="frame-label">${esc(v.name)}</div><div class="frame-body">${v.html}</div></div>`).join("\n")}
<div class="frame is-dark"><div class="frame-label">计划列表 · 深色</div><div class="frame-body dark">${htmlParts[0].html}</div></div>
<div class="frame is-dark"><div class="frame-label">题目详情 · 深色</div><div class="frame-body dark">${htmlParts[2].html}</div></div>
<div class="frame"><div class="frame-label">登录门</div><div class="frame-body">${gateHtml}</div></div>
<div class="frame"><div class="frame-label">计划详情 · 矮面板（验滚动：应能看到部分内容被裁、可滚动）</div><div class="frame-body" data-h="short">${htmlParts[1].html}</div></div>
<div class="frame"><div class="frame-label">题目详情 · 矮面板</div><div class="frame-body" data-h="short">${htmlParts[2].html}</div></div>
</body></html>`;

const outFile = path.join(OUT_DIR, "index.html");
fs.writeFileSync(outFile, page, "utf8");
console.log("wrote " + outFile);

if (process.argv.includes("--shot")) {
  const png = path.join(OUT_DIR, "preview.png");
  execFileSync(CHROME, [
    "--headless=new", "--disable-gpu", "--hide-scrollbars",
    "--window-size=960,3200",
    "--screenshot=" + png,
    "file:///" + outFile.replace(/\\/g, "/"),
  ], { stdio: "ignore" });
  console.log("wrote " + png);
}
