#!/usr/bin/env node
// 力扣学习计划的插件自检。
// 通用规则在 ccgui-plugin-shared/validate-core，六插件共用一份。
// 库清单读 plugin.libs.mjs，与 build.mjs 是同一份。
import { runValidateCli } from "ccgui-plugin-shared/validate-core";

runValidateCli(import.meta.url, {
  libSpec: "plugin.libs.mjs",
  // 两个运行时落盘的脚本：不参与 bundle 自检，只能在这里确认存在。
  required: ["src/main.head.js", "scripts/login.mjs", "scripts/mini-ws.mjs"],
  extra({ read, fail }) {
    const head = read("src/main.head.js");
    if (!head.includes("/*__LOGIN_SOURCE__*/") || !head.includes("/*__MINI_WS_SOURCE__*/")) {
      fail("main.head.js 缺少 LOGIN / MINI_WS 内联标记");
    }
  },
}).then((r) => process.exit(r.code));
