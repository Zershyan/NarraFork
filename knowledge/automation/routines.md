---
id: automation.routines
title: 例程与可选工具
summary: manual / auto / resident 三段式、项目层覆盖，以及「套路」中的个人工作流全局预设。
anchors:
  - server/services/command-service.ts
  - server/services/routine-service.ts
  - shared/routine-modes.ts
  - server/routes/routines.ts
  - server/lib/builtin-routines.ts
  - server/services/tool-loading-service.ts
  - frontend/hooks/useRoutines.ts
  - frontend/routes/routines/index.tsx
  - shared/workflow.ts#WorkflowGlobalPresetUpdate
  - server/lib/validators/workflows.ts#workflowGlobalPresetUpdateSchema
  - server/routes/workflows.ts
  - server/services/workflow-settings.ts
  - server/services/workflow-service.test.ts
  - frontend/lib/api/workflows.ts
  - frontend/components/narrator/workflow/WorkflowPresets.tsx
  - frontend/components/narrator/workflow/WorkflowGlobalPresets.tsx
  - frontend/components/narrator/workflow/WorkflowPresetForm.tsx
  - frontend/components/narrator/workflow/WorkflowRuleChoice.tsx
  - frontend/components/narrator/workflow/WorkflowConnectionDialog.tsx
  - frontend/components/narrator/workflow/WorkflowDirectionForm.tsx
  - frontend/components/narrator/workflow/WorkflowDuties.tsx
  - frontend/components/narrator/workflow/workflow.browser-fixture.tsx
  - frontend/components/narrator/workflow/workflow.browser.test.ts
keywords:
  - /api/routines
  - toolModes
  - enabledRoutines
  - disabledRoutines
  - BUILTIN_ROUTINES
  - /load
  - ToolSearch
  - global-prompt
  - tool-permissions
  - 工具模式
  - 常驻
  - 手动
  - 自动
  - 例程
  - 工作流预设
  - 连线发送规则
  - 会话职责
  - /api/workflows/presets/global
  - WORKFLOW_PRESET_CHANGED
  - WORKFLOW_PRESET_EXISTS
status: draft
verified_at: 646a9fe02b02bda79903d05fe9332fc6479cecca
---
# 例程与可选工具

例程是代码里内置的一份清单（`BUILTIN_ROUTINES`），分三种：`tool`（可选 Agent 工具）、`command`（斜杠命令）、`skill`（启用时落成 `SKILL.md`）。其中只有 tool 例程有三段式模式；command/skill 只有启用/禁用。

## 关键规则
- 三种模式：`manual`（不进会话工具表，会话内 `/load` 才临时加载）、`auto`（不预加载，可经 ToolSearch 按组发现并按需加载）、`resident`（新会话默认预加载）；只有 `resident` 算预加载（`shared/routine-modes.ts:isPreloadedMode`）。`auto` 已有实现：`tool-loading-service.ts:buildCandidates` 把 `auto` 的内置工具组和 MCP 服务器工具列为可加载候选。
- 模式解析：先看项目层，项目层未表态才看全局层；全局层未配置时 `defaultEnabled` 为 `resident`，否则 `manual`（`resolveEffectiveToolRoutineMode`，返回 `mode` 与 `source`）。
- 存储在 `settings.routines`（全局）和项目 `chapterSettings.routines`（项目），字段 `toolModes`；旧的 `enabledRoutines/disabledRoutines` 仍被读取并折算（enabled→`resident`，disabled→`manual`）。
- 写入同步旧列表：`resident` 进 enabled 列表，`manual` 进 disabled 列表，`auto` 两个都不进（旧读者视为“未启用”）（`applyToolRoutineMode`）。项目层 `global` 表示清除项目意见（`clearToolRoutineMode`）。
- 对 tool 例程调用 toggle 等价于设为 `resident`/`manual`（`enableRoutineGlobal`）；设置模式时必须是 tool 例程，否则拒绝（`requireToolRoutine`）。
- 启用 command 例程会写入全局命令，skill 例程写入全局技能目录；禁用时移除（`enableRoutineGlobal/disableRoutineGlobal`）。
- 全局命令列表（`user_preferences.commands`）的读-改-写持 `userPreferencesLock`，读走 Worker（`routine-service.ts:addGlobalCommand`、`removeGlobalCommand`）。
- 项目层写 `chapterSettings` 的读-改-写故意保留主线程同轮点读，不经 Worker，避免覆盖并发的项目设置保存（`setToolRoutineModeForProject`、`enable/disable/resetRoutineForProject`）。
- 只读路径走读 Worker（`worker-required`）：`GET /api/routines/project/:projectId`、`command-service.ts` 读用户/项目命令与斜杠菜单的叙述者行。
- 路由 `/api/routines`：`GET /`、`POST /:id/toggle`、`POST /:id/mode`（值只能是 manual/auto/resident）、`/project/:projectId...`（项目 mode 额外允许 `global`，需项目 manage 权限）、`/global-prompt`（读取上限 200000 字节，写入需管理员）。
- 会话级临时装载（`narrators.enabledTools`）与此正交，由 `command-service.ts` 的 `/load <toolName>` 触发。
- 内置 Recall 缺省为 `manual`。定时运行使用同一项目优先的模式解析：有效模式为 `auto` 或 `resident` 且工具准入满足时才提示如何发现历史会话（`tool-loading-service.ts:getScheduledRecallHint`）；提示既不加载工具，也不批准跨会话读取。

