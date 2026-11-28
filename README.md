# 力扣学习计划（CC GUI 插件）

在 CC GUI 里登录力扣账号，查看**我的学习计划与每题进度**，浏览题面与代码模板，并一键让本机 AI 解题。

## 安装

1. CC GUI 侧边栏「插件」→「从本地目录安装」
2. 选中本目录（含 `manifest.json` 的那一层）
3. 打开设置页「力扣学习计划」→「登录力扣」

改代码后再次「从本地目录安装」即可热重载（同一 `id` 覆盖）。

## 功能

- **登录**：启动系统 Chrome / Edge（独立 profile），在真实浏览器里完成登录与滑块，经 CDP 读取 `LEETCODE_SESSION`
- **我的计划**：进行中 / 历史，进度条与下一题
- **计划详情**：分组、按状态/难度/关键词筛选
- **题面**：安全渲染（不用 `innerHTML`）+ 多语言代码模板
- **AI 解题**：`ctx.agent.start` 后台生成；可复制 / 写入插件目录；**不自动提交**

## 开发

```bash
npm install
npm run check   # build + 单测 + 冒烟 + validate
```

`main.js` 是构建产物，需提交进仓库。改 `src/` 或 `scripts/login.mjs` / `mini-ws.mjs` 后请重新 `npm run build`。

## 权限

见 `manifest.json`：`network:leetcode.cn`、`exec:node`、`agent`、`storage`、`plugin.storage` 等。

## 许可

MIT
