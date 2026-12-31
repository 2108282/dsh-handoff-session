# Session Handoff（会话交接）

DeepSeek Harness 的 Host + Client 插件：在长会话开始“降智”前，让模型自己判断一个合适的收尾点，写出交接文档，并在同一工作目录里自动开一个新会话继续干活。每次交接都自动建链或续链，手动交接同样进入连续索引。旧会话的子智能体会一起迁移：先关闭旧执行树的准入并确认整棵后代树停止，再把最终状态和没做完的任务写成自包含的接手提示词，由新会话重新派出子智能体接着做。

它替代的手工流程是：让模型写交接文档 → 点“下一步” → 复制提示词 → 新建会话 → 粘贴。现在只需要模型调用一次 `session_handoff`。

## 它做了什么

1. **压力投影**：折叠每个会话的 `turn/start`、`step/start`、`request/context`、`assistant/message`、`tool/call`、`tool/result` 事件，得到轮数、步数、上下文占用、累计 token、缓存命中率。
2. **动态提示**：运行时上下文按状态分级注入 `<session-pressure>`：`low` 与 `watch` 保持固定短文本，仅在进入等级时由 DSH 自动去重注入（不再每步输出变化的轮数、步数、百分比、缓存或累计 token）；`recommended` 按每 5 个累计步数周期短提醒；`urgent` 每步提醒；`pending` / `completed` 高优先级固定短文本明确禁止重复调用。
3. **策略段**：系统提示里加入“会话寿命与交接”规则，在 `recommended` / `urgent` 或用户明确要求交接时，于可持久化检查点调用工具。
4. **交接工具**：`session_handoff` 先持久化 `preparing` 状态，调用原生 `drainDescendants` 关闭当前精确 root 的准入并等待整棵后代树停止（含孙级与启动中的子智能体，最多等待 30 秒）。确认停止后，才做最终子智能体快照，把完整任务目标（`goal`）、完整方案（`plan`，如有）、链路状态与主要任务要求所在跳（`mainTaskHop` / `mainTaskNote`）、当前状态（`summary`）、已完成（`completed`）、未完成（`remaining`）、决策、关键文件、验证结果及可选衔接位置说明（`nextPrompt`）写进 `<cwd>/.dsh/handoffs/chains/<chain-id>/<编号>-handoff.md`，按配置分卷保存可检索的文本转录。每次自动建链或续链，旧交接按明确 Session 关系补入索引并保留原文件。为未完成的子智能体生成接手提示后，创建或续接新会话，引导其先读完任务目标与链路状态、定位上一轮停点后再继续完成目标，最后结束旧回合。
5. **界面**：`client.js` 在输入框下方右侧只放一个 6px 状态点 + “会话交接”四个字，不占图标位、不挡内置状态。状态点的颜色随压力从绿 → 蓝 → 琥珀 → 红逐级变化（绿=健康、蓝=留意、琥珀=建议交接、红=尽快交接；交接中为琥珀色脉冲，完成后变回绿色），「会话交接」四个字的颜色也跟着同一套等级色走；配色只用 DSH 调色板里真实存在的 token（`--dsw-alias-state-success/warn/error-primary` 与 `--dsw-static-blue-500`），不再用会被解析成近黑色的 `--dsw-alias-brand-primary`。点这四个字展开面板，能看到三项阈值进度。点“现在交接”会直接把交接指令填进输入框并发送，不需要复制提示词；这条指令可以在面板里「编辑」改成自己的说法，也可以在配置里设 `handoffPrompt`。交接完成后会自动切到新会话，也可以手动点“打开新会话”。

新会话不会看到旧对话，所以交接时须完整填写 `goal`、`summary`、`completed`、`remaining` 和 `mainTaskHop`（有方案时同时写全 `plan`）；`nextPrompt` 为可选的衔接位置说明。

## 0.9.17 更新

- **完整任务目标与方案**：`goal` 改为必填非空字段（不再允许空串或压缩成一句空话）；新增可选 `plan` 字段，已有方案时完整写入交接文档 `## 完整方案` 与新会话开场消息的 `完整方案：` 段，未制定方案时可省略。
- **显式已完成 / 未完成**：`completed` 与 `remaining` 均改为必填字符串数组（暂无可填 `[]`），交接文档与开场消息始终渲染 `已完成` 和 `未完成` 两节（空数组明确显示 `（暂无）` / `(none)`），避免“待办”措辞造成歧义。
- **目标优先、非指令式衔接**：移除旧开场消息中“已读且未变的内容不重复读”与“从首项待办继续”等限制性指令；改为 3 步引导——先完整读完任务目标（及完整方案、已完成/未完成）与任务链索引、按需回看主要任务要求所在跳、定位上一轮目标停点后继续完成目标。`nextPrompt` 改为可选，标题调整为 `衔接位置说明`（`Handoff position notes`），仅记录停点位置，不规定下一轮必须做什么或不能做什么。
- **链路状态与主要任务要求所在跳**：新增必填整数 `mainTaskHop`（从 1 开始，校验不得超过当前链路跳数）和可选 `mainTaskNote`。交接文档、新会话开场消息、`chain.json` 与 `index.md` 统一展示 `链路状态`（当前第几跳、已完成几跳及范围、上一跳、补入旧交接数与历史提示）和 `主要任务要求所在链路`（精确跳号、对应文档/转录路径与备注）；`index.md` 表格备注列标记 `主要任务要求`。前序历史补入导致编号重排时，`continuity.js` 会同步偏移 `mainTaskHop`。链路序号统一称为 `跳`，避免与对话轮次混淆。
- **提示词与自测同步**：更新 Host `policyText()`、工具描述与 `client.js` 中英文内置手动交接提示词；补齐 `selftest.mjs`、`client-selftest.mjs`、`runtime-selftest.mjs` 对新契约及多跳场景的断言。本次仅升级 GitHub 版本与代码，不发布 npm。

## 0.9.16 更新

- **每行阈值独立开关**：轮数、累计步数、上下文占用三行各自新增启用/禁用开关（`turnsEnabled` / `stepsEnabled` / `contextEnabled`，默认 `true`，实时生效）。
- 关闭某行后保留原阈值数值并置灰输入框，该指标不再参与压力等级评估与 `policyText()`；重新开启立即恢复。面板 `MetricBar` 会显示「已关闭」且不按比例绘制进度条。
- 三项全部关闭时整体压力保持 `low`、`policyText()` 明确提示自动阈值检查已关闭，但仍保留手动交接入口。「恢复默认」会同步将三行开关重置为开启（保存后生效）。

