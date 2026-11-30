#!/usr/bin/env node
/**
 * 力扣登录脚本：起系统 Chrome（独立 profile + CDP），等用户登录后取 cookie。
 * 由插件落盘后经 exec:node 启动；零 npm 依赖（只用 ./mini-ws.mjs）。
 *
 * 用法：
 *   node login.mjs --profile <dir> --status <file> [--port 9411] [--chrome <path>] [--timeout 300000]
 *   node login.mjs --list-browsers                    列出本机检测到的浏览器
 *   node login.mjs --scan-dir <dir> [<dir>...]        在给定目录里找浏览器可执行文件
 *   node login.mjs --clean --profile <dir>            删掉登录用的浏览器 profile（退出登录）
 *
 * 状态文件 JSON：
 *   { phase: "starting"|"waiting"|"done"|"error"|"cancelled", ... }
 */
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MiniWS } from "./mini-ws.mjs";

function parseArgs(argv) {
  const out = {
    profile: "",
    status: "",
    port: 9411,
    chrome: "",
    timeout: 300000,
    prefer: [],
    listBrowsers: false,
    scanDirs: [],
    clean: false,
  };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    const next = argv[i + 1];
    if (a === "--profile" && next) {
      out.profile = next;
      i += 1;
    } else if (a === "--status" && next) {
      out.status = next;
      i += 1;
    } else if (a === "--port" && next) {
      out.port = Number(next) || 9411;
      i += 1;
    } else if (a === "--chrome" && next) {
      out.chrome = next;
      i += 1;
    } else if (a === "--timeout" && next) {
      out.timeout = Number(next) || 300000;
      i += 1;
    } else if (a === "--prefer" && next) {
      // 浏览器优先级列表，分号分隔的绝对路径
      out.prefer = next.split(";").map((s) => s.trim()).filter(Boolean);
      i += 1;
    } else if (a === "--list-browsers") {
      out.listBrowsers = true;
    } else if (a === "--clean") {
      out.clean = true;
    } else if (a === "--scan-dir") {
      // 后面可以跟多个目录，直到下一个 -- 开头为止
      let j = i + 1;
      while (j < argv.length && !String(argv[j]).startsWith("--")) {
        out.scanDirs.push(argv[j]);
        j += 1;
      }
      i = j - 1;
    }
  }
  return out;
}

function writeStatus(file, obj) {
  if (!file) return;
  const payload = JSON.stringify({ ...obj, at: new Date().toISOString() });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, payload, "utf8");
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function exists(p) {
  try {
    return Boolean(p) && fs.existsSync(p);
  } catch {
    return false;
  }
}

