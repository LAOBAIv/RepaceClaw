# Phase1 Git 协作规则

## 分支模型
- `main`：只放已验证、可发布的代码，不接受直接推送。
- `feat/phase1-bu`：Phase1 BU 集成分支，汇总各模块 PR，验证通过后再合入 `main`。
- 模块分支：`feat/phase1-server`（服务端）、`feat/phase1-pc`（PC）、`feat/phase1-web`（Web/H5）、`feat/phase1-app`（APP）。
- 每个子会话只在自己的模块分支提交，禁止直接推 `main`，禁止共用同一工作目录覆盖他人改动。

## 目录归属
- `server-phase1/` -> 服务器/后端会话
- `pc-app/` -> PC 会话
- `web-console/` -> Web 会话
- `mobile-app/` -> APP 会话

## 提交与 PR
1. 每次改动小步提交，提交信息使用 `feat|fix|docs|test|chore(scope): summary`。
2. 推送模块分支后向 `feat/phase1-bu` 提 PR，写清验证命令、退出码与报告路径。
3. 主控负责审查与合并；QA 独立复验后放行。
4. 禁止提交 `node_modules/`、`.venv/`、`target/`、`build/`、`dist*/`、日志、截图、数据库、密钥、`.env`、私钥和 token。
5. 两端冲突时先 rebase 集成分支，禁止 force push 公共分支。

## 当前模块基线
- 各模块分支从 `feat/phase1-bu` 创建，当前仅包含仓库历史文件；模块源码由对应会话整理后提交。