## 0.9.15 更新

- 点击「会话交接」面板右上角的齿轮，即可在原面板调整自动交接阈值。点返回或按 Esc 回到交接状态，不会发送交接指令。
- 面板与插件管理页使用同一份配置。支持数字键盘、范围和顺序校验；「恢复默认」只回填表单，点「保存阈值」后才写入。编辑期间若其他页面已修改配置，会提示重新载入，避免覆盖。

## 0.9.14 更新

- **交接沿用当前模型**：手动和自动交接都会在第一条续接消息前，沿用原会话选择的服务商、模型和显式推理强度。不改全局默认模型；没有手动选过推理强度时，仍由模型提供方决定。
- **模式与模型分开继承**：“继承当前模式”优先使用会话实际选中的 Agent 预设，不再只看创建时的预设。指定其他模式也会保留模型。
- 如果模型校验失败，交接会在停止旧任务前报错。若新会话已经创建但模型写入失败，不会向默认模型发送消息；在原会话重试即可复用新会话，不要指定 `forceNew`。已发送过续接消息的会话不会因重试而重置模型。

## 0.9.13 更新

- **适配 DSH 0.4.0-alpha.1 工作区环境模型**：`workspaceFor()` 与新会话创建改为优先按 `workspace.sessionIds` 定位所属工作区，并通过 `workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)` 解析主目录，同时保留 `workspace.path` 回退以继续兼容 `0.3.x`。
- **扩展版本兼容范围**：`engines.dsh` 更新为 `>=0.3.0-alpha.1 <0.5.0-0`，并在 `DSH 0.4.0-alpha.1` 上通过集成与兼容边界校验。

## 0.9.12 更新

- **转录分卷**：按配置保留消息正文、工具参数和结果，超过 `transcriptMaxChars` 就续写下一卷。默认 120000 是单卷上限，不是总大小限制。旧版已经截掉的内容无法自动恢复。
- **精简接手提示**：只列本轮交接文档和任务链索引两个入口，保留完整摘要、继续指令、历史告警和子智能体接手信息。
- **索引预览**：每轮显示最多 96 个 Unicode 码点的单行摘要（含省略号），只用于定位，不截短交接正文或新会话收到的摘要。
- **按需查历史**：提示新会话先读本轮交接文档、再读索引，各一次。缺少具体细节时再检索对应轮次和转录卷；这是阅读指引，不强制拦截工具调用。

## 0.9.11 更新

- **模型提示降噪**：`pressureText()` 改为对 `low`、`watch` 与 `pending` / `completed` 输出无每步变动计数/百分比/token 的固定短文本，配合 DSH `RuntimeContextProjection` 自动去重消除低压力阶段的重复整段注入；`recommended` 按累计步数每 5 步确定性分桶提醒，`urgent` 保留累计 `step` 每步提醒，`pending` / `completed` 优先级高于压力等级并明确禁止重复交接。
- **静态策略精简**：压缩 `policyText()` 冗余措辞（保留实时阈值展示及全部安全检查点、禁用范围、预设透传、自动建链与子智能体整树停止规则）。
- **保持不变**：后台事件折叠、实时 token/缓存统计、Client UI 实时投影与手动交接提示词、阈值配置、工具 schema、交接链路及子智能体准入拦截逻辑均未修改；本次仅更新 GitHub 代码与版本号，不发布 npm。

## 0.9.10 更新

- 手动交接的内置默认提示词与自动交接策略对齐：安全检查点采用同一套三条定义（没有半完成的文件修改或仍在运行的长命令、测试/构建状态已知且已记录、不重读整个对话即可说明下一个工作单元），字段清单按工具参数逐项列出，并补充不要在步骤中途、琐碎会话或子智能体会话中交接以及成功后停止的要求。
- 保留压力占位符 `{level}` `{pct}` `{turn}` `{step}` 与发送时自动补充的交接链说明；自动交接策略、工具 schema 和交接链路逻辑不变。
- GitHub Release：`v0.9.10`，发布源代码与本文件中的版本说明及本地安装包；本次不发布 npm 包，npm 和自托管插件索引继续保持已发布的 `0.9.3`。

## 0.9.9 更新

- 投影注册改为 `await sessionProjections.register(...)`，保留返回的 handle；交接快照与动态压力上下文通过 `handle.stateOf(session)` 读取，不再调用已弃用的注册表按 key 读取接口。
- `sessionProjections` 成为硬依赖，注册就绪后才开放工具与提示词；注册失败会阻止激活，注册生命周期由 Cordis 随插件卸载释放。
- DSH 兼容声明更新为 `>=0.3.0-alpha.1 <0.4.0-0`。DSH 的兼容检查包含预发布版，接受此范围内 `0.3.x` 的 alpha、beta、rc 与正式版，排除 `0.4.0` 的所有预发布版及更高版本。当前实际验证版本为 `0.3.0-alpha.1`。
- GitHub Release：`v0.9.9`，发布源代码与本文件中的版本说明；本次不发布 npm 包，npm 和自托管插件索引继续保持已发布的 `0.9.3`。

## 0.9.8 更新

- 默认 `subagents: interrupt` 使用持久化的准备状态和原生整树停止屏障；确认旧树停止后才做最终快照、创建或续接新会话。`keep` / `off` 旧模式会明确拒绝交接，要求改为 `interrupt`，不会静默覆盖配置。
- 等待 30 秒超时或停止失败都不启动新任务。超时且原停止请求仍在等待时，可发新用户文本授权旧 parent 当前回合重试 `session_handoff`，继续等待同一屏障；原生停止失败会持久化为 `stopFailed` 并阻止重试，须先核对停止失败的工作，再在新 Session 手动接续。
- 旧 live root 的准入截止不可逆；新用户文本仅授权旧 parent 当前回合说明情况或按上述条件重试，不会重新开放该 root 的子代理。子代理自动消息不会触发旧 parent 执行；迟到消息逐条存档，第一版不自动转发。
- 自动建链、标题继承、手动提示词及压力阈值保持原有行为。

## 0.9.7 更新