/** 列出本机所有可用的 Chromium 系浏览器，按优先级排序（Chrome > Edge > 其他）。 */
function detectBrowsers() {
  const found = [];
  const seen = new Set();
  const add = (name, p) => {
    if (!p || !exists(p)) return;
    const key = p.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ name, path: p });
  };
  const plat = process.platform;

  if (plat === "win32") {
    // 注册表是跨安装位置的权威来源
    for (const [exe, label] of [
      ["chrome.exe", "Google Chrome"],
      ["msedge.exe", "Microsoft Edge"],
      ["brave.exe", "Brave"],
      ["vivaldi.exe", "Vivaldi"],
    ]) {
      try {
        const out = execFileSync(
          "reg",
          ["query", `HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`, "/ve"],
          // 注册表键不存在时 reg 会往 stderr 写 ERROR 并把退出码设成 1；
          // 不吞掉 stderr 的话，这个错误会污染 --list-browsers 的 JSON 输出。
          { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
        );
        const m = out.match(/REG_SZ\s+(.+\.exe)/i);
        if (m) add(label, m[1].trim());
      } catch {
        /* ignore */
      }
    }
    const pf = process.env["PROGRAMFILES"] || "C:\\Program Files";
    const pf86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    const la = process.env.LOCALAPPDATA || "";
    add("Google Chrome", path.join(pf, "Google", "Chrome", "Application", "chrome.exe"));
    add("Google Chrome", path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"));
    add("Google Chrome", path.join(la, "Google", "Chrome", "Application", "chrome.exe"));
    add("Microsoft Edge", path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"));
    add("Microsoft Edge", path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"));
    add("Microsoft Edge", path.join(la, "Microsoft", "Edge", "Application", "msedge.exe"));
    add("Brave", path.join(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"));
    add("Vivaldi", path.join(la, "Vivaldi", "Application", "vivaldi.exe"));
  } else if (plat === "darwin") {
    add("Google Chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
    add("Microsoft Edge", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge");
    add("Chromium", "/Applications/Chromium.app/Contents/MacOS/Chromium");
    add("Brave", "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser");
    add("Vivaldi", "/Applications/Vivaldi.app/Contents/MacOS/Vivaldi");
  } else {
    for (const [bin, label] of [
      ["google-chrome", "Google Chrome"],
      ["google-chrome-stable", "Google Chrome"],
      ["chromium", "Chromium"],
      ["chromium-browser", "Chromium"],
      ["microsoft-edge", "Microsoft Edge"],
      ["brave-browser", "Brave"],
      ["vivaldi-stable", "Vivaldi"],
    ]) {
      try {
        const out = execFileSync("which", [bin], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
        add(label, out);
      } catch {
        /* ignore */
      }
    }
  }
  return found;
}

/** 在各个系统目录里找浏览器可执行文件。返回 [{name, path}]。 */
const BROWSER_EXES = (() => {
  const win = [
    ["chrome.exe", "Google Chrome"],
    ["msedge.exe", "Microsoft Edge"],
    ["brave.exe", "Brave"],
    ["vivaldi.exe", "Vivaldi"],
    ["chromium.exe", "Chromium"],
  ];
  const mac = [
    ["Google Chrome", "Google Chrome"],
    ["Microsoft Edge", "Microsoft Edge"],
    ["Brave Browser", "Brave"],
    ["Vivaldi", "Vivaldi"],
    ["Chromium", "Chromium"],
  ];
  const linux = [
    ["google-chrome", "Google Chrome"],
    ["google-chrome-stable", "Google Chrome"],
    ["chromium", "Chromium"],
    ["chromium-browser", "Chromium"],
    ["microsoft-edge", "Microsoft Edge"],
    ["brave-browser", "Brave"],
    ["vivaldi-stable", "Vivaldi"],
  ];
  const plat = process.platform;
  return plat === "win32" ? win : plat === "darwin" ? mac : linux;
})();

/**
 * 在用户指定的目录里递归找浏览器可执行文件。
 * 深度上限 4：Chrome 的布局是 App/Application/chrome.exe，
 * 再深就只是在扫无关文件了。
 */
function scanDirForBrowsers(dir, depth = 0, maxDepth = 4, out = []) {
  if (depth > maxDepth) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      // 跳过体积巨大且绝不会有浏览器的目录，避免扫整块磁盘。
      if (/^(node_modules|\.git|Windows|System32|SysWOW64)$/i.test(ent.name)) continue;
      scanDirForBrowsers(full, depth + 1, maxDepth, out);
      continue;
    }
    const hit = BROWSER_EXES.find(([exe]) => exe.toLowerCase() === ent.name.toLowerCase());
    if (hit) out.push({ name: hit[1], path: full });
    // macOS 的浏览器是 .app 包，真正的可执行文件在 Contents/MacOS 下，
    // 上面递归会自然走进去；这里再补一条直接命中 .app 的情况。
    if (process.platform === "darwin" && ent.name.endsWith(".app")) {
      const label = hit ? hit[1] : ent.name.replace(/\.app$/, "");
      const exe = path.join(full, "Contents", "MacOS", label);
      if (exists(exe)) out.push({ name: label, path: exe });
    }
  }
  return out;
}

function detectChrome(explicit, prefs) {
  if (explicit && exists(explicit)) return explicit;
  // 用户排过序的优先级列表优先：挑第一个还存在且是合法浏览器的
  if (Array.isArray(prefs)) {
    for (const p of prefs) {
      if (typeof p === "string" && exists(p)) return p;
    }
  }
  const list = detectBrowsers();
  return list.length ? list[0].path : "";
}

async function waitCdp(port, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const ver = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json());
      if (ver && ver.webSocketDebuggerUrl) return ver;
    } catch {
      /* retry */
    }
    await sleep(400);
  }
  return null;
}

async function listPages(port) {
  const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
  return Array.isArray(list) ? list : [];
}

async function main() {
  const args = parseArgs(process.argv);

  // 列出本机可用浏览器（设置页用来展示与排序），不需要 profile/status
  if (args.listBrowsers) {
    process.stdout.write(JSON.stringify({ ok: true, browsers: detectBrowsers() }) + "\n");
    process.exit(0);
  }

  // 在用户选的目录里找浏览器（对应设置页「选择文件夹」）
  if (args.scanDirs.length) {
    const found = [];
    const seen = new Set();
    for (const d of args.scanDirs) {
      for (const b of scanDirForBrowsers(d)) {
        const key = b.path.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        found.push(b);
      }
    }
    process.stdout.write(JSON.stringify({ ok: true, browsers: found }) + "\n");
    process.exit(0);
  }

  // 退出登录：把整份浏览器 profile 删掉。只删 auth 键不够——Chrome 的
  // Cookies 库还在里面，下次登录 readAuth() 会直接从残留 cookie 里取回
  // 登录态，用户会看到「已退出」但实际从未退出。
  if (args.clean) {
    if (!args.profile) {
      process.stdout.write(JSON.stringify({ ok: false, message: "缺少 --profile" }) + "\n");
      process.exit(2);
    }
    let removed = false;
    try {
      if (fs.existsSync(args.profile)) {
        fs.rmSync(args.profile, { recursive: true, force: true });
        removed = true;
      }
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      process.stdout.write(JSON.stringify({ ok: false, message: "删除 profile 失败：" + msg }) + "\n");
      process.exit(1);
    }
    process.stdout.write(JSON.stringify({ ok: true, removed }) + "\n");
    process.exit(0);
  }

  if (!args.profile || !args.status) {
    writeStatus(args.status || path.join(os.tmpdir(), "lc-login-status.json"), {
      phase: "error",
      ok: false,
      message: "缺少 --profile 或 --status",
    });
    process.exit(2);
  }

  const chrome = detectChrome(args.chrome, args.prefer);
  if (!chrome) {
    writeStatus(args.status, {
      phase: "error",
      ok: false,
      message: "未找到 Chrome / Edge。请在设置里填写浏览器路径。",
    });
    process.exit(3);
  }

  fs.mkdirSync(args.profile, { recursive: true });

  let proc = null;
  let exitInfo = null;

  const probeExisting = async () => {
    const ver = await waitCdp(args.port, 1200);
    if (!ver) return null;
    const pages = await listPages(args.port).catch(() => []);
    return pages.find((t) => t.type === "page" && t.webSocketDebuggerUrl) || null;
  };

  // 上次脚本异常退出可能留下一个还开着调试端口的浏览器。它的 profile 会锁住，
  // 直接起新的会失败，所以先把它关掉。注意：这里关的是「我们自己那个 profile 起的」，
  // 因为调试端口是我们独占的。
  const stale = await probeExisting();
  if (stale) {
    try {
      const ws0 = new MiniWS(stale.webSocketDebuggerUrl);
      await ws0.connect();
      await new Promise((resolve) => {
        ws0.send(JSON.stringify({ id: 1, method: "Browser.close" }));
        setTimeout(resolve, 1500);
      });
      ws0.close();
    } catch {
      /* 关不掉就继续，起新的会自己报冲突 */
    }
    await sleep(800);
  }

  writeStatus(args.status, { phase: "starting", message: "正在启动浏览器…" });
  proc = spawn(
    chrome,
    [
      `--remote-debugging-port=${args.port}`,
      `--user-data-dir=${args.profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--window-size=1100,800",
      "https://leetcode.cn/accounts/login/",
    ],
    { detached: true, stdio: "ignore" },
  );
  // 浏览器启动即退出（profile 被占用、可执行文件损坏）时，不能干等超时后报
  // 「登录超时」——用户完全看不出真实原因。留住退出信息供后面判定与报错。
  proc.on("exit", (code, signal) => {
    exitInfo = { code, signal };
  });
  proc.on("error", (err) => {
    exitInfo = { code: null, signal: null, message: err && err.message ? err.message : String(err) };
  });
  proc.unref();

  const ver = await waitCdp(args.port, 30000);
  if (!ver) {
    writeStatus(args.status, {
      phase: "error",
      ok: false,
      message: exitInfo
        ? `浏览器启动失败（退出码 ${exitInfo.code}${exitInfo.message ? "：" + exitInfo.message : ""}）`
        : "浏览器调试端口未就绪",
    });
    process.exit(4);
  }

  let page = await probeExisting();
  if (!page) {
    await sleep(1000);
    page = await probeExisting();
  }
  if (!page) {
    writeStatus(args.status, { phase: "error", ok: false, message: "找不到浏览器页面目标" });
    process.exit(5);
  }

  const ws = new MiniWS(page.webSocketDebuggerUrl);
  await ws.connect();

  let id = 0;
  const pending = new Map();
  ws.onMessage((t) => {
    let d;
    try {
      d = JSON.parse(t);
    } catch {
      return;
    }
    if (d && pending.has(d.id)) {
      pending.get(d.id)(d);
      pending.delete(d.id);
    }
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const mid = ++id;
      const timer = setTimeout(() => {
        pending.delete(mid);
        reject(new Error("CDP timeout: " + method));
      }, 15000);
      pending.set(mid, (d) => {
        clearTimeout(timer);
        resolve(d);
      });
      ws.send(JSON.stringify({ id: mid, method, params }));
    });

  await send("Network.enable");

  const readAuth = async () => {
    const r = await send("Network.getCookies", { urls: ["https://leetcode.cn"] });
    const cookies = (r && r.result && r.result.cookies) || [];
    const session = cookies.find((c) => c.name === "LEETCODE_SESSION");
    const csrf = cookies.find((c) => c.name === "csrftoken");
    if (!session || !session.value) return null;
    // 这个 header 只用于本次的自检请求，不写进状态文件。
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const gql = await fetch("https://leetcode.cn/graphql/", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookieHeader,
        Referer: "https://leetcode.cn/",
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      },
      body: JSON.stringify({ query: "query{userStatus{isSignedIn username}}" }),
    }).then((res) => res.json());
    const st = gql && gql.data && gql.data.userStatus;
    if (st && st.isSignedIn) {
      // 不返回完整 cookieHeader：它会被写进 login-status.json 落盘，而那个文件
      // 只是「子进程 → 插件」的中转。里面除了 session/csrf 还有一堆域内 cookie，
      // 插件侧本来就能用 buildCookieHeader(session, csrf) 自己拼，没必要过磁盘。
      return {
        username: st.username || "",
        session: session.value,
        csrf: csrf ? csrf.value : "",
      };
    }
    return null;
  };

  // profile 里已有登录态：直接取 cookie，关掉浏览器。
  const existing = await readAuth();
  if (existing) {
    writeStatus(args.status, { phase: "done", ok: true, ...existing });
    ws.close();
    if (proc) {
      try {
        process.kill(proc.pid);
      } catch {
        /* ignore */
      }
    }
    process.stdout.write(JSON.stringify({ ok: true, username: existing.username }) + "\n");
    process.exit(0);
  }

  writeStatus(args.status, {
    phase: "waiting",
    message: "请在打开的浏览器中完成力扣登录（含滑块）",
  });

  const deadline = Date.now() + args.timeout;
  // 刚启动时 CDP 可能只有 service_worker、或暂时一个 page 都没有；浏览器开窗本身也要时间。
  // 所以「探测不到 page」必须连续多次才算用户关窗，不能一次就判取消。
  const MISS_LIMIT = 5;
  let missStreak = 0;
  let lastAlive = null;
  while (Date.now() < deadline) {
    await sleep(2500);
    // 先看浏览器进程：真的挂了和用户关窗是两回事，报错必须分开。
    if (exitInfo && exitInfo.code !== null && exitInfo.code !== 0) {
      writeStatus(args.status, {
        phase: "error",
        ok: false,
        message: `浏览器已退出（退出码 ${exitInfo.code}）`,
      });
      ws.close();
      process.exit(6);
    }
    try {
      const live = await listPages(args.port);
      if (live.some((t) => t.type === "page")) {
        missStreak = 0;
        lastAlive = "page";
      } else {
        missStreak += 1;
        lastAlive = "no-page";
      }
    } catch {
      // 端口连不上：可能是浏览器正在退出，也可能是临时抖动。同样给宽限。
      missStreak += 1;
      lastAlive = "unreachable";
    }
    if (missStreak >= MISS_LIMIT) {
      if (lastAlive === "unreachable" && exitInfo) {
        writeStatus(args.status, {
          phase: "error",
          ok: false,
          message: `浏览器已退出（退出码 ${exitInfo.code}）`,
        });
      } else {
        writeStatus(args.status, { phase: "cancelled", ok: false, message: "登录已取消（浏览器已关闭）" });
      }
      ws.close();
      process.exit(1);
    }
    try {
      const auth = await readAuth();
      if (auth) {
        // 登录成功：cookie 交给插件保存，浏览器立刻关掉。
        // 留着窗口只会让用户每次都要手动关，没有任何收益。
        writeStatus(args.status, { phase: "done", ok: true, ...auth });
        ws.close();
        if (proc) {
          try {
            process.kill(proc.pid);
          } catch {
            /* ignore */
          }
        }
        process.stdout.write(JSON.stringify({ ok: true, username: auth.username }) + "\n");
        process.exit(0);
      }
    } catch {
      /* 网络抖动，继续等 */
    }
  }

  ws.close();
  if (proc) {
    try {
      process.kill(proc.pid);
    } catch {
      /* ignore */
    }
  }
  writeStatus(args.status, { phase: "error", ok: false, message: "登录超时，请重试" });
  process.exit(1);
}

main().catch((err) => {
  const msg = err && err.message ? err.message : String(err);
  try {
    const args = parseArgs(process.argv);
    writeStatus(args.status, { phase: "error", ok: false, message: msg });
  } catch {
    /* ignore */
  }
  process.stderr.write(msg + "\n");
  process.exit(1);
});
