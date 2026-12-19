# AGENTS.md — 本项目的工作方式（强制规则）

## 1. 角色分工（硬规则）

- **主 Agent（Lead）：只做思考、规划、任务拆解、契约决策、验收判定与结果汇总。**
  - ✅ 可以：阅读代码/日志/证据文件、做技术方案与接口契约设计、创建共享任务并写清验收标准与写入范围、派生/协调子 agent、检查子 agent 提交的证据并决定是否验收、写规划类文档（本文件、计划、契约、验收记录）。
  - ❌ 不可以：编写或修改业务代码、改测试、改前端样式、跑 `npm test` / `npm run build` / e2e / 任何验证脚本、直接操作数据库或运行时数据。
  - 验收所需的一切命令必须交给子 agent 执行，Lead 只审阅其输出与 artifacts。
- **子 Agent（teammate / subagent）：负责所有实际实现与验证工作。**
  - 编码、重构、写测试、跑测试与构建、跑 e2e、修 bug、更新实现文档、产出证据。
  - 每个实现任务必须自带测试与运行证据；每个修复任务必须复现→修复→回归。
- **独立验收优先**：重要切片由一个子 agent 实现、另一个子 agent（或 Lead 指定验收 agent）跑验收命令并出报告，避免“自己实现自己验收”。

## 2. 委派流程

1. Lead 把工作拆成可独立验收的切片（用户可见结果 + 边界 + 失败路径）。
2. 用 `team_task_create` 建任务，写清：交付文件白名单（write scopes）、必须覆盖的场景、验收命令、证据路径。
3. `spawn_teammate` 时给全上下文：项目路径、必读文档、现有契约、编码约束（Node 24 strip-only TS、`.ts` 后缀导入、不加依赖等）、禁止触碰的共享文件。
4. 子 agent 完成后必须回报：改了哪些文件、执行了哪些命令、通过/失败数量、风险与未验证项。
5. Lead 依据原始输出与 artifacts 判定：通过→关闭任务；不通过→列出具体缺口，退回同一子 agent 或另派验收 agent。
6. 若多个子 agent 并行：写入范围必须互斥；共享接缝（schema、路由自动加载、测试基座）由 Lead 先定契约，再分派。

## 3. 验收与证据要求

- 状态只用：未开始 → 实现中 → 待验收 → 已验收；缺外部条件时保持“待验收”并写明缺项。
- 证据分级：受控应用 E2E / 真实接入 E2E / 原生平台 E2E，不得混写。
- 证据落盘：`artifacts/e2e/<切片>/<runId>/` 与 `artifacts/lead-acceptance/<runId>/`；命令输出、断言数量、DB/文件只读断言、截图/报告缺一不可。
- Lead 最终回复只能引用实际存在的文件与真实执行结果；不臆造通过。

### 3.1 验收通过后自动提交（用户指令，2026-11-09 起生效）

一个功能切片通过独立验收（PASS；PASS WITH CAVEATS 需 Lead 明确接受）后，**不再询问用户**，立即提交并推送到 `origin` 当前分支。

- 提交前置条件：实现者与验收者的定向测试集合均通过、`tsc --noEmit` 通过、证据已落盘（`artifacts/`，已被忽略）；涉及前端源码的改动必须重新 `npm run build:web` 并把 `public/` 产物一并提交（由子 agent 执行构建）。
- 只显式 `git add <本切片路径>`，禁止 `git add -A`；不得夹带其它会话未完成的改动。发现同一文件混有他人未验收改动时先停下并说明。
- 一个可独立回滚的切片一个 commit，信息沿用仓库风格（`fix(...)` / `feat(...)` / `docs(...)`），正文写清现象、根因、验证。
- 验收失败、测试/构建未通过、或存在未说明的残留时 **禁止自动提交**，保持工作区并回报缺项。
- 推送前若落后远端，先 `git fetch` + `git rebase origin/<branch>`，**禁止 force push**；解决冲突后重跑受影响测试再推送。
- 提交/推送后回报：commit SHA、目标分支、包含路径、测试与证据路径。

## 4. 例外与边界

- 仅“规划/契约/规则/验收记录”类文档可由 Lead 直接写；一旦涉及可执行代码、配置、测试、构建产物，一律委派。
- 紧急排障同样走委派：Lead 给现象、假设与需要子 agent 执行的诊断命令，由子 agent 跑并回报原始输出。
- 本规则对后续所有会话生效；与用户临时要求冲突时，以用户最新指令为准。

## 5. 项目速查（新会话先读）