- 交接新会话沿用来源会话当前标题，并加上任务链交接序号，例如 `【1】插件维护`、`【2】插件维护`。不会重复叠加本插件生成的前缀；手动改名后的标题会作为后续交接的新标题。
- 使用 DSH 原生重命名接口，在发送续接提示前固定标题，避免自动标题生成器把标题改成“读取交接文档”等内容。仅作用于新建的交接会话，保留来源会话标题。
- 标题写入失败时保留交接结果并显示告警；重复调用可修复失败的标题写入，已成功交接后的手动改名不会被普通重试覆盖。旧 DSH 缺少重命名接口时会明确提示。

## 0.9.6 更新

- 所有交接自动建立或沿用连续索引，包括手动交接；`multiSessionTask` 仅为新链提供可选标题。
- 首次建链和旧链升级时，按相同工作目录、来源/目标 Session ID 回溯旧交接，不凭日期、文件名或任务标题猜测。保留旧文档与转录，索引标明补入记录和原编号。
- 更新中英文默认提示词；保留已有自定义文字，并在发送时补充自动建链和按需检索说明。
- 创建会话前保存交接意图；出现不确定结果时阻止盲目重复创建。历史歧义、循环或读取不完整会明确提示。

## 0.9.5 更新

- 新增插件管理页阈值配置：可分别设置轮数、累计步数、上下文占用的「留意 / 建议交接 / 紧急交接」阈值，保存后用于后续压力评估和模型提示。
- 上下文按整数百分比填写；保存前校验范围和各档顺序，通过 Host 配置表单一次保存九个字段。
- 修复自动打开新会话时导航服务暂未就绪的竞态，加入有限重试；离开原会话或卸载插件会取消待执行的跳转。
- 查看历史已交接会话时保留当前位置；阈值设置页独立加载样式，会话面板增加设置位置指引。

## 安装

从 npm 装（包名 `dsh-handoff-session`）：

```
dsh plugin add dsh-handoff-session
```

装本地开发副本：在 DSH 里用 Plugin Manager 安装这个目录（绝对路径）：

```
C:\Users\Santuo\Desktop\chajian
```

对应调用是 `plugin_manager` 的 `install_bundle`，`target` 传上面的目录。安装后 `list_plugins` 里应出现 `Session Handoff / 会话交接`。

> 这个包是 Host + Client bundle，没有构建步骤。Host 半负责投影、提示和工具；Client 半是输入框下方的“会话交接”文字按钮，用一个投影读取压力，不依赖 Host RPC。装好后刷新一次 Web 页面，Client 半才会进入页面。
>
> 刷新请在 DeepSeek Harness 桌面窗口里做（Ctrl+R），或使用 `dsh web` 打印的带 token 地址。直接打开裸的 `http://127.0.0.1:<port>` 会返回 401 `dsh web authentication required`，这不是插件的问题。

## 发布到插件市场

市场读的是 format 1 的索引 JSON（`@deepseek-ai/dsh-plugin-market-index` 是唯一的校验器）。有两条路：

| 路径 | 谁审核 | 前提 |
| --- | --- | --- |
| 官方目录（awesome-dsh-plugin） | 维护者逐条核对 | 公开 GitHub 仓库 + `dsh-plugin` topic + 仓库创建满 1 天 + `package.json` 里声明 `dsh.bundle` |
| 自托管索引（本仓库这条） | 没人审核 | 索引挂在一个 https 地址上，用户自己把它加进 Index sources |

**format 1 只认两种来源**：`npm`（安装参数 `<name>@<version>`）和 `git`（安装参数 `git+<url>.git#<commit>`，commit 必须是 40 位小写 hex）。也就是说，代码必须先发到 npm 或推到公开仓库，索引才真的能装；纯本地目录没法被 format 1 表达。

### 生成索引

```bash
# npm 来源（推荐：装的时候不触发构建授权）
node market/build-index.mjs --name dsh-handoff-session

# 公开 git 仓库来源（有 GitHub 仓库之后）
node market/build-index.mjs --source git --name dsh-handoff-session --url https://github.com/<you>/dsh-handoff-session

# 生成后立刻用官方校验器自查
node market/build-index.mjs --name dsh-handoff-session --check --validator <path-to>/@deepseek-ai/dsh-plugin-market-index/lib/index.js
```

产物是 `market/index.json`（外加一份 `market/icon.svg`）。图标默认内联成 `data:` URL，所以索引挂在任何 https 目录下都能显示。常用参数：`--title-en/--title-zh`、`--description-en/--description-zh`、`--version`、`--timestamp`、`--category`、`--registry`、`--icon`、`--out`、`--dsh-range`（`engines.dsh`，值必须是 SemVer range）。

npm 来源会自动去 registry 查该版本的真实发布时间当 `publishTimestamp`；查不到就打警告（这时索引格式合法、但用户点安装会失败）。

### 托管 + 加源

1. 放进 Git 仓库用 raw 地址：`https://raw.githubusercontent.com/<owner>/<repo>/main/market/index.json`（本项目用的就是这条，`max-age=300`，5 分钟内生效，不需要任何额外服务）。也可以放 GitHub Pages（Settings → Pages → Deploy from branch → `/docs` 或根目录）。要注意 `https://cdn.jsdelivr.net/npm/<pkg>/market/index.json` 虽然能直接用，但 npm 包里的文件不可变、而且 jsDelivr 对不固定版本的路径缓存 12 小时，发新版后索引会滞后，除非每次都用 `@<version>` 固定路径。
2. DSH 里打开 Plugins → Discover，在 Index sources 里加这个 URL。
3. 刷新后列表里出现 `会话交接`，点安装即可；装的时候走的是上面那个 `marketInstallTarget`，所以 npm 包必须已经发出来（或 git commit 已经推上去）。

### 投稿到官方目录（可选）

**完整操作手册见 [docs/catalog-submission.md](docs/catalog-submission.md)**（建仓 → 加 topic → 等满 1 天 → 生成条目 → 提 PR → 合并后关联 npm）。要提交的内容就一个文件：

```powershell
node market/prep-catalog-entry.mjs --owner <你的 GitHub 用户名>
# → market/submission/<owner>__dsh-handoff-session.yml
```

同时会把 `repository` / `homepage` / `bugs` 写进 `package.json`（npm 包只有指回收录的仓库，才会和条目关联、显示下载量）。