- 前端：`frontend/hooks/useRoutines.ts` 以查询键 `routines`、`project-routines` 缓存并乐观更新；页面 `frontend/routes/routines/index.tsx`（同目录另有 `tool-permissions.tsx`）。

## 工作流预设
- 「套路 → 工作流预设」是个人管理入口，不是可选工具的启用开关。`GET /api/workflows/presets/global` 无需工作流 ID，只列当前账号的全局发送条件、发送内容和会话职责，每类最多 `WORKFLOW_LIMITS.presetsPerKind` 项。新增仍在配置连线或职责时另存。
- `PATCH /api/workflows/presets/global/:presetId` 按用户、全局范围、类别和 ID 定位；内置规则只是可选值，不是可编辑的记录。请求携带原名称和原值 `expected`，完全相同的重试直接返回；过期或同类重名返回 409。旧的根会话职责更新接口保留根访问检查并复用同一事务。
- 三个入口共用 `WorkflowPresetForm`，保存后按登录身份刷新预设列表。应用预设复制值而非绑定 ID；若已选的规则预设变了，连线表单回显草稿中的原值，只有重新选择才应用新值。

## 从哪读起
- `shared/routine-modes.ts`：纯函数的模式解析与写入（无依赖，前后端共用）。
- `server/lib/builtin-routines.ts`：内置清单（本版本含 20 个 tool 类）。
- `server/services/routine-service.ts`：全局/项目状态与写入。
- `server/services/narrator-session.ts`：新会话按 resident 预加载工具（搜 `isPreloadedMode`）。

## 改它时
- 加一个内置例程：`server/lib/builtin-routines.ts` 的清单（类型 tool/command/skill、`defaultEnabled`）；`tool-loading-service.ts:buildCandidates` 决定 `auto` 的可发现范围。
- 改模式语义或存储：`shared/routine-modes.ts`（前后端共用，纯函数）、`routine-service.ts`、旧的 `enabledRoutines/disabledRoutines` 双向投射、项目 `chapterSettings.routines` 一起；`shared/routine-modes.test.ts` 守着解析与写入规则。
- 不变量：只有 `resident` 算预加载；项目层先于全局层；设置模式必须是 tool 例程；`auto` 不进旧列表。
- 改工作流预设时，同时检查 `workflow-service.test.ts` 的作用域与冲突用例、`workflow.browser.test.ts` 的套路和工作流配置交互，不能用更新预设替代保存连线或职责。

## 相关
- [技能](skills.md)
- 注意：仓库根 CLAUDE.md 说 `auto` “预留、当前等同 manual”，与现行实现不符，以代码为准。
