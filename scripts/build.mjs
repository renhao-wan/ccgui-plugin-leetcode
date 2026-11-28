#!/usr/bin/env node
/**
 * 把 plugin.libs.mjs 声明的库、以及 login/mini-ws 源码内联进 src/main.head.js，
 * 产出可分发的单文件 main.js。
 *
 * - 库：剥 export / 兄弟 import，拼进 /*__LIB_SOURCE__*\/ 标记区
 * - 登录脚本：整文件 JSON.stringify 成常量，替换 /*__LOGIN_SOURCE__*\/ 与
 *   /*__MINI_WS_SOURCE__*\/。这两份**运行时要落盘成独立文件**再瘦启动，
 *   所以它们之间的 import 必须原样保留（stripImports: false）。
 *
 * 库清单与 validate-manifest.mjs 共用 plugin.libs.mjs，不会漂开。
 * 骨架在 ccgui-plugin-shared/build-lib 里，六插件共用一份。
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildPlugin } from "ccgui-plugin-shared/build-lib";
import spec from "../plugin.libs.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const { bytes, md5 } = buildPlugin({
  root: ROOT,
  libs: spec,
  scripts: [
    {
      marker: "/*__MINI_WS_SOURCE__*/",
      file: "scripts/mini-ws.mjs",
      constName: "MINI_WS_SOURCE",
      // 落盘后 login.mjs 要 import 它，import 必须原样保留。
      stripImports: false,
    },
    {
      marker: "/*__LOGIN_SOURCE__*/",
      file: "scripts/login.mjs",
      constName: "LOGIN_SOURCE",
      stripImports: false,
    },
  ],
  hash: true,
});
process.stdout.write("main.js " + bytes + " bytes md5=" + md5 + "\n");