规则要点：`awesome-dsh-plugin/awesome-dsh-plugin` 只加一个文件 `data/plugins/<owner>__<repo>.yml`（字段：`url`、`name`、`category`、`description.en`，可选 `zh` / `icon`），README 由脚本生成、不要手改。维护者的硬性检查：`package.json` 必须有 `dsh.bundle`（只写 `dsh.client` 是最常见的被拒原因）、仓库有真实可用代码、仓库创建满 1 天、仓库带 `dsh-plugin` topic、描述与代码一致。分类用 `session`（Sessions & Messages）。`icon` 只收 **GitHub 托管的位图**（SVG 和第三方图床会被拒），所以仓库里备了 `assets/icon-180.png`（由 `node market/make-icon.mjs` 生成）。

### 发布准备状态

已发布：

- npm：`dsh-handoff-session@0.6.0`（2026-11-03 13:51）、`@0.6.1`（14:29，带 `repository` 字段，npm 页面上已关联 GitHub 仓库）、`@0.7.0`（2026-11-05 14:44，新增「会话交接」左侧 6px 压力状态点，颜色顺序绿→蓝→琥珀→红）、`@0.7.1`（2026-11-05，修掉 watch 档把 `--dsw-alias-brand-primary` 当蓝色用、结果渲染成近黑的问题，改用 `--dsw-static-blue-500`；文字颜色一律跟随等级色；描述文案补上「颜色随压力逐级变化」）、`@0.8.0`（2026-11-10，子智能体随交接迁移：快照、打断仍在运行的、未完成任务写进续接提示）和 `@0.9.0`（2026-11-12，「现在交接」的提示词可在面板里直接编辑，也可用 `handoffPrompt` 配置；删掉面板里的「为什么要交接」说明框）和 `@0.9.1`（2026-11-26，兼容性加固：声明 `engines.dsh`、可选服务缺失时逐项降级、只保留 tools/systemPrompt 为硬依赖；修掉 preset 在当前 profile 失效时「交接失败、开不了新会话」的问题，改为去掉 preset 重试一次）和 `@0.9.2`（2026-11-26，修掉会话跑在工作区子目录里时「文档写成功、新会话却挂不上工作区、看起来就是交接失败」的问题：新会话仍按原 `cwd` 创建，工作区挂载被拒只记一行说明，不再把整次交接判为失败）和 `@0.9.3`（2026-11-27，修掉客户端读取可选服务（`locale`/`uiWorkspace`/`sessions`）在 0.9.1 把 `inject` 收缩为 `['slots']` 后直接抛错、`apply` 在注册 `composer.dock` 槽之前就中断，导致输入框上方「会话交接」条整条不渲染的问题：可选服务统一经 `ctx.get`（`serviceOf`）解析）：`https://www.npmjs.com/package/dsh-handoff-session`，`npm i dsh-handoff-session` 与 `dsh plugin add dsh-handoff-session` 都验证可用。
- 自托管索引：**`https://raw.githubusercontent.com/BlueOcean3214/dsh-handoff-session/main/market/index.json`**（`Cache-Control: max-age=300`，内容就是仓库里的 `market/index.json`，`marketInstallTarget` = `dsh-handoff-session@0.9.3`）。
  - 也试过 `https://cdn.jsdelivr.net/npm/dsh-handoff-session/market/index.json`：能用，但 npm 包里的文件不可变，发版后 `publishTimestamp` 只能写预估值；而且 jsDelivr 对 `/npm/<pkg>/` 这种不固定版本的路径缓存 12 小时（回源节点之间还会不一致，`purge.jsdelivr.net` 也不保证立刻全清）。所以索引改由 Git 托管。
- 包名定为 `dsh-handoff-session`（`dsh-handoff` 已被 `zhijiangtang/dsh-handoff` 占用，而且对方也是会话交接类插件；`dsh-session-handoff`、`dsh-handoff-kit`、`dsh-continuity`、`dsh-session-continuity` 同样被占）。
- `package.json`：去掉 `private`，补 `license: MIT`、`keywords`、`publishConfig.access: public`；`cordis.patch.yml` 的 `insert.name` 与 `client.js` 的模块 `id` 已同步改名，`client-selftest.mjs` 里的断言也一起改了。
- 仓库素材：`LICENSE`（MIT）、`.gitignore`（挡住 `.dsh/` 里的对话记录）、`.gitattributes`（统一 LF）、`assets/icon-180.png`（180×180 市场卡片图标）。
- 公开仓库：**https://github.com/BlueOcean3214/dsh-handoff-session**（2026-11-03 14:20 建仓并推送 `main`，`dsh-plugin` topic 已加，`package.json` 的 `repository` / `homepage` / `bugs` 已指向它；`assets/icon-180.png` 经 raw.githubusercontent 验证返回 200 `image/png`；`v0.6.1` 标签已推）。
- 索引生成：`node market/regen-index.mjs`（读 `package.json` 的 name/version，标题描述沿用现有索引，默认调官方校验器；PowerShell 直接传中文参数会被 GBK 拆坏，所以走这个小脚本）。

仍缺：

- 官方目录 PR：**#11897 已于 2026-11-04 00:56（+08:00）合并**，条目 `data/plugins/BlueOcean3214__dsh-handoff-session.yml` 已进 `awesome-dsh-plugin`；官方「发现」页与 `dsh-market` 面板（`https://awesome-dsh-plugin.com/plugins.json`）都能搜到，详情页 `https://awesome-dsh-plugin.com/p/BlueOcean3214/dsh-handoff-session/`。后续改标题/分类直接给该 YAML 提小 PR 即可，不用重发 npm。
- `screenshots.json`（可选）：仓库根放 1–8 张截图能让详情页更好看，需要真实界面截图后再加。
- `engines.dsh`：0.9.1–0.9.7 使用 `>=0.2.0-rc.2 <0.3.0-0`，历史桌面验证版本为 `0.2.1-rc.3`。0.9.8 提高到 `>=0.2.3-alpha.3 <0.3.0-0`，要求原生整树停止与执行准入接口。0.9.9 使用 `>=0.3.0-alpha.1 <0.4.0-0`，迁移到等待注册完成后的投影 handle；`engines.node` 仍为 `>=20`。市场索引保留已发布的 npm 版本，待新版本实际发布后再更新。
- 交接时新会话的 preset：取 `agentPreset` 参数，没给就沿用旧会话的 preset。若该 preset 在当前 profile 已不存在（升级 DSH 或改过预设名），会**自动去掉 preset 重试一次**，用 profile 默认预设开新会话，并在返回消息里写明；这正是 0.9.0 及更早版本「交接失败、开不了新会话」的主因。