- 方案与验收计划：`docs/nas-drama-system-plan.md`、`docs/vertical-delivery-plan.md`
- 实施契约：`docs/implementation/api-contract.md`
- 证据与已知缺口：`docs/implementation/verification.md`
- 代码：`server/src`（Fastify + node:sqlite）、`web/src`（React + Vite）
- 常用验证命令（由子 agent 执行）：`npm test`（全量，约 260s，**仅在 L 级改动时使用**）、`npx tsc -p tsconfig.json --noEmit`、`npm run build:web`、`node scripts/e2e-controlled.mjs`；测试集合按 §7 分级选择。

## 6. UI 文案与视觉层级规范（强制，适用于所有前端页面与改造）

避免不必要的次要标签、说明文字、辅助文案、描述性文字和冗余微文案。让布局、视觉层级、间距和清晰的主操作自己完成解释。

- 优先用强视觉层级和自解释的结构，而不是用文字去解释。
- 默认不要添加 slogan 式文字、教学段落，或在每个区块下都加“帮助说明”。
- 如果确实需要补充信息，优先使用 info 图标 + tooltip，而不是始终显示的次要文字。
- 保留必要的表单标签和可访问名称（方便读屏软件）。界面清爽不能牺牲可访问性。
- 危险或不可逆操作（删除、支付、提交永久性变更）必须保留清晰的后果提示。
- 去掉说明文字后，第一次使用的人仍应能看懂：下一步点哪里、点了会发生什么。
- 重写已有界面时：先去掉冗余标签和说明，如果清晰度下降，再优化布局和按钮文案。

落地要求：

- 新页面/改版 PR 的自检项必须包含：逐屏删除可删的说明性文字；确认主操作在视觉上唯一且明确；危险操作有后果提示；表单/按钮有可访问名称。
- 已有的夸张空状态文案、卡片副标题、字段 hint 若只是重复标签含义，应删除或收进 info tooltip。
- 本规范优先于“把话说清楚”的旧习惯；只有删减后确实影响理解时才加回文字。

## 7. 测试选择策略（强制，避免小改动跑全量）

全量 `npm test` 约 260s。**默认不跑全量**：先判断改动影响面，再按影响面选择测试集合。

### 7.1 三步判定

1. **看 diff 定位模块**：改了哪个文件、哪个导出函数/路由/表/字段。
2. **推导测试集合**：
   - `grep -l "services/<module>" server/test/*.ts` 得到直接依赖该模块的用例；
   - 再按 §7.2 的语义清单补上“行为相关但没直接 import”的用例（如迁移版本断言、路由静态交付）。
3. **按 §7.3 分级执行**，并在回报里写清“跑了哪些文件、为什么、哪些没跑及风险”。

### 7.2 模块 → 最小必跑集合（精选）

| 改动位置 | 必跑 |
| --- | --- |
| `services/matcher.ts`（解析/匹配/画质/体积） | `55` `51` `03` `18` `28` |
| `services/scheduler.ts`（tick/扫描/补集/seed/换源） | `54` `44` `40` `38` `36` `05` `39` `32-missing-episode-governance` |
| `services/catalog.ts`（订阅/剧集读写，共享数据层） | 先 `grep -l` 收窄；涉及订阅行/写入时至少 `03` `04` `05` `17` `27` `36` `38` `40` `44` `50` `51` `54` |
| `services/coverage.ts`（覆盖/完结/进度） | `17` `20` `28` `37` `45` `53` |
| `services/download.ts` + `task-queue.ts`（任务/推送/退役） | `04` `13` `34` `39` `49` `07` |
| `services/qq/**`（工作流/绑定/命令） | `15` `21` `32-qq-reliability` `35` `43` `50` `51` `52` |
| `services/metadata/**` | `22` `23` `24` `26` `27` `29` `30-metadata-merge` |
| 归档/存储/对账（`archive.ts` `reconcile.ts`） | `06` `07` `31-storage-free-bytes` `33-json-compression` |
| 备份/恢复（`backup.ts`） | `09` `06` |
| Telegram 适配/会话恢复 | `02` `10` `12` |
| 访问/认证/静态交付/代理 | `00` `01` `31-static-delivery` `11` |
| 前端 `web/src/**` | `npx tsc -p tsconfig.json --noEmit` + `npm run build:web` + 相关 `scripts/e2e-controlled.mjs` 段；不动服务端时**不必**跑 node 测试 |
| 新增/改动 `db/migrations/*.sql` 或迁移版本号 | 旧库升级路径用例已于 2026-11-02 退场（全新安装由每个 `createTestApp` 跑完整迁移序列覆盖）；schema 改动跑上面的受影响模块集合 + `00` `01` `47` + `npx tsc -p tsconfig.json --noEmit` |

