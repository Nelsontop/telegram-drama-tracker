# 开发任务页表格化改造 · 实施契约

- 状态：已验收（2026-11-09，验收报告 `artifacts/lead-acceptance/20261109T092718Z/report.md`）
- 范围：仅前端 `web/src/**`；不改服务端、不改 API、不改测试基座
- 目标：把 `/dev-tasks` 从“纯卡片堆叠”改成真正的数据表：有表头、列、行、分隔与统一的行操作；桌面为表格，窄屏折叠为结构化行卡
- 依据：`AGENTS.md` §6（UI 文案与视觉层级）、§7.2（前端改动验证集）

## 1. 改动文件白名单

允许修改：

- `web/src/pages/DevTasks.tsx`
- `web/src/styles.css`（只新增 `.dev-table*` / `.dev-row*` / `.dev-action-menu*` 等新选择器；不得改动 `.task-item*`、`.task-group*`、`.page`、`.card` 等共享规则）
- `web/src/components/Icons.tsx`（仅当需要新增 `pause` / `terminal` 图标时）
- `docs/implementation/dev-tasks-table-redesign.md`（本文件，仅补实现记录）
- `artifacts/e2e/dev-tasks-table/<runId>/`（证据）

禁止修改：`server/**`、`web/src/api.ts`、`web/src/types.ts`、`web/src/labels.ts`、其他页面、`package.json`、依赖。

## 2. 视觉与结构

页面从上到下：

1. `PageHeader`：标题「开发任务」+ 右侧「刷新」「新建任务」。删除 `InfoTip` 与「5 秒刷新」徽标（信息移入表格底栏）。
2. 筛选栏：保留 `SegmentedControl`（全部/待运行/运行中/已暂停/成功/失败）与搜索框，嵌在表格面板顶部，与表格同一张卡片。
3. 表格面板（`Card padded={false} className="dev-table-card"`）：
   - 顶部 `.dev-table-toolbar`：左筛选、右搜索，底部 1px 分隔线。
   - 中部 `.dev-table-scroll` + `<table className="dev-table">`。
   - 底部 `.dev-table-foot`：左「共 N 条 · 最近刷新 HH:MM:SS」，右「上一页 / 第 x / y 页 / 下一页」；翻页按钮用 `sm` 尺寸。
   - 加载态：表头保持可见，表体显示 4 行骨架（复用 `.skeleton`，不要整卡居中 spinner）。
   - 空态/错误态：保留 `EmptyState` / `ErrorState`，但放在表格面板内部（表头可隐藏）。

### 2.1 列定义（表格档：卡片容器 ≥848px）

| 列 | 实现宽度 | 内容 |
| --- | --- | --- |
| ID | 58px | `#12`，mono，tabular-nums |
| 任务 | 自适应（剩余宽度，≥210px） | 标题（14px/600）；下一行需求摘要（12px，单行省略，`title` 可看全文）；有 `error` 时再下一行红色错误（单行省略 + alert 图标） |
| 状态 | 100px | `Pill` + 下一行「尝试 N」 |
| 分支 | 132px | `job.branch`，mono，单行省略；无分支显示「—」 |
| 耗时 | 68px | `formatDuration(devJobTotalMs(job, [], now))`，tabular-nums |
| 验收 | 62px | `job.verifyLevel` 或「—」 |
| 更新 | 88px | `formatRelative(job.updatedAt || job.createdAt)` |
| 操作 | 130px | 「日志」文字按钮（`sm` secondary）+「更多」图标按钮（`more`） |

- `<thead>` 单元格：12px、`--text-3`、600、左对齐、`padding: 10px 14px`、底部 1px `--sep`、背景 `--surface-2`。
- `<tbody>` 行：高度约 58–72px，`border-top: 1px solid var(--sep)`，hover 背景 `--surface-hover`，最后一行无底边。
- 单元格 padding `12px 14px`，垂直居中；数字列 tabular-nums；文本列 `min-width:0` 且单行省略。
- 表格整体 `width:100%`、`border-collapse:separate; border-spacing:0`，不横向溢出；不要给 `.dev-table-card` 加 `overflow:hidden`（会裁掉操作菜单）。

### 2.2 断点（容器查询，按表格卡片实际宽度）

`.dev-table-card` 声明 `container-type: inline-size`，所有断点用 `@container` 按卡片内容宽度判断（卡片 1px 边框使内容宽比外框少 2px，故阈值为 848 / 648 / 558）：