> 发布细节：`npm publish` 首次上传返回 `202` + “being processed”，registry 里先出现一个 `0.0.0-stage` 占位版本，这次约 1 分钟后 `dist-tags.latest` 才变成 `0.6.1`——这是 npm 的暂存机制，不是失败。账号开了 2FA 时用带 bypass-2FA 的 granular token 发布。从 0.9.0 那次起，用户要求把这颗 token 常驻在 `C:\Users\Santuo\.npmrc`（`//registry.npmjs.org/:_authToken=npm_…`），所以以后发版直接 `npm publish` 即可；注意旧 token 会静默变成 `401 Unauthorized`（响应体为空），先 `npm whoami` 确认再发。
>
> 注意：npm 包内那份 `market/index.json` 的 `publishTimestamp` 是发布前生成时估的（`1793687327`，差 66 秒），仓库里的那份才是 registry 的真实时间（`1793687393`）。索引现在从 Git 托管，所以以后不用再为此重发版本。

## 配置

配置默认值在 `cordis.patch.yml` 的 `config` 里。阈值也可在 DSH 的插件设置中编辑，不必改 YAML；阈值字段是实时配置，保存后立即用于后续的 Host 压力评估与提示，面板进度随之后的会话投影更新。若直接修改 bundle patch 或 JS，则需重新组合 profile（`plugin_manager` 的 `set_plugin`，对已启用的行再次设为启用即可），让运行版加载改动。

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `turnsEnabled` | `true` | 是否启用轮数阈值自动检查 |
| `turnsWatch` / `turnsSoft` / `turnsUrgent` | 10 / 20 / 30 | 轮数阈值 |
| `stepsEnabled` | `true` | 是否启用累计步数阈值自动检查 |
| `stepsWatch` / `stepsSoft` / `stepsUrgent` | 250 / 500 / 900 | 步数阈值 |
| `contextEnabled` | `true` | 是否启用上下文占用阈值自动检查 |
| `contextWatch` / `contextSoft` / `contextUrgent` | 0.40 / 0.60 / 0.85 | 上下文占用比例阈值 |
| `handoffDir` | `.dsh/handoffs` | 相对会话 cwd 的交接文档目录 |
| `language` | `zh` | 文档和续接提示语言，`zh` 或 `en` |
| `handoffPrompt` | 空 | “现在交接”发出去的指令文案；空 = 内置文案。支持 `{level}` `{pct}` `{turn}` `{step}` 占位符 |
| `concludeTurn` | `true` | 交接成功后立刻结束旧回合 |
| `autoOpenNewSession` | `true` | 交接成功后 Client 半自动切到新会话 |
| `transcript` | `true` | 额外导出一份可检索的完整转录旁路 |
| `transcriptMaxChars` | `120000` | 每卷上限（UTF-16 代码单元），超出自动续卷，不再丢弃中段 |
| `transcriptReasoning` | `false` | 是否把模型 reasoning 也写进转录 |
| `transcriptToolOutput` | `true` | 是否把工具参数和工具结果写进转录 |
| `subagents` | `interrupt` | 安全交接须用 `interrupt`：确认整棵后代树停止后快照；旧值 `off` / `keep` 会明确拒绝交接，要求切换，不自动改配置 |
| `subagentTakeover` | `true` | 给每个未完成子智能体生成接手提示词，交给新会话重新派出 |
| `subagentMaxItems` | `8` | 详细记录多少个直接子智能体（0–50） |
| `subagentChars` | `900` | 子智能体任务/进度每段最多保留多少字符（200–8000） |

### 调整自动交接阈值

点击输入框下方的「会话交接」→ 右上角齿轮，按轮数、累计步数和上下文占用三行编辑，并可为每一行单独开启或关闭自动检查。关闭某行会保留其原阈值数值、置灰对应输入框，面板进度条显示「已关闭」且不再触发压力提醒；三行全关时仍可手动发起交接。上下文按 `0–100` 的整数百分比填写（例如 `60` 表示 60%），保存时会转换成配置中的 `0–1` 比例；每行需满足「留意 ≤ 建议交接 ≤ 紧急交接」。

点「保存阈值」后，同一配置下的所有会话都会在后续压力评估与模型提示中使用新值，进度随之后的会话投影更新。保存前返回或关闭会丢弃未保存的编辑。仍可在插件管理页的「会话交接」配置中查看或修改同一组阈值。

默认值参考了用户截图里的 `22 轮 / 677 步 / 24%`：这个状态会落在 `recommended`，模型会在下一个干净检查点交接，而不是每轮都打扰。

### 转录旁路

交接时在同一个任务链目录保存文本副本。首卷沿用 `<编号>-transcript.md` 和工具返回的 `transcriptPath`，后续卷依次为 `<编号>-transcript-002.md`、`<编号>-transcript-003.md` 等。

- 导出会话快照中可用的用户消息、助手正文、工具参数和结果，不再按单条长度截断。`transcriptToolOutput: false` 同时排除参数和结果。运行时注入不导出，默认不写 reasoning，图片仍只记标识。
- 先按事件分卷，过长的单条内容优先按换行拆分，不拆开代理对或 CRLF。多卷时 `chain.json` 的 `transcriptPaths` 按顺序列出各卷，直接按顺序拼接可恢复导出文本，不应按文件名字典序拼接。
- 索引和交接文档给出首卷、卷数及搜索模式，例如在对应任务链目录用 `grep` 限定 `0001-transcript*.md` 检索关键词，再 `read` 匹配片段。若命中卷首或卷尾，可按需查相邻卷。不会自动把转录发送给新会话。
- 分卷不限制磁盘总用量；转录可能含命令输出、文件内容等敏感信息，应保护交接目录并按需清理。旧副本或原始事件中已经省略的文字不能自动补回。

### 跨 Session 任务链

每次调用 `session_handoff` 都自动建立或沿用任务链，手动交接和达到阈值后的交接使用同一逻辑。无需模型额外声明。若想为新链指定标题，可选传入：

