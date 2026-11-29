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
npm run check        # build + 单测 + 冒烟 + validate
npm run preview      # 把中心面板三个视图渲染成 .preview/preview.png（不连网）
npm run live:check   # 打真实接口（需已登录；不进 CI）
```

`main.js` 是构建产物，需提交进仓库。改 `src/` 或 `scripts/login.mjs` / `mini-ws.mjs` 后请重新 `npm run build`。

**`preview` 为什么要有**：宿主要装完才能看界面，而视觉问题（字号、配色、间距、
深色主题下的底色）单测和冒烟都查不出来。它用 `main.js` 里的真实组件 + 真实 CSS，
配上真实形状的假数据（走 `ctx.bridge.invoke` 的 mock，不连网），一次渲染出
计划列表 / 计划详情 / 题目详情 / 登录门，外加浅色与深色两套。改样式前先看它，
比反复安装卸载快得多。

**`live:check` 为什么必须有**：单测只能校验「我们写了什么」，校验不了「服务端认不认」。
GraphQL 的字段名变更在本地永远测不出来——2026-11-29 用户报的
`Cannot query field "nameTranslated" on type "TopicTagNode"` 就是这样漏过去的，
而那条错误会让整个计划拉取返回 HTTP 400。它用插件已保存的登录态把四条查询与
判题链路各打一遍，接口一变就能立刻定位到是哪个查询、哪个字段。

顺带一个容易写错的点：`topicTags` 的中文字段名**按节点类型相反**——题目详情是
`TopicTagNode` 用 `translatedName`，计划详情是 `CommonTagNode` 用 `nameTranslated`，
写反哪一边都直接 400。`test/graphql.test.mjs` 有一条测试钉住这个契约。

## 权限

见 `manifest.json`：`network:leetcode.cn`、`exec:node`、`agent`、`storage`、`plugin.storage` 等。

## 许可

MIT