- `≥848px`：8 列全显（ID / 任务 / 状态 / 分支 / 耗时 / 验收 / 更新 / 操作）。
- `648–847px`：6 列；隐藏「分支」「验收」。
- `558–647px`：5 列；再隐藏「更新」，保留「耗时」。
- `≤557px`：表格转行卡：
  - `thead { display:none }`；`table, tbody, tr, td` 改为块级，行本身为 CSS Grid。
  - 每行：`#id` + 状态 pill 同一行；标题；需求摘要/错误；事实行「尝试 N · 耗时 x · 验收 L · 更新 x」；底部操作行（日志 + 更多）。
  - 事实行各值自带短标签（`尝试`/`耗时`/`验收`/`更新`）；`尝试` 标签桌面与移动端都保留，其余标签桌面由表头表达、移动端显示。
  - 行间 1px 分隔，左右 padding 14px，操作按钮靠右，触控高度 ≥40px。
- 工具栏同样按容器宽度：卡片 `≤680px` 时搜索独占一行；`≤470px` 时 6 个筛选项等分满宽（font-size 13、padding 0 4px），保证「失败」不被裁切且可点。

### 2.3 行操作菜单

- 行内只露「日志」+「更多」；其余动作收进菜单，避免每行 5 个按钮。
- 菜单项与出现条件：
  - 编辑：始终可用
  - 暂停：仅 `status === 'running'`
  - 重试：仅 `failed` 或 `paused`
  - 删除：`!DELETE_BLOCKED.has(status)`，红色危险样式
- 实现要求：
  - `role="menu"` / `role="menuitem"`；触发按钮 `aria-haspopup="menu"`、`aria-expanded`。
  - 打开后焦点移到第一个可用项；`Escape` 关闭并把焦点还给触发按钮；点击外部关闭；同一时间只开一个菜单。
  - 菜单绝对定位在触发按钮右下方，`z-index` 高于表格；最后一行允许向下溢出，页面可滚动到菜单。
  - 菜单内项高 ≥36px，图标 + 文案；删除用 `--red-text`。
  - 动作执行中显示 loading/禁用，沿用现有 `actionId` 逻辑。

## 3. 文案与层级（AGENTS.md §6）

- 删除页头 InfoTip 与「5 秒刷新」徽标；删除每行重复的「耗时」等桌面冗余文字（表头已表达）。
  「尝试 N」没有独立表头列，桌面与移动端都保留文本，避免状态列只剩裸数字。
- 不新增 slogan、说明段落、字段 hint。
- 必须保留：按钮 `aria-label`、搜索 `aria-label`、状态 pill 文本、删除确认的后果说明、日志抽屉的自动刷新开关标签。
- 空态标题沿用现有：`还没有开发任务` / `没有符合条件的开发任务`。

## 4. 验证与证据

实现者必须执行并落盘到 `artifacts/e2e/dev-tasks-table/<runId>/`：

1. `npx tsc -p tsconfig.json --noEmit` → `tsc.log`，exit 0。
2. `npm run build:web` → `build-web.log`，exit 0。
3. 受控应用 E2E（真实 Fastify 进程 + 本次构建产物 + `data/app.db` 只读副本）：
   - 复制 DB 并重置管理员密码；向副本 `dev_jobs` 插入 6 条覆盖 `queued` / `running` / `paused` / `succeeded` / `failed` / `interrupted` 的任务；`workerEnabled:false`。
   - 启动后登录，打开 `/dev-tasks`。
   - 按 §2.2 的容器档位截图（`fullPage`）：390 / 560 / 600 / 768 / 900 / 1024 / 1100 / 1190 / 1280 / 1440 / 1920；另加 1440 深色、1440 菜单展开、390 菜单展开、390 骨架。
   - 断言并写入 `assertions.json`：
     - 所有断点无横向滚动（`scrollWidth <= clientWidth`）。
     - 卡片容器 ≥848：8 列；648–847：6 列；558–647：5 列；≤557：`thead` 隐藏且每行操作区可见；各档任务列满足实测下限（900≥180 / 1024≥220 / 1100≥280 / 1280≥240）。
     - 390 六个筛选项全部可见可点，最后一个 tab 不超出工具栏内容边界。
     - 状态筛选「失败」后只剩失败任务；搜索标题能命中。
     - 点击「更多」菜单可见，`Escape` 后关闭且焦点回到触发按钮。
     - 点击「日志」打开抽屉；空日志显示「暂无日志」。
     - 删除按钮打开确认框，取消后任务仍在。
     - 无 `pageerror`、无非预期 console error。
   - 结果写 `report.json`（断言总数、失败数、截图清单）与 `summary.md`。
4. 测试选择说明（固定回报模板）：`影响面 → 级别(S/M/L) → 命令与实际 pass/fail → 未覆盖风险`。

验收者另起 run：只审阅 diff + 重跑 `tsc`、`build:web` 与上述 E2E 脚本，产出 `artifacts/lead-acceptance/<runId>/report.md`，不得修改实现文件。

## 5. 实现记录（首轮）