```json
{
  "goal": "完整任务目标、范围与交付要求……",
  "plan": "如有既定方案，此处完整写出各步骤与关键设计……",
  "mainTaskHop": 1,
  "mainTaskNote": "第 1 跳用户原始需求与已确认方案。",
  "summary": "第一阶段已完成，当前状态和停点位置……",
  "completed": ["已完成第一阶段实现与校验。"],
  "remaining": ["完成第二阶段实现。", "运行全量回归测试。"],
  "nextPrompt": "停在第一阶段收尾处（可选，仅记录停点，不规定下一步必做/禁做）。",
  "multiSessionTask": { "title": "跨阶段升级任务" }
}
```

`title` 去除首尾空白后须为 1–160 个字符。省略时从目标或摘要生成标题；已有链保持原标题。插件根据当前 Session ID 的关联文件找到任务链，后续自动追加，不再区分“不建链的普通交接”。

每条任务链独立保存在配置的 `handoffDir` 下：

```text
.dsh/handoffs/chains/<chain-id>/
├── chain.json
├── index.md
├── 0001-handoff.md
├── 0001-transcript.md
├── 0002-handoff.md
└── 0002-transcript.md
```

`chain.json` 保存链元数据和各轮记录，`index.md` 按编号列出工作摘要、来源 Session、新 Session、上一轮编号以及交接文档和转录路径。摘要取 `summary` 的单行预览，最多 96 个 Unicode 码点，建议开头写本轮主要进展。旧记录在下次续链时尝试从中英文交接文档的当前状态补齐摘要，无法提取时显示 `—`，不改写旧文档。`chains/sessions/` 下保存按 Session ID 哈希命名的关联文件，供后续交接自动识别任务链。这些文件须一起保留；自动续接要求继续使用同一工作目录和 `handoffDir`。

对于 0.9.5 及以前直接放在交接目录下的 `handoff-*.md`，首次建链或旧链升级时会读取生成文档顶部的来源 Session、工作目录和末尾目标 Session，逐轮向前回溯。只导入确定匹配的记录，原文档和转录不移动、不改写，索引直接引用它们；原转录不存在或为空时标明不可用。旧链补入前序后只重排派生索引编号，旧文件名和正文编号保持不变，索引标明原编号；新文件遇到原编号路径会加唯一后缀，避免覆盖。

多个前序候选、循环、跨链冲突时不会猜测或抢占已有链。回溯在边界停止并将限制写入索引和新会话提示；已存在的循环后继或多个后继会阻止交接。扫描限于交接根目录的生成文档，最多 2000 份、每份 2 MB，不读历史转录正文；扫描不完整且无法排除已有后继时会拒绝盲目创建。创建前落盘 `pendingHandoff` 意图，若创建结果不确定则要求先核对，明确使用 `forceNew` 才允许创建替代。

新会话提示包含链路状态、主要任务要求所在跳（及其文档/转录路径与备注）、完整任务目标、完整方案（如有）、当前状态、已完成、未完成、可选衔接位置说明、历史回溯告警与子智能体接手信息。提示引导新会话先完整读完任务目标与任务链索引，定位上一轮停点后再继续完成目标，不把旧交接写成规定下一轮必须做什么或不能做什么的指令，也不自动 `@` 引用旧会话。`index.md` 以 `跳` 标记链路序号并在备注列标识 `主要任务要求`。关闭 `transcript` 或转录写入失败时仍保留交接链，索引标明不可用或写入失败。

### 子智能体交接

交接时 Host 先持久化 `preparing` 状态，再调用原生 `subagents.drainDescendants`，将停止屏障绑定到旧 parent 当前的精确 root（exact root）：

- 屏障关闭整棵旧执行树的准入，并覆盖所有后代，包括孙级和启动中的子智能体。最多等待 30 秒，只有原生确认停止后才读取最终快照、写入交接并创建或续接新会话；没有子智能体时也须经过安全屏障。
- 停止范围覆盖整树；最终快照只详细读 **直接子级**（`depth: 1`），最多 `subagentMaxItems` 个。更深的孙级只统计、不单独成节，因为它们的任务属于各自父级；记录数量上限不影响停止范围。
- 每个子智能体记下：标签、会话 id、模式（`continuable` / `one-shot` / …）、交接时状态（running / inactive）、原任务（第一条原生 `agent-message` 任务或旧版 `user` 来源的 user/message）、最近进展（最后一条助手正文）、最后调用的工具、轮次/步数、最后回合是否 `completed`。
- 等待超时不会启动新任务，也不会撤销原停止请求。若原请求仍在等待，可发新用户文本授权旧 parent 当前回合重试 `session_handoff`，加入同一停止屏障；确认停止后才可继续交接。原生停止失败则持久化为 `stopFailed`，后续重试不会通过再次调用空树停止来清除失败；先核对停止失败的工作，再在新 Session 手动接续。
- 插件热重载时按精确 root 保留并复用原停止屏障。若进程或 root 生命周期变化导致尚未确认的原屏障不可获取，将明确拒绝自动恢复；不能用一次空树停止清除未知结果，须先核对旧工作再在新 Session 手动接续。
- 旧 live root 的准入截止不可逆。新用户文本仅授权旧 parent 当前回合说明情况或在超时后重试交接，不能重新开放该 root 的子代理；这不表示同一 Session ID 永远不能恢复为新的 root。
- 迟到消息按原生 `message.id` 去重，在配置的 `handoffDir/admissions/<sha256(sourceSessionId)>/messages/` 下逐条存为 `.json`，记录来源 `agent-message` / `subagent-settled`。子代理自动消息不能使旧 parent 执行，第一版不自动转发给新会话。
- 新会话**无法给旧子智能体发消息**（旧子级挂在旧父会话下），所以续接提示里附 `## 子智能体接手`：每个未完成子智能体一段 fenced 的接手提示词（原任务、已做进度、最后工具、核对现状/只补缺口的步骤），由新会话用自带 `subagent` 工具重新派出。已 `completed` 的子智能体只进文档，不进接手清单。
- 确认停止后，子智能体日志读失败只记 warning，读不到内容时文档仍列会话 id 和状态；日志读取失败不等同于原生停止失败。
- `subagentTakeover: false` 只写文档、不生成接手提示词，仍须确认整树停止；旧的 `subagents: keep` / `off` 配置会明确拒绝交接并要求改为 `interrupt`，不会静默覆盖。

### 自定义交接提示词

“现在交接”按钮发出去的那段指令可以改：