### 7.3 分级（S / M / L）

| 级别 | 判定 | 命令集 |
| --- | --- | --- |
| **S 小改** | 单模块、无对外接口/schema 变化（纯函数、单页 UI、文案/样式） | 该模块测试文件 + `tsc --noEmit`（改前端再加 `build:web`） |
| **M 中改** | 跨 2–3 模块，或改共享接缝（`catalog`/`scheduler`/`matcher`/`task-queue`/路由注册） | §7.2 受影响集合（可含多个文件）+ `tsc` + 前端改动时 `build:web` |
| **L 大改** | schema/迁移、`app.ts`/`db/index.ts`/测试基座、依赖/工具链、跨 4+ 模块或大范围重构 | 全量 `npm test` + `tsc` + `build:web` + 相关 e2e |

### 7.4 硬性要求

- `tsconfig.json` 已开启 `noUnusedLocals` + `noUnusedParameters`（2026-12-06）：未使用的导入/局部/参数
  直接让 `tsc --noEmit` 失败。回调或对外签名里必须保留的参数改 `_` 前缀；类型级断言用
  `void (0 as unknown as Assert<…>);` 语句而不是未使用的 type 别名。
- **禁止“顺手跑全量”**：没有在回报里写明影响面判定理由的全量执行，视为违反本规则。
- 每个切片至少跑**自己的**测试文件；同一会话内重复修改同一模块，沿用上次的集合，不必重跑无关模块。
- 判断不了影响面 → 按 L 处理，并说明“无法收窄”的原因。
- 提交到 main 前：S/M 由实现者与验收者各跑一次选定集合；L 需要全量。
- 回报模板固定为：`影响面 → 级别(S/M/L) → 命令与实际 pass/fail → 未覆盖风险`。

## 8. 上下文效率规则（强制，避免重复读码与 token 浪费）

### 8.1 读码顺序

1. 新会话/新切片先读：`AGENTS.md` → `GLOSSARY.md` → `docs/implementation/module-map.md` → 相关 ADR 与最近的
   `docs/implementation/verification.md` 条目。
2. 先查项目记忆（`query_memory` / `session_search`）与已有契约（`docs/implementation/deepening-*.md`）。
3. 之后才进源码：先用 `grep` 定位符号，再用 `read` 带 `offset/limit` 只读相关函数区间；先读 module 头注释。
4. 不整文件 `cat` 大文件；命令/测试/日志输出落 `artifacts/`，回报只带摘要与路径，不把全量日志搬进对话。
5. 同一会话内已读过的文件/结论不重复全量复读；只读变更区间与受影响调用点。

### 8.2 探索一次，结果落文件

- 探索子代理把 `path:line` 证据写到候选/证据文件（如 `artifacts/review-*/` 或契约附录）；
  实现者与验收者只读这些文件与契约，不再各自全仓扫描。
- 每片收尾由 Lead 更新 `docs/implementation/module-map.md` 与 `verification.md` 变更笔记
  （模板见 module-map §4），下一轮重构先读这两处。
- 新增/删除 module 名先更新 `GLOSSARY.md`。

### 8.3 子代理派单必须带 Context Pack

派单消息必须自包含：目标、契约位置、必读文件（含行范围）、禁止重读/禁改范围、写域白名单、必须保持的不变量、
允许变化、验收命令、证据路径、回报格式（模块见 `module-map.md` §5）。缺 Context Pack 的派单视为不合格。

### 8.4 测试与构建批处理

- 同写域切片串行；写域互斥切片可并行。权威验收命令只由验收代理串行执行，实现者只跑定向集合。
- 全量 `npm test` 只在 L 级终态门禁跑一次；web 改动的 `npm run build:web` 与 `public/` 产物在全部 web 切片
  提交后统一重建一次（commit `chore(web)`），避免每个切片重复构建与产物互相夹带。
- `tsc --noEmit` 只在实现完成/验收时各跑一次；并行半成品导致的失败先判断归属，不反复全量重跑。

### 8.5 结构约束同样服务 context 效率

- 同一规则/字面量只留一个 owner module；新增调用方问 owner，不在调用点复制 SQL/词表/判定（参见 `module-map.md`）。
- 深 module 把复杂度留在 implementation，调用方与测试只看小 interface；避免为测试拆 pass-through 小壳。