- 实施 run：`artifacts/e2e/dev-tasks-table/20261109T083716Z/`（受控应用 E2E，90/90 断言通过；断点方案已被 §6 的容器查询取代）
- 改动文件：
  - `web/src/pages/DevTasks.tsx`：表格语义化（thead/tbody/th/td）、行卡回退、
    行操作收成「日志」+「更多」菜单（`role=menu`、`aria-haspopup`/`aria-expanded`、
    首项聚焦、Escape 关闭并归还焦点、外部点击关闭、单菜单由页面 `menuFor` 保证）、
    表格面板内含筛选栏/表头/骨架行/空态/错误态/底栏分页；删除页头 InfoTip 与「5 秒刷新」徽标。
  - `web/src/styles.css`：仅新增 `.dev-table*` / `.dev-row*` / `.dev-cell*` / `.dev-actions` /
    `.dev-menu*` / `.dev-fact-label` 等选择器，未改共享规则。
  - `web/src/components/Icons.tsx`：新增 `pause` 图标。
- 列宽实现（首轮历史值，最终值见 §6）：`table-layout: fixed` + 表头列宽（ID 58 / 状态 100 / 分支 104 / 耗时 68 /
  验收 62 / 更新 88 / 操作 130），任务列吃掉剩余宽度。
- 首轮断点（视口，已被 §6 容器查询取代）：`≥1100` 八列；`820–1099` 隐藏分支/验收；`<820` 行卡。

## 6. 验收修正记录（2026-11-09）

Lead 验收提出 4 项必须修正，均已处理；新证据 run：`artifacts/e2e/dev-tasks-table/20261109T092500Z/`
（受控应用 E2E，**145/145 断言通过**）。

1. **390 筛选栏裁切**：`≤470px` 容器下 6 个筛选项改为等分满宽
   （`.segmented { display:flex; width:100% }` + 按钮 `flex:1 1 0; min-width:0; padding:0 4px; font-size:13px`），
   并覆盖共享的 `:has()` 渐隐 mask。断言：6 个 tab 均有可见宽度、最后一个 tab 右边界
   ≤ toolbar 内容右边界、segmented `scrollWidth ≤ clientWidth`、点击「失败」只剩失败任务。
2. **1100 八列过窄**：媒体查询改为容器查询（`.dev-table-card { container-type: inline-size }`），
   删除 820/1099 与 640/999 的视口规则。四档：`≥848` 8 列 / `648–847` 6 列 /
   `558–647` 5 列（再隐藏「更新」，保留「耗时」）/ `≤557` 行卡。
   实测任务列：900 → 202px、1024 → 238px、1100 → 314px、1280 → 304px、1440/1920 → 388px，全部无横向滚动。
3. **桌面「尝试」无标签**：状态列第二行改为 `.dev-attempt-label` 始终显示「尝试 N」，
   其余事实标签仍由表头承担（桌面隐藏、行卡显示）。
4. **表格无障碍名称**：`<table aria-label="开发任务列表">`。

工具栏同样由容器查询接管：卡片 `≤680px` 搜索独占一行，`≤470px` 筛选项等分满宽；
不再存在 820/999 视口断点。

### 收尾修正（run `20261109T094500Z`，160/160 断言通过）

1. **行卡档骨架不可见**：`≤557px` 时骨架 `td` 未参与行 Grid 的列跨度，宽度算成 0。
   已加 `grid-column: 1 / -1`；390 实测 4 条骨架线宽 236 / 200 / 164 / 128px，行高约 78px，
   加载完成后恢复 6 行（证据：`shots/390-skeleton.png`，断言 4 条）。
2. **分支列宽**：`.dev-col-branch` 104px → 132px，1440 下分支名从 `dev/2026…` 变为 `dev/20261109…`。
   实测任务列：1190（容器 848，八列下界）210px、1280 276px、1440/1920 360px，
   全部断点 `scrollWidth == clientWidth`、表格不溢出。
3. §2.1 列宽表已与实现对齐（ID 58 / 状态 100 / 分支 132 / 耗时 68 / 验收 62 / 更新 88 / 操作 130），
   标题改为「表格档（卡片容器 ≥848px）」，与 §2.2 的容器查询口径一致。

## 7. 最终验收（2026-11-09）

- 独立验收：`artifacts/lead-acceptance/20261109T090920Z/report.md`（首轮通过，1 条非阻断建议）；
  收尾复验：`artifacts/lead-acceptance/20261109T092718Z/report.md`（建议项关闭，**通过 / 0 阻断**）。
- 最终证据 run：`artifacts/e2e/dev-tasks-table/20261109T094500Z/`
  - `tsc` exit 0、`build:web` exit 0、受控应用 E2E **160/160 断言通过**。
  - 17 张截图含 390/560/600/768/900/1024/1100/1190/1280/1440/1920、深色、菜单、抽屉、删除确认、390 骨架。
- 已知边界：容器阈值按卡片内容宽取 848/648/558（外框 ±2px 档位差）；1190 八列下界任务列为 210px；
  Chromium 受控 E2E；错误态仅代码审阅；前端 S 级改动未跑全量 `npm test`（AGENTS.md §7.3）。