- **在面板里改**：点开「会话交接」→「交接提示词」→「编辑」，改完点「保存」。文案存在这台设备的浏览器 `localStorage`（键 `dsh-handoff-session.handoffPrompt`），刷新、重启 DSH 都还在；「恢复默认」清掉本地覆盖。
- **在配置里改**：`cordis.patch.yml` 的 `handoffPrompt`，对所有设备生效，也是面板默认显示的内容；面板里保存的文案会覆盖它。
- 两种都支持 `{level}`（当前等级文字）、`{pct}`（上下文占比）、`{turn}`、`{step}` 占位符，发送前会替换成当前值；留空即用内置文案。
- 发送时会按需补上一段简短交接链说明：工具自动建链或续链，不需要为此传 `multiSessionTask`；需通过 `mainTaskHop`（可选 `mainTaskNote`）标明主要任务要求在链路第几跳，插件会说明链路状态并引导新会话先读完任务目标、定位上一轮停点后再继续。内置文案已包含这段说明，不会重复追加；本地保存的自定义文字和配置原文都不会被改写。
- 选了「下个会话模式」时，模式说明仍然会追加在指令末尾，不受自定义文案影响。

## 兼容性

- 0.9.9 的 `package.json` 声明 `engines.dsh: ">=0.3.0-alpha.1 <0.4.0-0"`、`engines.node: ">=20"`。DSH 兼容检查启用 `includePrerelease`，接受此范围内的 alpha、beta、rc 与正式版；`0.4.0-alpha`、`0.4.0-rc` 和 `0.4.0` 均被排除。未来 `0.3.x` 版本在声明范围内，不等于已逐版实测。
- 插件激活硬依赖 `tools`、`systemPrompt` 与 `sessionProjections`；投影注册完成后才安装读取方，注册归插件 fiber 所有。其余服务（`sessionController` / `sessionQuery` / `sessionPersistence` / `subagents` / `workspaceRegistry` / `agentPresets`）仍为可选解析（`ctx.get()` 优先，取不到再回落到同名属性）。
- 缺少 `sessionProjections` 时由 Cordis 等待依赖，注册失败则停止激活；没有 `sessionQuery` / `sessionPersistence` → 复用判定退到 `resolveAgent()`，再不行按“耐久性未验证”允许复用；没有 `agentPresets` → 面板隐藏“下个会话模式”，交接仍可用。
- 0.9.8 安全交接要求原生 `subagents.drainDescendants` 停止屏障可用；服务或接口缺失时明确拒绝交接，不能降级为只发打断请求。没有 `sessionController`（`create` / `prompt`）同样无法开新会话，工具会直接报错并说明版本支持限制。
- Client 半只硬依赖 `slots`；`conversation.composer.dock` 槽不存在时状态栏不显示，Host 侧交接仍然可用。
- 报兼容问题时请附上 DSH 版本（桌面版看 `关于`，或读 `%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\runtime.json` 里的 `desktopVersion`）和插件版本。

## 已验证

以下为各历史版本的验证记录；0.8.0 的打断结果不代表 0.9.8 整树停止屏障已在真实会话验证。

- `node --check index.js` 通过，`node selftest.mjs` 输出 `selftest: ok`。
- `node --check client.js` 通过，`node client-selftest.mjs` 输出 `client selftest: ok`（用假 React/模块加载器渲染折叠态、展开态、已交接态和无投影态）。
- bundle 已用 `plugin_manager install_bundle` 安装到 `desktop` profile，Host 激活成功；实时运行时上下文里能看到 `<session-pressure ...>`，`context_tokens` 为完整 prompt（含缓存命中），`cache_read` 为合理百分比。
- 在 Host 内做过一次 smoke test：`sessionController.create()` 成功创建新会话，`sessionController.prompt()` 被接受，新会话第一轮回复了 `HANDOFF-OK`，会话日志里能看到 `user/message` → `assistant/message` → `turn/end: completed`。
- 转录旁路用真实会话日志（3445 个事件）验证过：生成文件被正确截断到上限，开头保留首轮用户目标，结尾保留最近工具输出；`selftest.mjs` 也断言了用户消息、助手正文和工具结果都进入转录。
- 工具栏目的注册已用 `cordis_inspect_query` 的 `Tool.listTools` 确认存在。
- `Slots.listSubTree` 已确认：刷新后 `conversation.composer.dock` 出现 `session-handoff`（order 2，active），与内置 `activity`/`usage` 并列。
- 真实 GUI（desktop profile，0.5.1 时代验证；当前已升到 0.6.0 并改名为 `dsh-handoff-session`）已由用户确认：`Ctrl+R` 刷新后“会话交接”入口可见，弹层里“下个会话模式”下拉框列出 `标准` / `PTC` / `极简` / `创造` 并能选中“创造模式”；`plugin_manager list_plugins` 同时显示 `include:preset-standard` / `preset-ptc` / `preset-minimal` / `preset-cordis` 均 active，`include:session-handoff` active。
- 真实 GUI 已确认自动跳转有效：交接后界面自动切到新会话，无需手动点“打开新会话”。选中“创造模式”后交接文档头部记 `Agent 预设: cordis`，新会话的工具集里也确实带 `cordis_inspect_*`（Agent Teams 同样可用），说明下拉选择按 `提示词 → agentPreset → 创建请求` 全链路生效。
- 子智能体交接（0.8.0）在真实 GUI 里跑过一遍：旧会话派出 `quick`（已完成）与 `slow`（`Start-Sleep -Seconds 600`）两个子智能体后立即交接；交接文档出现 `## 子智能体 (2/2)`，`slow` 状态为“交接时仍在运行，已请求打断”；续接提示里出现 `## 子智能体接手` 与 `slow` 的自包含接手提示（原任务、已有进度、最后工具）。此时 `slow` 的后台作业在交接瞬间被 `kill`（会话日志 `status: killed`，`turn/end: aborted`），600 秒后也没有写出 `slow-done.txt`，进程表无残留。

0.9.17 已在临时隔离目录通过 `node --check`（`continuity.js`、`index.js`、`client.js`）以及全部 5 套自测：`admission-selftest.mjs`、`continuity-selftest.mjs`、`client-selftest.mjs`、`runtime-selftest.mjs` 与 `selftest.mjs`（含 `goal`/`completed`/`remaining`/`mainTaskHop` 校验、可选 `plan`/`nextPrompt` 及多跳链路状态与主要任务要求引用断言）。

0.9.9 的自动化回归入口为 `node selftest.mjs`、`node client-selftest.mjs`、`node admission-selftest.mjs` 和 `node continuity-selftest.mjs`。Host 自测覆盖异步投影就绪与注册失败；准入自测检查旧 parent 的执行边界、迟到消息归档及停止屏障；这些自测不能替代原生整树停止的真实会话验证。

另提供 `node runtime-selftest.mjs`：设置 `DSH_INSTALL_DIR` 为待测 DSH 安装目录后，使用该安装的真实 Cordis、AgentModel、State Map、投影服务与版本兼容检查器，在隔离 Context 中检查模型继承、连续交接、事件回放、压力上下文、交接完成标记、卸载/重载和 20 个版本边界。已在 `0.4.0-alpha.2` 通过；不读取或修改用户 profile，不创建真实会话或发送模型请求。

> 工具列表是按回合生成的：安装/启用插件后，当前这一回合不会立刻多出 `session_handoff`，下一回合（或新会话）才会出现。这是正常现象。

## 行为边界

- 只对顶层会话开放；子代理会话调用会直接报错。
- 同一个旧会话成功后再次调用会返回同一个新会话（进程内幂等）；进程重启后靠交接文档里的“来源会话 / 新会话”两行识别已有交接，返回 `reused`，不会重复建会话。
- 如果记录的新会话已被删除，下一次 `session_handoff` 会通过会话列表的 `persisted` 标记（必要时回退到 `sessionPersistence.stat()` / `resolveAgent()`）判断它是否还能继续用；不能用时自动新建一个替换会话并写一份新交接文档，旧文档保留，后续读取按文件名取最新的一份。`forceNew: true` 可以跳过复用，强制新建。
- 交接面板里可以选择“下个会话模式”（agent preset，本机默认提供 `standard` / `ptc` / `minimal` / `cordis`），默认继承当前会话模式。选择后发送的交接指令会带上 `agentPreset: "<id>"`，模型调用 `session_handoff` 时传入该参数，新会话就用这个模式启动；模式列表来自 Host 的 `agentPresets` 服务，读取失败或列表为空时面板不显示这一行，交接仍然可用。
- 创建时若预设失效并触发预设错误，会去掉指定预设重试一次；不影响模型继承。旧版宿主若没有任何会话模型读取接口，则沿用原有默认模型行为并在工具结果中告警。
- 创建新会话或发送续接提示失败时，工具返回错误并保留交接文档路径，方便重试。
- 转录写入失败不会阻塞交接：文档照常生成，工具结果的 `transcriptPath` 为 `null`，Host 日志里有 warning。
- 子智能体最终快照在原生确认旧树停止后读取；超时或停止失败时不启动新任务。新会话拿到的是任务与进度摘要，不是旧子会话本身；它必须用 `subagent` 重新派出，旧子智能体的完整日志仍可从侧边栏进入。
- 确认停止后，子智能体日志读失败可降级为只列会话 id；`subagents` 服务或原生停止接口不可用则明确拒绝交接。旧 root 截止后的迟到消息只归档；底层可能发生一次唤醒，但自动消息不能使旧 parent 再次进入模型或工具执行，也不自动转发。
- 旧会话不会自动删除；它保留完整记录，用户可以在侧边栏手动归档。
- 交接成功后，Client 半默认自动切到新会话；`autoOpenNewSession: false` 可以关掉自动跳转，状态栏会保留“打开新会话”按钮。若前端没有加载 Client 半，仍可从侧边栏进入新会话，工具结果里也写明了新会话 id 和文档路径。

## 手动验证

1. 安装后刷新一次 Web 页面；输入框下方右侧应出现“会话交接”四个字。点开它能看到上下文、轮数、步数三项进度。
2. 新开一个会话，让它做一件小事，然后直接说“调用 session_handoff 演示一下”，确认：
   - 生成了 `.dsh/handoffs/chains/<chain-id>/<编号>-handoff.md`、`<编号>-transcript.md` 和链索引；
   - 侧边栏出现新会话，界面自动跳过去（或点状态栏里的“打开新会话”）；
   - 新会话第一轮自动开始，并引用了交接文档；
   - 旧会话最后一条是工具结果。
3. 点开“会话交接”面板，在“下个会话模式”下拉里能看到本机全部 preset（默认 profile 是 `Standard` / `PTC` / `极简` / `创造`，镜像里标 `· 默认` 的那个是当前默认 preset）；选“创造模式”再点“现在交接”，新会话的 Agent 预设应是 `cordis`（交接文档头部的“Agent 预设”一行会写着它）；面板里选“继承当前模式”时，新会话与旧会话模式一致。下拉框只在 Host 读到了 preset 列表时出现，为空时整行隐藏、交接仍可用。
4. 交接完成后界面应自动切到新会话（`autoOpenNewSession: false` 时留在原地，状态栏出现“打开新会话”）；手动点状态栏的“打开新会话”也应能切过去。
5. 在新会话里追一句“上一轮那个命令的完整输出是什么”，它应该去 `grep` 转录文件，而不是说“看不到旧对话”。
6. 把阈值临时调低（例如 `turnsSoft: 1`）可以看到“会话交接”四个字从次要色变成警告色，`<session-pressure>` 也同步变化。
7. 子智能体验证：让旧会话派出含孙级的耗时任务，在仍有运行中或启动中的子智能体时交接。应先确认旧树停止，再生成最终 `## 子智能体` 快照和 `## 子智能体接手` 提示，新会话才可重新派出。超时应不启动新任务，原请求仍在等待时可发新用户文本重试同一屏障；停止失败应持久阻断自动交接，提示核对旧工作并在新 Session 手动接续。旧 root 不得再接受子代理，迟到消息应按原生 id 在 `handoffDir/admissions/<sha256(sourceSessionId)>/messages/` 逐条存为 `.json`，且不触发旧 parent 执行或自动转发。
8. 将 `subagents` 配为 `keep` / `off` 后调用交接，应明确拒绝并要求切换为 `interrupt`，配置值保持原样；同时回归自动建链、标题继承、手动提示词和压力阈值行为。

> 本机没有可用的 Electron 浏览器（`dsh_browser_open` 报 browser provider unavailable），界面视觉验证由用户在真实桌面窗口里手工完成；`session-handoff` 占位已用 Client 的 `Slots.listSubTree` 确认 active。刷新后若状态栏仍不出现，先看浏览器控制台是否有 Client 半的加载错误。
