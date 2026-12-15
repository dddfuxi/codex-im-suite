# codex-im-suite 项目架构

### 3.6.1 记忆文档、检索与监听

```mermaid
flowchart LR
    Source[记忆源 Markdown 与归档] --> Scan[合并源事件并核对指纹]
    Scan --> Snapshot[校验后的来源快照]
    Snapshot --> Search[已确认项索引与关系图]
    Snapshot --> Views[总索引和说明的受控区块]
    Rules[身份、规则、工具说明] --> Prompt[逐份校验的行为上下文]
    Rules --> Local[本机五个固定文档 ID]
    Views --> Local
    Local -->|按需读取| Preview[只读文本预览或默认编辑器]
```

- Runtime `knowledge-index-service.ts` 只采集记忆分区、兼容 v2 和指定归档。监听合并短时事件并比较内容与来源元数据，根目录阅读入口、状态和备份不作为事实源。两份阅读入口共享来源与计数；只有时间变化时保留已有文档。源读取或编码失败时保持上次可用索引并报告错误，可修正后重建。受控块先于派生索引写入，各文件独立替换，不保证跨文件原子性。
- `verified-file.ts` 与 `agent-home-document.ts` 负责有界读取、文件身份与严格解码。异常行为文件不进入当轮上下文；其他文件独立读取。机器状态兼容读取旧位置，生成时放在正文后；候选和归档不进入默认检索。
- 原生 `AgentHomeDocuments.cs` 按当前记忆根和固定 ID 复核文件。共享 Control API 的 `memory.previewAgentHome` 和 `memory.openAgentHome` 只供本机桌面；状态快照只携带文档元数据，预览结果以纯文本局部显示。关闭预览、切换目录或隐藏页面后清除内容。自维护统计与实际写入时间独立展示。
- 历史故障修复工具 `scripts/repair-memory-index.mjs` 独立于日常重建，只识别连续空字节前缀和完整旧版四节索引。默认只检查；停机后按原 SHA-256 备份、复验、替换。若状态仍标记正在监听，须核对已退出的原进程、根目录及停机状态摘要。回退只接受完全匹配的修复后字节，后续重建或编辑会阻止覆盖。

### 开发工作树、缓存和归档

```mermaid
flowchart LR
    Repo[物理工作树路径] -->|SHA-256 前 12 位| Dev[本机独立开发目录]
    Dev --> Scratch[scratch 临时构建和隔离夹具]
    Dev --> Archive[archive 受审前像、候选与回执]
    Archive --> Snap[source-snapshots 按版本保存工作树差异]
    Release[release 生成目录] -->|两份发行指纹批次一致| Artifacts[release-artifacts 分发文件与 SHA-256 清单]
    Archive --> Artifacts
    Archive -->|校验固定前像和源码| Prepare[受审候选脚本]
    Legacy[旧 tmp 同版材料] -->|仅该版本归档目录不存在且脚本显式允许| Prepare
    Prepare -->|独占新建或确认字节一致| Archive
```

`scripts/lib/development-paths.mjs` 由 Node 生成器和 PowerShell 的 `scripts/development-path.mjs` 入口共用，按物理仓库根分区。Windows 使用 `%LOCALAPPDATA%\CodexImSuite\development\<id>`。拒绝仓内根、目录重定向、越界和非普通输入。已有版本归档目录时，缺件不借用旧目录。旧专用部署的临时目录校验及更新中心独立的包、备份、回退规则不变；历史回执内绝对路径仅记录当时位置，迁移后通过对应目录映射查找。运行版与 `CTI_HOME` 均不依赖开发归档。

`scripts/inventory-development-changes.mjs` 以只读 Git 命令采集当前分支、HEAD、暂存索引指纹和工作树差异。快照仅复制选定开发文件的当前工作树字节，逐文件复核并重读 Git 状态，最后写完成清单。该快照不提供发布或自动恢复权限。

源码树保留项目 hooks 和 `.codex/config.example.toml`；个人配置、指定本机样本和 `release/` 不参与源码提交。`scripts/archive-release.mjs` 只接受固定分发路径，复核 portable 与 installer payload 指纹的角色与批次后，将 ZIP、便携指纹和 installer 目录复制到新目录。拒绝链接，比较源与副本 Hash，并重读源目录清单，最后写 `manifest.json`。这证明存档时的文件内容，不验证 ZIP 内部、发行完整性或当前运行版本。

### 3.6 多机器人与并发执行器

```mermaid
flowchart LR
    UI[本机机器人管理] -->|机器人 ID 和配置版本| Host[原生 BotFleet]
    Setup[窗口内的本机接入编辑器] -->|用户点自动识别| Lookup[本机 FeishuApplicationOwner]
    Lookup -->|应用凭据换临时令牌| Self[飞书当前应用信息]
    Self -->|仅当前企业成员所有者| Review[本机核对姓名和 Open ID]
    Setup -->|手动指定| Review
    Review -->|确认并保存| Host
    Host --> Main[主状态根与 Bridge]
    Host --> Child[子状态根与独立 Bridge]
    Panel[对应面板的执行器与模型] -->|启用列表和唯一默认| Profile[当前机器人的配置]
    Panel -->|本机窗口单独授权| Grant[绑定机器人与应用的 DSH 密文]
    Session[有本地绑定的会话详情] -->|单独选择或清除| Pref[本状态根的会话偏好 v2]
```

本机桌面命令 `botFleet.list/create/edit/configure/open` 使用共享 `BotFleetItem / BotFleetSnapshot`。列表单独显示配置完整度、进程和本次运行的新鲜飞书连接，不能据此宣称真实收发成功。HTTP 与飞书 Owner stdio 不提供集合管理。主面板列举直属 `bot-instances/<id>/config.env`，用配置摘要拒绝过期编辑，内嵌本机控件接收凭据。`MainForm.FleetViews` 在同一顶层窗口为选定根创建独立的视图与 WebView2，按根传递子进程环境，使用独立记忆、授权、项目和任务目录，默认工作区在状态树外。各进程仍使用同一 Windows 用户，不等同于操作系统用户隔离。

切换前检查写操作、安装和草稿，目标初始化后复核配置版本，成功才退役旧浏览器。主窗口始终持有绑定主根的 Control API，子视图不能改共享安装。会话、媒体映射和浏览器配置按根分开。接入、项目与 DSH 使用 `MainForm.LocalEditor`，密钥不进入网页。普通确认和文字输入通过页内 `PanelFeedback`。

`control-panel-state/v2` 去掉原发布状态和 Git 脏文件计数。日常和专业模式共用 `ServiceWorkspacePage`：服务按当前依赖、可选和兼容分组；节点只投影本机与上报设备；执行器分开展示选择、运行报告与实际任务。飞书消息事件按当前代际过滤，含补捞，不是交付证明。

`agent_kernel.bot_behavior` 只接收当轮适配器名称和当前 Agent Home 的身份、安全、工具文档。按文档分配字符预算，过长时保留首尾；压缩上下文时补足缺失段。分类器无此上下文，纯文字路径不追加工具准则，MCode 0.8 仍只收原文。主记忆根不得与子实例树重叠。

3.7 不再创建隐藏的 WinForms 工具栏、服务卡、会话查看器和设置窗。状态由各视图字段持有，日志只保留脱敏活动流。两套 MCP 命令共用当次目标和返回值，移除 mcp.selectedId、runtimeStatus、details。主机进程账本用 VersionedJsonFile 按前像写入，停止前核对 PID、进程创建时间、启动器和工作目录；旧记录缺创建信息不能直接结束进程。回复预设仅改风格键。

服务清单只计算本地更新资格，工具健康不取决于更新权限。显式更新经 RuntimeUpdateCandidate 与 RuntimeCliProcess 按参数、取消、超时和输出预算执行，跳过已最新版本。禁工具群聊不注入普通会话历史、项目工作档案、工具准则或工作区计划，保留本人设定的机器人身份、安全规则和当轮许可的文档证据。旧工作流执行重试的冻结输入不重写。

3.6.2 首次接入由 `FeishuOwnerPicker` 保管窗口内候选。查询前后按同一机器人重验配置版本、停机与应用唯一性，网络请求不持保存锁。仅向飞书固定 HTTPS 地址请求自建应用令牌和 `application/v6/applications/me`，指定 `open_id`；总限时 12 秒，单份回包上限 256 KiB，禁重定向。应用 ID 一致、类型为自建应用且当前所有者为企业成员时才展示候选；姓名只作显示。切换模式、改凭据或关闭窗口即撤销候选和未完成请求。确认时复核凭据绑定，再走 `BotFleet.Configure`、权限快照和配置保存；不新增 Web 命令，不把令牌或原始应用回包写入状态。

新机器人或主动换后端的主机器人固定默认执行器。只有主面板的原生机器人管理可更换这一绑定，已启用的其他执行器可按会话或合规的单轮指令选择。Windows supervisor 的互斥、PID 及启动标记同时约束安装路径和状态根；旧版无根标记只兼容默认实例。更新中心切换共享程序前检查子实例，3.4.0 的 supervisor 和语音 CLI 限定唯一前后像并与 daemon 和面板一并回退。语音设置写入只变更语音白名单键，保留各机器人身份与路由；首次接入复用原生权限快照，启动前核对 Owner、允许名单和后端。配置与权限各自核验，不声称跨文件事务。

**本机配置。** `ExecutorSettings` 和 Runtime 的 `config.ts` 共同校验 `CTI_ENABLED_EXECUTOR_IDS`：只能包含不重复的 `codex`、`deepseek-harness`、`mavis-agent`、`claude-cli`，且必须包含 `CTI_DEFAULT_EXECUTOR_ID`。设置快照对应 `enabledExecutorIds`、`defaultExecutorId`、`dshModel` 和只读的 `dshApiKeySet`。按改动字段提交执行器与模型设置，重启后加载。未提供列表的旧配置保留原路由；旧 `deepseek` 只供既有固定机器人沿原官方 Chat Completions 链使用，不进入新列表。

`executor.setSessionDefault` 只允许本机 WebView 提交会话 ID 和执行器 ID。原生 `ExecutorSessionDefaults` 在当前机器人锁内复读本地会话和启用列表，经 `VersionedJsonFile` 保存到 `CTI_HOME/runtime/executor-session-defaults-v2.json`。空执行器 ID 清除单条偏好；本地读失败显示未知。停用时不删除或改派原绑定，即使只剩一个执行器也允许主动清除。不从旧 `executor-session-defaults.json` 导入选择。

```mermaid
flowchart TD
    In[原生入站及当前绑定] --> Pick{当前回合首次选择}
    Pick -->|新鲜 Owner 私聊开头的指令| Check[复核身份、绑定与启用列表]
    Pick -->|未指定| Session[会话偏好或机器人默认]
    Session --> Check
    Retry[已获准的执行重试] -->|仅原执行器| Check
    Check -->|缺授权、停用或来源受限| Stop[说明阻塞，不改派]
    Check -->|按本轮固定| Map[本进程的执行器实例表]
    Map --> Codex[Codex 及其模型来源链]
    Map --> DSH[DeepSeek Harness 无窗口 CLI]
    Map --> MiniMax[MiniMax Code 或兼容 Mavis]
    Map --> Claude[Claude CLI]
    DSH -->|单次文本规划或回答| Loop[Runtime 校验计划与工具权限]
    Loop -->|获准后执行| Tool[TurnToolExecutor 与同轮回执]
```

**并发与路由。** Core 的 `withInboundTurn` 传入原始来源及新鲜本人私聊判定。Runtime `main.ts` 按当前状态根创建 Provider 表；`harness-router.ts` 以 `AsyncLocalStorage` 为每次入站保存会话与首次选择，分类、证据恢复和回答共用该选择。使用新 SDK 线程，不改变 Bridge 会话和历史。多会话可并发，同一请求不广播。先取原消息开头的 `@dsh / @codex / @minimax / @claude` 指令，再取当前会话偏好，最后取机器人默认；指令须复核当前 Owner、原飞书私聊和有效绑定。群、历史、模型文本、回调及内部恢复不能签发临时选择。工作流重试由进程内标记固定原执行器。状态损坏、执行器未启用或未就绪时失败关闭，不进入另一执行器。仅本地模式只允许 Codex 继续按已有本地策略判断；Codex 自身的模型来源链不跨执行器。

**DeepSeek Harness。** 本机 `executor.configureDshModel` 只接受空对象，原生 `DshModelAccess` 在已配置飞书应用的当前机器人窗口接收新授权，按 Windows 当前用户、机器人 ID 和应用 ID 绑定独立 DPAPI 密文。只选择 Flash 或 V4 Pro，不借旧版 API 密文、桌面账号、历史或全局环境。Runtime `openDsh` 仅为受信配置中的 DSH 模型创建授权。下游地址固定为官方 Messages 服务，不由 Web 或提示词指定。

Bridge 在启动时创建执行器。后续启动自动复用同一绑定下的本机凭证；更改或清除后要重启此实例。3.6.3 的 `DshModelAccess.ProjectStatus` 只向本机 WebView2 的 DSH 报告补充只读提示：按相同用途校验 DPAPI 后立即清零明文字节；按当前状态根核对 PID、运行代际、新鲜心跳、报告与配置时间。配置晚于启动只提示可能待应用，无法核对时不把历史报告当本轮状态。仅本地模式独立拦截。提示不写回执行器报告、不提交密钥摘要、不发模型请求，HTTP/API 及共享服务状态不做解密检查。

`deepseek-harness-layout.ts` 核对 Windows 桌面安装布局和内置命令行入口；`runtime-process.ts` 仅在该专用启动路径启用 Electron 的 Node 模式。每次推理创建独立临时 Home 和最小 profile，通过标准输入传入文本，模型密钥只交给相应子进程。禁用 DSH 自带文件、Shell、Skill 和子代理能力；这不是操作系统沙箱。启动与输出有界，`deepseek-harness.ts` 校验单轮会话、阶段、终态、完整文本与用量，缺失用量保留未知，结束时核验临时目录身份并清理。输入附件、不明授权、仅本地模式均不能发起 DSH 推理。工具任务仅复用 `CodexLocalCliProvider` 的受控 JSON 计划循环，不启动 Codex 代办。工作区、角色及工具准入由套件复验，只有同轮配对的成功工具回执可证明执行。超时、输出不完整或清理未确认时不跨执行器重放。

### 3.2.5 当前项目权限与本轮写入

```mermaid
flowchart LR
    A[飞书本人原始消息] --> B{当前项目权限整句查询}
    B -->|是| C[Owner Host 核对身份、绑定和登记]
    C --> D[直接回复状态和对应操作]
    B -->|否| E[识别开发动作和限制范围]
    E -->|咨询或只读要求| F[只读回合]
    E -->|明确编辑或构建| G[复验当前项目和本轮挂载]
    G -->|可写且通过复验| H[受限执行并核对工具回执]
    G -->|受限| I[返回实际原因与处理入口]
```

`projectCommand` 只接管整句当前项目权限问法，复用 `handleOwnerDevelopment` 的实时原生私聊与 Runtime 校验。查询不启动模型、不申请额外权限，也不能证明系统已成功写入。指定其他资源、组合任务和权限校验代码仍走正常路由。

`isDevelopmentRequest` 只从原请求判断动作，区分“先看再修”“不要提交”与全局禁止修改。对已核实的 Owner 开发请求，`conversation-engine` 将缺省或仅本地探查要求改为需要执行证据的工具回合；已指定的工具族、输入证据、只读登记、跨项目限制及派发前指纹复验仍有效。模型空口声称本轮只读沿用缺证据预算，已有工具派发、权限请求或禁止重放标记不再派发。

### 3.2.4 上下文预算与证据

```mermaid
flowchart LR
    A[原始请求] --> B[Core 证据焦点]
    A --> C[Agent Home 当前工作区]
    C --> D[源摘要校验与分段索引]
    D --> E[相关只读事实]
    B --> F[Provider 组装输入]
    E --> F
    F --> G[SDK 最终输入]
    A --> H[独立受限分类]
    H --> I[已核验 CLI 与固定短指令]
```

Agent Home 仍逐轮读取行为文档及当前工作档案，磁盘源为 `work/<workspaceId>/工作档案.md`。Runtime 的 `work-profile-retrieval.ts` 按路径与 SHA-256 复用进程内位置索引，最多 16 份、每份 2,048 段；不保存查询或结果副本。明确查询从 v2 当前有效条目或旧长文选取，含只读标记最多 700 字，未命中省略；无关键词、续问和查看完整档案保留旧有界视图。普通飞书私聊的定向片段若被 Codex 系统提示预算截掉，按同轮 Host 字段补入一次，低于原生引用优先级。群聊、独立教程和分类不走这条补入路径。

Context Broker 保留原始证据，只在单一确定性当前消息中精简投影，实际请求与原文一致才去掉重复正文。普通回合压缩固定回复规则，隔离分类只在固定 CLI 校验成功、全新受限 Home、无挂载及执行需求时写入静态短指令。快照是组装层记录，不能当成平台 Token 计量。

成员身份显示：`PermissionSnapshotFile` 保持权限原像与版本；面板 `PermissionView` 和 `permissions.members.get` 的 Owner 展示投影按精确 ID 从同状态根 `FeishuPermissionDirectory` 解析姓名。只接收匹配会话的人类发送者元数据，限制单文件和总字节，拒绝链接、机器账号和歧义。Web 与飞书短编号只帮助辨认；原授权、预览确认与写入仍用完整 ID 和权限快照版本。

面板通过 `SuiteTargetResolver` 同时定位 Runtime 和内置扩展清单。开发版与便携版读取各自 `config` 下的扩展清单；安装版读取自身技能根下的 `mcp.d`、`skills.d`、`plugins.d` 和 `config/extension-catalog.json`。显式指定的开发目录可作为安装版资源根，不改变内置清单来源。用户清单来自当前 `CTI_HOME/extensions/manifests`，手动导入不覆盖已有 ID。Codex CLI 的全局注册需要完整开发版或便携版；安装版仍可查看和管理自身清单中的服务。

便携输出和安装载荷复用同一打包检查，从包内 `config/mcp.d` 枚举启用项，解析随包的来源、启停脚本及安装脚本，并阻止缺件发布。外部服务、项目目录、凭据及可执行依赖仍在使用时独立验证，资源检查不会启动 MCP。

更新时间：2026-12-15

## 0. 架构文档维护规则

- 本文是 suite 当前架构的唯一主文档，后续不要再新增平行的架构说明文档。
- 项目内已安装 `project-architecture-diagram` skill，架构变更时优先使用该 skill 更新本文。
- 修改模块边界、运行链路、provider 路由、MCP manifest、Feishu 收发、记忆索引、打包发布链路时，必须检查本文是否需要同步。
- 检查入口：`scripts/update-architecture-docs.ps1`。
- 变更过程和阶段性风险记录到 `docs/DEVELOPMENT-LOG.md`，不要塞进本文。

## 运行版更新与恢复

```mermaid
flowchart LR
  Build[已验证候选] --> Package[固定组件清单与前后哈希]
  Package --> Review[按摘要批准本机发布]
  Review --> Feed[当前用户保护的稳定与预览通道]
  Panel[安装版更新中心] --> Feed
  Feed --> Idle{空闲且基线匹配}
  Idle -->|通过| Install[正常停机和分项备份替换]
  Install --> Check{重启和运行证据}
  Check -->|通过| Receipt[登记生效版本]
  Check -->|失败且可安全还原| Rollback[按原哈希恢复并复验]
```

默认安装版由 `SuiteUpdateLauncher` 核对程序目录以及状态根，只允许本机 WebView 无参数打开独立窗口。面板内嵌更新工具，按内容摘要落地并复验，程序被替换后窗口仍可处理回执。`WebLiveSyncStatus.canOpenUpdateCenter` 与旧开发同步分开；`display.json` 只供顶部展示。操作依据是当前 Windows 用户 DPAPI 保护的 `catalog.dpapi`、不可变清单摘要、逐文件前后像和独立备份。发布和面板启动会检查空闲队列，单一等待进程复核版本和取消状态，无定时任务。受管运行版号独立于 npm 元数据。

面板版本由 `CodexImSuite.ControlPanel.csproj` 的三段 `Version` 提供，Vite 构建时校验后注入 `__PANEL_VERSION__`。默认安装版顶部展示受管版本摘要，只有本机 WebView2 且 `canOpenUpdateCenter` 成立时才提供更新入口；无法使用时展示面板构建版本。面板不再提供源代码发布页。构建版本、开发包元数据和已验收的运行版本互不替代。

`suite-update.ps1` 管理通道、同一部署互斥、生命周期及版本登记。`suite-update-lifecycle.ps1` 检查工作流、消息、控制请求、计划占用及进程归属，复用安装版 daemon；`suite-update-engine.ps1` 只替换清单允许的 daemon、面板闭包、受管 CLI 和 3.4.0 固定前后像的 supervisor，逐项备份和原子替换，拒绝路径重定向和未知前像。实际生效要求新进程、文件、心跳、飞书 WS 和本代计划控制均通过。非跨文件事务；中断时先核实安装、备份和服务，不自动覆盖陌生字节。保留旧整版标记，真实任务结果另行取证。

Windows x64 的 SDK 0.132.0 通过官方可执行路径选项绑定已验 CLI 0.177.4，其他 SDK 仍由自身管理。受限分类和纯回复每次获取新目录，复制已选服务的允许配置，不复用已初始化的受限 Home。启动异常与流不完整分别报告；无工具启动失败不重放、不允许补交。卡片标题先判断失败，再匹配轻聊天。

面板专用包复用相同引擎，但不调用 Bridge 启停，必须同时证明 PID、Supervisor、daemon 字节和服务健康未变。用户点击打开更新中心时只隐藏控制台，面板核对新进程的窗口句柄与标题才确认打开。常规候选通过 `new-suite-update-from-release.ps1` 交叉核对同批便携版与安装载荷的发行指纹、面板闭包、daemon 以及目标基线；`-IncludeUpdateSymbols` 可保留面板 PDB 以匹配现有安装形态。制包不批准、不部署，也不隐式继承另一版 CLI。

## 3.2 飞书 Owner 私聊中控

固定命令、中文短句和原生回调在通用模型回合前处理。Core 的 `application/owner-panel.ts` 只保存五分钟内的菜单、回执与服务端动作；平台卡片仅带随机键和选项序号。Runtime 的 `owner-panel/host.ts` 复核当前权限文件、私聊绑定、会话、工作区与配置，确认后持会话锁调用唯一领域入口，失败或未知不重放。

```mermaid
flowchart LR
    F[飞书本人私聊] --> A[FeishuAdapter 原生事件]
    A --> C[Core 菜单与回执校验]
    C --> H[Runtime OwnerPanelHost]
    H --> S[会话来源与 JsonFileStore]
    H --> M[模型目录及 PanelSettingsHost]
    H --> E[Bridge 扩展选择]
    H --> T[计划 Host 与重启控制]
    H --> N[同版面板固定 stdio]
    N --> P[VersionedJsonFile 与内置预设]
    E --> R[Codex Home 与 McpBridge]
    M --> R
```

- 会话归属来自同一私聊的可信流式卡记录、带原始身份的工作流或绑定的来源摘要。冲突排除；切换时再核对项目登记、真实目录、模式与目标空闲状态，清理不兼容的 SDK 线程绑定。中控不读取桌面聊天数据库。
- `owner-panel/sessions.ts` 仅为已核验的当前会话、当页至多五条历史或选中目标读取 `data/messages/<id>.json`（每份最多 256 KiB，拒绝重定向、硬链接、重复字段及无效 UTF-8）。`session-topic.ts` 复用 `feishu-private-text.ts` 过滤整个用户回合，从可用的首条提问取短标题，跳过命令、确认语、元数据和敏感内容。无可用主题时显示通用名称或“暂无主题”。不触发归档、模型、外部查询或历史回写。名称只供首页、列表和确认结果展示，按钮仍在 Host 绑定完整 ID；旧项目未登记不能切入。
- 当前私聊模型选择保存在进程内，绑定用户、聊天和会话；普通 SDK 提交时重验，其他会话、分类器和受限整理不继承。模型目录、配置请求、SDK 提交与服务端回报是不同证据。全局设置比较配置前像、原子保存并回读，重启后加载。
- 扩展选择保存在当前状态根的 `extensions/bridge-selection.json`，绑定可信来源与摘要。仅改变 Bridge 工作目录的受控技能链接、插件选项和 MCP 有效清单；凭据委托、隔离、实际服务进程和工具准入仍独立。
- 角色、群权限和回复风格预设经同一发行目录的原生入口 `--owner-panel-stdio`，限定五个命令、显式状态根和有界 UTF-8 帧。角色变更后仅允许按本次后像和原绑定回读；权限写入沿用桌面文件锁与版本比较。计划卡携带的版本由 Host 闭包保管，手动启动在受理后返回，取消绑定本次运行。

## 3.1 私聊项目权限与单次 Git 授权

```mermaid
flowchart LR
    IM[飞书私聊] --> B[Core 验证身份与绑定]
    B --> W[工作区选择卡]
    W -->|原卡回执与项目复核| S[新会话绑定目标目录]
    B --> H[Runtime OwnerDevelopmentHost]
    H -->|权限查询| R[只读说明与操作入口]
    H -->|当前可写项目的开发请求| P[TurnWorkspacePlan 与工具证据]
    H -->|仅申请快进| C[一次授权卡]
    C -->|工作区干净或明确保留未跟踪文件| G[会话锁内复核当前上游和本地状态]
    G -->|仅抓取当前分支| F[核对祖先关系、变更路径和本地冲突]
    F -->|可安全快进| M[按已验证的提交快进并回读]
    C -->|取消或过期| X[作废]
```

Core 的 `workspace-registry-access` 与 `workspace-chat-policy` 只按登记表识别和选择项目。新鲜私聊绑定的原会话缺失时，路由只在原目录重建身份；失效目录拦截任务，仍允许重新选择。普通咨询不因 Owner 身份自动可写。开发请求在 `conversation-engine` 规划和派发前复验，`workspace-plan` 只放行当前项目；执行完成仍需工具回执。只读上界、受保护路径、跨项目及非 Owner 规则独立生效。

`application/owner-development` 区分权限查询、拉取意图和原生回调。自然语言拉取由禁工具分类器确认；命令和卡片都不能传入命令参数。凭平台发送回执在进程内绑定五分钟一次性确认。默认拉取与保留未跟踪文件的按钮使用独立随机码，共享一次领取与撤销。Runtime 的 `projects/owner-development` 复核现行策略、目录身份、HEAD 和仓库配置，`owner-git-pull` 限定本机 Git、环境与上游，禁钩子和自定义命令。

Git 允许同一远端配置多条精确分支映射。Runtime 逐条核对来源与同名跟踪引用，拒绝重复、大小写歧义、混用通配和改写目的地；实际抓取使用空 `--refmap=` 和当前上游的唯一显式映射。两种选择都检查暂存区与已跟踪改动、分叉、链接、子模块和新增路径冲突。保留模式仅放行无关未跟踪文件；合并禁用自动暂存与覆盖忽略文件。Core 只将 Host 固定原因映射为提示，不回显远端原文。获取与合并结果分开判断，未知不重放。

项目目录和权限由本机面板在服务停止后按文件版本与二次确认写入。受管更新从 3.1 起如包含 CLI，构包、切换和 SDK 启动均校验同一版本根的可执行程序、包元数据、代码模式宿主、搜索工具、命令运行器及 Windows 沙箱安装程序。旧版回退按其原始清单核验。

## 0.1 飞书任务如何继续、阻塞和补交

```mermaid
flowchart LR
  A[原消息与当前权限] --> Ceiling{群及成员限制允许}
  Ceiling -->|否| Denied[说明受限项]
  Ceiling -->|是或私聊| B{是否含云资源}
  B -->|否| E[执行要求与工具证据]
  B -->|是| C[应用逐项读取]
  C -->|输入齐全| E
  C -->|部分可读| D[禁工具草稿和缺项说明]
  C -->|本人私聊且确需授权| H[最小授权与加密待续单]
  H --> I[复核身份、会话、角色和工作区]
  I -->|一次领取| C
  I -->|不匹配| J[阻塞或过期]
  E --> F[冻结交付计划]
  F --> G[附件回执后发布完成正文]
  G -->|发送未确认| K[工作台或原卡片申请补交]
  K --> L{当前权限和原计划复验}
  L -->|通过| M[只发送未确认项]
  L -->|失败| N[保留原因，禁止重放]
```

Core 的 `execution-requirement` 区分用户要教程、要求执行和助手声称已完成。只有同轮配对成功的工具结果可证明动作。会话引擎和兼容工具循环共用恢复预算；没有派发证据的权限推断可重新规划，已派发或结果未知的动作不得换路径重放。已配置 hybrid 且回环可用时，独立短文本可本地分流；有附件、依赖历史、指定执行器或不满足条件的任务沿用原路由。Runtime 的 `turn-model-usage` 将可观察调用、重试与切换原因写入 UsageMeter，缺少的用量保留未知。

`feishu-cloud-documents` 按原始顺序记录资源类型、来源、截断和失败原因。群聊只使用应用身份；私聊的个人令牌仅用于未解决项。部分草稿不获得工具和历史挂载。Workflow 通过 `workflow.goal.document` 区分等待、部分、阻塞、重新核对及提示送达；后续执行另记。授权记录不提供执行重试权限。

`FeishuAuthorizationContinuations` 是单 daemon 的待续索引，使用 Windows 当前用户 DPAPI 保护请求。OAuth 回调验证真实用户，断线保留可恢复项；共享 CLI 只允许本人 Owner 私聊，设备会话不跨重启。恢复在原会话锁内复核绑定、角色、工具指纹、当前项目和工作区，领取后中断保留未知。进入交付后只按原 Journal 和 Hash 补交，不重跑模型、写入或云操作。

`computer.inspect` 使用现有计划任务工具表与权限快照，单次查询和定时采集共享只读实现。进程与资源指标来自本机，服务状态来自近期观测，无新鲜证据则标未知。静默执行保留历史，异常模式对同一指标连续两次异常才提示，已通知的持续异常去重。

绑定云文档证据的回合从 Manager 经 Engine 以进程内 `cloudDocumentEvidence` 传递只减权标志，跳过普通 Prompt 快照。外层观察者和独立 Hub 统一用 `startProviderWorkflowRun`，仅留补交必需的绑定，不持久化可重放输入；旧记录的云证据标题只能拒绝重放，不能授权工具或补交。

## 0.2 本人私聊怎样关联桌面会话

```mermaid
flowchart LR
  A[飞书原生入站去重] --> B[原任务与飞书交付]
  A --> C{本人实时私聊且绑定有效}
  C -->|普通文字、权限查询或只读巡检| D[过滤敏感内容并登记消息指纹]
  D --> E{原生引用联调通知}
  E -->|是| F[关联原会话并排入固定核对请求]
  E -->|否| G[按 Owner、私聊与工作区定位收件入口]
  B --> L[可信阶段、配对工具计数、执行和投递结果]
  G --> M[本机最新进度页]
  L --> M
  G -->|核验末轮和队列后可写| H[同一轮展示阶段与终答]
  L --> H
  H --> N[回读消息和阶段，保存摘要]
  G -->|原进度入口被占用| M
  G -->|迁移旧回执且两次明确写占用| I{未提交并复验通过}
  I -->|是| J[仅迁移一次] --> H
  I -->|否| K[保留未知状态，不重放]
```

Core 的 `application/feishu-desktop-dispatch.ts` 只观察已去重的本人实时文本。Runtime 复核 `CTI_HOME/feishu-desktop-dispatch.json` 的启用时间、Owner 和私聊指纹；`feishu-desktop-dispatch/state.json` 记录关联、消息摘要与派送回执，不记正文。先落盘再调用，失败或结果未知不自动重发。引用通知只允许固定的回执核对请求；CLI 接受排队不证明桌面已经唤醒。

`feishu-desktop-transport.ts` 校验专用 CLI 的位置和哈希。桌面记录使用 App Server：保留当前账户可见的提供方 ID，只在记录进程里将地址指向一次性本机回环响应器，替换鉴权和请求头，关闭 MCP、插件、Hooks 与通知并复查配置。3.3.0 由 `FeishuDesktopProgress` 提供阶段、配对工具统计和独立投递状态；每个原请求最多一轮、六条阶段消息和一条终答，短任务可只写终答。展示流限时 15 分钟，超时只提示核对；不取消原任务、不调用模型或执行工具。桌面记录不是 Workflow 成功凭据。

显示归属按 Owner、原私聊和规范工作区生成摘要，独立于后台会话刷新。新任务仍按当前真实会话核对权限，桌面历史不作为执行上下文。迁移时优先按本次旧绑定沿 v1 链定位最新固定回执；只有旧入口两次明确写占用且未提交、复验通过才允许一次新建。新入口保存 `inbox-<摘要>.json`，以账户列表、标题、来源、工作区、空队列和末轮完整消息指纹核对续接。保存前先回读本轮各条内容和顺序。游标与 v1 账本为分别校验的单文件写入；接手、漂移、提交后超时或未知错误不转投、不重放。

`feishu-desktop-board.ts` 在派送状态目录按同一归属原子替换 `progress-<摘要>.html`，仅记录最新任务的枚举、时间和计数，不含聊天、工具参数或结果原文。页面无外部请求，浏览器重读同一文件；活动记录 45 秒无更新标明状态未知。原入口被占用时只在提交前有限重试原记录，页面仍独立更新。CLI 可读和浏览器刷新不能推断已打开的桌面侧栏会自行刷新。

工作台只有在唯一匹配原飞书私聊时才尝试 `workflow.desktopLink`。桌面宿主 `DesktopReceiptLink` 从当前账本按 runId 重取原消息和发起人，核对启用时间、Owner 与聊天摘要、唯一消息回执及其 `linked` 或 `projected` 绑定。`workflow.desktopOpen` 点击时再查一次，只允许启动由已验证 GUID 构成的 Codex 会话链接。两条命令均限本机 WebView2，不接收前端传入的 URL 或线程号，不排入新请求。

## 0.3 独立教程与普通任务

`application/standalone-advice.ts` 只对新鲜私聊中可独立回答的单一问题作本地记忆分类，唯一确定结果为忽略，不授予记忆写入。仅本地路由、引用、附件、明确记忆与复合任务不走此路径。Manager 再核对执行要求、工作区及已准备的证据。符合条件时通过 `standaloneAdvice` 进入原有 `response_only`，保留身份、安全规则、会话指令和回复风格，省去近邻历史、工具清单、临时挂载和通用动作协议。

独立教程的渠道身份只保留飞书显示名和必要的身份规则，不拼装表情或贴纸目录。Runtime 在固定 CLI 校验通过、来源齐备、要求全新线程且没有历史、挂载、附件或执行证据需求时，在本轮临时 Home 独占创建固定的 `capability_router.standalone_advice_sdk` 指令文件。SDK 只接收该路径作为 `model_instructions_file`，同时省去随包技能和部分工具说明；会话、身份、风格和问题仍走普通输入。Home 随受限回合回收。普通任务、分类和证据整理不替换 CLI 基础指令。CLI 可继续附带部分工具定义；运行权限由独立的沙箱及事件门禁控制，请求长度不能替代模型上报的 Token。

SDK 受限调用不读写普通线程绑定。Engine 在动作解析与历史保存前将回答收口为纯文字，拒绝动作、附件、未经证实的执行声明；保留工作流和分项投递回执。成功且无工具时仅记录跳过自维护；Runtime 只保存补交所需绑定，不把受限调用重放成普通 Agent。成功卡片由生命周期比对原消息 ID 后交给 Markdown 层，按通用动作与对象合成教程标题，保留步骤和显式标题。缺少匹配时仅按正文提取，失败和中断状态优先。缓存缺项与已报告的零分开显示。

## 0.4 谁选模型、谁确认执行、什么时候能换源

```mermaid
flowchart LR
  In[请求与原始授权] --> R[provider-turn-route]
  R -->|仅本地| Local[受控本地来源或明确阻塞]
  R -->|混合或指定来源| P[已配置的模型链]
  R -->|允许外部派发| Ext[提交前写入不可重放标记]
  P --> Gate{有依据且可安全换源}
  Gate -->|无附件、未派发、清理完成、有预算| Next[下一不同来源]
  Gate -->|其他| Stop[保留结果或说明阻塞]
  Next --> E[同轮工具回执]
  Ext --> E
  Local --> E
  E --> L[ToolEvidenceLedger 配对与能力核验]
  L --> W[Workflow 执行记录]
  W --> D[独立投递回执]
```

`provider-turn-route.ts` 先确定允许的来源，再决定分类、附件、外部执行器与普通请求路径。仅本地模式使用同一配置的本地来源，禁用时失败关闭；旧版关闭回落的配置仅在未显式指定路由时生效。混合模式保留已有的轻聊与独立文本处理；要求联网搜索不再自行改派本地 CLI。手动 PDF、附件输入及工具权限仍由相应 Provider 复验。

`provider-stream-policy.ts` 统一解析内部事件，按整块检查派发、预览和终态；每次取消只发起一次底层清理，外层等待其完成。`codex-api-failover-provider.ts` 按绝对启动截止时间顺序尝试不同来源，启动缓存上限为 64 块或 64 KiB；超限、取消、携带附件、已可见输出、已派发和清理未确认均禁止换源。恢复与 Core 共用预算，最多两条替代路线。已选来源的可信终态单独上报，不能从模型正文取得重试权限。

`codex-tool-receipt.ts` 将 SDK 和本地 CLI 的原生成功状态、退出码与文件变更转换为工具回执。Core 回答裁决与 Runtime 工作流各用同一实现的 `ToolEvidenceLedger`，同一 ID 只结算一次，重名、孤立、失败或不匹配的工具不能证明相应目标已完成。只读结果不能证明写入，其他服务的 MCP 回执不能证明 Unity 操作。飞书表格读取同时核对分页、范围和实际非空数据；已知节选走禁工具草稿，不能为依赖完整输入的写入放行。

维护分叉运行包时，`scripts/prepare-reviewed-daemon-210.mjs` 只生成指定基线的候选，校验源清单、构建工具、候选摘要、相对依赖和逆向还原。部署、版本切换及回退继续由更新中心负责。

## 1. 总体定位

`codex-im-suite` 是一个 Windows 优先的本地 AI 协作套件，核心目标是把飞书聊天入口、Codex 执行、MCP 工具、Unity/Blender 工作流、本地记忆和打包发布统一到一个可迁移的项目目录里。

当前不是单体应用，而是一个发行层加多个内部模块：

- `bridge-core` 负责 IM 桥接核心能力。
- `bridge-runtime` 负责把核心库、本地配置、Codex、本地模型和脚本组装成可运行服务。
- `packages/contracts` 负责 Control API、workflow、node agent 和 extension capability 的共享契约。
- `apps/control-panel` 负责可视化运维。
- `config/*.d` 负责 manifest 驱动的扩展与内建运行单元发现。
- `scripts` 负责构建、同步、打包、发布。

跨包依赖通过稳定公共出口收口：`bridge-core/src/index.ts` 是 Application Facade，`host/evidence/policy/channel/workspace/runtime-audit` 面向 Node Runtime，`architecture` 是控制面板 Web 可消费的浏览器安全元数据出口。`package.json exports` 不再发布 `src/lib` 通配符，Runtime 和测试不能穿透 package 内部目录；`scripts/check-dependency-boundaries.mjs` 同时拦截深层导入、跨包源码相对路径、Web 引入 Node-only policy 和 `bridge-core -> runtime` 反向依赖。

控制面板 wire 协议由 `packages/contracts` 单点声明：`control-api.ts` 固定 `ControlPanelStateContract`、Control Command/Result、`RuntimeUnitContract`，`workflow.ts` 同时提供面板读取的完整 runtime run 与跨节点精简 trace contract，`project-registry.ts` 提供项目记录和只读面板快照。React 只从 `@codex-im-suite/contracts/control-api|workflow|project-registry` 浏览器安全子路径导入；Runtime 的 `workflow-status.ts` 只保留存储和归一化行为，DTO 通过 type alias 复用共享来源。C# 宿主的 `ControlApiContracts.cs` 是无业务裁决的薄 DTO 层，字段由 `schemas/control-api.schema.json` 和 `schemas/project-registry.schema.json` 约束，.NET 测试逐字段核对；`Program.cs` 只装配真实状态，并把项目注册表文件作为只读快照放入 PanelState，不写入或推断第二份项目事实。

### 1.1 系统上下文图

```mermaid
flowchart TD
  FeishuUser[飞书用户] --> FeishuBot[飞书机器人]
  FeishuBot --> BridgeCore[bridge-core 消息桥接]
  BridgeCore --> FeishuPlatform[Feishu 官方 SDK、OpenAPI 与 WS]
  BridgeCore --> BridgeRuntime[bridge-runtime 运行时]
  SharedContracts[packages/contracts 共享契约] --> BridgeRuntime
  SharedContracts --> ControlPanel
  BridgeRuntime --> CodexBrain[Codex 主脑]
  BridgeRuntime --> LocalHelper[Ollama 本地后端和辅助执行器]
  BridgeRuntime --> McpBridge[MCP Bridge]
  BridgeRuntime --> ScheduledEngine[统一计划任务 Scheduler]
  ScheduledEngine --> ScheduledStore[(CTI_HOME data scheduled-tasks)]
  ScheduledEngine --> FeishuPlatform
  McpBridge --> UnityMcp[Unity MCP]
  McpBridge --> BlenderMcp[Blender MCP]
  McpBridge --> PictureMcp[Picture MCP]
  McpBridge --> IgnisMcp[Ignis MCP]
  IgnisMcp --> IgnisCloud[Ignis 创意生成服务]
  IgnisCloud --> AssetPipeline[GLB 资产后处理]
  AssetPipeline --> BlenderCli[Blender Python 导出 FBX 和贴图]
  BridgeCore --> LocalHistory[(本地历史、Markdown 知识库和记忆索引)]
  ControlPanel[控制面板] --> BridgeRuntime
  ControlPanel --> BridgeLifecycle[Bridge 生命周期与状态投影]
  ControlPanel --> LarkCli[官方 lark-cli 人工平台操作]
  LarkCli --> FeishuPlatform
  ControlPanel --> McpBridge
  Scripts[构建和发布脚本] --> Release[(Portable 和 Installer)]
  Scripts --> LiveSkill[本机 live skill 运行副本]
```

控制面板的 Bridge 卡片读取运行时 `status.json`、PID 和 `bridge-runtime-audit.json` 的同一份受控证据。启动/重启命令只等待命令包装器完成，不把后台 Supervisor/Bridge 的输出句柄或进程树误当成命令本身；状态变化由轻量 watcher 推送到原生 WebView。审计心跳必须与当前 PID/runId 匹配且在时间窗内，否则仅作为历史记录展示。

Windows daemon 从启动环境选定 `CTI_HOME` 后，从同一状态根读取 `config.env`。配置可覆盖旧的模型和鉴权设置，但所有 `CTI_HOME` 声明只能重申启动时选定的完整绝对路径；不一致时以 `runtime_home_conflict` 拒绝环境投影和服务启动。构建后的进程夹具验证日志和 Workflow 控制服务不会分写两处，并独立验证本地兼容 API 的隔离读取、已保存结果及重启后的执行重放门禁。

Windows 控制面板同样从启动环境选用完整绝对的 `CTI_HOME`，没有显式值才走用户默认目录；Bridge 生命周期子进程收到面板选定的完整路径。保存配置仍走原生设置命令，对显式更新的模型与路由键归并历史重复项，验证密钥还绑定同一个模型服务后原子替换单个 `config.env`。打包验收可从独立面板 HTTP `settings.read/save` 写入配置，再由同目录 daemon 读取运行；地址变更时必须明确填写新密钥或清除旧密钥。此验证不代表实际外部模型、飞书或权限与设置的跨文件事务已验收。

面板的 Bridge 生命周期和模型 CLI 都通过 `SuiteTargetResolver` 选择同一 Runtime，便携包或安装载荷不回退到用户目录里的旧 launcher。Windows supervisor 只有在默认状态根才查询全局服务，并核验 WinSW 或 NSSM 注册项实际绑定到本 Runtime 的 daemon、工作目录和状态根；找不到服务时允许后台方式，查询失败或无法核实归属时阻断操作。非默认根使用该 Runtime 的后台 supervisor。启停时交叉检查 PID 文件和状态记录，仍存活却无法确认所属 Runtime 就保留现场并停止操作；状态查询不清理 PID。包内 supervisor 将实际套件根传给 daemon，包内 manifest 无须依赖启动目录推断。

跨 Windows 用户目录运行安装副本时，面板须位于 `.codex` 或 `.claude` 下完整的 `skills/claude-to-im/dist/control-panel` 布局，并读取安装根有效的 live-runtime 发布标记，才可绑定自己的 Runtime。标记只识别布局；Bridge 的状态根和命令权限仍走各自原有门禁。布局存在但标记未核实时，不回退到开发仓库。

Runtime 的 MCP 和动作目录按正在执行的包归属选择：安装 skill 使用自己的 `mcp.d` 和 `config`，便携包使用包内 `config`，用户扩展仍来自当前 `CTI_HOME/extensions/manifests`。已安装 Runtime 的显式 `CODEX_IM_SUITE_ROOT` 可以定位外部套件资源及启动脚本，但不改变内置清单来源；未显式指定时使用安装根。外部工具未安装时保持不可用，不借开发目录的清单补齐。HTTP MCP 是独立授权的远端调用，不因此进入本地 AppContainer。

### 1.2 模块边界图

```mermaid
flowchart TD
  Panel[apps/control-panel] --> Runtime[packages/bridge-runtime]
  Panel --> Contracts[packages/contracts]
  Runtime --> Contracts
  Runtime --> Core[packages/bridge-core]
  Runtime --> ProviderLayer[Codex 和本地模型 Provider]
  Runtime --> McpLayer[MCP manifest 和调用层]
  Runtime --> SkillLifecycle[Skill Registry 和 Lifecycle]
  Runtime --> BridgeControl[受控 live Bridge 重启宿主]
  Runtime --> ScheduledEngine[Scheduler、Store、Executors 和运行账本]
  Core --> ScheduledActions[cti-scheduled-task 与 cti-reminder 可信动作]
  Panel --> ScheduledGateway[计划任务 Control API 和 CLI Gateway]
  ScheduledGateway --> ScheduledEngine
  SkillLifecycle --> OfficialSkillTools[官方 skill-creator 和 skill-installer]
  Panel --> SkillLifecycle
  McpLayer --> IgnisPackage[packages/mcp-ignis]
  Core --> FeishuAdapter[Feishu Adapter]
  Core --> BridgeFacade[bridge-manager 编排 Facade]
  BridgeFacade --> ActionBlocks[application/action-blocks 纯动作块解析]
  BridgeFacade --> ReminderParsing[application/reminders 单次提醒解析]
  BridgeFacade --> MentionParsing[application/mentions 提及意图与目标解析]
  BridgeFacade --> StickerPolicy[application/stickers 表情包意图、协议与候选门禁]
  BridgeFacade --> ChoicePrompts[application/choice-prompts 有限选项与受控回调]
  BridgeFacade --> DeliveryPreparation[application/delivery-preparation 结果块与交付候选准备]
  FeishuAdapter --> HistoryIntent[application/history-intent 历史范围与输出意图解析]
  FeishuAdapter --> StickerMediaCache[channels/feishu/media 表情包媒体缓存]
  FeishuAdapter --> IndexedHistorySync[channels/feishu/history 云历史索引同步]
  FeishuAdapter --> IndexedHistoryRetrieval[channels/feishu/history 当前群索引检索]
  FeishuAdapter --> IndexedHistoryPrompt[channels/feishu/history 索引结果 Prompt 构造]
  FeishuAdapter --> LightContextSelection[channels/feishu/history 短接话上下文选择]
  FeishuAdapter --> HistoryAttachmentRecovery[channels/feishu/history 回复附件恢复计划]
  FeishuAdapter --> CardSubsystem[channels/feishu/cards SDK 兼容与流式状态生命周期]
  CardSubsystem --> ChoiceCard[channels/feishu/cards 通用选择卡片]
  FeishuAdapter --> InboundQueueLifecycle[channels/feishu/lifecycle 入站队列生命周期]
  Core --> FeishuCardEvidence[Feishu 卡片 evidence 解析]
  Core --> PermissionBroker[权限和高危操作门禁]
  Core --> ReplyEnvelope[cti-final 结果块收口]
  Config[config/*.d 扩展和运行单元 manifest] --> Runtime
  Extensions[extensions/skills] --> Scripts[scripts/install-suite-skills.ps1]
  Extensions --> ScheduledSkill[飞书计划任务 Skill]
  Scripts --> CodexSkills[本机 Codex skills 和 live skill]
```

### 1.3 机器人分层边界

截至 2026-11-18，Runtime 的记忆意图、引用解析、自维护、问题规划与受限协作 worker 共用 `restricted-model-host.ts`：统一禁止工作目录、临时挂载、附件和工具事件，限制输出体积，拒绝失败、重复或乱序 result，并把父取消、Provider 自行取消和超时收口为固定错误。SDK 受限调用使用独立 Codex Home，不链接全局集成；普通 SDK/本地 Codex CLI 默认 `workspace-write` 且关闭网络，只读工作区计划会进一步收紧为 `read-only`，混合挂载按最窄访问模式执行。普通 SDK 客户端不修改进程全局 `CODEX_HOME`，飞书发起人使用独立 CLI 配置与客户端，线程绑定包含会话、真实平台来源和工作区范围，权限收紧时创建新线程。上述设置与模拟 Provider 回归不能代替操作系统越界、网络及自定义 API 真实端到端验收。

JSON Shell、LocalAgent Shell 与 Ignis 资产导出脚本共用 `runtime-process.ts`：异步执行、父取消、有界超时与累计输出、UTF-8 解码、环境白名单和进程树终止。取消完成会等待执行进程的 `close`，不能只根据 `taskkill` 返回就释放工作目录；清理无法确认时返回固定失败。脚本参数使用受控参数名和 PowerShell 字面值绑定，`-NoProfile` 调用显式设置三种 UTF-8 编码。同步 JSON 入口不执行 Shell，只读计划拒绝 Shell；该进程管理尚不提供 OS 文件或网络隔离，也不证明父进程先退出后的 detached 后代已清理。

截至 2026-11-18，独立开发验收 `scripts/test-windows-isolation.ps1` 调用 `scripts/__tests__/fixtures/windows-appcontainer` 的 .NET 9 原生夹具，只对临时 Node 与输入副本授权。子进程通过 `SECURITY_CAPABILITIES`、标准句柄白名单及 `JOB_LIST` 原子绑定创建，恢复执行前验证真实 AppContainer token 和 Job 归属；Job 不允许 breakaway，并设置最后句柄关闭时终止成员。真实 Windows 对照已证明：允许的输入可读、读写目录可写、只读目录拒写，相邻目录不可读写、junction 目标不可读、宿主目录不可列出、可执行目录不可写、本机 IPv4 TCP 被阻止、合成宿主凭据变量未传入；父先退出的 detached 后代由 Job 收口，测试宿主被强杀时仍会结束。Node 夹具使用 `--preserve-symlinks --preserve-symlinks-main`，后代使用显式标准句柄继承，避免放宽盘符根元数据或 NUL 权限。临时 profile 在正常和宿主强杀模式均按精确所有权账本回收，回执留在仓库外的 `scratch/windows-appcontainer-proof-*`。这些结果只证明夹具列出的边界；正式 Runtime 复用下述唯一原生组件与回合 owner，不直接执行验收夹具。外网/IPv6、全部 OS 凭据、任意 Shell/MCP 兼容性、内存压力和完整项目变更集提升仍未完成。

```mermaid
flowchart LR
  Probe[开发隔离验收入口] --> Fixture[临时 Node 和工作区副本]
  Probe --> Host[Native Host 私有管道验收]
  Probe --> Client[Node 私有客户端]
  Storage[TurnStorage 一次性 lease] --> Client
  Client --> Host
  Client --> ProjectionManifest[同事务执行与投影清单]
  ProjectionManifest -->|已提交清理凭证| DiskRecovery[启动时核验待回收副本]
  DiskRecovery -->|身份及账本匹配| Reclaimer[原生按句柄回收与记账]
  Host --> Native[Runtime native WindowsIsolation]
  Native --> ProjectionOwner[独立文件/目录复制和 ACL owner]
  ProjectionOwner -->|Job 和 profile 结束后比对最终副本| WorkspaceReview[变更审阅与候选文件]
  WorkspaceReview -->|校验摘要并提交| ProjectionManifest
  ProjectionOwner --> Fixture
  Probe --> Native
  Native --> Child[受限进程和后代]
  Child --> Checks[文件与本机 TCP 及管道执行断言]
  Native --> Crash[明确试验宿主强杀]
  Checks --> Receipt[本地验收回执和精确 profile 回收]
  Crash --> Receipt
```

`native/WindowsIsolationHost` 提供独立 .NET CLI，私有 `cti-windows-isolation-host/v2` 仅由可信 owner 使用，不注册成模型工具。旧路径为 `open → ready → run → result`；原生投影路径在 ready 与 run 间增加严格 `project → projected`，旧 Host 拒绝时不降级。复制期间独立监听父 EOF/cancel，必须等待原生准备收口再确认清理；运行中同样只接受绑定 requestId 的 cancel。请求帧与投影快照分别最多 8 MiB，严格 UTF-8 与嵌套重复/未知字段检查，子输出复用 runner 的独立预算。Host 先 flush 精确 profile 计划，创建后记录 owner PID/启动时间和 created 状态才发 ready；planned/create-failed 不授予恢复删除权。账本更新比对原 Hash，宿主取消等待实际 Job 清理；投影和终态写出均有时间限制，固定失败码不带路径或原文。

`WorkspaceProjectionOwner` 只向新的空 projection 复制独立文件与真实目录；拒绝 UNC/ADS/reparse/硬链接、重叠挂载和源目标互相包含，禁止根子树不复制，并限制数量、容量、单文件与深度。源与目标目录/文件按真实句柄身份复核并持有至 ACL 提交；仅授权 `bin` 的 RX、`home` 的 M 和 `primary/mount-01…` 对应的 RX/M，不授权 projection 或 lease 根，不修改源 ACL。中途失败逆序恢复原 Access descriptor；恢复必须创建并标记修改的新对象。同步可信授权日志回调失败也触发回滚，失败 owner 不可重用。源/投影身份、文件 Hash、字节和挂载生成确定性快照，摘要采用 LF 分隔 ASCII 和 UTF-8/base64 字符串，避免跨语言 JSON 转义差异。Node 从该快照构造投影 cwd/bin 与独立 Home/临时目录环境，不继承宿主凭据；该组件不承担项目写回或产物提升。

Node 私有客户端 `windows-isolation-client.ts` 消费共享 `contracts/windows-isolation` 与同名 schema，以固定 Host argv、有界严格 UTF-8 帧、嵌套重复字段/顺序检查、真实 owner 账本和退出码核验收口。`windows-isolation-projection.ts` 从 opaque lease 的本轮计划构造挂载，工具由可信 Runtime 调用者给出固定源 Hash，模型不能提供 workspace 或重建 token。projected 必须通过完整字段、独立文件身份、摘要、数量/字节、工具 Hash、挂载与只读映射检查，清单持久化成功后才发 run。旧可信准备回调仅保留私有兼容，未收口时仍保持 `cleanup_required`；取消后的迟到回执只用于核对清理。原生投影已接入该客户端，正式兼容 API、manifest 与 LocalAgent 的本地文件/Shell 及声明依赖的通用 stdio MCP 已接入回合 owner；Ignis 资产导出脚本和特殊 stdio 路由尚未接入。

`RuntimeTurnStorage.createWindowsIsolationLease()` 在 `scratch/<session>/<turn>/isolation/<requestId>` 签发 WeakMap token，一次性 claim；绑定工作区计划和真实根身份 Hash、最长 30 分钟 TTL、session/turn 与 `expiresAfterTurn`。独立到期计时覆盖握手、复制和运行，阶段不能续期，到期清理 Host/Job 并记录 `lease_expired`。`execution.json/execution.md` 与原生投影的 `projection.json/projection.md` 在同一 `ManagedFileTransaction` 中保存，启动前复核原件；任一机器/人类投影冲突均保留用户字节并阻断执行。投影清单含来源映射、独立文件身份、Hash 和字节，不复制命令、凭据或原始输出；它属于私有审计数据，不授予项目写回或产物提升。token 的 JSON 或磁盘副本不能执行，执行失败不复用 lease。

`tool-directory-inventory.ts` 枚举可信依赖目录的直接子项，按 ordinal 名称、UTF-8/base64 和 file/directory 类型生成 `cti-tool-directory/v1` 摘要；MCP 闭包同时声明文件与目录，包含空目录与目录参数。Host/turn v2 强制接收 `toolDirectories`，原生 owner 在复制前后复核源目录清单并拒绝重定向、变化及超限。`cti-workspace-projection/v2` 将全部实际创建目录纳入 Hash；Node 检查完整父目录、文件/目录冲突、工具目录白名单与挂载范围，目录清单同事务投影到 JSON/Markdown。新旧协议互相拒绝，禁止回退普通进程。

`CTI_TOOL_RUNTIME_MANIFEST` 指向可信本地 `cti-isolated-tool-runtimes/v1` JSON；`contracts/tool-runtimes` 校验绝对安装根、相对入口、PATH 子目录及资源限制，`isolated-tool-runtimes.ts` 拒绝重定向、重复键和异常编码。Git/Python/通用 executable 与 stdio MCP 复用 `tool-dependency-bundle.ts` 的完整文件/目录枚举与 Hash，同一原生 owner 负责只读投影。PATH 只包含基础 bin 和已验证的副本子目录，Python 隔离用户 site 与字符编码，Git 隔离全局/系统配置与交互凭据输入。原生路径 API 对已验证的驱动器路径添加长路径前缀，回执仍记录标准路径并复核实际句柄。工具准备期限默认 180 秒，覆盖枚举和原生准备；工作区预算、工具总预算、单命令超时和 lease TTL 独立。

正式入口在原生会话打开前，根据本轮可信工具目录、预设 MCP 目标或已准入计划固定 Shell 能力及 stdio MCP ID。纯文件回合只投影 Node；明确 MCP 目标只枚举该服务依赖及 `toolRuntimeIds` 的并集，PowerShell 服务同时投影其解释器。该字段为 `[]` 时无额外工具，缺省保留旧 PATH；允许 Shell 或兼容旧 MCP 时保留基础命令解释器及全部可信工具包。未知声明 ID 在投影前拒绝；打开后越界工具不得追加依赖。混合回合可预装多个候选，工作区仍按同一回合计划投影，没有按命令懒加载或命令文本推断依赖。

CMD 与 Windows PowerShell 的 exe/config 由原生宿主从固定系统路径直接复制到投影，按同一工具预算与 SHA-256 校验。Windows 会用硬链接维护这三个源文件，宿主只对精确系统路径和对应的 `bin` 根文件名允许读入，沙箱获得独立单链接副本。正常与失败路径都不再创建额外的 `tools-*` 暂存；历史 Scratch 保留，项目和其它工具来源继续拒绝硬链接。

选中声明的 Git 工具包时，Runtime 通过子进程配置为当前已验证的投影挂载根添加一条精确 `safe.directory`。这处理提升权限的宿主以 Administrators 创建副本导致的所有权差异；源项目、其他挂载、子仓库和通配符不获信任，系统、用户配置仍与回合隔离。该选项不承担 Git 可执行文件兼容性，也不扩大 AppContainer 权限。

命令 Job 结束、profile 删除和执行账本终态分别核验。正式多命令回合在原生 Host 已退出、回执及账本一致、可信回调收口后，先提交磁盘回收意图，再用私有原生入口回收同一 lease 的投影根。根必须匹配 ready 时取得的真实 Windows 目录身份；父链持句柄防移动，递归先检查再按句柄删除，不跟随 reparse point、不接受硬链接、不扩大到 lease、附件、审计或源项目。执行状态与 `diskCleanup=pending/removed/retained` 独立，由 `execution.json/.md` 同事务记账；只有 helper 正常退出且精确目录已不存在才记 removed。账本冲突、仍运行的回调或不可核验的路径保留现场，磁盘回收错误不重放命令。旧单命令兼容入口、投影外临时工具暂存和历史 Scratch 不在这条回收路径内。专项验收核对完整 Python 副本消失而附件和审计仍存，以及 junction、同名替换目录和活跃回调的保留行为。

Runtime 与 `pending` 同事务记录原 Runtime PID、lease 及投影文件身份、已验证终态账本 Hash。Bridge 启动后，`windows-isolation-recovery.ts` 仅扫描 TurnStorage 固定层级，最多检查 16384 项，最多尝试 32 个候选，后台扫描有 45 秒期限并随停机取消。旧 PID 必须明确不存在，账本及投影文档必须一致；PID 被复用或无法探测时保留。原生入口持句柄固定 lease 和终态账本，核验投影身份，删除后写入原生磁盘回执。目录已不存在时必须有匹配回执才可补记。原执行终态保持不变。

Runtime 在开始复制前还把原始目录身份记入账本，并通过私有启动参数交给原生 Host 本进程 PID。只有受信 Host 独立于 libuv 的父退出自动终止 Job，以便它持有原 Runtime 进程句柄等待退出，同时监听父管道，并关闭实际工具所在的独立 AppContainer Job。工具仍必须在原生 Job 内启动；Runtime 活着时仍等待原生 Host 和终态回执。没有派发命令或审阅时，Host 确认父进程退出或管道断连，并删除独立 profile 后，才在 `profile-owner.json` 的 `abandonedBeforeDispatch` 记录对应 Runtime PID。尚未发出投影快照时，Host 还须确认准备任务没有启动、已经成功收口，或已取消且可能的 ACL 授权已回滚，才附加 `abandonedDuringPreparation`。未知错误或 ACL 回滚未确认不产生该凭证。

启动时回收未派发副本，要求 PID 与复制前的记录一致、Runtime 与 Host 都已退出、Runtime 仍为 `claimed` 且没有派发或审阅记录。准备阶段的凭证不得与已提交的投影快照并存。原生删除与回执门禁通过后把该隔离回合记为 `parent_disconnected`，保留审计。

旧 Runtime 已退出而原生 Host 仍在写清理终态时，启动扫描把身份和已读原生账本都有效的 lease 放进短期复查队列。每个候选最多等待约 8 秒，同一批次仍受 32 个候选、45 秒总时限及关停取消限制。已有终态的其他 lease 先处理；只复查这些精确目录，不重扫整个 scratch。`prepared`、`projected` 和有派发记录的 `running`、`idle` 只允许等待；终态出现且原生 Host 退出后再走完整的回收或保留门禁。回执缺失、损坏或逾期继续保留现场。

已派发但 Runtime 未提交终态时，Native Host 仅在断连、实际 Job 已收尾、profile 已删除且未进入变更审阅时，在私有 `profile-owner.json` 记录 `interruptedAfterDispatch`。启动时复核原 Runtime 与 Host 都已退出、投影快照和目录身份、派发序列及已保存的结果摘要；匹配后仅提交隔离账本的失败及 `retained`，保留全部副本字节和已有结果摘要。最后一条命令没有已保存回执则继续记为未确认；原生删除入口也拒绝该标记。此入口不恢复执行、不生成审阅或送达回执，不处理遗留 profile、旧版无凭证记录或未知锁。

多命令 Host 独占创建投影目录，已存在时拒绝接管。可信 MCP transport 在命令未收到确认回执、输入冲突或不能安全删除输入时，向同一 owner 请求保留投影调查证据；模型和服务端结果无权设置或清除该标志。可确认的 MCP 收口后正常回收；实际执行次数的验收在回收之前读取夹具证据。

`isolated-turn-tools.ts` 在 Shell、结构化写入和有可写挂载的 stdio MCP 派发前登记审阅意图。正常关闭时可信 Runtime 发送私有 `close_with_review`，在 Job 和 profile 收口后由 `WorkspaceChangeReview.cs` 对已绑定身份的副本做有界扫描。仅比较可写挂载内普通文件的默认字节流和目录，记录挂载序号、相对路径及前后类型、字节数和 Hash；目录与文件互换可表达为同路径类型变化，受保护路径、重定向、硬链接和仅大小写改名拒绝收录。候选字节去重写入投影之外的私有 `lease/review-blobs`，不读真实源内容，不带 ACL、属性与替代数据流。原生审阅上限为 30 秒、2048 项变化和 128 MiB 候选字节；超限或不可信保留副本，不发布完整审阅。

Node 仅在原生终态和 Host 退出核验后，按私有 `reviewed` 帧的 Hash 校验原生清单，再复核初始投影、候选字节 Hash 和目录关系。TurnStorage 把 `workspace-review.json/.md`、原生清单摘要、变更集摘要和磁盘回收意图同事务提交。启动回收需再次核验清单、候选字节和账本；未确认的原生中断不生成成功审阅。

如果 Runtime 在原生审阅和终态落盘之后、Runtime 提交审阅之前退出，下次启动可补记同一份审阅。Runtime 须已落盘关闭序号及所有命令回执；原生终态须在 Job 和 profile 清理后绑定原 Runtime PID、命令序号和审阅 Hash。恢复复核两个进程均已退出、原投影身份、基线和候选文件字节，事务保存审阅并将隔离执行记为失败 `runtime_disconnected_after_review`。只有取得原生副本删除回执后，面板及写回预检才可读取。恢复不重跑命令、不自动交付、不写回项目；缺失或冲突的证据和不确定的事务锁继续保留。

`RuntimeTurnStorage.previewWorkspaceChanges()` 从固定 Scratch 读取已提交且已回收投影的审阅，按会话、回合、请求 ID 和审阅 Hash 复验机器/人类账本及候选字节。`workspace-change-preview.ts` 使用精确选中的审阅项目与当前结构化项目注册表，确认所选项能组成合法目录树、项目启用且可写、路径未命中保护根或版本库元数据。预检只读取真实源的前像和待删除目录的直接子项，最多核对 128 MiB 源文件字节；未投影内容、已改文件和换根阻止预检。返回项目相对路径和绑定选择、当前项目及观察到的目录/文件身份的摘要，不写真实项目。

写回输入门禁通过 `buildWorkspaceWritebackInputPlan` 重新读取预检并命中批准摘要后生成私有计划：项目根、父目录及选中源身份、前像与经校验的审阅 lease 身份、候选 Hash 和长度。原生 `WritebackSourceGuard` 同时持有真实父目录、现有目标和选中候选句柄。候选只从已绑定 lease 的 `review-blobs/<SHA-256>.bin` 打开，拒绝重定向、硬链接和字节冲突；前像及候选默认数据流由持有句柄交给写回事务。

开发版飞书 `/changes apply` 由 `WorkspaceChangeApprovalHost` 进入 Runtime，须同一 Owner、会话和当前批准的确认码。Runtime 在审批账本锁内重建精确计划，并复查角色和期限后记录一次性 `apply_claimed`。私有计划经有界 UTF-8 stdin 交给正式 Native Host 的 `--workspace-writeback`；Host 独立复核批准状态、计划 SHA-256、期限、lease 身份、当前权限快照和项目注册表，并在事务期间持有配置句柄。交接不可自动重领；到期但未交接的批准可以重新预览。

`WorkspaceWritebackTransaction` 在已绑定 lease 下独占创建私有日志，先刷写修改文件的默认流前像和 `prepared.json`，记录精确目标、身份、计划摘要和原件保留名。项目创建和移动由目录句柄相对操作完成，且不覆盖现有目标。已有文件原地更新默认流；移除或转换文件及已有目录时，将原对象保留到同卷目录。删除目录或将目录换成文件时，全部被移除的子项必须在同次批准内，破坏性子树先移子项，普通创建仍先处理父项。移动目录前后均检查为空；迟到子项保留，并触发回滚。每步记录后像身份，确认后另写终态；异常时当前进程逆序恢复已动的对象。面板直接批准和写回仍待接通。

项目和 lease 不在同一卷且本次可能需要保留原对象或新增文件时，`prepared.json` 先绑定项目根目录下按 claim 派生的保留目录名。Native 独占创建目录、刷写绑定目录身份和计划的 `retention.json` 后才更改选中路径。两个卷之间不移动原对象；写回、恢复和对账都从原事务推导位置，复验目录及对象身份。该目录不进入 Runtime 普通文件路径、依赖打包、产物收集或 AppContainer 副本。部分恢复和不明保留目录不自动清理。

正式 Host 的 v2 写回事务日志还保存批准摘要绑定的原始私有计划，以独占文件句柄标记活跃事务。新批准占用绑定日志版本，Runtime 与 Host 使用成对的私有 v2 协议，旧版本不可消耗新版占用。每步先保存目标父目录身份的 `attempt`，创建后保存新对象身份的 `object`，完成才保存 `step`。这些记录先写入临时文件并刷出，再以不覆盖的同目录改名发布；Runtime 对账复验私有计划摘要与已完成步骤的父目录和对象身份。状态查询拒绝待恢复的审批账本，不启动恢复。强杀可能留下意图而无完成或终态，不能据此重跑、认定未发生写入或覆盖既有文件。此处验证进程终止后证据保留，不宣称机器掉电安全或自动恢复。

原生 `WritebackSourceGuard.RestoreInterruptedTransaction` 为未终结的 v2 事务提供内部恢复原语。它验证租约、独占事务句柄、批准绑定的原计划、`prepared` 和逐步证据；整批持句柄预检后逆序恢复已验证的原字节和移走的原对象，将新增文件移入私有留存区，仅删除本事务新建的空目录。恢复目录时先识别项目位置或事务暂存中的原目录；父目录归位后重新固定普通父句柄并复验原身份，随后才能以相对句柄移回子项。并发更改、额外数据流、未知对象、矛盾证据或既有恢复记录阻断处理。恢复先写与授权摘要绑定的启动记录，再写分步记录；自身中断后保留现场。

开发版 `/changes recovery` 为原私聊和会话的当前 Owner 签发新的确认码，`/changes recover` 由不同的真实平台消息消费。Runtime 在审批锁内重读原审阅及 `apply_claimed`，重新校验选中项目和当前写权限，仅交接原 claim/计划摘要和新授权账本摘要；旧批准过期或已消费不构成恢复凭证。`--workspace-writeback-recovery` 不接收计划或路径参数，绑定固定 lease、当前审批账本及当前权限与注册表的内容，持有配置句柄直到终态，并在第一处恢复写入前再核确认时限。`/changes status` 只读核对终态和同一授权下的恢复回执，不触发恢复或重跑。

已提交 v2 写回的撤销由 `/changes reversal` 和另一条真实私聊消息中的 `/changes revert` 单独授权。审批同时绑定原 `committed.json` 原始字节摘要、原审阅和当前项目权限。专用 `--workspace-writeback-reversal` 在原事务锁内再次核对提交回执、所有原步骤、当前后像和全部逆序动作，整批预检通过才开始撤销。原提交记录保留，撤销步骤和终态独占写入 `reversal/`。状态分别报告历史提交与撤销结果；撤销中断后沿用 `/changes reconcile`，原生只在再次核对原提交、恢复后的对象及留存文件时发布撤销目录内的同一临时回执。缺证据、发现冲突或撤销授权已消费时不继续写入。

当恢复已经开始但终态缺失或失败时，`workspace-writeback-owner.ts` 将每项恢复动作与原事务的路径、前像或创建对象身份核对，报告从最后一项开始连续存在的逆序回执数和终态类别，不外发路径或对象身份。错序、空洞、冲突、变更的审批摘要或不匹配的对象都不能显示进度。只有前序恢复回执齐全、固定临时终态的原计划摘要、启动记录摘要、末步和结果符合原事务时，才展示对账命令；Runtime 也用同一只读核验阻止证据不齐的宿主调用。该观察不判断进程是否仍持锁、末步是否已执行或项目是否仍匹配，必须由原生对账在独占锁内复验。

恢复 v2 在全部逆序操作完成后，将最后一项回执和回滚成功一起写入 `rolled_back.json`，先刷写临时文件，再以不覆盖的同目录改名发布。终态绑定启动记录的原始字节摘要；Runtime 还核对原写回完成步数、核验过的先前恢复回执和最后动作。发布前终止即使留下完整 `.pending` 文件也只显示待核对；发布后终止即使没收到进程响应，重启后也能对账。旧恢复 v1 保持独立末步和终态的只读兼容。两种格式都不会重放恢复动作。

同一私聊的原 Owner 可另行发出 `/changes reconcile`。Runtime 校验当前角色、会话、原计划、已消费恢复授权及当前权限和项目快照，然后调用固定 `--workspace-writeback-reconcile`。历史确认须在原有效期内消费，现在只用于绑定已生成的证据。原生取得原事务独占锁后，对照原审阅计划和实际源文件的前像 Hash、身份及目录子项，复验原写回证据、留存候选与连续逆序回执，核对临时记录的完整字节。通过后只将固定临时文件的同一内核句柄改名发布。活动事务、没有完整临时记录、现场已更改或日志矛盾均保留现场；不会改项目、重做恢复动作或自动接管部分恢复。

待核对的恢复或撤销可以用 `/changes inspect` 查看当前项目中的已批准项。Runtime 与对账共享只读审批交接，继续核对原会话、已消费授权和当前策略；Native 走独立 `--workspace-writeback-triage`，只接受固定账本绑定，尝试取得原事务锁，复核 lease、原计划、对象记录和原提交（如适用）。原生先固定根和已验证父目录，用只读句柄核对选中项现有身份、文件默认数据流和存在性；遇替身或无法固定的父目录停止向下读取。返回值只有按原批准计划排列的枚举，路径由 Runtime 根据同一计划投影为有限长度相对标签。结果只反映当次观察，不是恢复完成、目录子树一致或可继续写入的证据；不发布回执，不写项目、审批或保留目录。

人工恢复后的 `/changes close-restored` 走 Runtime 的同一待核对准入，由私有 `--workspace-writeback-manual-closure` 在原事务锁下完整核对所选项的写回前身份、文件默认数据流、涉及移除的目录子项、应不存在的新增项及适用的跨卷保留目录身份。验证通过只发布独立的 `manual-restored.json`。如果在临时记录刷盘后中止，须由不同的真实 Owner 消息重新核验现场和完整记录，才能发布原句柄。状态将人工结案与自动回滚、撤销分开；原提交与原恢复证据继续留存，结案后禁止再发布该事务的自动恢复回执。它只证明核验时的选中范围，不证明整个项目、备用数据流或后续状态。

`/changes archive-retention` 复用当前 Owner、原私聊、会话、已消费的恢复或撤销授权及当前项目策略门禁，仅接受已确认回滚、撤销或人工结案。Runtime 向私有 `--workspace-writeback-archive` 传固定计划、审批和终态摘要及真实消息 ID。Native 持原事务锁重新核对计划与终态；自动回滚或撤销还须核对 v2 启动、逐步及最后一步回执。核对保留目录和受控候选文件的原身份、字节、数据流后，先刷盘 `retention-archived.json.pending`，在项目卷内按原目录句柄改名，再复验目录与清单后发布独立回执。目标冲突或不确定条目会阻断。改名后中断时，须由不同真实 Owner 消息复验已改名目录和临时回执，再发布原文件。原提交、恢复和人工结案状态不变，两个目录名均受相同路径保护；归档不删除内容，也不重新核对整个源项目。

最后一步回滚前，Native 通过已持有的暂存目录句柄独占创建并刷盘待发布终态。刷盘完成后持同一记录句柄执行最后一步，成功才改名发布。这样，进程在最后一步之后退出时已有可核验的临时记录；进程在刷盘后、动作前退出时，记录依然存在，但项目仍是部分恢复，对账因源文件前像不符而拒绝。刷盘失败不会开始最后一步；动作失败保留待发布记录并尝试写独立失败终态。记录格式和原有 Owner/授权边界不变。

飞书实时私聊的 `/changes` 由 Adapter 标记真实用户文本来源，Core 使用当前 chat 绑定和真实平台身份进入 `WorkspaceChangeApprovalHost`，不调用模型。`workspace-change-approval.ts` 严格重读当前权限快照，仅接受显式 Owner。预览逐项列出相对路径、变更类型、字节和文件摘要前缀，绑定完整预检摘要和 5 分钟确认码。批准须来自同一 Owner、私聊、当前会话和不同平台消息；它只修改私有 `approval/workspace-approval.json`。确认码只存 Hash，普通命令审计只留固定描述。显式 `apply` 或另行确认的 `recover`、`revert` 才能改变项目。Runtime 核验独立磁盘终态与逐步回执，缺失或矛盾返回待核对；`status` 只读对账。开发版已通过临时项目和 Core 渠道测试，真实飞书尚待验收。

```mermaid
flowchart LR
    Panel["桌面审阅并勾选"] -->|Owner 在原私聊发送预检命令| Live
    Review["已提交审阅和候选字节"] -->|核验账本与 Hash| Preview["TurnStorage 写回预检"]
    Selection["项目 ID 与精确选择"] --> Preview
    Registry["当前项目注册表"] -->|读取项目资格| Preview
    Source["真实项目"] -->|只读核对前像和目录子项| Preview
    Preview --> Result["项目相对路径与预检 Hash"]
    Live["飞书实时私聊 Owner 确认"] --> Approval["Runtime 二次预检和角色核验"]
    Result --> Approval
    Approval --> Receipt["私有批准回执"]
    Receipt -->|Owner 单独发起写回| Claim["Runtime 一次性交接"]
    Claim -->|私有 stdin 与计划摘要| Native["Windows Host 复核并写回"]
    Native -->|逐步回执与独立终态| Status["Runtime 对账"]
    Live -->|手工恢复后申请结案| Manual["Windows Host 持锁复核选中前像"]
    Manual -->|只发布独立人工结案记录| Status
```

本机桌面 WebView 的运行历程使用 Workflow 已关联的会话和原消息 ID 调用 `workflow.inspectWorkspaceReview`。原生 `WorkspaceReviewGateway` 复用 `RuntimeCliProcess` 调用打包的 `workspace-review-panel-cli.mjs`；HTTP Control API 不开放此命令。Runtime 只查固定 Scratch 中该回合的有限条目，复验已提交审阅、候选字节及投影回收证明，再按每页 32 项投影序号、挂载序号、相对路径与对象类型。查询前后复核账本快照；忙碌或恢复待处理时拒绝读取，不领写锁或触发恢复。响应不包含候选文件路径、文件内容、私有计划或批准状态，也不代表真实项目已更改。

面板仅当运行记录与当前飞书私聊的绑定、会话 ID、聊天 ID 一致时提供交接。勾选可以跨页保留，但刷新、审阅 ID 或 Hash 改变、读取失败都会清空；项目候选来自共享注册表快照的启用可写项。面板与 Core 共用 contracts 的命令范围和序号规则。面板可以复制带审阅摘要的 `/changes preview`，或针对同一已核验审阅复制 `/changes status` 和 `/changes inspect` 两条只读命令；界面不查询批准状态、不读取确认码、不发送命令。Owner 在原私聊发送后才进入 Runtime 核验，Runtime 仍依各命令重新核对角色、原事务或预检证据。

统一验收入口 `All` 运行 `test-windows-isolation.ps1` 定义的默认模式。`ToolRuntimes` 使用完整安装验证正式自定义 API 执行 Python、超预算与准备超时；`GitPython` 单独核验隔离内 Git 和 Python 的组合执行，默认 All 不计入未经验证的 Git 兼容性。`ToolDirectories` 覆盖空目录只读、清单变化、junction、目录配额、复制取消与旧协议拒绝；`McpExchange` 覆盖十个真实 stdio 场景，`McpProduction` 覆盖十四个正式入口场景，并验证 Node/PowerShell/executable 的真实空目录与只读。`ProjectionOwner` 验证原生复制、ACL 和取消回滚；`NodeProjection` 还验证系统工具硬链接例外和非系统硬链接拒绝；`TurnSession` 覆盖共享执行器、投影复用、取消、超时、账本冲突、非零退出后继续和 TTL。`NodeClient` 保留七个真实旧回调场景；未结束的准备回调必须保持清理未确认。Node 模式自动构建 contracts，只运行指定文件并自行清理临时夹具；模拟 peer 不能替代 AppContainer 证据。

固定 CMD 的隔离命令环境仅在投影包含已校验的随包 Node 时添加 `--preserve-symlinks --preserve-symlinks-main`，使普通 Node 脚本命令能在副本中启动且无需读取盘符根目录。隔离 Shell 的 Windows PowerShell 先在同一原生会话运行无模型输入的语言模式检查；受限时拒绝派发命令，保持严格 UTF-8、父取消和原有系统权限。预检耗时计入原 Shell 预算；MCP 服务的 PowerShell 路径独立。

原生回合验证 Host 退出码、终态与所有权回执后，执行失败与清理结果分别结算。已验证的命令超时、输出超限和非法编码保留其原因，进程断连次序不影响最终诊断；父取消和无法确认清理继续优先处理。兼容 API、LocalAgent 和配置动作通过 Runtime 的可信终态回调把原生故障交给聊天与 Workflow，避免以缺少工具证据为由重新执行。部分产物仍需按原回合登记与重新核验；清理未确认或回执写入失败不准备补交。

隔离执行器在进程内把可信失败绑定到自己创建的工具结果，模型输出和 SSE 不能提供该凭证。命令非零退出保留退出码；成功退出但缺约定产物单独报告。已尝试修改副本后，后续工具或收尾失败不能触发整轮重跑；编辑达到工具步数上限且未取得有效终答时，也保留具体原因。关闭隔离回合后，只从已核验的审阅读取变更数量，供用户继续检查；审阅条目不等于可交付附件或源项目写入。

自定义兼容 HTTP API 的普通 JSON 工具与配置动作都由 `tool-turn-deadline.ts` 为每轮建立一份 `CTI_BRIDGE_PROCESSING_TIMEOUT_MS` 预算，覆盖计划、工具执行和收尾（默认 5 分钟，上限 30 分钟）。Chat Completions 与 Responses 的单次 HTTP 请求仍有独立限时；配置动作内层的禁工具规划保留 120 秒上限，逾时明确记录未派发。整轮时限沿本轮信号取消推理和工具，等待 Runtime 隔离清理后区分超时、清理未知与外部取消。超时保留失败终态及已经核验的文件，必须显式补交，不切源或重跑；收到取消不能证明已发出的外部动作停止。限时仅管理该执行回合，不包含后续飞书投递。

在命令执行中截止时，AppContainer owner 的预期取消会随原生清理回执返回。普通兼容 API 和配置动作都要求确认原生进程、profile 清理和绑定副本回收，才可报告运行时限；副本未能安全回收时保留调查现场并报告清理未确认。外部 MCP 的请求中断只代表不再等响应，不能把已派发且没有回执的动作记为未执行。

```mermaid
flowchart LR
  Routes[普通兼容 API / 配置动作] --> Budget[建立整轮预算]
  Budget --> Planning[受限规划]
  Planning -->|有效工具计划| Execution[执行并核验工具结果]
  Budget -->|到期取消| Cleanup[核对本地隔离清理]
  Execution --> Cleanup
  Cleanup --> Terminal[返回可信回合终态]
  Terminal --> Workflow[Workflow 记录结果与补交资格]
```

中控面板高级设置以秒展示整轮限时；`panel-settings` 快照中的 `bridgeProcessingTimeoutMs` 是可空的整数毫秒值。未编辑该项时，保存其他设置不改整轮配置；编辑后留空只移除 `CTI_BRIDGE_PROCESSING_TIMEOUT_MS` 覆盖，保留官方 SDK 的 `CTI_CODEX_TURN_TIMEOUT_MS` 兼容来源。面板保存不改变活动回合，重启后由 Runtime 重新读取；单次本地 API 请求限时仍是单独的字段。

原版 MinGit 在 AppContainer 启动时打开 `/dev/null` 被拒。由 `scripts/build-isolated-git.mjs` 从三份固定 Hash 的离线档案重建开发候选，`scripts/isolated-git/` 维护补丁、构建驱动和操作说明；产物与逐项 Hash 回执保留在仓库外的 `scratch/isolated-git-build-*`。构建回执与 `GitPython` 的原生验收回执独立。Runtime 只信任可信清单中的工具副本，在子进程环境仅为本轮已核验挂载根声明精确 `safe.directory`；不改宿主设备权限或 Git 配置，也不回退宿主进程。工具目录裁剪、网络 Git 和发布版仍需单独验收。

早期九模式通过回执为 `tmp/windows-appcontainer-proof-65a91fd2412e4ac9bcf763e64b79ab5a/summary.json`；后续终验结果由开发日志记录。正式兼容 API/manifest 的文件与 Shell、LocalAgent 本地工具及声明依赖的通用 stdio MCP 可复用回合副本，明确声明的附件可回收。选中变更可经开发版正式 Host 受控写回。仍缺资产导出脚本、完整工具兼容性、终态提交前的崩溃恢复、完整变更集提升和真实外部模型/平台端到端验收。

原生启动实现位于 `packages/bridge-runtime/native/WindowsIsolation`（.NET 9 Windows library），夹具通过 ProjectReference 验证同一组件。`AppContainerProcess` 仅接受新建的一次性 Proof/Execution profile，已存在时失败且不误删；它不修改 ACL，具体授权由上述 `WorkspaceProjectionOwner` 负责。Job 默认最多 32 个活动进程、1 GiB 总提交内存，设置后从内核回读；进程数 1 的真实子进程拒绝已验收，内存未做压力分配。

`RedirectedProcessRunner` 使用独立 stdin EOF、stdout/stderr 管道，合计实际输出字节预算、严格 UTF-8、超时与父取消；失败返回空输出，正常主进程退出后也终止 detached 后代并确认 Job 清空。ManagedRunner 的 13 个真实场景覆盖 Unicode/复杂参数、输入 EOF、合计预算、洪泛、超时、运行中取消、非法 UTF-8、后代清理、启动失败、无效参数、重复环境、预取消、重复 profile 和进程上限，均由统一验收入口保留。API/manifest 文件与 Shell 已消费回合会话，Runtime build 同时构建并打包原生 Host；LocalAgent 本地文件/Shell 已消费同一会话；MCP 进程、Ignis 资产脚本、全部发布同步模式与完整工具依赖仍需接通，不能把局部生产接线解释为全部执行隔离。

LocalAgent 的结构化 read/write/search 与 PowerShell 复用 `RuntimeIsolatedToolTurn` 的唯一 owner、投影和执行互斥。PowerShell 通过 UTF-16LE EncodedCommand 启动，显式设置 UTF-8、终止错误策略，并以只指向当前副本 cwd 的 CTI: PSDrive 修正 AppContainer 下文件系统 provider 定位；不继承宿主 PATH。正则在有界、可取消的原生 Node Job 中执行，daemon 不执行不可信正则。显式 write_file 的最终字节在所有步骤结束后经产物链回收，后续 Shell 修改会被包含；可写副本的普通文件/目录另有本地变更审阅。执行、产物收集、清理分别报告，只有原生清理确认后才发布成功；普通统计摘要失败只记固定诊断，不重标执行结果、不切第二执行者或发送第二终态。权限等待取消会释放 waiter，取消后不发布成功工具回执。混合只读挂载目前仍按通用 Provider 最窄授权整体收紧。

`WORKSPACE_PROTECTED_BASENAMES` 是结构化本地工具与原生投影凭据文件名保护的共享契约；原生镜像清单由跨语言回归核对。在复制前按不区分大小写的路径段排除六个既有受保护名称，包括嵌套目录，受保护路径不能作为挂载根；Runtime 绑定投影时也拒绝携带这些工作区文件的回执。该规则不声称能识别任意名称文件中的秘密。

仅本地 API 路由可将无输入附件、已通过当前配置工具探测且明确要求 Shell 产物的可写隔离回合交给 LocalAgent。严格计划的 `shell_artifact` 通过隔离执行器、共享 Shell 检查点和 Artifact Store 核验该步骤新建或修改的明确文件。所有步骤复用一个副本，按配置权限、派发上限和整轮限时执行。缺件不算完成；在清理得到确认的失败回合，只允许从既有投递入口补交前序已登记产物。外层流取消向下传递并等待清理，取消本身不发补交。

共享工具准入由 `turn-tool-executor.ts` 维护：API、manifest、LocalAgent 通用 MCP 与 Ignis 调用共用 scope、物理复核、工具族与取消门禁，HTTP/stdio 不再由各 Provider 复制执行逻辑。LocalAgent 显式 MCP 调用在执行器通过准入并准备调度时才发工具开始事件；准入拒绝只报告失败终态。显式 discovery 与模型的可执行工具目录分开。只读执行仅允许声明依赖的 AppContainer stdio MCP，其可信 `isolation.readOnlyTools` 按名称精确匹配且绑定依赖指纹。执行器和隔离 owner 核对工作区计划，owner 还复验原生副本没有可写挂载。只读调用不接收 `artifact_root`、不登记产物；宿主、HTTP、启停和 Unity Editor 预检不使用这项例外。取消不能证明远端回滚，也不触发自动重放。

面板本机隔离自检走 `runtime.checkLocalIsolation`、`LocalIsolationCheckGateway` 和 Runtime 的 `local-isolation-check-cli.mjs`。Operator 才能在远程面板调用，命令不接受输入参数。Runtime 复用正式 `withWindowsIsolationTurn`，只创建一次性临时工作区和固定 Node 夹具。通过条件包含可写副本的内容变化、只读副本的原生权限拒绝、两个临时源文件字节不变、Job/profile 收口和原生投影回收。`cti-local-isolation-check/v1` 只返回状态，未知回收不报通过；诊断不加载项目为工具输入、不请求 Provider、不持久化能力记录，也不测已经启动的 daemon。

独立的 `runtime.checkIsolatedModel` 在同一 Gateway 单路运行，Operator 请求无参数。它只选用保存的 Codex 手动 `local_api` 兼容配置，经 `ModelApiTransport` 按保存的 JSON/SSE 模式发起最多两次请求；未配置或本机 Host 缺失时不发请求。模型必须返回无重复字段的固定 `read_file` 测试计划，不能决定执行参数或获取项目数据。夹具通过正式 `TurnToolExecutor` 和 `RuntimeIsolatedToolTurn` 使用与 daemon 相同的工具运行时清单读取只读隔离副本；只用独立临时存储，不挂载真实项目，也不启用 Shell 和 MCP。源文件不变且原生回合和磁盘副本均已回收后，才把随机值发送给同一端点。`cti-isolated-model-check/v1` 暴露固定失败阶段，只有完整第二条回复精确匹配才通过。不写能力或配置；普通 Agent 的路由、真实项目工具和飞书交付须独立验收。独立本机隔离按钮继续运行原生进程的读写边界测试。

发布的 `daemon.mjs` 在实际执行 Claude 回合时才加载 Claude SDK；手动选择兼容 HTTP API 可脱离 Claude 或 Codex SDK 从独立包运行。根检查把构建后的 daemon 和 Host 复制到开发仓库外，用正式 Provider 验证 Chat Completions 与 Responses 的计划、文件读取和终答；Windows 核对 AppContainer 回执及磁盘副本清理。SDK 路线仍各自需要其 SDK，包级测试不证明真实外部服务可达。

两个隔离检查与 `ModelApiGateway` 按同一个 `SuiteTargetResolver` 选择窗口的 Runtime。安装位置识别到 `.codex` 或 `.claude` 后直接使用对应技能根，便携版使用其包内 Runtime，开发版使用工作树或显式开发根 `CODEX_IM_SUITE_ROOT`。独立副本若未显式关联则不运行；任何已选目标缺文件时均不会查找其他版本。兼容 API 探测、服务预检和回复风格整理通过固定 `model-api-control-cli.mjs`，隔离检查通过固定 `local-isolation-check-cli.mjs`。诊断不需要常驻 daemon，因此结果本身不能证明当前 daemon 的构建或进程已更新。

已派发的 MCP 调用失败或传输异常由共享执行器写入 Runtime 专属 `replayBlocked`，模型和远端正文不能清除；API 工具循环收到该标记后结束执行，不再回到模型恢复规划。API/manifest 失败工具产生显式 `result.is_error=true`，使终态与真实工具结果一致；未派发的参数或准入失败仍可在原权限边界内修正规划。

私有隔离 MCP 交换内核由 `isolated-mcp-exchange.ts`、打包的 `isolated-mcp-worker.ts` 与 `isolated-mcp-pipes.ts` 组成。可信 owner 将请求写入本轮 home 并绑定 SHA-256，Node、worker、服务与依赖必须预先作为 Hash 绑定工具进入投影。worker 在同一个 AppContainer/Job 内创建随机 `LOCAL` 命名管道，将端点显式继承给 MCP 服务；不能用默认 stdio 管道或普通宿主 spawn 回退。真实 initialize → initialized → request 继续复用 `mcp-stdio-transport.ts` 的请求绑定、合计字节预算、严格 UTF-8 和 EOF 校验，显式继承端点必须独立等待输出结束，不能把 ChildProcess.close 当作管道 EOF。

worker 的结果在原生 Job 清空前只是暂存结果。命令失败、取消或输入冲突不发布成功；只有原生确认命令清理后才可删除未改变的输入文件，未知清理与被修改输入保留给 owner。后代持有管道导致无法确认 EOF 时返回清理失败，由外层 Job 回收，不能假装工具成功。该内核已在真实 AppContainer 验证同副本交互、打包依赖、编码、限流、RPC、超时、后代与取消。

正式兼容 API、manifest 与 LocalAgent 通用 stdio MCP 通过 `TurnToolExecutor -> RuntimeIsolatedToolTurn.exchangeMcp` 接入同一回合副本。可信 manifest 的可选 `cti-mcp-isolation/v1` 由 `contracts/mcp-isolation` 和 schema 定义，Runtime 与扩展校验脚本复用同一 parser；只出现该字段时校验器才加载构建后的契约。`mcp-isolation-bundle.ts` 调用共享枚举器，绑定文件与空目录所在的声明根、Hash、运行时、入口、参数、cwd 和显式服务环境；依赖全部预投影，运行时不得从宿主路径隐式补模块。普通字符串参数保留字面值，`bundlePath / workspacePath` 映射可信路径；缺声明、变更、重定向、硬链接和受保护文件均失败关闭。

可信 stdio manifest 可选 `isolation.cwdMode: turn_primary`，让安装在项目外的依赖包使用本轮主项目副本的根目录运行。`McpBridge` 在工作区准入、隔离依赖预装载与调用时使用相同的工作目录解析；隔离 owner 进一步核对定义指纹与原生投影的主挂载根。安装路径只通过可信依赖声明供装配。缺少回合 owner 时不能调用或通过宿主启停，旧模式继续使用 manifest 的 `cwd`。该声明不改变 HTTP 或 Unity Editor 身份验证，也不为第三方工具添加网络或宿主权限。

内置 `unityPrefabInventoryMCP` 选用这个模式。它的独立构建产物只打包 stdio SDK 与磁盘盘点代码，套件的安装文件检查通过 manifest 的 built-in source 核对该文件。`scan_unity_prefab_inventory` 只在副本的 `Assets` 下读 Prefab 路径和相邻 `.meta` GUID，支持只读回合；`export_unity_prefab_inventory` 通过 Runtime 受管附件链返回完整 JSON。文件读取、扫描和输出均有预算，跳过链接，不读取 Prefab YAML 正文。现有 Editor 版继续负责实际导入状态、层级、缩略图和记忆；离线入口无 launcher，Codex CLI 注册脚本跳过它。

单个 Prefab 缩略图由共享 `TurnToolExecutor` 通过已有 Unity Editor HTTP MCP 请求 `manage_asset/get_info`，不装入离线服务。通过本轮可写准入及实际 Editor 项目预检后，只向数值回环 Editor 传 `Assets` 下单个真实 Prefab 路径。`unity-prefab-preview-artifact.ts` 复核资产身份和回执路径；Text 与 Structured 双份回执并存时，成功标志、图片和尺寸须一致。合法 Base64 解码后最多 1 MiB，复用 Game View 的 PNG 块校验并核对尺寸，再独占写入本轮受管目录。终答及后续规划只见文件名，不使用原回包或宿主路径；Runtime 保留完整路径用于登记。Editor 未连接、错绑、无预览、格式不符或取消时不发布图片；同一隔离回合的本地命令仍只在副本执行，HTTP 授权独立。

`RuntimeIsolatedToolTurn` 在打开唯一原生副本前，先准备 Shell 所需的严格基线，再逐个准备已准入的 stdio 服务。服务依赖缺失、未知 runtime ID 或本轮配额不足时，整个服务闭包不进入投影，其显式调用也拒绝且不记录工具派发。完整闭包合并时，共用 runtime 按 ID 去重；已审核的文件、目录、解释器与 worker 合计占用同一配额。缺坏的是 Shell 公共基线，或发生取消、超时、未知准备错误与原生复核失败时，仍停止整轮，不动态追加工具或回退宿主。

兼容 API 只让通过 `TurnToolExecutor` 静态准入的候选占用模型目录名额。检查包括启用状态、当前挂载内的实有 cwd 目录、工具族、隔离声明与只读工具范围；再实际请求 `tools/list`。执行重新按启用状态、当前工作区和精确声明准入，`manifestHint` 首选唯一精确 ID，歧义别名或片段不会按文件顺序派发。Unity Editor 的项目预检依赖已声明的 Editor 服务身份或 `mcpforunity://instances`，Unity Prefab MCP 此类相关服务无需实现 Editor 的 `execute_code`，也不能成为 Editor C# 动作的目标。HTTP MCP 保持独立远程边界。

Node、Windows PowerShell 与打包 executable 共用同一协议和原生 owner。PowerShell 显式进程级执行策略、UTF-8 和 CTI: PSDrive，只对可信映射参数及产物根使用 Windows 长路径形式，普通文本不变。模型的 `artifact_root` 被本轮 home 子目录覆盖，执行器只回收成功结果的该目录并注册 ArtifactStore；隔离结果不能从原始远端正文补附件。独立 executor 取消贯通 owner，API/manifest/LocalAgent 最终成功发布前必须确认 profile 清理。三种入口共用 `hasRequiredJsonToolArtifacts` 完成门禁，要求产物的任务不能因前序 Shell/读取成功而提前完成；工具成功但未登记真实产物时保留真实执行结果，最终任务明确失败。

Native 请求帧上限为 8 MiB，工具文件上限 16384，Node 契约、JSON schema 与 C# owner 使用同一限制；投影仍受各类文件大小、总预算、深度和条目门禁约束。正式原生生产验收使用 `test-windows-isolation.ps1 -Mode McpProduction` 并纳入 All，检查准确协议、场景集合、真实清理及超过旧 1 MiB 的依赖请求。显式目录包含空目录；工具闭包准备有自己的截止时间。特殊 stdio 路由、Git 网络与正式发布闭包、完整项目变更集提升和外部模型/飞书端到端仍未完成，HTTP MCP 继续使用独立远端授权边界。各专项范围见开发日志。

```mermaid
flowchart LR
  Routes[正式 API / manifest / LocalAgent] --> Executor[共享工具准入]
  Executor --> Owner
  Bundle[可信隔离声明与完整依赖 Hash] --> Owner
  Owner[可信回合 owner] -->|Hash 绑定请求与依赖| Worker[隔离交换 worker]
  Worker -->|LOCAL 管道与显式句柄| Server[MCP 服务]
  Server -->|真实握手与工具响应| Protocol[共享 stdio 协议校验]
  Protocol --> Pending[暂存结果]
  Pending --> Cleanup[原生 Job 清空确认]
  Cleanup --> Result[可信交换结果]
```

模型 API 与 HTTP MCP 共用 `http-response-body.ts` 的实际字节预算、严格流式 UTF-8、EOF 和父取消。`mcp-http-transport.ts` 按响应类型解析单条 JSON 或按空行分帧的 SSE；多条 `data:` 行组成一帧，进度和日志通知不算结果，整个响应只接受唯一且与本次请求 ID 绑定的结果或错误。错 ID、重复回执、重复 JSON 键和未完成帧均视为协议失败。initialize、initialized 通知、目标响应及允许的只读会话刷新共用一次累计预算（默认 4 MiB、可信内部请求最高 16 MiB）和截止时间；刷新不续额。诊断不带 statusText、远端正文或错误描述，请求禁止跟随重定向。服务健康 GET 和 MCP OS 隔离仍是独立边界。

共享执行器给可写、已有受管产物目录的 HTTP MCP 调用分配独立暂存目录，由 Runtime 填写 `artifact_root`。只消费成功回包明确声明且位于该次目录的文件，重新核对目录身份、大小和单链接，再复制到独立结果目录供 Artifact Store 与投递登记。两次调用可以保留同名但不同字节的文件；后一步不能通过回报前一步路径取得新的产物回执。原始路径与未完成暂存不属于交付，补交沿既有 Hash 与原消息范围。Unity 专用受管截图、原生隔离 stdio 和官方 SDK 各自保留其来源门禁。

```mermaid
flowchart LR
  Execute[共享 MCP 执行器] -->|下发单次暂存根| Call[HTTP MCP 工具]
  Call -->|成功回包声明本次文件| Verify[检查范围并复制原字节]
  Verify -->|发布独立结果路径| Store[回合产物清单]
  Store -->|核验 Hash 和原消息| Delivery[交付或显式补交]
```

回合隔离私有协议为 `cti-windows-isolation-turn/v2`，与旧 `cti-windows-isolation-host/v2` 单命令协议分开；共享字段和 schema 位于 contracts 的 `windows-isolation.ts` / `windows-isolation-turn.schema.json`。同一 lease 只复制一次；每条命令有递增 sequence，最多 256 条、总输出 32 MiB。每条命令确认 Job 全空后才创建下一 Job，保留同一 profile SID 和投影 ACL，最终 close 才删除 profile。派发前与回执后 Hash 同步写入 execution 的机器/人类清单，未知结果不自动重放。EOF、取消、租约到期和回调未收口都保持真实清理状态。

加载配置默认 `CTI_TOOL_ISOLATION_MODE=windows_appcontainer`。正式兼容 API 和 manifest 在本地工具循环创建惰性 `RuntimeIsolatedToolTurn`，只有实际本地工具才启动原生会话；本地文件读取和 Shell 消费同一投影，源路径存在性可延迟至副本检查，但普通未隔离执行器拒绝这种请求。文件结果返回原工作区坐标供后续结构化调用，正文内容不重写；Shell 内嵌原绝对路径不做文本替换，应使用相对路径。Node、CMD、Windows PowerShell exe/config 和可信清单声明的额外工具均绑定 Hash；完整 Python 和固定版本的修补 Git 已通过回环兼容 API 的本地原生组合验收。原生 Host、.NET 或明确工作区缺失时失败关闭，不能退回普通 spawn。

兼容 API、配置动作与 LocalAgent 在允许 Shell 的规划阶段读取本轮可信工具清单，实际准备复用同一份 `IsolatedToolRuntimeSnapshot`。LocalAgent 先规划并核准步骤，再创建唯一的 owner；模型选用结构化文件步骤时只准备文件所需的运行时。没有 Shell 准入的规划不列出 Shell 工具。模型只收到声明 ID 与受限的入口文件名；清单路径、安装位置和依赖目录留在 Runtime。清单声明不代表可执行，仍须通过依赖、Hash 与配额检查。

`local-agent-tool-protocol.ts` 只对唯一明确的文件目标生成确定性读取请求，保留引号内的空格、Windows 盘符和原始路径。无可靠目标或多个候选时交回正常规划，不用当前目录充当文件。`read_file` 对路径按字面校验，不在历史上下文或其他项目子目录寻找同名替代；绝对和相对路径仍受本轮允许根、禁止根和真实路径检查。文件、目录及搜索失败使用固定原因，不把 Node 异常中的内部路径传给模型、进度或终答。

成功 shell_artifact 只回收明确声明、范围内、普通单链接且不超过 128 MiB 的文件，经现有 ArtifactStore 生成真实 artifactId/Hash 与机器/人类清单；真实项目保持不变，写回继续走受控 artifact promotion。所有成功终答前必须确认原生会话清理；此处不是项目差异整体提升，也不代表远端 MCP 已隔离。Runtime build 将 Host DLL/deps/runtimeconfig 收入 dist/windows-isolation；配置可由可信 Host 指定 CTI_TOOL_ISOLATION_HOST_DLL 和 CTI_TOOL_ISOLATION_DOTNET。

API 工具循环、manifest 与 LocalAgent 规划共用 `ISOLATED_LOCAL_TOOL_PROMPT`，实际模型请求明确相对 Shell 路径、当前工具包、独立项目提升及 MCP 的另行授权边界。Provider 为每轮建立内部取消信号，父取消与消费者取消进入同一推理/工具链；消费者取消等待本轮 owner 清理，迟到事件不得写入已取消流，原生清理后和最终正文前再次核验取消。正式 API 的真实 Host 回归验证取消返回时子进程和 profile 已结束；执行账本冲突保留用户字节，不能发布成功正文、成功工具回执或附件。

```mermaid
flowchart LR
  API[API / manifest 规划] --> Dispatch[共享工具准入]
  Dispatch --> Turn[本轮隔离 owner]
  Turn --> Job[逐条 Job 与清理回执]
  Turn --> Copy[唯一工作区投影]
  Read[本轮文件工具] --> Copy
  Job --> Copy
  Copy -->|声明附件| Artifacts[ArtifactStore]
  Artifacts -->|独立权限校验| Promote[受控项目提升]
  Turn -->|Host 退出且回调与账本收口| Reclaim[回收本轮投影]
  Reclaim -->|记录 removed 或 retained| Lease[隔离执行账本]
  Dispatch -->|另行授权| MCP[MCP Host]
```

用量快照由 Runtime `UsageMeter.snapshot()` 与 `usage-control.mjs` 唯一生成，协议为共享 `usage.ts` / `usage.schema.json` 的 `cti-model-usage-snapshot/v1`。统计覆盖全部保留记录，显示只取最新 200 条；未知 Token 单独计数，损坏账本保留并显示不可用，后续观测不能覆盖原件。C# `ModelUsageGateway` 只读取 CLI，复用有界 UTF-8 `RuntimeCliProcess`，DTO 由共享 schema 核对，不维护路由对比的伪测量。

飞书普通 SDK 回合必须提供真实 sender。`feishu-cli-user-profile.ts` 为 CLI 未配置的 sender 建立独立 `{ apps: [] }` 配置，让普通聊天继续而不继承共享身份；已有隔离配置每次复核，跨用户、损坏或符号链接配置仍拒绝。已有合法隔离配置不依赖共享配置文件继续存在；这不等于 CLI 已配置、已授权或操作系统凭据隔离已验收。

Runtime `JsonFileStore` 的会话、绑定、消息、去重、平台历史和审计 JSON 读写复用 `json-file-repository.ts`。每个实例保留已读版本，只有 ENOENT 使用空初值，损坏 JSON、非法 UTF-8、错误容器类型和不可读事实源均失败关闭；写入持独占文件锁、比对原始字节 SHA-256，再复用 `atomic-text-file.ts` 的 fsync 与原子替换。过期实例不能覆盖其他写入者，运行中损坏的源文件保持原字节；失败实例禁止继续 JSON 读写，需从持久状态重新加载。该机制只覆盖单文件提交，尚未提供全部记录的字段级 schema、多文件事务、内存修改回滚或崩溃遗留锁自动恢复；不自动按 mtime 删除锁。

截至 2026-11-18，原生面板权限文件由 `PermissionSnapshotFile` 校验既有 `cti-permissions/v1` 结构，并通过 `VersionedJsonFile` 读取与保存。只有文件不存在时允许空初值；损坏 JSON、非法 UTF-8、重复字段、非法身份/角色、不可读文件和 reparse 路径都阻塞，不再按空权限表继续同步配置。写入先持独占 `.write.lock`，两次核对已读原始字节 SHA-256，再 flush 与原子替换；冲突后必须重新读取，不删除不确定或过期锁。这个边界只覆盖权限 JSON 单文件，不提供权限文件与兼容 env 的跨文件事务，也不代替 Runtime 角色门禁或 OS 隔离。

面板的 Workflow、计划任务、活动回复、模型目录、用量、记忆生命周期、Skill、表情包语义和语音 Runtime CLI 均通过 `RuntimeCliProcess` 执行。通用 invocation 不归属于某个业务 DTO，Gateway 保留命令白名单、协议解析和既有错误映射；进程底座关闭 stdin，按字面参数传递，统一 UTF-8、stdout/stderr 合计 1 MiB 字节预算、超时、父取消与有界清理。工作目录不存在时失败，不再回退用户目录。启动失败只返回固定诊断，无法确认进程退出时报告清理失败；这仍不能证明父进程提前退出后的 detached 后代已清理，也不涵盖全部外部 CLI 或 OS 文件/网络权限。

截至 2026-11-18，飞书文档索引由 Runtime `feishu-document-memory-host.ts` 实现并在 daemon 装配为 `FeishuDocumentMemoryHost`。Core `feishu-document-memory.ts` 只保留 DTO、字段校验、记录构造及列表/导览呈现，不读取路径或使用默认记忆根。索引位于配置记忆根的 `data/documents`，`index.json`、`DOCUMENT_GUIDE.md` 和 `guide-meta.json` 由固定文件域管理；列表不可用与已验证的空列表分别呈现。创建云文档前先检查索引，创建后索引失败仍交付真实链接并说明索引未更新，避免误报创建失败。

Runtime `managed-file-transaction.ts` 提供固定文件白名单、独占域锁、严格 UTF-8、前像比较、prepared/committed 日志和多文件失败回滚；投影只更新 `cti-document-guide` 受控块，保留用户正文，仅精确匹配旧生成内容时迁移整篇旧导览。准备日志在下一次获得锁后恢复，已提交日志仅清理；用户编辑冲突、损坏日志或不确定锁都阻塞，不自动删除崩溃遗留锁。此事务底座目前接入文档域，尚未统一全部 Store，也不提供平台副作用事务或 OS 隔离。

```mermaid
flowchart LR
  Core[文档编排与纯策略] --> Host[Runtime 文档索引 Host]
  Host --> Tx[固定文件域事务与写锁]
  Tx --> Index[文档索引]
  Tx --> Guide[受控导览投影]
  Tx --> Meta[云导览身份与版本核验]
```

MCP manifest 的可选 `context.fields` 由 Runtime loader 校验名称、别名、值模式与非凭据环境默认值；声明只允许非敏感标识，不授予工具或工作区权限。`PersistentMcpContextProvider` 模块的存在不代表 daemon 已装配该包装器。

计划任务补跑统一在 `scheduled-tasks/service.ts` 裁决：从积压中只选择最新计划槽，按 `run_latest / skip` 和 `maxLatenessMs` 判断执行；过期单次任务记录跳过，运行结束后直接推进到当前时间之后。重启后执行状态未知的任务不重放，已执行但超过投递有效期的结果不补发。新建动作仍为 `notify / agent_turn / controlled_tool`；3.0.1 起另兼容已保存的飞书群 `check_in`，见 2.4。

Core/Runtime 测试共用 `scripts/run-package-tests.mjs` 递归发现、临时运行态根和父进程 watchdog；Windows setup 以 `file:` URL 传给 `--import`，tsx 从 runner 所在包解析。仅测试发现清单通过不能替代真实 runner 验证。

开发版根入口 `npm run check` 按 Contracts → Core → Runtime → Web 顺序执行类型检查、完整包测试和生产构建，再执行 runner、依赖边界、人类文档与扩展/runtime/action manifest 门禁；失败立即停止。原生 .NET 面板、OS 隔离及外部平台端到端验证不由该 Node 开发门禁代替；此入口不触发同步、发布或服务重启。

扩展 manifest 校验与 Runtime 的已安装覆盖规则一致：先读 suite 定义，再读取 `CTI_HOME/extensions/manifests`，同一类别的精确相同 ID 可由安装层覆盖并显式警告，包括禁用覆盖。同目录重复、多个安装层同 ID、仅大小写不同或跨类别冲突仍报错，所有定义继续做协议校验；`-Strict` 仍将覆盖等警告视为失败，不修改本机安装清单。

当前主要混乱点：

- `AGENTS.md`、架构文档、prompt、adapter、manager 和 runtime 都沉淀了行为规则，导致同一类策略可能在多个入口重复或互相覆盖。
- `bridge-manager.ts` 仍同时承担入站编排、权限策略、提醒/提及/表情包的 evidence 与 Host 装配、上下文拼装、结果协议和部分出站收口，文件职责过宽；结构化动作块、单次提醒文本、mention 意图/目标和表情包纯策略已迁出。
- prompt 规则分散在 `conversation-engine`、`codex-provider` 和 `local-agent-tool-protocol`，同一“主动完成 / 不外泄内部协议 / 工具证据”口径需要多处同步。
- 路径职责过去主要靠文档约定，缺少可测试的分类入口，容易把开发版、live skill、运行态数据、临时缓存和发布产物混在一起处理。

目标分层如下：

```mermaid
flowchart TD
  Inbound[平台入站事件] --> ContextBroker[Context Broker 上下文经纪]
  ContextBroker --> AgentKernel[Agent Kernel 行为内核]
  PolicyRegistry[Policy Registry 策略注册表] --> AgentKernel
  PolicyRegistry --> CapabilityRouter[Capability Router 能力路由]
  MemorySystem[Memory System 记忆系统] --> ContextBroker
  Scratchpad[Scratchpad 临时工作区] --> ContextBroker
  AgentKernel --> PromptComposer[Prompt Composer 提示词编排]
  PromptComposer --> CapabilityRouter
  CapabilityRouter --> RuntimeProvider[bridge-runtime Provider 和工具]
  RuntimeProvider --> DeliveryLayer[Delivery Layer 输出交付]
  DeliveryLayer --> Outbound[平台出站消息和附件]
```

分层职责：

| 层 | 职责 | 不应承担 |
| --- | --- | --- |
| Agent Kernel | 默认执行姿态、身份无关行为、完成语义、结果真实性 | 平台 API、路径持久化、卡片渲染 |
| Policy Registry | 权限、风险、工具证据、低风险提醒和通用门禁 | adapter 事件解析、provider 进程实现 |
| Context Broker | sender/reply/附件/历史/平台身份整理成有界 evidence | 长期记忆存储、最终卡片格式 |
| Capability Router | 判断本轮需要本地读、工具、MCP、artifact 或普通对话 | 具体工具实现、出站发送 |
| Memory System | durable 记忆、历史索引、知识库、表情包语义和提醒索引 | 临时上传缓存、每轮草稿 |
| Scratchpad | 临时上传、候选附件、草稿和待提升产物 | 长期事实、发布产物 |
| Prompt Composer | 按顺序拼接 identity、policy、evidence、style、result protocol | 决策策略本身、工具执行 |
| Delivery Layer | `cti-final`、Markdown/card、附件、chunk、retry、dedup、outbound refs | 上下文检索、能力选择 |

飞书文本呈现由 Delivery Layer 双层收口：`agent-architecture.ts` 的 `delivery_layer.feishu_text_presentation` 只在飞书回合告诉 Provider 按语义选择分区、引用、粗体、斜体、删除线和列表，短聊天保持自然；`markdown/feishu.ts` 在普通卡片与 streaming final card 共用的预处理入口做平台兼容规范化。Card 2.0 文档未声明支持的 `<u>/<ins>` 只在代码块外确定性降级为蓝色强调加粗；`**标签：**正文` 这类紧邻正文的加粗标签会只在代码块外补入必要空格，普通句内加粗和代码围栏保持逐字原样。有限选择由 `delivery_layer.structured_choice_prompt` 约束：只有确实存在 2–8 个具体可理解选项时，Provider 才在 `cti-final.choices` 提交可见 `label/description`；Bridge 生成真实按钮和回调，模型不能提供 `callback_data`、平台身份或动作参数。自由输入、权限批准、Owner/高风险确认、密钥和身份解析继续走各自专用门禁。真实发送仍由 adapter 执行，呈现策略不接触凭据、mention 解析或平台重试。

普通回复、流式收尾和主动私发使用 `markdown/feishu.ts` 的同一最终卡片渲染入口；普通发送的 `buildCardContent` 委托 `buildFinalCardJson`，不自行维护第二套布局。普通消息正文使用 `preserveMessageContent`，保留首行、完成符号与代码示例，不再次运行流式终答抽取；plain 正文另用 `preserveLiteralText` 保留字面文本语义。缺少真实运行摘要的消息不生成耗时、模型、Token 或完成状态页脚。接收 ID 类型、mention、媒体校验和授权门禁继续由 adapter 原有路径负责。Card → Post → Text 只作为平台发送失败的兼容降级，权限、选择与 OAuth 等专用交互卡保持各自协议。

飞书 CLI 权限最小化由 `policy_registry.feishu_permission_minimization` 登记，Conversation Engine 只在飞书回合注入；Codex Provider 根据受控 `sourceChannelType` 从稳定 architecture 出口读取同一规范策略，在 4000 字符预算内优先保留，普通正文标记不能升级为可信策略。Agent 应先依据真实 user API 错误或 schema 选择当前动作的一项必要 scope，禁止以 `--domain all`、推荐权限或多 scope 代替。该约束在模型执行前可见，既有工具结果后的授权交付门禁继续生效；官方 SDK 未提供 shell 执行前回调，因此这里不宣称硬拦截了 shell。已经生成但被策略拒绝的挑战应显示“授权未交付”，不能声称从未发起。

第一阶段已落地 `packages/bridge-core/src/lib/bridge/agent-architecture.ts`：

- 声明八个架构层和 policy 归属，提供 `compileAgentArchitectureRegistry()` 作为编译/校验入口。
- 提供 `classifySuitePath()`，把开发仓库、live skill、记忆仓库、运行态数据、临时上传缓存、文档、规则、日志和发布产物分开。
- `conversation-engine` 的主动完成 prompt 已改为从 `agent_kernel.proactive_completion` policy 读取。
- `bridge-manager` 的 slash 命令最低角色表已迁入 Policy Registry 的 `getSlashCommandRequiredRole()`。
- `/start` 与 `/help` 共用 `application/command-help.ts`，从上述角色表补充最低权限提示，描述当前配置的 Agent；帮助不恢复已回退的 Jev 命令，权限仍由真实命令入口复核。
- 权限批准风险、危险执行请求和系统副作用提醒边界已迁入 Policy Registry 的 `getPermissionApprovalRequiredRole()`、`isDangerousUserRequest()` 和 `isSystemAffectingReminderRequest()`，manager 只负责读取 evidence、执行角色门禁和调用提醒/权限链路。
- `packages/bridge-core/src/lib/bridge/adaptive-action-policy.ts` 统一输出 `allow / allow_with_audit / clarify / confirm / deny`，输入只包含动作风险、evidence 强度、平台验证状态、歧义和 `strict / balanced / fluent` 档位。档位只扩大低风险动作的降级范围；伪造 evidence、身份冲突、明确查无目标、跨边界和高风险确认不受档位放宽影响。
- `packages/bridge-core/src/lib/bridge/application/action-blocks.ts` 统一解析 `cti-reminder`、`cti-scheduled-task`、`cti-direct-message`、`cti-bridge-control` 和 `cti-artifact-promote`。该模块只做 fence 清理、JSON/字段归一化和安全字段过滤；`bridge-manager` 保留薄包装，并继续基于当前回合原生 mention、Owner/Operator、项目 Registry、Artifact Host 和审计证据执行真实裁决，模型动作块中的用户 ID、角色、工作区和目标字段不成为可信事实。
- `packages/bridge-core/src/lib/bridge/application/reminders.ts` 统一解析高置信单次提醒、`/remind` 固定参数、时间/任务意图提示和伪完成声明。周期表达继续交给 `cti-scheduled-task`，讨论/教程文本不会被提升为提醒；平台唤醒 alias、原生通知目标、系统副作用门禁、角色和真实 Scheduler/Reminder Host 仍由 Manager 基于当前消息 evidence 装配。
- `packages/bridge-core/src/lib/bridge/application/mentions.ts` 统一处理飞书 mention ID 字段兼容、字符串/name-only 目标提示、唤醒 alias、直接执行/流程叙述/诊断语义区分、多人交互中“明确开始 + 指定首位/回答者 + 每轮原生 mention 交接”的当前动作识别、显示名目标提取以及占位符和非地址化裸 `@` 清理。字符串目标只表达模型选择，不成为可信身份；该模块不查询成员、不接受模型自造 ID，也不执行发送。Manager 在结构化 mention 校验后保留已经通过本轮 evidence 的目标，并仅把仍缺失的用户明确目标交给当前群官方 resolver，避免一个成功 mention 遮住另一个待解析目标；ID 求交集、Owner/广播门禁和最终交付仍留在平台编排边界。
- `packages/bridge-core/src/lib/bridge/application/stickers.ts` 统一处理表情包发送意图、入站/出站 hint 隔离、标注与候选分析协议清理、置信度和具体语义门禁，以及仅允许本轮真实附件 fileKey 的一次性选择。图片附件真实性、视觉模型调用、语义 revision 授权与写入、平台投递和真实 messageId 回执仍由 Manager、Sticker Host 与 Feishu adapter 共同完成，纯策略模块不能自行发送或确认语义。
- `packages/bridge-core/src/lib/bridge/application/history-intent.ts` 统一解析群历史总结、回看上方消息、时间范围、数量上限、说话人范围、引用式校对动作和文档输出意图，并允许测试注入当前时间。Feishu adapter 只保留兼容薄包装，云端消息分页、历史增量同步、受控索引检索、附件恢复和 prompt 构造仍留在 adapter/History Host；普通飞书文档权限问题不会被误路由为群历史请求。
- `packages/bridge-core/src/lib/bridge/application/delivery-preparation.ts` 统一解析最后一个 `cti-final`、结构化 assistant 文本包装、reply mode、附件相对路径、结构化 mention、不可信显示名选择提示、reply target、有限 `choices/choice_title`、机器协议块剥离和无结果块时的可见文本压缩，并返回纯 delivery candidate 与解析状态。协议定位不依赖 fence 位于行首：前置进度文本、同行或单行 fence 均可识别；裸 JSON 通过字符串转义与花括号深度扫描支持嵌套对象。Manager 继续负责工具输出脱敏、结尾标记、状态文件落盘、真实文件存在性/执行证据校验、平台 mention 安全层和最终发送；字符串选择提示只能进入 resolver 输入，纯模块不能把声明路径或模型身份直接提升为可信事实。
- `packages/bridge-core/src/lib/bridge/application/choice-prompts.ts` 统一清洗 `cti-final.choices`、限制 2–8 个去重可见选项、生成短期随机 callback、绑定原 channel/chat/user/session、执行过期与单次消费，并把合法点击恢复成下一条自然语言选择。模型提供的 callback、命令、平台 ID 和动作字段全部忽略；旧会话、代点、过期或重复点击失败关闭。`channels/feishu/cards/choice-card.ts` 是工作目录和 Agent 有限选择共用的 Card 2.0 格式入口，只接收 Bridge 已签发的 callback；权限、安装、高风险确认等专用卡片不被通用选择替代。
- `packages/bridge-core/src/lib/bridge/channels/feishu/media/sticker-media-cache.ts` 独占表情包媒体文件的稳定哈希命名、兼容扩展查找、文件头 MIME 嗅探、大小门禁、第一份缓存复用和 `FileAttachment` 恢复。Feishu adapter 仍负责调用平台资源 API、15 分钟失败冷却和 sticker record 状态写入；对同一真实 `messageId/fileKey`，sticker 先尝试 image transport，失败后再尝试 file transport，`application/octet-stream` 返回只有经 PNG/JPEG/GIF/WebP 文件头确认后才作为图片缓存和注入。缓存模块不读取聊天语义、不选择表情包，也不把 media 目录提升为工作区。
- `packages/bridge-core/src/lib/bridge/channels/feishu/stickers/sticker-store-schema.ts` 定义 sticker record、用户解释 evidence、删除 tombstone、历史回填水位和 store v1 的唯一 TypeScript schema，并统一执行 NFKC/长度/数量清洗、乱码语义剔除、置信度截断、视觉媒体 key 一致性降级、旧文本教学迁入 `userAnnotation`、归档字段约束以及 malformed tombstone/backfill 过滤。adapter 仍负责从受控记忆路径读取、按 mtime 尝试备份、写前快照和 Windows 原子替换；schema 模块不访问文件系统、不选择发送候选、不调用 Provider 或 Feishu API。
- `packages/bridge-core/src/lib/bridge/channels/feishu/stickers/sticker-selection-policy.ts` 统一判断 active/deleted、可信 vision/manual 来源、最低视觉置信度、具体语义、中文口语 n-gram、元描述停用词、上下文重合和 `avoidWhen`，并负责同群优先、使用次数/最近使用轮换、精确 file key/别名/通用请求解析及状态库 retention 去重裁剪。候选 evidence 构造也使用该策略结合当前请求生成 `preferredFileKey`；它只在模型没有可靠候选分析时作为发送兜底，不能退回“当前群最近候选”。策略通过 `nowMs` 和 `hasCachedMedia(fileKey)` 接收运行时证据，因此可确定性测试且不接触文件系统、Store、Provider 或 Feishu API；adapter 只读取当前状态库并注入 chat、请求、时间和缓存 evidence，随后执行真实 sticker 投递。
- `packages/bridge-core/src/lib/bridge/channels/feishu/stickers/sticker-semantic-evolution-policy.ts` 统一解析显式用户解释、按原生 reply 精确绑定 sticker 原消息、在无 reply 时只绑定同群十分钟内的最近未核验 sticker，并以不可变 store 变换维护 `user / vision / manual` 三类语义。用户解释只写 `userAnnotation`，vision 必须绑定同一真实媒体 key，manual 保持最高覆盖优先级；adapter 仅负责读取当前 store、注入时间/缓存 evidence、原子持久化和失败审计。
- `packages/bridge-core/src/lib/bridge/channels/feishu/stickers/sticker-candidate-evidence.ts` 统一候选 evidence 排序、受控 DTO、候选摘要行和视觉检查 prompt。候选 DTO 明确排除 `userAnnotation`，避免用户说法伪装成视觉事实；adapter 继续负责缓存读取、单个候选下载和真实附件注入，Provider 只能分析本轮 `attachedFileKeys` 中的图片。
- `packages/bridge-core/src/lib/bridge/channels/feishu/documents/document-request-policy.ts` 统一飞书文档生成/列表意图、确定性草稿标题、通用标题识别、Markdown 改写 prompt、云资源链接识别与脱敏、OAuth callback 识别、五态 Host 结果裁决、读取阻塞文案、授权卡 reuse 去重和 OAuth 审计输入。链接识别使用 URL 解析并限定 `feishu.cn` / `larksuite.com` 合法主机后缀及 `docx/docs/sheets/base/bitable` 首段资源类型，伪造相似域名不会触发云文档 Host 或 OAuth；`resolved` 若缺少非空证据 Prompt 会失败关闭，同一回合不再重复调用 Host。审计投影只包含 requestId、disposition、当前可信 userId 和 scope，不携带授权 URL、卡片正文、device code 或 token；manager 继续负责真实 Host 调用、sender 绑定、授权恢复、Store 写入、文档创建和最终投递。
- `packages/bridge-core/src/lib/bridge/channels/feishu/documents/document-delivery-policy.ts` 把正文、标题、owner 和当前会话事实转换为创建计划，在平台返回文档后生成唯一记忆记录输入；同一模块还根据配置/Host meta 生成导览 create/replace 计划与确定性 meta，并统一成功、索引失败、能力缺失和异常交付文案。创建异常中的 token/secret/device code 与 Windows 绝对路径在外发前脱敏。manager 负责真实 adapter create/replace、调用文档索引 Host 与最终 deliver；本地索引/导览/meta 的文件副作用由 Runtime 持有。文档请求进入创建链后不会再回落发送原 Provider 正文。
- `packages/bridge-core/src/lib/bridge/channels/feishu/history/indexed-history-sync.ts` 统一编排云历史的增量/全量分页、本地水位停止、成员显示名映射、删除/system/空消息过滤、历史 sticker 采集时序和单次索引 upsert；全量同步即使没有可读消息也写入空完成快照。Feishu adapter 只注入 OpenAPI 分页、成员查询、平台正文解析与 sticker 采集函数，模块本身不持有凭据、不检索索引、不恢复附件，也不构造 Provider prompt。
- `packages/bridge-core/src/lib/bridge/channels/feishu/history/indexed-history-retrieval.ts` 把当前 chat ID 与 `FeishuHistoryIntent` 的查询、数量、时间和说话人范围原样交给受控索引 Host；chat 身份为空或 Host 未提供检索能力时返回空结果，由统一 Prompt 显示真实边界。旧 adapter 内直接读取最近 100 条云消息并重复筛选/构造 Prompt 的旁路已删除，避免绕过索引隔离、当前群范围和说话人约束。
- `packages/bridge-core/src/lib/bridge/channels/feishu/history/indexed-history-prompt.ts` 把受控索引检索结果转换为空结果说明、飞书文档正文约束、指定说话人引用约束或普通总结 prompt，并保留历史中的英文标识、资源名、配置名、ID 与 token 原文。adapter 只负责传入 `FeishuHistoryIntent` 和真实检索结果；该纯模块不读取平台、文件、附件、工作区或 Provider 状态。
- `packages/bridge-core/src/lib/bridge/channels/feishu/history/light-context-selection.ts` 统一选择短接话的 reply/nearby 消息：以当前入站时间剔除未来消息，优先保留原生 reply，按配置决定是否纳入机器人消息，过滤 current/deleted/system/空正文，并为无 reply 的短命令选择带问句和选择语义的 best-effort 上文锚点。adapter 继续注入正文解析和当前 bot 身份判断，并负责成员名、结构化 evidence、资源壳可读性与最终 prompt 呈现。
- `packages/bridge-core/src/lib/bridge/channels/feishu/history/attachment-recovery.ts` 把已解析的被回复历史消息转换为确定性资源下载计划：image/sticker 严格绑定原消息并保持图片语义，file/audio/video/media 保留平台资源类型，post 与 interactive 按原顺序收集图片/文件并按 fileKey 去重；缺少 messageId、缺少资源 key 或不可恢复消息类型时失败关闭。Feishu adapter 继续负责解析平台正文、调用 SDK/HTTP fallback、为 sticker 执行同一 `messageId/fileKey` 的 image→file transport 兼容探测、按文件头确认真实图片、执行大小门禁、记录失败并把真实附件置于当前消息附件之前，纯模块不接触凭据、网络、文件系统或 Provider。
- `packages/bridge-core/src/lib/bridge/channels/feishu/cards/cardkit-compat.ts` 统一探测完整 CardKit v2/v1 SDK 能力面，优先 v2，并封装 card create、stream content、streaming mode 与 final update 的请求结构差异。模块只调用 adapter 注入的 SDK 方法，不持有凭据、chat/message 身份或 active card 状态；真实 IM 卡片消息创建和最终 sticker/reaction 平台动作仍由 adapter 编排。
- `packages/bridge-core/src/lib/bridge/channels/feishu/cards/streaming-card-registry.ts` 统一保存 active card 与创建中 promise，负责重复创建合并、初始状态、单卡删除和 adapter stop 全量清理，并确保 throttle/typewriter 两类 timer 总是成对释放。模块不推进 sequence、不构造可见内容，也不调用 Feishu API 或持久化出站引用。
- `packages/bridge-core/src/lib/bridge/channels/feishu/cards/streaming-card-lifecycle.ts` 统一管理文本更新的即时/尾缘节流、工具状态触发的打字机重启、字符步进、stream sequence、创建中等待、关闭 streaming、最终状态/耗时卡片构造，以及成功或失败后的状态清理。真实 CardKit 调用、表情包/reaction 解析和耐久出站引用通过 adapter 回调注入，因此生命周期模块可用确定性时钟和调度器单测，不持有 SDK Client、凭据或平台存储。
- `packages/bridge-core/src/lib/bridge/channels/feishu/mentions/outbound-mention-resolution.ts` 统一处理新版/旧版成员 payload 的 open/user/union ID 选择、明确 `member_id_type` 时优先保留真正可 mention 的 `member_id`、app/bot ID 排除、机器人 sender `app_id/open_id/user_id/union_id` 与当前群官方候选的唯一求交、别名清洗、候选合并、`native_inbound > current_chat > current_sender > history` 证据排序、同级多 ID 歧义保留、related inspection 候选和 text/post 原生 `<at>` 标签构造。adapter 继续负责本轮原生 evidence、当前 sender、历史文件与群成员网络查询，并只把这些真实来源交给纯解析模块；上下文单人 mention 通过 `verifyOutboundMentionIdentity()` 直接按 evidence ID 查询当前群并取得最新显示名，不再把可信 ID 先降级成姓名再反查。成员接口临时失败时，Policy Registry 只允许 `balanced / fluent` 对强平台 evidence 的同群低风险 mention 做 `allow_with_audit`；明确查无成员、身份冲突和歧义仍失败关闭。普通显示名命令仍需当前回合明确授权。bot-to-bot 回合只开放“原生唤醒当前机器人后回艾特同一发送方”的窄口：事件有 app_id 时按 app_id 关联，事件只返回 open/user/union ID 时按原生平台 ID 关联；所有可用证据合并后必须唯一，冲突时失败关闭，不能解析模型写出的其他名字。模块不调用 Feishu API、不读取历史目录，也不信任模型输出的用户 ID。
- `packages/bridge-core/src/lib/bridge/channels/feishu/mentions/inbound-mention-wake.ts` 统一处理事件 `mentions` 中 open/user/union ID 与当前 bot 身份的精确匹配、text/post/card JSON 内结构化 `<at>` 的递归兼容检测、`@_user_N`/`<at>` marker 清理、bot alias 去重排序，以及原生 mention 后的纠错/无须回复裁决和通用 bot name wake 分类。adapter 只提供运行时设置、已验证 bot ID 和按消息类型解析出的可见正文；模块不读取 Store、不调用 Feishu API，也不允许普通显示名替代群聊原生 @ 门禁。
- `packages/bridge-core/src/lib/bridge/channels/feishu/lifecycle/inbound-queue.ts` 统一管理入站 FIFO、等待消费者、按稳定平台 messageId 删除撤回任务和 open/close 状态。`close()` 失败关闭：清空尚未处理的旧消息、把所有等待消费者解析为 `null`，并拒绝随后到达的迟到事件；adapter 显式注入当前是否运行来决定空队列是否等待未来消息。
- `packages/bridge-core/src/lib/bridge/channels/feishu/lifecycle/p2p-polling.ts` 统一管理 P2P 补捞的立即运行、固定间隔、跨 stop/start 的全局 single-flight、timer 清理、失败收口和停止后旧 idle/failed 状态抑制；同一模块纯函数过滤 deleted/system/self/seen/旧水位消息并按创建时间升序恢复。Feishu adapter 只注入 chat 索引、平台分页、身份/seen 判断、真实消息转换和审计回调；停机发生在 fetch 期间时，返回结果不得再进入消息处理链。真实 WebSocket、SDK 事件注册和平台 Client 清理由 adapter 继续编排。

渐进迁移顺序：

1. 先迁移纯函数规则：角色表、风险分类、prompt 片段、路径分类和结果协议文本。
2. 再拆 Context Broker：Feishu actor context、reply/light context、interactive card evidence、附件和历史片段只在这里生成。
3. 再拆 Capability Router：把 `ExecutionRequirement`、action manifest、MCP schema discovery 和本地工具族选择收口到同一层。
4. 再拆 Memory System 与 Scratchpad：长期 sticker/media/knowledge/reminder 与 `.codepilot-uploads`、候选附件、草稿提升保持清晰边界。
5. 最后收薄 `bridge-manager`：只保留编排、锁、审计、状态、调用各层和错误收口。

### 1.4 Registry 驱动能力治理

Skill 能力治理已按“core 声明策略、runtime 实现生命周期、面板只做受控入口”落地：

```mermaid
flowchart LR
  Request[Agent 或面板提出能力需求] --> Registry[Skill Registry]
  Registry -->|已有可用 Skill| Use[直接使用]
  Registry -->|能力缺口| SourcePolicy[来源与风险策略]
  SourcePolicy --> Gate{自治或审批}
  Gate -->|允许| Lifecycle[Skill Lifecycle]
  Gate -->|用户或 Owner 确认| Lifecycle
  Lifecycle --> OfficialTools[官方创建、校验和安装脚本]
  OfficialTools --> Installed[CODEX_HOME Skills]
  Lifecycle --> Audit[(生命周期审计与回滚点)]
  Installed --> PromptSnapshot[Prompt Snapshot]
  Registry --> MemoryIndex[Memory Skill 元数据索引]
```

- `packages/bridge-core/src/lib/bridge/agent-architecture.ts` 声明能力缺口判断、来源分类、风险等级和审批动作，不执行下载或写目录。
- `packages/bridge-runtime/src/skill-registry.ts` 扫描正式安装、禁用目录、草稿和 manifest，持久化到 `CTI_HOME\data\skill-registry.json`；首次扫描不搬动或改写已有 `SKILL.md`。控制面板打开或刷新状态时通过 runtime CLI 重新扫描真实 `CODEX_HOME\skills`，因此机器人或官方安装器在面板外完成的安装也会进入当前 Registry，不再依赖关闭面板重开。
- `packages/bridge-runtime/src/skill-lifecycle.ts` 统一创建、验证、审批、安装、启停和回滚；飞书扩展入口与 `skill-lifecycle-cli.mjs` 共用该服务。安装使用 staging、校验、原子替换和 backup，审计写入 `CTI_HOME\data\skill-lifecycle-audit.jsonl`。
- 已安装 Skill 能满足任务时不会查询外部目录；官方精选未安装需用户确认，白名单低风险来源可自动处理，第三方、未知或高风险变更需要 Owner。
- `Prompt Composer` 按稳定顺序生成带来源标签的 section；短期只读 Snapshot 写入 `CTI_HOME\runtime\prompt-snapshots.json`，默认最多 100 条、保留 7 天，并记录脱敏、哈希和截断元数据。
- Memory 只投影 Skill ID、状态、来源类别、风险和真实路径，不读取或复制 `SKILL.md` 正文。
- live Bridge 重启通过 `cti-bridge-control` 受控动作进入 core：只接受当前用户明确提出的 `restart_live`，强制 Owner 门禁，拒绝模型伪完成。runtime 的 `BridgeControlHost` 只启动仓库自带的延迟 worker；worker 等当前回复收尾后调用既有 `daemon.ps1/daemon.sh restart`，不接受任意命令或参数，并把调度结果写入 `CTI_HOME\data\bridge-control-audit.jsonl`。

路径职责表：

| 类型 | 当前入口 | 规则 |
| --- | --- | --- |
| 开发仓库 / 隔离 worktree | `C:\Users\admin\Documents\New project\codex-im-suite` 与其 `.worktrees/*` | 主仓库是源码主线；隔离任务可在 linked worktree 修改。控制面板通过 `SuiteTargetResolver` 优先识别显式根、当前目录和运行程序集祖先，禁止默认主仓库抢占当前 worktree。 |
| live skill | `C:\Users\admin\.codex\skills\claude-to-im*` | 运行副本，只由同步脚本写入。 |
| Agent Home / 记忆仓库 | `E:\cli-md` 或配置的 memory repo | 根目录集中放身份、规则、工具、说明和总索引；真实事实写入 `memory/*` 分区，不能作为普通工作区挂载。 |
| 运行态数据 | `C:\Users\admin\.claude-to-im\data` / `runtime` | 存 sessions、bindings、workflow、permission links 等服务状态。 |
| 临时上传缓存 | `CTI_HOME\runtime\uploads\<sessionId>\<turnId>` 或 `CTI_UPLOAD_CACHE_DIR` 下的同级结构；旧 `.codepilot-uploads` 只作为遗留输入识别 | 由 runtime `TurnStorageHost` 统一暂存并生成带 SHA-256 的 `输入附件清单.json/.md`；两份文件同事务更新。Provider 不再创建 `uploads/history`、`mavis-input` 或 `runtime/ignis-attachment-*` 平铺文件。 |
| 回合产物与 Scratch | `CTI_HOME\runtime\artifacts\<sessionId>\<turnId>`、`CTI_HOME\runtime\workspaces\<sessionId>\<turnId>` | runtime 为本轮统一解析路径，生成 `回合元数据.json/.md`、`产物清单.json/.md` 和 `提升记录.jsonl/.md`；机器文件是唯一事实源，Markdown 是同事务确定性投影。它们不是项目工作区，也不能自动提升到项目。 |
| 文档 | `README.md`、`docs/PROJECT-ARCHITECTURE.md`、`docs/DEVELOPMENT-LOG.md` | 只写当前事实、入口、风险和阶段记录。 |
| 规则 | `AGENTS.md`、`config/*.d`、`agent-architecture.ts` | 存可维护规则、manifest、policy 归属和分类口径。 |
| 日志 | `.claude-to-im\logs`、runtime audit | 只读核验证据，不提交、不手工改写。 |
| 发布产物 | `release/*` | 脚本生成，不作为源码手修入口。 |

### 1.4 回合工作区与可见记忆

`packages/contracts/src/project-registry.ts` 定义结构化项目协议，`packages/bridge-runtime/src/projects/project-registry.ts` 从 `CTI_HOME\project-registry.json` 或 `CTI_PROJECT_REGISTRY_PATH` 加载并校验记录，再由 Config 注入 Bridge settings。`packages/bridge-core/src/lib/bridge/workspace-plan.ts` 是每轮工作区解析的唯一入口；Conversation Engine 根据当前消息、会话绑定目录、结构化项目、legacy 允许根和禁止根生成 `TurnWorkspacePlan`，所有 Provider 和本地文件工具消费同一计划。`workspace-chat-policy.ts` 只解析明确的工作区/工作目录/工作路径查看、选择或切换表达和稳定项目目标；裸“工作目录”仍作为 Agent 的真实当前目录查询，不进入管理快捷入口。`bridge-manager.ts` 为真实 Owner 通过通用选择卡片生成 Feishu Card 2.0 项目按钮，按钮只携带稳定项目 ID，点击回调再次核验真实 Owner、启用状态与本地目录存在性后，才允许更新当前聊天绑定。

控制面板的 `projectRegistry` 字段只读取同一个结构化 Registry 文件并报告路径、存在性、项目列表或解析错误，供人工核对；它不导入 legacy roots、不改写文件，也不参与回合挂载裁决。真正的 legacy 合并、禁止根和重叠优先级仍只由 Runtime Registry Loader 执行。

```mermaid
flowchart LR
  Registry["project-registry.json<br/>结构化项目事实"] --> Loader[Runtime Registry Loader]
  Legacy["CTI_ALLOWED_WORKSPACE_ROOTS<br/>legacy generic 输入"] --> Loader
  Loader --> Config[Runtime Config / Bridge Settings]
  Owner["聊天中的真实 Owner"] --> ChatPolicy["Workspace Chat Policy<br/>明确查看、选择或切换意图"]
  Config --> ChatPolicy
  ChatPolicy --> Card["通用选择格式<br/>Feishu 工作目录按钮卡片"]
  Card --> Callback["按钮回调<br/>稳定项目 ID"]
  Callback --> OwnerCheck["重新核验 Owner + Registry + 路径"]
  OwnerCheck --> FreshBinding["新项目会话绑定"]
  FreshBinding --> Session
  Config --> Resolver
  Evidence[当前消息与结构化路径证据] --> Resolver[TurnWorkspacePlan Resolver]
  Session[会话绑定或默认工作区] --> Resolver
  Denied["自动禁止根 + CTI_PROJECT_DENIED_ROOTS"] --> Resolver
  Resolver --> Primary[唯一主工作区]
  Resolver --> Temporary[本轮临时挂载]
  Resolver --> Prompt[workspace.plan Prompt section]
  Primary --> Providers[Codex、CLI、本地 Agent、Mavis]
  Temporary --> Providers
  Prompt --> Snapshot[Prompt Snapshot 可观察证据]
```

- 结构化项目记录包含稳定 `id`、显示名、类型、`workspaceRoot`、`accessMode`、可选 `unityProjectRoot / mcpProfileIds` 和启用状态；无效 JSON、重复 ID/根、越界 Unity 根或命中禁止根时启动失败关闭。
- `CTI_ALLOWED_WORKSPACE_ROOTS` 只兼容导入为 `generic` 项目；与结构化项目重叠时结构化记录优先，宽泛 legacy 父目录不能重新取得挂载资格。注册项目和 legacy 允许根都不能自动进入 Prompt、`additionalDirectories` 或普通文件工具根。
- Unity 项目命中 `unityProjectRoot` 或其内部路径时，挂载目标仍是 `workspaceRoot`。读取回合一律生成 `read_only` mount；写入回合只有项目 `accessMode=read_write` 才能继续，显式写只读项目返回 `project_read_only`。
- 当前会话工作区始终优先作为唯一主工作区；本轮明确引用的其他已注册项目只成为临时挂载，不得抢占或替换当前工作区。当前绑定目录若命中禁止根或超出项目注册上界，会跳过并选择安全默认根；所有候选都不安全时失败关闭。
- 聊天中的持久工作区管理是独立确定性入口：只有真实 Owner 可查看启用注册项目或按按钮、编号、稳定项目 ID、完整名称、唯一名称片段切换。飞书管理意图优先返回 Card 2.0 按钮卡片，当前项目与读写模式在卡片中可观察；回调不信任旧卡片上下文，必须用本轮真实点击者身份和当前 Registry 重新解析。模型输出路径、伪造回调、未注册绝对路径、禁用项目和不可访问目录都不能改变绑定。切换前中断旧会话仍在执行的任务，并创建新的 CodePilot/SDK 会话，避免跨项目历史和工具状态污染。现有 `/projects` 继续兼容 Operator 查询，但自然语言和卡片持久切换保持 Owner 门禁。
- `temporaryMounts` 带访问模式、证据 ID、理由和 `expiresAfterTurn=true`；回合结束后不形成长期挂载。
- 记忆仓库、`CTI_HOME` 运行态、上传缓存、日志和 `release/*` 按各自受控能力访问，不能提升为普通项目工作区。
- classifier 继续无工作目录、无 MCP、无附加根，避免条件解析 Agent 扩权。
- `packages/bridge-runtime/src/turn-storage.ts` 是临时输入、回合产物目录和会话 Scratch 的 runtime 所有者。Conversation Engine 每轮生成稳定 `turnId`，先通过 `TurnStorageHost.stageInputFiles()` 把非耐久附件归一化到 session/turn 目录，再把相同 `filePath`、`artifactDirectory` 和 `scratchDirectory` 传给 Codex、Mavis、Ignis 等 Provider；记忆仓库中的耐久媒体只读复用原路径。
- `packages/bridge-runtime/src/artifact-encoding-inspector.ts` 实现 `ArtifactEncodingInspectorHost`，在附件最终交付前只读检查白名单文本和 ZIP 内文本条目。它使用严格 UTF-8 解码，拦截 `U+FFFD`、连续三个以上 ASCII 问号、ZIP 路径穿越、条目数、单文本和总解压大小超限；ZIP 使用 lazy entry 流式读取，不落盘解压，二进制条目不按文本误判。
- `packages/contracts/src/artifact.ts` 定义稳定产物记录和提升请求；`packages/bridge-runtime/src/artifacts/artifact-store.ts` 负责复制外部生成物、计算 SHA-256、生成稳定 `artifactId`、维护清单和提升审计。工具结果登记成功后，Conversation Engine 把受信 `managedArtifacts` 放在工具历史前部，并覆盖模型伪造的同名字段，便于后续回合使用真实 ID。
- Mavis 的回合 Prompt 显式携带 `artifactDirectory`，要求普通生成物默认写入 Artifact Store；只有当前请求明确要求修改项目源码/资产时才写项目。Ignis 下载、结果重发和 GLB 后处理均使用当前回合 Artifact 目录，不再写平铺 `runtime/ignis-assets` 或 `runtime/asset-pipeline`，并把真实输出登记为 Provider 产物。
- `cti-artifact-promote` 是 Artifact Store 写入项目的唯一 Bridge 动作。它只接受 `artifactId / targetProjectId / targetRelativePath / expectedSha256`，Bridge 重新核对当前消息的明确写入意图与 Owner 身份，Runtime 再核对 Registry、`read_write`、禁止根、相对路径、符号链接、目标不存在和 Hash。动作成功后才增加真实 bridge action evidence。
- 尚未接入 Host 的旧宿主只允许使用 core 内的兼容回退，且同样必须按 session/turn 分层；正式 daemon 不走该回退。旧工作区 `.codepilot-uploads` 或任意外部可读文件只能被复制进受控上传目录，不能继续作为 Provider 的默认输入缓存。
- `packages/bridge-runtime/src/cleanup-plan.ts` 与 `cleanup-cli.ts` 提供工作区污染治理：默认 dry-run，逐文件记录绝对/相对路径、大小、修改时间、SHA-256、Git 状态和分类，并生成 UTF-8 中文 JSON/Markdown 清单。Apply 前通过无 CLI 自启动副作用的 `process-stop-guard.ts` 检查 Bridge 与记忆 watcher，且只允许 `legacy_upload_cache / runtime_upload_cache / test_fixture`；执行时把完整目录移动到 `CTI_HOME\backups\workspace-cleanup\<timestamp>\payload`，不做永久删除。Restore 必须读取同一 manifest、确认原路径不存在并重新校验 Hash；Unity `Assets`、源码、显式产物和未知目录失败关闭。迁移类 CLI 复用同一门禁模块，禁止互相导入可执行 CLI 入口，避免单文件 bundle 同时启动多个命令。

```mermaid
flowchart LR
  Input[入站附件] --> Upload[Turn Upload<br/>输入附件清单 JSON + Markdown]
  Provider[工具 / Mavis / Ignis] --> Store[Artifact Store]
  Store --> Manifest[稳定 artifactId + SHA-256<br/>产物清单 JSON + Markdown]
  Manifest --> Delivery[cti-final 附件交付]
  Manifest --> Promote{cti-artifact-promote}
  Registry[结构化项目 Registry] --> Promote
  Owner[明确请求 + Owner] --> Promote
  Promote -->|边界与 Hash 通过| Project[注册可写项目]
  Promote --> Ledger[提升记录 JSONL + Markdown]
  Promote -->|任一步失败| Rollback[回滚项目复制和全部投影]
```

记忆根目录采用 Agent Home + 分区事实源：

```text
<memory-root>/
├─ 机器人身份.md
├─ 行为与安全规则.md
├─ 工具与环境.md
├─ 记忆总索引.md
├─ 记忆库说明.md
├─ daily-reflection/每日反思-YYYY-MM-DD.md
├─ work/<workspaceId>/工作档案.md
├─ corrections/纠错记录-YYYY-MM-DD.md
├─ memory/
│  ├─ users/<channel>/<userId>/用户印象.md
│  ├─ groups/<channel>/<chatId>/群聊记忆.md
│  └─ long-term/公共长期记忆.md
├─ archive/memory-items/
│  ├─ <scope>/<archiveId>.json
│  └─ 记忆归档索引.md
├─ backups/memory-candidate-migration/<timestamp>/
├─ .cti-memory-items/
│  ├─ migrations/<planHash>.json
│  └─ write.lock
├─ .cti-self-history/
│  ├─ versions/<timestamp>/*.md
│  ├─ transactions/<transactionId>/manifest.json
│  ├─ transactions/<transactionId>/before/*
│  ├─ rules/<target>/<key>.json
│  ├─ metrics.json
│  ├─ write.lock
│  ├─ 自维护审计.jsonl
│  └─ status.json
├─ archive/self-maintenance/
│  ├─ versions/
│  ├─ audit/
│  ├─ daily-reflection/
│  └─ corrections/
└─ .cti-index/
   ├─ knowledge.json
   ├─ memory-graph.json
   └─ status.json
```

记忆生命周期以 hidden managed state 为唯一事实源，人类 Markdown 和知识索引都是确定性投影：

```mermaid
flowchart LR
  Intent[受控记忆分类与显式写入] --> Managed[managed memory v2 state]
  Managed --> Confirmed[confirmed]
  Managed --> Candidate[candidate]
  Confirmed --> Index[knowledge.json 与默认检索]
  Candidate -.不进入索引与 Prompt.-> Inbox[候选收件箱]
  Managed --> Projection[源 Markdown、总索引、说明受控区块]
  Lifecycle[确认 / 归档 / 还原 / 永久删除] --> Managed
  Lifecycle --> Archive[archive/memory-items 与 tombstone]
  Archive --> ArchiveProjection[记忆归档索引.md]
  Cli[memory-item-cli.mjs] --> Lifecycle
  Panel[MemoryItemGateway + 三层 Memory UI] --> Cli
```

- `codex-im-suite/memory/v3` 是新写入 schema；同一用户的已确认事实和稳定印象合并在单个 `用户印象.md`，不同用户和群聊保持目录与元数据双重隔离。
- managed document 的 hidden state 区分 `confirmed` 与 `candidate`。普通 conversation profile 只属于当前 session 运行态；命令、问题、链接、mention、工具文本和历史重扫不能自动提升为长期候选。候选只在受控 classifier 授权并通过失败关闭预筛后写入，主知识索引、关系图和默认 Prompt 只消费 confirmed/兼容 legacy。
- `human-readable-projections.ts` 从同一 managed state 生成源 Markdown、`记忆总索引.md`、`记忆库说明.md` 受控区块和 `archive/memory-items/记忆归档索引.md`。`human-readable-markdown.ts` 提供共享的稳定区块合并原语，记忆生命周期、表情包语义和 Agent Home 自维护只替换各自区块；旧版整篇生成的总索引会迁移为 `cti-memory-index` 区块，并保留其他机器区块和用户内容。生命周期 mutation 会先保存 before-image；任一人类文档写入失败时回滚机器 state、归档记录、索引和全部 Markdown，避免人类文档滞后或形成第二事实源。
- `human-document-governance.ts` 每轮从真实 Agent Home 扫描五个固定入口、根目录额外 Markdown、`docs/**/*.md` 和 `archive/human-documents/**/*.md`，并确定性刷新 `记忆库说明.md` 的文档治理区块；内容未变化时不重写文件。未归类文档只展示真实相对路径，不读取正文进入 Prompt 或索引。归档使用通用相对路径、SHA-256 清单和事务回滚，固定五入口禁止归档，还原时校验 Hash 与目标冲突。
- `memory-item-cli.mjs` 是生命周期和旧 tentative 迁移的正式命令边界；控制面板 `MemoryItemGateway` 只传 opaque `itemId/archiveId`、`expectedBaseHash` 与审核后的候选 ID 数组，不接受源路径或归档路径。Memory 页直接展示“已确认 / 候选收件箱 / 已归档”，永久删除仅对已归档项开放并写 tombstone。
- tentative 迁移默认 preview，manifest 固定 source hash；Apply 复用 Bridge/watcher 停止门禁、逐源备份、成功 ledger 和 source hash 冲突保护。Apply 后 Bridge 必须保持停止，先同步支持 managed memory v2 的 live runtime，再允许启动，避免旧 v1 writer 把 `candidates` 当成空 `tentative` 覆盖。只有同一 plan hash 的有效 ledger 才可视为幂等重复执行，任意未审核的 v2 改写仍拒绝；事故恢复只能按 ledger 备份与当前 baseHash 合并缺失项，不能整文件覆盖。
- 每个可处理纯文本回合先经过独立记忆意图 classifier。`application/memory-intent-routing-policy.ts` 对返回值再次裁决：`temporary + clarify`、没有明确记忆意图且没有候选事实的判断不能接管主任务；普通任务缺少对象时交回 Context Broker 和主 Agent。仅纯记忆回合的成功写入、临时保留、范围澄清或分类阻塞形成 `memoryIntentHandled / response_only`，避免正文中的场景名、路径和 Prefab 触发工具。含独立查验或执行子句的复合请求保留原请求、工作区和工具，记忆结果只作 evidence，写入失败仍确定性标记未保存。旧 `CTI_MEMORY_INTENT_TIMEOUT_MS=4000` 提升到 30000ms 下限；分类器使用 `low` 推理档位。记忆候选 schema 明确声明 `key/value/text/confidence`、全字段 required 和 `additionalProperties:false`。纯记忆请求超时仍进入无工具、只读、无工作区的 `response_only` 并收口未保存，不允许回退旧目录。bridge Codex Home 默认保留健康的 `state_*.sqlite`；仅诊断确认不兼容时才使用 `CTI_CODEX_RESET_STATE=true`。

  分叉 live 的该门禁修复使用 `scripts/sync-live-skill.ps1 -MemoryIntentRoutingOnly` 准备固定五文件 plan，再以 `-PreparedMemoryIntentRouting <plan.json>` 停机应用。只增加纯策略模块并调整现有 Manager 的记忆裁决、请求保留和禁工具接线，不替换其他业务模块；校验前像、候选、开发源码 Hash 与反向字节证明，失败回滚，独立回执为 `memory-intent-routing-deployment-receipt.json`，不修改全量发布指纹。
- bridge 专用 Codex Home 对个人 skill 使用生成态过滤目录：默认排除 `github-memory-protocol`，保留其他正常 skill，额外禁用项由 `CTI_CODEX_BLOCKED_SKILLS` 配置；全局 `C:\Users\admin\.codex\skills` 不被修改。这样 IM 记忆只能由 runtime 的受控 memory v3 host 写入，旧 `.codex\memory` 不再成为可触发入口。
- `机器人身份.md`、`行为与安全规则.md`、`工具与环境.md` 由 runtime 的 `AgentHomeHost` 每轮重新读取，分别进入 identity、policy、skills Prompt section；自维护 mutation 和核心版本回滚同时生成 `cti-agent-home-index`、`cti-agent-home-status` 人类投影，并与事实写入、版本备份和审计共用 before-image 事务，投影失败即回滚。当前稳定 workspaceId 对应的 `work/<workspaceId>/工作档案.md` 以独立、限长、不可执行的只读事实 memory section 回读，超预算时保留头部与最新尾部，其他项目档案、每日反思和纠错日志不进入 Prompt。Git 项目优先用规范化 origin remote 形成稳定 ID，项目移动、改名、从子目录进入或同 remote 副本共用档案；旧路径 ID 目录只提升到稳定 ID，不复制第二事实源。Prompt Snapshot 可观察实际注入、真实来源与截断。
- `SelfMaintenanceHost` 是独立 classifier + 存储边界：纠错阶段先经过候选门禁，普通继续、确认和感谢不调用 classifier；候选纠错在主 Agent 前裁决，使通过门禁的修改可在同一回合后续 Prompt 生效。结果阶段在真实回复交付后依据 runtime evidence 更新工作档案、反思和已有规则效果。classifier 无工具、无工作目录，只输出 JSON。
- 核心文档修改必须确认是 Agent 自身错误，并提供 `correction` 双片段证据：错误片段逐字存在于真实 `assistant_output`，纠正片段逐字存在于当前 `human_message` 或 `success=false` 的 `runtime_result`；两个 ID 必须同时列入本轮 evidenceIds。引用文本、历史内容、普通自改命令、低置信结果和含密钥内容均拒绝。Owner/Operator、密钥、平台权限、工具证据和高危动作门禁仍由代码强制，Markdown 不可取消。
- 自维护和引用解析使用 SDK 严格 JSON schema：每层对象都声明全部 `required` 字段，缺少的可选值用 `null`，没有改动或评估时用空数组。协议上的 `null` 不构成实际证据，也不能代替核心改写所需的 `baseHash` 或必需的稳定 key。
- 所有自维护写入由 `.cti-self-history/write.lock` 串行化，锁被占用时失败关闭且不阻塞主回复；超过超时阈值后仍会先检查持锁 PID，存活进程的锁不得删除。核心 mutation 必须携带 classifier 读取时的 `baseHash`，且只允许稳定 key 的受控 patch 更新 `Agent 自维护规则` 块，禁止整篇 replace 用户主体。多文件提交在首次事实源写入前持久化 `cti-self-maintenance-transaction/v1` manifest 和 before-image，后续写失败立即回滚；进程崩溃留下的 `committing` 事务在下次获取锁后恢复。核心改写前保存受控版本，审计只保存纠错类型、evidence ID 与片段哈希；回滚只能从受控 versions 目录恢复，恢复前再保存当前版本。工作档案使用 `cti-work-profile:v2` 与稳定 key upsert 当前有效状态，不把其他项目内容写入当前档案。
- 每条受控核心规则以 `target/key` 保存 `cti-self-maintenance-rule-state/v1`：首次真实纠错为 `trial`，同内容获得不同 session 的再次支持后为 `confirmed`，真实失败 runtime evidence 可标记 `regressed`；同一 evidence 和同一 session 不重复计数，内容变化会保留旧版本摘要并重新试用。`regressed` 只记录回归状态并保留受控回滚入口，不自动回滚。`.cti-self-history/metrics.json` 聚合 classifier 调用/跳过、结果、耗时和锁/哈希冲突，不保存原始 reason；活跃窗口外的版本、审计、反思和纠错记录移动到 `archive/self-maintenance`，不直接删除用户资料。

```mermaid
flowchart LR
  Turn[结构化回合 evidence] --> Gate[纠错候选门禁]
  Gate -->|普通继续或确认| Metrics[脱敏 metrics]
  Gate -->|候选纠错| Classifier[禁工具 Self-Maintenance classifier]
  Result[真实 runtime result] --> Classifier
  Classifier --> Policy[证据、baseHash、稳定 key 校验]
  Policy --> Tx[持久化事务与 before-image]
  Tx --> Core[核心规则受控 patch]
  Tx --> Profile[工作档案 upsert]
  Core --> Lifecycle[trial / confirmed / regressed]
  Profile --> Index[派生索引重建]
  Lifecycle --> Panel[Memory 治理指标]
  Metrics --> Panel
  Tx --> Archive[版本与档案非破坏归档]
```

- `记忆总索引.md` 只保存真实文件链接、confirmed/candidate/archive/兼容项计数和更新时间，不复制事实，不成为第二事实源。
- `data/memory/v2` 在兼容期只读索引并标记为 legacy。`memory-layout-migration-cli` 默认 dry-run；Apply 会先在暂存根合并和校验，再备份、切换、归档旧 v2 并重建索引，已有不同值只记录冲突、不覆盖。
- 控制面板路径设置分为当前工作区、项目注册根、Agent Home/记忆库和高级诊断；旧 `CTI_CODEX_ADDITIONAL_DIRECTORIES` 只读显示。Memory 页展示五个 Agent Home 入口、v3/v2 来源数、迁移状态、根目录与 `docs/` 树下的未归类 Markdown，以及工作档案/每日反思/纠错档案/可回滚版本计数和最近自维护时间；同时展示自维护 classifier 调用/跳过、平均耗时、规则 `trial/confirmed/regressed` 数量、锁/哈希冲突和三层记忆生命周期。未归类文件只提示并提供打开入口，不自动索引、移动或删除；`archive/human-documents` 不回退为当前说明。Prompt 页将 `workspace.plan` 和 Agent Home sections 显示为本轮实际注入证据。

## 2. 运行链路

### 2.1 Feishu 入站
- 对无附件但明显引用上文媒体的 Feishu 跟进消息，bridge-manager 会从同一 session 的本地消息历史解析 `<!--files:...-->` 附件记录，读取最近可用图片并作为当前 turn 的 provider attachment 注入，同时在 system prompt 标记为 recent conversation media；这属于通用上下文回捞层，不依赖具体题目、群名或固定话术。

Feishu 接收现在是双通道：

- WS 长连是主链路。
- p2p 私聊有历史轮询补捞兜底，避免私聊事件偶发漏掉。
- Feishu 平台接入按三层分工：FeishuAdapter 通过官方 Node SDK / OpenAPI 承担 bot 长连接实时入站、自动回复、卡片、历史 evidence、权限、索引、表情包和 Agent 主链；bridge-runtime 的 OAuth host 跟随飞书官方授权页、PKCE 与 Token 协议，并由自定义治理层维护身份裁决、最小权限、每用户加密隔离、授权卡去重、任务恢复和审计；官方 `lark-cli` 承担配置、身份、doctor/whoami、scope/schema、Agent 的官方飞书 Skill 调用与控制面板发起的人工平台操作。控制面板只负责白名单编排和展示，不维护重复的 OAuth 或 OpenAPI 主链。
- 官方 `lark-cli` 不启动 `event consume`，也不接管 WS、私聊补捞、原生 @ 判断、callback 或自动消息发送，避免与 live Bridge 竞争同一事件。普通消息、原生 @、reply、reaction、sticker 和机器人卡片始终使用 bot 长连接，不触发 user OAuth；P2P 私聊补捞仍由 FeishuAdapter 负责。Agent 通过官方 `lark-*` Skill 读取待办、日历等用户私有资源时，如果真实执行 `lark-cli auth login --scope ... --no-wait --json` 并返回官方 device challenge，Conversation Engine 才生成结构化 `cti-feishu-cli-user-auth/v1` evidence；模型正文、普通 shell JSON、失败结果、非官方 URL 或缺少非阻塞参数都不能触发授权。
- `lark-cli` 用户身份属于本机共享登录态，因此只允许 Feishu Owner 发起授权。bridge-core 会拦截模型的二维码文案和 `cti-final.images`，把原进度卡按红色“未完成”收口，再让 bridge-runtime 发送 Card 2.0 `open_url` 授权卡；同一 Owner 与规范化 scope 只启动一个后台 `--device-code` 登录，重复任务合并，成功后自动逐个恢复原请求。授权卡不需要 `card.action.trigger`，也不要求新增网页应用能力；发送失败时只降级为官方 HTTPS 授权链接，不生成二维码。审计只记录 requestId、裁决和 scope，不保存 device code、授权 URL 或 token。
- Feishu 开放平台权限、事件和回调是外部前置条件，不是 bridge 能自动开通的运行时能力。消息接收依赖已发布生效的 `im.message.receive_v1` 长连接事件；权限按钮、提醒完成按钮和卡片交互依赖已发布生效的 `card.action.trigger` 回调；Markdown/streaming card、消息更新、资源下载、成员/机器人解析和云文档读取分别依赖对应 IM、CardKit、Drive、Docx、Sheets、Base 或成员 API scope。后台新增 scope、事件、回调或机器人能力后，必须创建版本、管理员审核发布，并重启 bridge 读取新配置。
- `bridge-manager` 会在进入执行链前做持久入站去重：同一 channel/chat/messageId 只允许执行一次；带附件的媒体说明文字还会写入短期文本指纹，避免 Feishu p2p 历史补捞把同一张图的 caption 当成另一个 messageId 再跑一轮 Codex。
- 群聊 `require_mention=true` 时，adapter 主入口只接受原生 @ 当前 bot 的事件：先按 `message.mentions` 中的 `open_id/user_id/union_id` 与当前 bot 身份精确匹配；飞书长连缺失 `mentions` 时，仅允许正文内 `<at ...>` / post `tag=at` 所携带的同一身份 ID 作为兼容的原生结构化 @ 证据。纯文本别名、机器人 displayName、`bridge_feishu_bot_name`、`bridge_feishu_app_name`、`bridge_feishu_bot_aliases`、`CTI_FEISHU_BOT_ALIASES`、普通文本回复/引用链及其他 bot/app 的 sender 都不能唤醒。用户在飞书话题或原生回复中只发送原生 @ 当前 bot 时，如果本轮同时带有平台 `parent_id/upper_message_id/root_id`，adapter 会生成受控的隐式处理请求，保留 `feishuReplyTo`，并以 `feishuImplicitReplyMention` 记录 reply/thread evidence，让 Context Broker 把被回复消息或话题根消息作为主要上下文；没有 reply/root 的普通空 @、其他 bot/app 的空 @ 仍保持静默。另一个受控例外是用户用飞书原生 reply/引用当前 bot 已发送消息补发 `sticker` 或 `image`：adapter 必须先通过 `outbound-refs` 证明目标是本地已记录的当前 bot 出站消息；本地无记录时才回查飞书消息，并要求 sender ID 精确命中当前 bot 已知身份或配置的当前 App ID，不能仅凭 `sender_type=app/bot` 放行。验证通过后才把这类媒体消息作为当前回合交互放行，并在 `raw.feishuReplyWake` 记录唤醒证据。原生 @ 仍会继续过滤真正的纠错、转述和“不要回复/先别处理”等无需响应内容，但否定词与回复/处理动作必须位于同一自然语句或 Markdown 规则项，不能跨换行、标题、列表、表格或标点拼接；“当别人回复你时……”中的“别人”也不得被误判成“别回复”。明确要求当前机器人遵守、记录或处理的长规则消息必须进入 Agent。被过滤消息写入统一审计，不触发 LLM。
- adapter 会在 WS 和历史补捞入口统一忽略 `system`、未原生 @ 当前 bot 的 `interactive` 卡片、当前 bot 自己发出的消息、邀请/加群通知等没有明确可处理文本的事件；p2p 历史补捞还会按已解析的 bot 身份 ID 过滤 `sender_type` 缺失但 sender id 属于机器人的消息。这类事件只进入审计或受控历史索引，不触发 LLM，避免机器人自己的卡片更新、出站消息或入群系统事件再次自触发。其他 `sender_type=app/bot` 的实时群消息不再一刀切忽略：只有原生 @ 当前 bot、通过既有 actionable mention 分类，并且没有超过 `bridge_feishu_bot_to_bot_max_turns` / `CTI_FEISHU_BOT_TO_BOT_MAX_TURNS` 连续跳数预算时才会进入队列；默认 5 分钟窗口内最多 2 跳，人类消息会重置预算。来自他方 app/bot 的 `interactive` 卡片会递归提取 CardKit 中 markdown、plain_text、标题、summary 等用户可见字段，并用 `<at id/user_id/open_id/union_id=...>` 或 `tag=at` 结构识别当前 bot；未 @、p2p bot 卡片或当前 bot 自己的卡片仍会被过滤。
- Feishu `interactive` 卡片统一先生成受控卡片 evidence，再进入入站、reply/light context 和历史索引链路。解析器会递归读取普通 JSON、`body.content`、转义 JSON、标题、markdown/plain_text/lark_md、按钮、summary、alt、`image_key/imageKey/img_key/imgKey/file_key/fileKey`、文件名和 `card_id/template_id` 引用，并剔除“请升级至最新版本客户端，以查看内容”这类客户端兼容占位。可取到的图片/文件作为本轮 provider attachment，`raw.feishuInteractiveCard` 记录可见文本、资源引用、raw preview、占位清理、下载数量和 `resourceDownloadFailures`。他方应用/机器人卡片里的预览资源可能被飞书开放平台判定为非当前应用资源或已删除资源，当前应用无法凭 key 强行读取图片；这种情况下错误 code/msg 只保留在审计和 raw evidence，不再作为用户可见快答正文，agent 只基于可见卡片文本、上下文和明确边界整理回复。
- 用户在群聊中明确要求查看、描述、识别或比较成员头像时，FeishuAdapter 会在 `prepareForAgent` 阶段生成受控 `feishuAvatarEvidence`；能力询问、教程/原因问题、明确否定、翻译/改写等元任务，以及“更换机器人头像”“群头像是谁设计的”等非读取意图不会触发全群头像查询。执行意图按子句裁决，子句边界同时识别标点和“只要/然后/而是/并且”等逻辑连接词，并把连接词保留给后续动作：否定识别只接受明确命令语境，不会把“分别描述、个别分析、特别查看”等普通词误判成“别描述/别分析/别查看”；“能不能帮我查看”按礼貌执行请求处理；后续肯定动作必须显式绑定头像对象，只有“不要描述只要展示出来”这类无新对象的窄省略可以继承，不能把“列出成员名字/分析聊天内容”误升成头像读取。链路先用官方群成员接口取得用户 `open_id` 与机器人 `app_id`，用户头像走 Contact v3，当前机器人头像复用 Bot v3 身份缓存，其他机器人头像走 Application v6。头像地址只接受 HTTPS 公网域名，DNS 会拒绝私网、IPv4-mapped 私网和非公网保留地址，并把已校验地址直接绑定到本次 `undici` TLS 连接 lookup，防止校验后由 HTTP 客户端二次解析形成 DNS rebinding；Host 与 SNI 仍保留原官方域名。HTTP 重定向按最多 3 跳手动逐跳校验，整次下载共享 15 秒截止时间，并设置 2 MB 流式读取上限、图片文件头校验、每轮 12 个成员上限和 10 分钟内存缓存；非 2xx、声明大小超限或其他 early rejection 会先取消未消费响应体再关闭 dispatcher，避免优雅关闭等待无限 body。成功图片以“成员类型 + 显示名 + 平台 ID 稳定哈希”命名为唯一 provider attachment，结构化 evidence 保存一一对应关系并进入高优先级 prompt，防止重名成员串位或描述未取得的头像。单个成员的网络、JSON、权限或资源失败只形成该成员 blocker，不会丢弃其他成功图片；全部失败时 Delivery Layer 在答案审查后仍会确定性补上“未完成：”并进入红色卡片，不依赖模型自觉。成员列表需要 `im:chat.members:read`，用户头像需要应用 Contact API/字段只读 scope 和通讯录数据权限范围，其他机器人头像需要 `admin:app.info:readonly`；全部使用 bot 身份，不向普通用户申请 user OAuth，`/feishu` 能力矩阵展示这些 scope 与发布审批前置条件。
- Feishu sticker 入站和历史同步通过 `MemoryArtifactStore` 按 `file_key` 去重写入设置的记忆仓库 `data/im/feishu/stickers/stickers.json`，保留聊天、消息、时间和可信语义等记录。实时收到新 sticker 时，adapter 仅在 `data/im/feishu/stickers/media` 尚无同一 `file_key` 时下载一次真实图片并写入记忆仓库，用于当前视觉识别；重复 key 直接复用，不再复制到会话工作区。历史同步只登记 key，不会批量下载媒体。sticker store 有容量裁剪时按资产价值保留：可信 `vision/manual` 语义、已缓存媒体、用户待核验解释、禁用/归档决策、下载失败状态和非默认别名优先于纯历史 key，避免历史回填把可复用表情包挤出主库。控制面板默认只展示未归档且有图、可信语义、用户解释或禁用处理的可管理资产；纯历史 key、纯媒体下载失败壳和已归档资产分别进入“仅历史 key”“媒体失败”和“已归档”筛选。`disabled` 只表示暂停自动发送，`archived/archivedAt` 表示移出日常资产列表，两者互不覆盖；归档可恢复并保留原禁用状态。全链路禁止扫描、迁入或写入工作区 `.codepilot-uploads`。群聊中的 sticker 通常必须具备原生 @ 当前 bot 的唤醒证据；若用户把 sticker 作为飞书原生 reply 发给当前 bot 的已知出站消息，则按上方媒体 reply 窄例外进入 sticker 链，普通无 @ sticker 或回复他人消息仍被过滤。
- 有真实 media 的入站 sticker 会先随本轮 provider 附件进入视觉语义标注链：主回复应追加隐藏 `cti-sticker-annotation`，由 `bridge-manager` 剥离后交给 adapter 写入 `source=vision` 可信语义。视觉标注只有在本轮存在与目标 `file_key` 精确相同的图片附件时才能持久化；同轮其他表情包候选图片、历史图片或用户文字说明都不能为目标表情包提供视觉依据。如果主回复漏掉隐藏标注，但本轮确实存在同 `file_key` 的图片附件，`bridge-manager` 只允许发起一次隐藏、只读、不进入聊天历史的视觉标注 fallback；该 fallback 只写记忆仓库语义，不改变用户可见回复，不触发表情包发送，不下载历史 key，也不调用 imagegen 或任何生成图路径。入站 sticker 回合的可见回复即使误以 `[表情包]` / `[表情包:file_key]` 开头，也会在出站前剥离动作 hint，避免“收到表情包”上下文被误解成“机器人再发一个表情包”。
- 表情包语义主库已从 adapter/C# 直接写 `stickers.json` 升级为 runtime revision store：`stickers.json` 只保留视觉事实、媒体和兼容字段，`semantic-revisions.json` 保存 `trial / confirmed / regressed / rejected`，`semantic-deliveries.json` 只记录真实平台发送成功的 `messageId + fileKey + revision + contextHash`，`semantic-feedback.jsonl` 保存与 outbound delivery 确定性绑定的 reply/reaction 反馈。所有 mutation 在 `.cti-sticker-semantics/write.lock` 下校验 `baseHash`，同步写版本、机器状态、`表情包语义档案.md`、`记忆总索引.md` 和 `记忆库说明.md` 受控区块；任一人类文档投影失败时全部 before-image 回滚。控制面板只通过 `sticker-semantic-cli.mjs` 与 `StickerSemanticGateway` 读写，`FeishuStickerLibrary` 仅保留只读兼容展示。永久删除只允许已归档资产，并写 `deletedStickers[file_key]` tombstone；`userAnnotation` 和 source-less 旧语义仍只作为 evidence。
- 用户明确要求“发/回/来个表情包”时，adapter 优先复用当前 chat 的可信视觉/人工语义记录；如该可信候选媒体尚未在记忆仓库中，最多补取一个候选并缓存，不会扫描工作区或批量回捞历史。对于“发个/来个/随机一个表情包”这类单个通用请求，可信候选只作为 `preferredFileKey` evidence 注入本轮 provider，不再由 bridge-manager 在 provider 前直接投递；只有 AI/provider 明确输出 `[表情包]` 或精确本轮候选动作后，bridge 才能把该候选补成真实 sticker。具体语义请求仍需匹配候选语义。没有可信候选时进入受控视觉分析，候选证据、禁止 imagegen/技能调用和 `cti-sticker-candidate-analysis` 协议必须排在 provider 会保留的系统提示前缀。bridge 只接受本轮真实附加、带充分置信度和具体画面/情绪/用途的 `fileKey` 发送动作。

表情包语义进化链路：

```mermaid
flowchart LR
  Select["模型选择本轮可信候选"] --> Authorize["Runtime Host 校验 scope 与 avoid rule"]
  Authorize --> Send["Feishu 真实发送"]
  Send -->|"messageId + receipt"| Delivery["Delivery evidence"]
  Reply["原生 reply / reaction"] --> Bind["同 chat outbound 确定性绑定"]
  Delivery --> Bind
  Bind --> Classify["禁工具 JSON classifier 或确定性 reaction"]
  Classify --> Revision["trial / confirmed / regressed / rejected"]
  Revision --> Prompt["独立表达与表情包策略 section"]
  Revision --> Human["表情包语义档案 + 总索引 + 说明"]
  Revision --> Panel["控制面板语义进化与回滚"]
```
- Feishu 短指代追问（例如“这个 / 他这是 / 怎么回事 / 回复一下”）会优先使用原生 `parent_id/root_id/upper_message_id` 拉取被回复消息；原生 reply 元数据缺失时，adapter 会生成受控 light conversation evidence：当前用户短句、当前消息 native mentions、同群近邻消息和 best-effort `[可能关联上文]`。普通上下文仍避免把机器人出站消息当作用户请求；但短指代追问会把 nearby `sender_type=app/bot` 的卡片或机器人消息作为候选证据交给 agent 判断，防止用户追问上一条机器人回复时只看到孤立短句。若飞书云历史只返回本机器人 card/image 的资源壳，adapter 会按同一 channel/chat/messageId 从本地 outbound audit 读取已实际发送给用户的摘要，作为“本地已发送内容摘要”补进上下文，避免连续图片标注、命名、总结等任务只看到卡片壳而丢失上轮规则。当前消息带“也 / 继续 / 同样 / 按刚刚”等续作信号时，prompt 会要求 agent 先继承被回复消息、近邻消息和本地 outbound 摘要中的任务规则；类似“这是/这个是…”的短描述默认视为图片/文件元信息，只有用户明确要求写上该文字时才当作待标注文本。若用户明确说“看我上面消息 / 上面那条卡片 / 上文 / 前面消息 / 上一条 / 上几条”并要求查看、分析、回复、总结、对照或纠错，则不再降级为 light context，而是按有界历史范围走飞书消息页同步和历史索引检索。
- `turn-context.ts` 定义 Context Broker 的平台无关证据协议和纯裁决函数，`turn-context-broker.ts` 统一归一化各来源并按需调用解析 host。每轮都会生成 `cti-turn-context/v1` envelope：当前正文、原生 reply、native mention、当前/被回复附件、近邻、推测关联、历史和文档分别记录 `id/kind/relation/source/confidence`；当前消息同时携带平台时间，Feishu light context 与 Broker 都会剔除该时间之后才出现的平台消息，避免异步准备阶段把未来群聊注入当前回合；再由确定性 resolver 生成 `cti-turn-focus/v1`。唯一且正文可读的原生 reply 直接成为 primary evidence，图片/文件/卡片资源壳会标记 `contentRecovered=false` 并降为低置信，只有真实下载的 `reply_attachment` 或耐久出站摘要才能恢复可靠焦点；当前消息自带附件时仍会同时下载并保留被回复附件。近邻、历史、文档和 memory 默认只能作为 supporting evidence；多个强引用、仅有 `[可能关联上文]` 或 reply 正文未可靠恢复时，才通过 runtime host 调用独立解析 Agent。解析 Agent 使用 `interactionMode=classifier`：Hub、manifest、外部 executor 和本地工具路由全部绕过，Codex 使用独立禁用工具配置、只读沙箱、禁网和原生 JSON schema，Claude 使用 `allowedTools=[]`，本地 Codex CLI 使用 ephemeral、忽略用户配置和禁用工具特性；解析 host 接口不接收工作目录，并继承主任务 abort signal，stop 时会取消 provider reader。解析结果只能选择 envelope 中真实存在的 evidence ID，focus 必须与 primary evidence relation 一致，并复用确定性层的 reply 可读性函数，禁止重新提升不可恢复资源壳。解析 Agent 失败或返回无效结果后，纯函数回退只处理无副作用的短接话：唯一可靠近邻可成为 `continuation`；多条近邻时，仅当最后一条可读文本后紧跟不可读资源卡片，才把该文本作为卡片会话语义锚点，原生 reply 壳继续保留为 conflicting evidence，Prompt 明确不得声称引用正文已恢复。其他多候选、资源壳和执行类请求仍保持 `ambiguous`。native mention 和当前/回复附件进入 envelope 后即计为平台 evidence，不再额外注入重复的旧自由文本上下文。最终 Prompt 顺序固定为普通历史、结构化焦点、当前请求；焦点和主证据先于辅助证据进入独立字符预算，避免长历史截断后重新退化为自由文本猜测。
- `input-evidence.ts` 定义独立于工具调用的 `cti-input-evidence/v1`。当当前请求只需分析、识别或总结真实图片附件时，`ExecutionRequirement` 生成 `input_evidence_required`，记录必需附件 ID 和媒体类型；Codex SDK 在 `thread.started`、Claude SDK 在 `system/init`、本地 Codex CLI 在 `thread.started` 后由运行时发出 receipt。所有必需 ID 与类型均被接收才算证据满足，不要求视觉输入产生 `tool_use/tool_result`，也不允许模型正文、文件名、历史文本、未支持 MIME 或虚假产物声明绕过。Claude receipt 与实际 prompt 共用 PNG/JPEG/GIF/WebP 过滤结果。图片正文里仅出现 Unity/Blender/MCP/Game View/Scene View 名称，例如“查看这张 Unity 截图里的报错”，仍属于只读输入证据；只有副作用动作、明确指向 MCP/Game View/Scene View/当前场景或场景对象等实时外部状态，或显式使用“用/通过/调用 Unity、Blender、MCP”的只读动作，才升级为外部工具任务。状态目标可以位于读取动词前后；“修一下/改一下/调整/处理”等常见副作用表达同样升级。动作极性按片段和动作顺序裁决：否定只约束本片段动作，标点、转折、并列和顺序转向后可恢复肯定动作；“不得不/不能不”按肯定处理；“不需要的对象/未使用的模型”等目标属性不会否定后置删除、修改或列出动作；“不用 Unity，只分析截图”等真实否定调用仍保持输入证据任务。生成、编辑、标注、裁剪、保存、截图、导出等动作仍走 `artifact_required`；复合请求采用最强外部状态/副作用优先级，“先分析截图，再用 Unity/Blender/MCP 检查、修复或重建”继续要求对应工具证据。缺 receipt 会带原附件重试，最终仍缺失时返回明确阻塞。协议结构预留 `image/audio/video/file`，当前只启用 Provider 已正式承载的图片输入。
- Feishu adapter 对 agent 上下文采用两阶段入站：完成权限、原生 @、消息类型和必要附件解析后，立即把受理消息加入 bridge 队列；群名解析、增量历史索引、light conversation、显式历史请求和 sticker library evidence 通过通用 `InboundMessage.prepareForAgent` 继续准备。`bridge-manager` 在等待该准备钩子前先预备 turn feedback，因此平台网络读取仍会在 provider 启动前提供完整证据，但不会继续挡住用户可见状态卡。群名与历史准备 Promise 在 adapter 入队时已经启动，快速系统入口无需等待也不会重复发起同一轮平台读取。
- Feishu @ 投递、事件订阅、回调、入站、通知送达等诊断文本，以及引用他人消息、一般玩法规则或未来流程说明里的 `@名字`，只作为受控 evidence prompt 交给 agent。当前回合明确要求执行 @ 时，`application/mentions.ts` 提取具体显示名；“让多方现在开始互动、明确指定首位、并以每轮或强制语气要求原生 mention 交接”也只把首位视为本轮当前动作，不把后续泛称提升成目标。bridge-manager 随后调用 Feishu inspector 从当前群官方成员/机器人、本轮原生 mention、当前 sender 和受控历史 `<at>` 候选中做只读预检；Provider 只看到“唯一 / 歧义 / 未找到 / 查询失败”及显示名，不接收平台 ID。最终 Delivery 再调用 resolver 重新核验同一明确目标并生成结构化 mention；即使 Agent 漏写裸 `@`，也只会为用户本轮明确目标补 resolver 输入。`cti-final.mentions` 的字符串或 name-only 对象会保留为不可信选择提示，bot-to-bot 回合可据此补齐 resolver 文本，但最终只能回艾特由事件真实 sender app/open/user/union ID 与当前群官方候选唯一求交得到的本轮原生唤醒方。模型单方面其他名字、历史单独出现的名字、广播和关系称呼仍不能触发通知。出站结构化 mention 兼容 `userId/user_id/openId/open_id/id`（以及既有 `unionId/union_id`）；通用 `id` 与其他模型 ID 一样必须与本轮真实 evidence 精确求交集，不能直接成为平台身份。明确艾特请求缺少可信目标时，交付层只撤销原生 mention 动作并追加未投递说明，不覆盖正常答案和附件。`atAll/at_all` 属于广播动作；在建立独立 Owner 确认协议前默认拒绝。
- Feishu 显示名解析按证据来源分层：本轮原生 mention 最高，其次是当前群成员/群机器人列表、当前发送者，历史 `<at>` 映射仅作回退。同一最高层出现多个不同可原生 @ ID 才拒绝为歧义；历史中的旧同名 ID 不会覆盖当前群唯一候选。该排序是平台证据通用规则，不依赖固定机器人名。
- Feishu 出站 mention 只接受明确显示名、原生 mention evidence 或结构化 mention。类似“你自己的主人 / 开发者 / 维护者 / 某个成员 / 相关机器人”的关系描述或泛称不再被当成飞书显示名，不会补 `@目标`、不会触发 resolver/inspector 机械 blocker；模型若生成 `@关系描述`，bridge-core 会在发送前移除裸 `@`，保留自然语言语义。
- Feishu 身份/关系问题会额外注入 assistant maintainer evidence：adapter 已知的 bot/app 身份、当前发送者 bridge role、权限库和 `CTI_*_OWNER_USERS` 合并出的 owner/maintainer 线索。权限 JSON 同时兼容控制面板写出的 PascalCase 字段和 bridge 旧 camelCase 字段，并按最高角色合并，避免旧 viewer 记录覆盖 env/store owner。agent 可以据此回答“当前可确认的 bridge 维护者/Owner”，但不得把它伪称为飞书开放平台开发者/管理员；只有 admin API 明确返回的平台证据才能这么说。

- 「测试一下，你艾特我」等明确的单人自指请求，由意图层识别，`contextual-mention-resolution.ts` 只从当前飞书消息取真人发送者 ID。Delivery 复用当前会话成员核验；通过后即使模型只回复普通文字，最终卡片也会渲染发送者的原生 @。身份不满足发送门禁时明确提示未投递。

- 飞书入站策略在 Provider 和工具之前拒绝明确的宿主网络地址查询；「内网／公网」这种无对象答复只提示补充项目或服务。Feishu adapter 在进度文字、卡片及普通文本出站前屏蔽当前主机非回环网卡地址；不同的项目示例 IP 可照常显示。该策略不扫描文件或媒体，也不是通用宿主隔离。

- 「是不是没开 Unity」这类单独的进程状态问题由执行需求分类走授权的本机只读检查；需要核对绑定项目，不能由任意 Unity 进程推断。成功的进程检查不能作为 Unity MCP 连通、场景操作或截图证据。

收到消息后进入 `bridge-core` 的消息处理主线：

1. 记录运行审计。
2. 去重。
3. 先在 `bridge-manager` 处理无需模型自由发挥的受控系统入口，例如权限数字快捷回复、slash 命令、`/feishu` 开放平台能力诊断、扩展安装/移除确认卡、owner 二次确认、即时关机确认、平台 callback 和 `/remind` 固定格式等真实系统动作；slash 命令会先按命令影响范围做最低角色门禁：普通聊天、`/whoami` 和低风险 `/remind` 不提升门槛，会话/工作目录/模式/状态/文档/历史/停止会话等运行态管理入口至少需要 Operator，平台权限诊断和高危动作需要 Owner。权限卡片按钮、数字快捷回复和 `/perm` 文本命令都会先读取 pending permission link 里的工具名和输入 evidence，按风险决定只需 Operator 还是必须 Owner。普通自然语言内容不作为 provider 前快捷出口：自然语言扩展/模型/skill 搜索、通用表情包请求、自然语言提醒、`git status`/`git pull` 这类命令式文本都必须先进入 agent/provider 判断；提醒只有在 AI 输出 `cti-reminder` 或用户使用 `/remind` 后，bridge 才执行结构化 action 并返回可读执行摘要。“新建任务 / 创建待办 / 设置提醒 + 时间 + 叫/喊/通知某人做事”属于任务提醒语境，交给 agent 判断一次性/周期能力边界，不会被 Feishu 原生 mention 解析截走；包含未来时间的关机、关闭屏幕、运行命令、发送文件等执行型定时请求不进入低风险提醒入口，`cti-reminder` 和 `/remind` 也不能把这类副作用伪装成普通 reminder，必须继续走 owner 权限和 agent/action 链。纯问候、感谢、确认、短接话、飞书文档列表和记忆命中不作为内容快答出口。
4. 绑定 chat/session。
   - 绑定后会立即预备统一的 turn feedback，默认等待 250ms；随后才等待 adapter 的 `prepareForAgent` 证据准备。如果群名/历史/短上下文读取、记忆意图分类、飞书云文档解析、provider 冷启动或首个 SSE 仍未完成，就先启动同一张轻量状态卡并记录 `feedback_started`。后续真实 progress/tool 事件只升级这张卡，记忆写入确认也复用同一卡片生命周期，避免任何模型或平台前置 await 让用户空等或重复建卡。原生 sticker 的 adapter 生成语义属于平台 evidence，不进入用户记忆写入意图分类。
5. Feishu 入站会把 sender display name、open_id/user_id/union_id、chat type、sender bridge role、wake alias、原生 mention/reply 与第三人称/引用语义整理成 actor context 注入 agent system prompt；同时注入 assistant maintainer evidence，用于回答“谁配置/维护/拥有这个机器人”这类身份问题。这些只作为防误触和身份判断证据，不直接生成回复，避免群聊里别人讨论机器人、模仿机器人、转述指令或使用关系词时被误当成当前用户命令。
6. 记录轻量记忆事件，按 user/chat/global profile 滚动汇总事实、偏好、主题和待跟进项。
7. 如果消息里包含飞书 Docx、Sheets 或 Base 链接，bridge-core 调用 bridge-runtime 的云文档 host；runtime 先用应用 `tenant_access_token` 读取，只有应用无权时才按发起人 OAuth 用户 token 读取，并把真实内容作为本轮 system context 注入。OAuth 使用官方 `accounts.feishu.cn/open-apis/authen/v1/authorize`、PKCE 与 `accounts.feishu.cn/oauth/v3/token`，授权、换取和刷新 Token 都传入当前任务的最小规范化 scope；基础 scope 只保留刷新所需的 `offline_access`，官方 `user_info` 不需要的 `auth:user.id:read` 不再强制。Token 换取后必须用新 access token 调 `GET /open-apis/authen/v1/user_info`，返回 `open_id` 与 state 发起人完全一致才允许按用户隔离保存。自定义治理层以 `sender userId + scopes` 作为授权请求键：同一用户和 scope 只发送一张卡，后续任务合并到同一持久 state；Token、state 和等待任务按用户隔离，授权完成后逐个恢复原消息并写审计。callback/manual 两条恢复链都携带结构化 `authorizationResume`，恢复后仍缺资源分享或已发布 scope 时返回权限阻塞，不重复创建授权卡。`CTI_FEISHU_OAUTH_MODE=manual` 时不需要公网回调，用户把飞书授权后的 `code/state` 回调 URL 复制回飞书完成绑定。应用管理员权限只用于管理员身份诊断，不能替代云文档 scope 或文档本身授权。
8. Feishu Owner 可用 `/feishu` 查看开放平台能力诊断：本地配置、应用 token 直读能力、OAuth fallback 请求 scope、`CTI_FEISHU_GRANTED_SCOPES` 声明的已开通权限，以及各能力缺口。这个清单只记录后台已开通并发布的预期权限，不会自动向飞书申请或生效权限；发现缺口时按“权限开通 -> 发布审批 -> 事件/回调配置 -> 重启 bridge -> 再诊断”的顺序处理。
9. 构造上下文，只按检索命中的片段注入记忆和 Feishu 历史，不全量塞历史。普通“看一下今天群聊天记录在说什么 / 在聊什么 / 说什么”，以及“看我上面消息 / 上面那条卡片 / 上文 / 前面消息 / 上一条 / 上几条”这类明确回看上方消息的说法，会先命中 Feishu 历史意图，bridge-core 只使用 adapter/store 的历史索引和 `retrieveRelevantFeishuHistory()` 生成受控历史 evidence，由 agent 总结或回答；不把 `feishu-history/*.json` 路径交给 Codex 自行用 Bash 或 MCP 读取。当前 sender、角色、chat、原生 mention、reply、附件、近邻、历史和已解析文档会进入 `TurnEvidenceEnvelope`，Context Broker 先生成确定性 focus；只有低置信或证据冲突才调用解析 Agent。Prompt Composer 将普通历史放在结构化焦点之前，并把焦点紧贴当前请求；引用和检索文本始终只作 evidence，不能绕过权限、工具证据或当前用户明确改意图。流式最终卡片不走普通 `delivery` 时，FeishuAdapter 会以实际卡片消息 ID 写入耐久出站引用，保存有界的原始请求、终态和最终结果；用户原生回复该卡片而飞书只提供卡片资源壳时，adapter 优先从此引用精确回填续办上下文。
10. 对带有明确可读对象且具有真实查询意图的请求，`ExecutionRequirement` 会启用低风险主动探查：例如独立的“工作目录”、询问当前路径、列出明确目录、读取文件名、MCP manifest 或 `config/mcp.d` 等对象会进入 `local_read_required`，让 provider 自主调用受控读取、搜索或 shell 工具；普通陈述、报错原文、配置字段讨论即使出现“工作目录/路径”也不触发工具门禁。工作区计划或 system prompt 中已有的路径只属于路由元数据，不算成功工具证据；当前目录问题必须由 Agent 通过真实 current-directory/shell 工具核验，首次漏调时使用新线程携带更明确的证据重试提示，仍不由 Bridge 直接代答。没有明确对象的时效或泛问继续保持普通回答或追问。
11. 调用运行时 provider。Codex provider 把普通 `systemPrompt` 控制在 4000 字符预算内；飞书回合先根据受控 channel 从 architecture 取得规范的最小权限策略并保留预算，再保留同时声明 `protocol` 与 fenced `cti-*` 动作标识的规则行，剩余预算用于身份和普通上下文。普通正文不能签发可信策略，非飞书不追加该策略；`priorityTurnContext` 与 provider 自带的 `cti-final` 回复契约继续使用各自独立入口。classifier 使用独立 Codex client，固定低推理、禁工具/网络/项目文档加载，仅提交 classifier instructions 与受控输入，不携带普通 Bridge reply contract、会话历史或项目工作区。目标解析、Owner 门禁与真实发送仍由 bridge-core / FeishuAdapter 负责，提示可见性不替代执行门禁。
12. Conversation Engine 会把 `tool_use_id -> tool input` 与对应 `tool_result` 配对；只有真实、成功且符合官方 URL 白名单的 `lark-cli auth login --scope ... --no-wait --json` 才生成飞书 CLI 用户授权 challenge。bridge-manager 在任何结果块或附件发送前优先接管该 challenge：非 Owner 返回红色阻塞；Owner 调用 runtime broker，禁止继续发送模型声明的二维码、本地 QR 图片或“回复好了”文案。runtime 只在内存中保留当前有效期内的 device challenge，以 `Owner userId + normalized scopes` 合并等待任务，后台执行官方 `lark-cli auth login --device-code ...`，成功后自动重新入队原请求，失败或过期则发送不含秘密的红色未完成卡。
13. 对带图片附件的 Feishu 表情包结果，先解析并剥离 `cti-sticker-annotation` 语义标注块，交由 FeishuAdapter 持久化；如果本轮真实 sticker 图片已附加但主回复漏掉标注块，bridge-manager 会用同一附件发起一次隐藏视觉标注 fallback，仅补写 `source=vision` 语义，不进入聊天历史、不改变可见回复、不触发 sticker 出站动作。非表情包回复不经过该协议，避免影响 `cti-final` 等通用结果块。
14. 解析最终结果块、`cti-reminder` 和 `cti-direct-message` 动作块。
15. 如果 Codex 明确请求创建提醒，bridge-core 只把低风险结构化动作交给 bridge-runtime 的 reminder host 执行，并把这次 bridge-owned action 的成功结果计入本轮执行证据，避免后置假完成防线误拦真实 host 摘要。用户看到的是面向人的执行摘要，包括提醒内容、时间、目标会话和到点通知对象；`reminderId`、`chatId`、状态文件路径和内部协议字段只保留在运行态状态或审计里，不外发。`cti-reminder` 的标题、sourcePrompt 或用户原文一旦呈现系统控制、文件发送、命令执行、安装发布等副作用，就不会写入 reminder host：普通用户返回 Owner 门禁，Owner 也会收到“需走受控工具/命令链和真实工具证据”的阻塞。模型只口头声称“已创建/已设置提醒”但没有动作块时一律拦截为未完成，不再从原文反向解析并补建提醒。
16. 如果 Codex 明确请求向某个 Feishu 成员、当前发送者或另一个群/会话发送消息，bridge-core 只接受 `cti-direct-message` 结构化动作，并要求用户原文存在与动作目标一致的明确私发/私信/“给某人发送表情包、图片、文件、消息”等授权；FeishuAdapter 会复用入站 mention、历史 `<at>` 映射、群成员列表、sender 上下文和本地 channel binding 解析目标。动作解析兼容字符串 `target`，也兼容官方模型可能输出的对象型 `target={display_name, open_id}`：对象同时含显示名和用户 ID 时只提取显示名，仍走本轮原生 mention / 成员 evidence 的唯一解析，不直接信任模型生成的 ID。普通一对一私发只有唯一命中真实用户 ID 时才用 `im.message.create` 的 `open_id/user_id/union_id` 收件人发送；name-only `targetType=user` 只是人员类型提示，不会单独升级跨会话确认。对“给我 / 私发给我 / 发起人 / 发送者”这类目标，群聊中即使成员列表不可用，也可以用本轮 sender open_id/user_id 作为收件人兜底，且不能把群名当成发送者姓名。若动作包含 `targetId/chatId/sessionId` 或 `targetType=chat`，则视为跨会话/id 发送，必须是 owner 发起，adapter 先返回目标名称、类型和平台 ID，bridge-core 在源会话发确认卡，只有同一 owner 在有效期内确认后才用已确认目标发送。私发表情包必须同时携带本轮真实附件和模型精确选择签发的 `VerifiedMediaAction`，FeishuAdapter 才以官方 `msg_type=sticker` 投递；未验证 file_key 不会作为文字或贴纸发送。源群只回确认/成功/失败状态，不复述待发送正文；其他目标不唯一、缺少目标、确认过期或模型只口头声称已发送时都返回阻塞，不用 Bash、临时脚本或手写平台 API 代发。
17. 通过 Feishu 原生 reply/card/image 等方式回复。reply 只表示引用消息，不自动 @ 提问人。出站 mention 有三类可信入口：本轮原生 mention；当前回合明确姓名经当前群官方 resolver 唯一命中；“他/她/对方/刚才那个人”等指代由 `contextual-mention-resolution.ts` 绑定到 `TurnEvidenceEnvelope` 中一个真实人物 evidence 后，优先通过 `verifyOutboundMentionIdentity()` 按相同平台 ID 查询当前群。`CTI_SAFETY_POLICY_PROFILE=balanced` 是默认档位：平台查询临时失败但 evidence 来自本轮可归因平台消息时，同群单人 mention 可带审计降级执行；`strict` 要求在线验证，`fluent` 还允许可靠 evidence 的低风险降级。模型可以选择 evidence，但模型输出的 ID 本身不能直接授权投递；无 evidence 绑定、身份冲突、明确退群/查无目标继续拒绝，多候选改为最小澄清。结构化 ID 统一兼容 camelCase/snake_case 的 user/open ID 字段，验证后的 `preparedReply.mentions` 同时进入普通 delivery 和 streaming card `onStreamEnd`，裁决结果以不含平台 ID 的 `[MENTION_RESOLUTION]` 审计记录 profile、decision、reasonCode、evidence 与 verification。诊断、流程、未来动作、广播受众、格式/规则和无证据的泛关系目标只作为上下文；无效结构化目标会移除裸 `@`，同时保留 Agent 正文、附件和明确未投递状态。Markdown card / post / text 在已有结构化目标时分别渲染飞书原生 at；Feishu streaming card 只展示高层状态，收尾时由最终结果和同一可信 mention 集合替换卡片正文。

```mermaid
sequenceDiagram
  participant User as 飞书用户
  participant Feishu as Feishu WS/History
  participant Core as bridge-core
  participant Context as Context Broker
  participant Runtime as bridge-runtime
  participant Cloud as Feishu 云文档 API/OAuth
  participant OAuth as 飞书官方 OAuth
  participant CLI as 官方 lark-cli
  participant Provider as Codex agent / 模型来源
  participant Mention as 上下文 Mention Resolver
  participant Sender as Feishu 发送器

  User->>Feishu: 发送群聊或私聊消息
  Feishu->>Core: WS 事件或 p2p 轮询补捞
  Core->>Core: 校验后立即入队，并启动 adapter 证据准备
  Core->>Core: 去重、审计、直接命令门禁
  Core->>Core: 预备 250ms turn feedback，再等待 prepareForAgent
  opt adapter 证据准备超过反馈阈值
    Core->>Sender: 创建或复用轻量状态卡
    Sender-->>User: 显示“正在处理…”
  end
  opt 消息包含飞书云文档链接
    Core->>Runtime: 请求解析云文档链接
    Runtime->>Cloud: 先用 tenant_access_token 读取
    alt 应用身份可读取
      Cloud-->>Runtime: 返回云文档内容
    else 需要用户私有资源权限
      Runtime->>Runtime: 按 userId + 最小 scopes 查找或合并授权请求
      Runtime-->>User: 首个任务发送一张授权卡；重复任务仅提示已合并
      User->>OAuth: 官方授权页确认 scope
      OAuth-->>Runtime: OAuth v3 code/state 回调
      Runtime->>Runtime: 校验身份、加密保存 Token、逐个恢复等待任务
      Runtime->>Cloud: 用当前用户 user_access_token 读取
    end
    Cloud-->>Runtime: 返回内容或权限阻塞
    Runtime-->>Core: 注入上下文或登录/权限提示
  end
  Core->>Context: 生成 TurnEvidenceEnvelope
  Context->>Context: 确定性裁决 TurnFocusDecision
  opt 多个强引用、推测上文或 reply 未可靠恢复
    Context->>Runtime: 请求条件解析 Agent
    Runtime->>Provider: 无工具、无历史的严格 JSON 裁决
    Provider-->>Runtime: 返回真实 evidence ID
    Runtime-->>Context: 返回已校验焦点
  end
  Context-->>Core: 结构化焦点与辅助证据
  Core->>Runtime: 按“历史 -> 焦点 -> 当前请求”请求执行
  Runtime->>Provider: 按策略选择执行层并传入真实附件
  opt 只读附件分析要求输入证据
    Provider-->>Runtime: 初始化状态携带 cti-input-evidence/v1 receipt
    Runtime-->>Core: 校验附件 ID、类型和 Provider
  end
  Provider-->>Runtime: 返回 cti-final 或可见结果
  Runtime-->>Core: 返回最终候选回复
  opt 当前请求要求艾特他/她/对方等上下文人物
    Core->>Mention: 提交本轮 Turn Evidence、焦点和模型选择
    Mention-->>Core: 返回唯一 evidence 人物或歧义候选
    alt 唯一 evidence 人物
      Core->>Sender: 按 evidence 平台 ID 查询当前群身份
      Sender-->>Core: 返回最新显示名、查无或查询失败
      Core->>Core: 结合动作风险、evidence 和安全档位裁决
    else 多个候选
      Core->>Core: 保留正文并生成最小澄清
    end
  end
  opt 工具证据包含 lark-cli 用户授权 challenge
    Core->>Core: 校验真实命令、tool_use_id、scope 与官方 verification URL
    alt 发起人不是 Owner
      Core->>Sender: 红色未完成卡，不暴露授权入口
    else Owner 发起共享用户身份授权
      Core->>Runtime: 合并 Owner + scopes 等待任务
      Core->>Sender: 红色未完成进度卡 + 蓝色 open_url 授权卡
      Sender-->>User: 打开飞书官方授权页
      User->>OAuth: 确认最小 scope
      Runtime->>CLI: 后台执行 auth login --device-code
      CLI-->>Runtime: 登录成功、拒绝或过期
      Runtime->>Core: 成功时逐个恢复原始请求
    end
  end
  Core->>Core: 解析结果块、附件声明、cti-reminder 和 cti-direct-message
  opt 命中 cti-reminder
    Core->>Runtime: 创建直接提醒
    Runtime-->>Core: 返回 reminder 执行结果
  end
  opt 命中 cti-direct-message
    Core->>Core: 校验用户明确授权并解析 Feishu 私发/跨会话目标
    alt 目标为跨群/会话 ID
      Core->>User: 展示目标名称和 ID，等待 owner 确认
      User->>Core: card action 确认发送
    end
    Core->>Sender: 用已确认的 open_id/user_id/union_id/chat_id 发送消息
    Sender-->>Core: 返回发送执行结果
  end
  Core->>Sender: 发送 card、reply、图片或文件
  Sender-->>User: 飞书可见回复
```

- `关机 / shutdown` 这类系统级动作不再交给模型自由发挥，而是在 `bridge-manager` 里走固定链路：
  - 仅 `Owner` 角色可发起，适用于所有 IM 渠道。
  - 第一步只记录审计并返回确认提示。
  - 第二步要求用户明确回复 `确认关机`。
  - 确认后桥接先发送执行提示，再直接调用 Windows `shutdown /s /t 0`。
  - 这条链路不经过 Codex、本地模型来源或历史本地执行器。

### 2.2 权限门禁

截至 2026-05-11，Feishu 入站不再使用 `bridge_feishu_allowed_users` 作为会话入口白名单。

- 普通会话不把旧用户白名单当准入依据。群聊还要通过 `group policy`、`require_mention` 和下列功能限制。
- `CTI_FEISHU_ALLOWED_USERS` / `bridge_feishu_allowed_users` 只保留为兼容字段：启动和权限同步时会把其中的用户导入为 `Viewer`。
- 高权限动作统一走 `permissions.json` 的 `Viewer / Operator / Owner` 角色门禁，而不是在 adapter 入站阶段直接拒收消息。
- `CTI_HOME/data/feishu-group-permissions.json` 是独立的群聊限制快照。`permissions.groups.get/save` 经过 `PermissionSnapshotFile.Groups → VersionedJsonFile`，在独占写锁内复核读取版本并原子替换。文件不存在才继承原策略；已有文件损坏、重复键、非法 ID 或路径重定向时拒绝。远程命令要求 Owner，审计不记录请求正文。成员候选仅来自与所选会话匹配的详情或输入的 Open ID；显示名称不参与授权。
- Runtime 的 `createFeishuGroupLimits` 校验 `cti-feishu-group-permissions/v1`，按原群 ID 与原用户 ID 合并两层禁用项。未配置群继承，已配置群无法确认发起人时拒绝全部六项。Core 的 `application/feishu-group-policy.ts` 只收紧普通问答、文档、工具、附件、取消和补交。禁用文档同时停用通用工具；只读协作仍可经固定 Host 用应用身份读文档，不能创建文档。
- 按钮还原后、证据准备后、云读取和 Provider 前后复核准入，初始权限与当前权限取交集。禁用工具的群回合以 `groupTextOnly` 走全新、无挂载的 `response_only`，在写入历史和动作解析前拒绝结构化指令，不生成执行重试输入。投递、重试和已排期的 Agent 操作复核原发起人。`scheduled-task-host.ts` 在内存区分首次发送、同轮传输重试与 `delivery_only` 恢复，不靠尚未落账的投递状态推断是否补发。
- slash 命令入口也走统一角色门禁：`/new`、`/bind`、`/cwd`、`/mode`、`/status`、`/docs`、`/projects`、`/sessions`、`/stop` 至少需要 Operator；`/feishu` 需要 Owner；`/whoami`、普通聊天和低风险提醒保持可用，方便普通用户自查身份和继续对话。
- Owner 高危动作门禁只拦明确要求 bridge 执行的危险动作或命令；危险词出现在飞书卡片资源错误、adapter 诊断边界、日志、历史 evidence、故事/游戏规则或引用文本里时，不得在 `bridge-manager` 早退成权限拒绝，必须继续作为上下文交给 agent 判断。


截至 2026-04-27，桥接权限从 Feishu 单 owner 列表升级为三档角色模型：

- `Viewer`：允许普通聊天入口，对应各渠道 allowed users。
- `Operator`：允许中风险运维，例如批准普通工具权限、重启 bridge、启停 MCP 或本地模型。
- `Owner`：允许高危动作，例如关机、发布、越权路径、权限管理和系统级命令。

权限主数据存储在：

- `C:\Users\admin\.claude-to-im\data\permissions.json`

临时工具授权按钮和数字快捷回复使用独立运行时文件：

- `C:\Users\admin\.claude-to-im\data\permission-links.json`

兼容规则：

- JSON 权限库是主数据。
- `permissions.json` 只保存三档角色权限；`permission-links.json` 只保存待处理授权链接，两个协议不能共用同一文件。
- 启动和面板刷新时会从 `CTI_*_ALLOWED_USERS` 导入 `Viewer`，从 `CTI_*_OWNER_USERS` 导入 `Owner`。
- 保存权限后同步写回兼容 env，避免旧配置和脚本失效。
- 没有权限 JSON 且 Feishu 只有一个 allowed user 时，仍保留旧逻辑临时视为 owner。

```mermaid
flowchart TD
  Message[IM 入站消息] --> Subject[channelType + userId]
  Subject --> JsonPerm[permissions.json]
  Subject --> EnvCompat[CTI allowed/owner env]
  JsonPerm --> Role[Viewer / Operator / Owner]
  EnvCompat --> Role
  Role --> ViewerGate[普通聊天]
  Role --> OperatorGate[工具批准 / slash 运维 / MCP / bridge 运维]
  Role --> OwnerGate[关机 / 发布 / 越权路径 / 权限管理]
```

### 2.3 Provider 选择

截至 2026-04-25，运行时新增第一阶段 workflow / executor 内核。旧 provider 仍负责真实流式执行，但请求进入 provider 前会被标准化为可观察的 workflow run，并通过 executor registry 记录路由选择。当前阶段目标是先打通“入站请求 -> 执行器选择 -> 执行中 -> 成功/失败”的稳定观测闭环，后续再把真实执行实现逐步迁移到 executor adapter。

Workflow 状态：

- `received`
- `authorized`
- `contextualized`
- `routed`
- `executing`
- `finalizing`
- `delivered`
- `failed`

Workflow run 运行状态：

- `running`：当前 runtime 仍在执行。
- `succeeded`：已完成并交付。
- `failed`：执行失败，可能可恢复，也可能不可恢复。
- `retry_pending`：已排队等待自动或手动断点重试。
- `retrying`：后台 retry worker 已领取并正在重跑。

断点续跑第一版：

- 恢复工作区由 `workflow-recovery-workspace.ts` 重新加载当前 Registry，校验当前会话绑定、绝对路径、realpath、禁止根和访问模式；云文档授权等待后再次准入。恢复不续用旧临时挂载或自动批准，新的交互权限失败关闭。retry service 停止会取消准备和执行；损坏的领取记录不能永久占用 single-flight。计划任务与恢复回合共用 `background-agent-response.ts` 的流解析、取消、超时与权限拒绝，绑定的计划任务保留自己的线程策略，恢复回合强制 fresh thread。普通 Workflow 已有安全计划可仅恢复投递，带创建前模板的已确认文档回执可补完计划；通用副作用对账、正文 chunk 回执和跨文件事务仍未完成。

- provider 创建 run 后会向 `workflow-runs.json` 写入最小恢复输入，包括 prompt、工作目录、模型、system prompt、权限模式、channelType、chatId、发起人 userId、显示名和 messageId。
- 当流式执行进入 `status` / `result` 阶段后，runtime 会把模型来源、模型名、provider、codex profile、prompt profile 和 token 用量汇总为 run 顶层的 `execution` / `tokenUsage` 摘要；Codex SDK 回合额外记录 `requestedModel / submittedModel / modelMode`、请求与提交推理强度、受限回合覆盖原因、thread 模式和 `parameterEvidence=sdk_thread_options`。这些字段证明参数已经进入 SDK `ThreadOptions` 并由当前 SDK 转换为 Codex CLI 参数，但 SDK 0.132.0 不回报服务端最终模型，因此面板只能显示“已提交给 Codex”，不能写成“服务端已确认”。bridge-core 同步把兼容摘要作为 `RunSummary` 传给 Feishu streaming final card；旧 run 或旧 provider 没有这些字段时保持缺省。
- 官方 Codex 可能把进度说明和最终结果分别返回为多个 completed `agent_message`；`codex-provider.ts` 在转成 SSE `text` 时为后续消息补一个换行边界，避免 `cti-final` fence 与前一段文字粘连。该分隔只作用于 completed agent message 边界，不改写普通 token、工具事件或单条最终回复。
- 官方与外部 Codex SDK 由 `codex-provider.ts` 持有从初始化到终态的有界回合时限，优先使用正数 `CTI_BRIDGE_PROCESSING_TIMEOUT_MS`，其次使用 `CTI_CODEX_TURN_TIMEOUT_MS`，缺省 300 秒，最长 30 分钟。到期取消 SDK 信号，等待不响应的 SDK 事件时仍能返回失败；父取消、消费者取消、工具禁用裁决与到期分开处理。只有 SDK 的 `turn.completed` 允许发布成功。无完成事件的 EOF、本地截止、输出或工具开始后的中断，由选中候选在进程内报告固定类别；不从错误字符串或 SSE 借用补交权限。已观察的工具证据保留，已校验的 SDK 完成图片事件即时进入受管登记，SDK 日志回捞仍只在正式完成后运行。Core 丢弃半截终答和相应助手历史正文，阻断缺证据重试、模型切换和 Workflow 执行重放；仅允许按 v3 显式补交已登记产物。此路径不提升未登记文件，也不证明外部副作用已经停止。
- Codex 原生出图由 Runtime 的 `codex-native-image-artifacts.ts` 接入：消费原生完成事件；对于尚不转出图片事件的 CLI JSON 流，仅从真实 SDK thread 对应的 rollout 恢复本次执行时间范围内唯一且已完成的 turn。恢复必须核对 session、turn、call ID、线程生成目录、真实文件头和大小，再复制到 Turn Storage 分配的本轮产物目录，发出真实 `ImageGeneration` 工具结果并合并到最终 `cti-final.images`。禁止扫描旧图片目录补图；classifier 和 response-only 不进入恢复链。出图完成和飞书发送完成仍分别以生成事件和平台发送回执证明。
- Codex SDK 的 MCP 产物在 `codex-mcp-image-artifacts.ts` 按已绑定线程、原调用 ID 和成功完成项处理。只在产物回合接受两类结果：有规范 base64、类型与文件头证据的 `image` 内容块，以及 `structured_content` 显式声明且已经存在于本轮受管目录的文件。结构化路径复用 `mcp-artifact-output.ts` 的准入，不从文本、资源链接或项目目录导入文件；硬链接、重定向路径、失败项和重复路径不能形成新回执。两类输出合计每轮最多 12 个、64 MiB，每个不超过 16 MiB。工具结果按原调用 ID 和服务工具名匹配登记；完整终答合并图片和附件，超时可显式补交本轮已登记且再次核验的字节，原执行仍记失败。
- SDK 执行期限在确认收到 `turn.completed` 时停止。之后的原生图片日志补查最多等待 1.8 秒，继续响应父级或消费者取消；补查等待跨过原执行期限不改变已确认的 SDK 终态。
- 开发/live 分叉期间，原生图片补丁通过 `scripts/sync-live-skill.ps1 -NativeImageArtifactsOnly -PreparedNativeImages <plan.json>` 应用审核计划：固定更新 Runtime provider 源码、图片 helper 源码、daemon，以及 Core delivery-preparation 源码和 JS。Apply 前核对计划、候选与前像 hash，确认 Bridge/supervisor 停止，并验证已知图片注入可撤销为原 daemon；未知接线失败关闭。live 保留原 `streamChat` 函数体，通过 `wrapCodexNativeImageStream` 接入收图，仅补 envelope 图片/文件空附件门禁；开发版 classifier/Manager 的额外产物证据判断未随该模式同步。写入失败回滚，独立部署回执不改 `.suite-release.json`，不自动重启、不发送测试消息。rollout 尾部读取上限为 64 MiB，超出可验证窗口的图片拒绝恢复。
- `workflow-runs.json` 使用临时文件和原子替换，Windows `EPERM/EACCES` 仅做有界锁重试；替换失败保留原文件，禁止回退直接截断写入。
- `workflow-runs.json` 的物理路径不再在模块加载时写死；runtime 每次读写都会按当前 `CTI_HOME` 解析目标路径，便于单测切换到临时目录，避免测试 run 污染 live 运行记录。
- bridge-runtime 启动时会检查上一次遗留的 `running/retrying` run；只有执行尚未开始、完整输入满足安全准入且未耗尽预算时才自动排队。执行已开始且未进入交付时，中途的只读或无工具摘要作废，持久记录为执行结果未确认；已知副作用仍保留。用户请求与 worker 领取均拒绝重放，也拒绝未证明派发前中断的旧不可恢复记录。已生成并保存结果的回合仍按独立投递条件恢复。
- provider 执行失败后仅对有完整输入、无缺失附件且可证明无副作用的 run 排队自动重试；自动预算为 0 时禁止排队。执行中遭遇重启或工具观察有缺口时停止自动重放。截断输入通过 `inputComplete=false` 显式标记，旧记录按保守兼容规则裁决。
- Runtime 是官方 Workflow 写入方：面板 `workflow.retryRun` 通过共享进程底座调用本窗口所属版本的 `workflow-control-cli.mjs`，核对接受回执的任务和操作。CLI 提交 `cti-workflow-control/v2` 的 `retry_execution`、`retry_delivery` 或 `deliver_partial` 请求；投递类同时携带面板所见的结果 Hash 和投递状态。daemon 在 `CTI_HOME/runtime/workflow-control` 校验请求 ID、字段白名单、10 秒有效期、执行安全和当前任务状态，持久化回执后才消费请求。v1 请求不再自动选路；worker 领取前复核账本保存的动作、结果及状态绑定，将缺失或失效的投递队列标记为不可用。面板显示补交排队、正在补交及完成，补交不改变原执行失败状态。
- 流式观察器在向上转发工具开始事件前先写入 `unsafe_unknown`；真实工具历史完成后才归类 replay safety。第三方工具的 `get/read` 名称不证明只读，取消终态不能被迟到事件改写。账本损坏或读取失败不会被当成空状态覆盖，rename 失败不会退回直接覆盖原文件。
- 自动重试只保留给值得再试的失败；`packages/bridge-runtime/src/workflow-failure-policy.ts` 统一归一化外层错误、嵌套 `cause/error` 与中英文摘要，再分类为认证、用量、Provider 协议、无效参数、主动中止、瞬时网络或未知失败。`usage limit`、认证失效、`405 Method Not Allowed`、本地 `responses` 端点不兼容、无效参数和 `operation was aborted` 不会自动排 `auto_pending`；瞬时网络与未知失败仍保留一次恢复机会。每次裁决写入 `workflow.retry.policy` 或 `workflow.retry.skipped` 事件，避免把确定性失败误诊成证据门禁过严。
- `auto_pending` 自动重试只会在 `CTI_WORKFLOW_AUTO_RETRY_MAX_AGE_MS` 新鲜度窗口内被 retry worker 领取，默认 6 小时；超过窗口后必须显式走手动重试，避免 bridge 长时间离线后继续旧任务。
- retry worker 在 bridge 启动后常驻轮询，优先领取手动 retry，再领取自动 retry；执行模式在重跑前做工作区和飞书云文档准入，缺授权时发送阻断提示。执行成功先保存不可重执行屏障和生成结果，再写会话历史与主动回发。已有结果的投递模式直接读取 outbox，跳过 Provider、云文档准备与历史写入，仅重新核验交付范围和未确认附件。
- 如果 retry 输出包含 `cti-final` 结果块，主动回发会复用 bridge-core 的最终回复解析层：清理协议文本，保留 replyTo 关系，并按结果块发送 Markdown、图片或文件；只有普通文本结果才加“断点续跑重试结果”说明。
- bridge 停止、重启或用户 `/stop` 前，bridge-core 会先 abort 活动任务，并在 Feishu adapter 仍可用时把已经开始的 streaming card 收尾为 `已中断`，提示后续可能断点续跑；retry worker 后续回发的是新的主动交付，不伪装成还能更新旧进程内卡片。
- 执行 retry 是“重新执行最小输入”，不是恢复原 Codex 进程；出现新的权限请求时后台 retry 失败并记录原因。投递 retry 只使用耐久结果与已保存计划；结果损坏、缺失或发送结果未知时不允许自动重跑执行。
- `packages/bridge-runtime/src/workflow-contract.ts` 会把现有 `workflow-runs.json` 映射为 `packages/contracts` 中的 `WorkflowRunContract`，统一输出 input、provider、retry、delivery、finalizer checkpoint 和 trace event。当前仍不改变执行行为，只为后续 durable execution、run replay 和多节点日志聚合提供稳定契约。
- channel binding 默认允许延续既有 Codex thread，但如果同一 chat 的 `updatedAt` 超过 `CTI_SESSION_IDLE_FRESH_MS`（默认 12 小时），`channel-router` 会先重绑到 fresh session 并清空 `sdkSessionId`，避免旧会话上下文在长时间断线后继续注入。
- `packages/bridge-runtime/src/codex-execution-profile.ts` 是 Codex 模型来源、显式/默认模型、普通/受限推理强度和 thread fingerprint 的纯解析入口。官方、外部和本地来源共用同一语义：模型为空时不传 `--model`，模型非空时真实传入；classifier / response-only 固定提交 `low` 并记录 `restricted_interaction`，不伪装成全局推理设置失效。
- `config.env` 是 daemon 运行配置的跨平台事实源。Unix 启动脚本会 source 该文件；Windows runtime 在创建 Config、执行档案和 Provider 前通过 `hydrateProcessEnvironmentFromConfigFile()` 用文件值覆盖父进程继承的旧环境，避免控制面板保存新模型或推理强度后，旧进程环境继续传给 Codex SDK。只接受合法环境变量名，不执行文件内容。
- Provider 只复用 fingerprint 一致的内存 thread。模型来源、显式模型、推理强度或脱敏端点身份变化时直接创建 fresh thread；resume 自身在首个事件前失败时仍只允许一次 fresh retry。普通执行档案 fingerprint 同时并入现有 `bridge_runtime_fingerprint`，所以“保存并重启 Bridge”后会通过 channel-router 清空旧 `sdkSessionId`，但保留 CodePilot session、工作区和聊天历史。

```mermaid
flowchart LR
  Panel["控制面板全局配置"] --> ConfigEnv["config.env"]
  ConfigEnv --> RuntimeEnv["Runtime 启动环境覆盖"]
  RuntimeEnv --> Profile["CodexExecutionProfile"]
  Profile --> Fingerprint["Thread fingerprint"]
  Fingerprint --> SDK["Codex SDK ThreadOptions"]
  SDK --> CLI["Codex CLI model / reasoning 参数"]
  SDK --> Evidence["Workflow SDK 参数证据"]
  Evidence --> PanelRun["控制面板运行记录"]
```

运行时状态文件：

- `C:\Users\admin\.claude-to-im\runtime\workflow-runs.json`
- `C:\Users\admin\.claude-to-im\data\scheduled-tasks\tasks|states|runs|quarantine`
- `C:\Users\admin\.claude-to-im\data\scheduled-tasks\migrations\direct-reminders.json`
- `C:\Users\admin\.claude-to-im\runtime\executor-status.json`
- `C:\Users\admin\.claude-to-im\runtime\executor-session-defaults.json`

可选执行器与旧注册表的兼容项：

- `codex`：默认主脑 CLI / SDK 执行器，能力包含对话、代码、仓库查询、文件读写、图片输入和 artifact delivery。它可以按配置使用官方 Codex、本地 API、外部 API，或按自动切换链尝试多个模型来源。
- `claude-cli`：可切换 CLI 后端，能力包含对话、代码、仓库查询、文件读写和图片输入。
- 本地模型不再注册为独立 `local-tool-agent` 执行器；它只作为 `codex` 执行器的 `local_api` 模型来源参与。
- `deepseek-harness`：调用已安装桌面版的独立 headless 入口，模型与工具边界见「3.6 多机器人与并发执行器」。
- `codex-oss-ollama`：旧注册表的实验性只读执行器，不在 3.6 可选列表，仅在本地 AI 类型为 Ollama 时可用，声明 `codex exec --oss --local-provider ollama`。
- `mavis-agent`（截至本次记录新增 — v3.4 设计稿落地）：首个 **external agent executor**。Mavis / MiniMax Code 通过本地 `mavis` CLI 派发任务、轮询结果；opt-in，默认不启用，启用需在 `config.env` 设 `CTI_MAVIS_ENABLED=true` 且 `CTI_MAVIS_CLI_PATH=<path>`。真实路由来源是 `executor-registry.ts:buildExecutorManifests(config)`，依据 `Config.mavisEnabled` 和 `Config.mavisCliPath` 决定 manifest 是否注册；`config/runtime.d/executor.mavis-agent.json` 只供控制面板展示，不参与 `selectExecutor` 路由。

外部 Agent Executor 边界（v3.4 旧路径；3.6 显式启用集合不允许跨执行器回退）：

- 真分派点：`ExecutorProviderRegistry.resolveForRequest(config, ExecutorRequest, defaultProvider)`。registry 在 `selectExecutor` 之后立刻分派，命中 external executor 时**完全忽略** `defaultProvider`（Codex 主链），与 v1 "构造期替换 fallbackProvider" 无关。
- `ExecutorRequest` **只**含 `requestedExecutorId` / `preferredExecutorId` / `taskKind` 三个可选字段 + 必需 `sessionId/prompt/workingDirectory/permissionMode/params`。registry **不**接 `sessionDefaultId` 第 4 参；caller（`HubLlmProvider.streamChat`）通过 `resolveRequestedExecutorId(config, prompt, sessionDefaultId)` 把显式 hint、全局默认 executor 和历史 session default 折进 `requestedExecutorId`，优先级为 `@hint > CTI_DEFAULT_EXECUTOR_ID > sessionDefault > auto`。
- 提交边界：仅在确认尚未提交、未取消、无附件、非权限拒绝且有预算时才允许回落主执行器。真实 `session new` 和 `communication send` 之前同步写入不可重放标记。收到不合法的会话 ID、绑定落盘失败或轮询异常时，保留失败并核对原任务。只使用本轮返回且匹配原会话的绑定；后文历史版本有关“pre-dispatch 失败均可回落”的说法已被此规则取代。
- `mavis-session-bindings.json`（`${CTI_HOME}/runtime/`）保存 `bridgeSessionId → mvsSessionId` 续聊映射；24 小时滑动窗口；写盘走 `tmp + rename`；**绝不**记录 secret、token、原始 diff 全文。
- env 主命名 `CTI_MAVIS_*`（11 条），兼容 alias `MAVIS_*`（11 条，仅在 `loadConfig` 兜底解析）；`saveConfig` 只写主命名，不写 alias。

外部 Agent Executor v3.5 修复（codex 7 轮 review 残留 P1/P2）：

- **P1 #1 真只读门禁**：`mavis-executor-provider.ts:preDispatch` 的 `mavisReadOnly` 检查从「仅 `permissionMode === 'acceptEdits'`」升级为「**capability + permissionMode 双闸**」。`inferCapabilities(params)` 推断出 `file_write` / `mcp_ops` 即抛 `MavisSafetyError('read_only_violation')`；`acceptEdits` 仍保留为 belt-and-braces 显式模式闸。`executor-registry.ts:buildExecutorManifests` 的 `mavisReadOnly` manifest capability 收敛（无 `file_write` / `mcp_ops`）继续作为上游选路闸；`preDispatch` 的 capability 闸是**显式 `@mavis` hint 绕过 manifest 选路后的最后防线**。
- **P1 #2 sessionId 形态校验**：`mavis-executor-provider.ts:isValidMvsSessionId` 校验 `mavis-cli-client.ts:createSession` 返回的 `sessionId` 必须非空、首字符为字母数字、长度 5-256、整体匹配 `^mvs_[a-zA-Z0-9][a-zA-Z0-9_\-]*$`。`preDispatchNew` 在写 binding 前调用；不合法 → 抛 `MavisSafetyError('dispatch_failed', …)`，**不写 binding**，外部命令可能已提交，保留未确认结果，禁止自动回落 Codex。
- **P2 #3 `mavisDefaultExecutor` 真生效**：`executor-registry.ts:applyMavisDefaultExecutor(config, sessionId, sessionDefaults)` 是兼容旧开关的纯函数消费方。条件：`config.mavisDefaultExecutor === true` AND `config.mavisEnabled === true` AND `!!config.mavisCliPath` AND 当前 session 无 sticky default → 懒写 `${CTI_HOME}/runtime/executor-session-defaults.json[sessionId] = 'mavis-agent'`，返回 `{ sessionDefaultId: 'mavis-agent', wrote: true }`。后续请求统一交给 `resolveRequestedExecutorId` 判定；显式 `@codex` / `@claude` / `@minimax` 仍能覆盖，`CTI_DEFAULT_EXECUTOR_ID` 会优先于这个历史 sticky default。失败 best-effort（写盘抛错 → `wrote: false` 但 `sessionDefaultId` 仍返回 `'mavis-agent'`，当轮请求不丢）。

外部 Agent Executor v3.6 修复（codex 8 轮 review 新增 P1）：

- **P1 #1 外部 executor 接入 workflow 观测链**：`main.ts:streamExternalDispatch` 在 `ReadableStream.start` 内补上与本地 Codex 链一致的观测生命周期：先 `startObservedWorkflow(params, 'external_agent')`（内部仍按 v3.5 selection 写 `setWorkflowExecutor('mavis-agent', reason)` + `writeExecutorStatus` + `appendWorkflowEvent('executing')`），再创建 `evidence = emptyStreamEvidence()` + `seedExecutionRequirementEvidence(evidence, params)`，所有下游写入都通过 `observedController = createObservedController(controller, evidence)` 完成；post-dispatch 阶段把 `controller.enqueue` 全部换成 `observedController.enqueue`，确保 `tool_use/tool_result/progress/result` SSE 事件被 `collectStreamEvidence` 捕获。fallback 路径在 `streamLocalFallback(observedController, ...)` 之前先 `setWorkflowExecutor(workflowRun.id, this.primaryExecutorId, '外部 executor pre-dispatch 失败，回落 Codex: …')` 再 `appendWorkflowEvent('executing', 'executor.fallback', …)`，面板上能看到「选 mavis-agent → 实际跑 Codex（pre-dispatch 失败回落）」的诚实链路；外层 `finally` 跑 `flushWorkflowEvidence` + `completeWorkflowRun`（fallback 成功时）或 `failWorkflowRun` + `requestWorkflowRetry`（fallback 也抛错时，与 v3.3 auto-retry 规则一致）。判据 = 外部 executor 实际执行时面板能看到 workflow run、executor selection、retry/audit trails 与 `bridge-runtime-audit.json` evidence 与本地链一致。
- **P1 #2 `mavisReadOnly` 改严格 capability allow-list + 扩 file_write 启发式**：v3.5 的黑名单（`required.includes('file_write') || required.includes('mcp_ops')`）有两个漏洞——一是「未来加新 capability 忘了列」会默默绕过只读；二是 `inferCapabilities` 的 file_write 模式只匹配 `修改|写入|保存|生成文件|edit|patch`，让 `delete package.json` / `create file` / `remove lockfile` / `touch script` / `rm -rf` / `mv old new` / `重命名` / `替换` 等写意图滑过 readOnly 闸。v3.6 在 `executor-registry.ts` 新增导出 `MAVIS_READ_ONLY_ALLOWED_CAPABILITIES: ReadonlySet<ExecutorCapability> = {chat, repo_query, file_read, image_input}` 和 `listMavisReadOnlyForbiddenCapabilities(required)`；`mavis-executor-provider.ts:preDispatch` 把黑名单换成「`forbidden = required.filter(c => !ALLOWED.has(c))`，非空即抛 `read_only_violation`」。同时 `inferCapabilities` 的 file_write 模式扩到 `修改|写入|保存|生成文件|edit|patch|删除|新建|创建|create|delete|remove|drop|erase|trash|unlink|rename|重命名|move|移动|write to|save to|append|追加|insert|插入|put file|replace|替换|update|modify|touch`；短命令 `rm` / `mv` 走第二条带 word boundary 的 regex（`(?<![a-z])(?:rm|mv)\s`）避免误伤 `arm` / `firm`。**仍未解决**：prompt 启发式本质是黑名单/白名单混合，绕路仍有可能；真正严谨的修法是在 `mavis-cli-client.createSession` 加 `readOnly` 字段并让 mavis daemon 端真正启用 sandbox——列为后续 P1 单独修复，本轮先锁住词表和 allow-list 不变量。
- **判据 / 不变量**：
  - 任何 capability 不在 `MAVIS_READ_ONLY_ALLOWED_CAPABILITIES` 的推理结果都必须让 `preDispatch` 抛 `read_only_violation`，**不允许**让 mavis CLI 默默接收写意图；测试在 `mavis-executor-provider.test.ts` 与 `executor-registry.test.ts` 各加一条 drift guard（manifest capabilities ⊆ allow-list）防止后续改 manifest 时忘了同步 allow-list。
  - 外部 executor 执行的 turn 必须经过 `startObservedWorkflow → writeExecutorStatus → flushWorkflowEvidence → complete/failWorkflowRun` 完整链路；`streamExternalDispatch` 不允许再绕过 `startObservedWorkflow`。`streamLocalFallback(observedController, ...)` 的 fallback 路径也允许触发 auto-retry，但失败回收只走 outer `failWorkflowRun + requestWorkflowRetry`，不让 `streamExternalDispatch` 内部产生「未观测的 workflow run」。
  - 语义点（已确认）：`applyMavisDefaultExecutor` 是旧 `mavisDefaultExecutor` 开关的兼容层；新默认入口是 `CTI_DEFAULT_EXECUTOR_ID`，由面板写入全局 executor 默认值。`@codex` / `@mavis` 等 hint 只覆盖当轮路由，不反向改写全局默认；该段描述旧路由。3.6 新列表下按会话偏好和本轮可信指令选择。

外部 Agent Executor v3.7 修复（codex 9 轮 review 新增 P1）：

- **P1 #1 streamUntilFinish 结构化 terminal 状态 + workflow 失败态阻断**：`mavis-executor-provider.ts:streamUntilFinish` 的 timeout / aborted / error / partial_result 分支之前只 `enqueue(sse('error', ...))` 后 `return void`，外层 `main.ts:streamExternalDispatch` 完全感知不到远端失败——外层 `finally` 永远看到 `workflowFailed = false`，跑 `completeWorkflowRun` 写 `status: succeeded`，控制面板 / workflow / 审计会显示成功，但用户实际看到的是错误 SSE。这是 live 前阻断点（v3.6 workflow 外壳补了但终端语义没穿透）。修法选 A：
  - 新增导出 `MavisStreamResult` 接口和 `MavisTerminalState` union（`finished` / `timeout` / `error` / `aborted` / `partial_result`）。
  - `streamUntilFinish` 签名改为 `Promise<MavisStreamResult>`，每个 exit path（timeout / error / aborted / messages 拉取失败 / finished-but-no-text / happy path）都返回对应的 `{ terminal, errorCode?, errorShort? }`。
  - `main.ts:streamExternalDispatch` 的 post-dispatch try 块捕获 `result.terminal`；若不是 `'finished'`，置 `workflowFailed = true` + 构造 `workflowFailureError = new Error('mavis executor 终态失败：${terminal}')`；外层 `finally` 看到 `workflowFailed` 走 `failWorkflowRun(workflowRun.id, workflowFailureError)`，**retryability 决策见 v3.8 段**——v3.8 把 `shouldAutoRetryWorkflowError(workflowFailureError)` 换成了显式 per-terminal map `isMavisTerminalAutoRetryable(terminal)`，**不**调 `completeWorkflowRun`。本句 v3.8 落地前的旧表述是 `failWorkflowRun + shouldAutoRetryWorkflowError 决定 requestWorkflowRetry`，已被 v3.8 覆盖。
  - happy path（finished + text）返回 `{ terminal: 'finished' }`，workflow 仍然 `completeWorkflowRun`。
  - judge / 不变量：terminal ∈ {timeout, error, aborted, partial_result} 的 turn 必须在 `workflow-runs.json` 写 `status: failed`，且 `run.error` 包含 `mavis executor 终态失败：<terminal>` 文本——面板从 `run.status` 配合 `run.error.message` 就能区分 terminal 类别。`StreamEvidence` / `flushWorkflowEvidence` 当前**不**写 `terminal` 字段（v3.7 段初版曾提"bridge-runtime-audit.json evidence 必须含 terminal 字段"，codex 10 轮 review 指出当前实现没有该字段，本轮改为只依赖 `workflow-runs.json` 的 status + error 文本，不扩大代码面）。如果以后想让 `bridge-runtime-audit.json` 也带 terminal，那是另一轮小改：扩 `StreamEvidence` + `flushWorkflowEvidence` + 加 unit test。测试在 `mavis-executor-provider.test.ts` 加 `streamUntilFinish — structured terminal state (v3.7 P1 fix)` 6 条 case（finished / timeout / aborted / error / partial_result-messages-throw / partial_result-no-text）；每个 test 用独立 sessionId（`bridge-v37-${n}`）避免 CTI_HOME 跨 test 共享 binding 让 preDispatch 误走 resume path 消费掉预设的 infoResponse。
- **P2 `mavisReadOnly` 严格 sandbox（残留 P2）**：v3.6 的 allow-list + 扩 keyword 已经覆盖常见 case，但 prompt 启发式仍可能被 `修复 bug` / `实现功能` / `make it work` 这类抽象表达绕过去——`inferCapabilities` 推断不到 file_write / mcp_ops 时只会返回 `chat`，被 allow-list 接受。代码注释已明确「真正严密方案是给 Mavis CLI 传 read-only sandbox」——列为后续 P1 单独修复，与 v3.7 P1 解耦。如果 `mavisReadOnly` 要对外承诺安全，sandbox 应在 live 前补。

外部 Agent Executor v3.8 修复（codex 10 轮 review 新增 P2）：

- **P2 #1 streamExternalDispatch 显式 terminal → retryability map**：`mavis-executor-provider.ts` 新增导出 `MavisTerminalState` → `MAVIS_TERMINAL_AUTO_RETRYABLE: Readonly<Record<MavisTerminalState, boolean>>` 与纯函数 `isMavisTerminalAutoRetryable(terminal)`。`main.ts:streamExternalDispatch` 的 finally 块把 `shouldAutoRetryWorkflowError(workflowFailureError)` 换成 `isMavisTerminalAutoRetryable(terminal)`——`shouldAutoRetryWorkflowError` 是基于 error message 文本的黑名单启发式（usage limit / 401 / 405 / /v1/responses / invalid request parameter），**默认对未知错误返回 true**；v3.7 的 `new Error('mavis executor 终态失败：aborted')` 不在黑名单里，会返回 true 进入 `requestWorkflowRetry(..., 'auto')`，daemon 后续 claim 并重跑已取消的任务。
  - **map 设计**（每个 terminal 显式决定，不走"未知默认可重试"的隐式逻辑）：
    - `aborted` → **false**：用户/远端主动取消，重跑会绕过取消意图。
    - `timeout` → **false**：`streamUntilFinish` 在 hard timeout 时已经 best-effort abort 远端 Mavis session；自动断点续跑会重新派发同一用户 turn，可能制造可见循环，因此只标记失败，交给用户手动 retry。
    - `error` → **false**：远端 `status: error` 通常是 deterministic 失败（rate limit / content filter / tool exception），auto-retry 浪费 token；用户主动 retry 更安全。
    - `partial_result` → **false**：status=finished 但 messages 拉取失败或 assistant 无文本，重跑拿到不同部分结果难以合并。
    - `finished` → **false**：列出仅为完整性，caller 不应该传 finished 进 finally（会被短路到 `completeWorkflowRun`）。
  - **TypeScript 不变量**：`MAVIS_TERMINAL_AUTO_RETRYABLE` 类型为 `Readonly<Record<MavisTerminalState, boolean>>`，新增 `MavisTerminalState` 成员时忘记更新 map 会**编译期报错**（drift guard 双保险，单元测试也加了一条 runtime 校验）。
  - **判据 / 不变量**：`streamExternalDispatch` 永远不再调 `shouldAutoRetryWorkflowError` 走"未知默认 true"的隐式路径；retryability 决策必须经过 `isMavisTerminalAutoRetryable(terminal)`。测试：
    - 单元（`mavis-executor-provider.test.ts`，4 case）：`aborted/timeout/error/partial_result/finished` 各 1 条 + map 完整性 drift guard + 不允许任何 terminal 默认自动重试
    - 端到端 workflow 层（`hub-llm-provider.test.ts`，2 case）：构造真实 `HubLlmProvider` + mock `MavisExecutorProvider` 让 `streamUntilFinish` 返回 `{terminal: 'aborted'/'timeout'}`，调 `streamChat` 消费 stream，读 `${CTI_HOME}/runtime/workflow-runs.json` 验证 `run.status` 与 `run.retry.status`：
      - `aborted` → `run.status='failed'` 且 `run.retry.status !== 'auto_pending'/'manual_pending'/'retrying'`
      - `timeout` → `run.status='failed'` 且 `run.retry.status !== 'auto_pending'/'manual_pending'/'retrying'`
  - **附带改动**：`main.ts` 末尾加 `isEntryPoint` guard（`import.meta.url === pathToFileURL(process.argv[1]).href`）——只有直接跑 `tsx src/main.ts` 时才调 `main().catch(...)` 启 bridge；test 里 `await import('../main.js')` 不会触发桥接启动。同时 `export { HubLlmProvider }` 让 `hub-llm-provider.test.ts` 能在不破坏生产代码结构的前提下构造 HubLlmProvider 做端到端验证。

外部 Agent Executor v3.9 来源可观测与面板默认来源（2026-06-29，历史设计；3.6 多选路由与设置入口见本文开头）：

- 无显式启用列表的旧路由保留 `resolveRequestedExecutorId`，按旧版提示、全局默认、兼容会话偏好和自动选择处理。新列表由 `harness-router.ts` 在入站作用域内解析，不能通过旧提示解析器覆盖。
- runtime 在 external dispatch 开始时发送 `status` SSE，包含 `executorId`、`executorName`、`executorKind` 以及 manifest 暴露的模型字段；pre-dispatch 回落 Codex 时会补发 Codex 的来源状态，避免 Feishu 最终卡片误显示为外部 agent 已执行。
- `StreamEvidence`、`workflow-runs.json.execution` 与 `RunSummary` 现在保留 executor 来源字段。Feishu final card 底部按 `来源：executorName (executorId)` 与 `模型：model` 分开展示；只有模型字段真实存在时才显示模型，避免把 `mavis-agent` 误当成模型名。
- 面板执行器页展示最近的运行报告，设置页「执行器与模型」维护选择。配置、启动和实际执行分别核验。
- 设置页“自适应安全策略”通过 `CTI_SAFETY_POLICY_PROFILE` 保存 `balanced / fluent / strict`，保存并重启 Bridge 后由 runtime 映射为 `bridge_safety_policy_profile`。该入口明确展示档位只影响可降级的低风险动作，不承诺关闭 Owner、平台授权、身份冲突、广播或高风险确认。

外部 Agent Executor v3.10 Windows CLI shim（2026-06-30）：

- `mavis-cli-client.ts` 是唯一启动 Mavis CLI 的封装层。Windows 上如果 `CTI_MAVIS_CLI_PATH` 指向 `.cmd` 或 `.bat` shim，client 通过 `ComSpec` 包装为 `cmd.exe /d /s /c <cliPath> ...args`；普通可执行文件和非 Windows 平台仍直接 spawn。这个规则只处理进程启动兼容性，不改变 executor 选择、session binding、secret 记录或 post-dispatch 禁止回落语义。
- 判据：`mavis.cmd status` 能通过 `createMavisClient(...).status()` 返回 JSON；提交前允许回落时，工作流只记录固定原因和实际执行器，不保存原始错误。

外部 Agent Executor v3.11 Mavis CLI 位置参数（2026-06-30）：

- 当前安装的 Mavis CLI 将 agent 声明为位置参数：`mavis session list [agentId]` 与 `mavis session new [options] <agent>`。`mavis-cli-client.ts` 统一通过 `buildMavisListSessionsArgs` / `buildMavisCreateSessionArgs` 构造这两条命令；禁止在封装层继续拼旧版 `--agent`，否则 CLI 会拒绝命令；调用开始后不自动回落。
- 判据：`createMavisClient(...).listSessions('mavis')` 能读到本机 Mavis 会话；`createSession({ agent:'mavis', from:'root', ... })` 能创建 `mvs_...` 会话并通过 `messages()` 读到 MiniMax 模型返回。Feishu 卡片显示的“来源”永远以最终实际执行链为准：pre-dispatch 回落后显示 Codex，Mavis 接单成功后显示 Mavis。

外部 Agent Executor v3.12 Mavis CLI 状态归一化（2026-06-30）：

- 当前 Mavis CLI 的 `session info/list` 将状态返回为对象（`status.type`），时间字段返回为毫秒时间戳。`mavis-cli-client.ts` 通过 `asMavisStatus` / `asTimestampString` 在封装层归一化为 `started` / `finished` / `error` / `aborted` 等字符串和可 `Date.parse` 的时间；`mavis-executor-provider.ts:streamUntilFinish` 只消费归一化后的字段。
- 判据：真实 `mvs_...` session 的 `{status:{type:'started'}}` 不得被误读为 `idle`；`finished` 必须能触发 messages 拉取和最终回复，而不是一路轮询到 timeout。

外部 Agent Executor v3.13 Mavis 完成证据与续聊 sender（2026-06-30）：

- `mavis-executor-provider.ts:streamUntilFinish` 轮询时不再只等待 `session.status === 'finished'`。真实 Mavis 会先写入 assistant `msg_type=1` 文本，再延迟刷新 session status；因此 post-dispatch 每轮同时 best-effort 拉取 `messages(limit=50)`，只要本轮 cursor 之后出现 assistant 文本，就把该消息集缓存为完成证据并进入最终 text/diff/result 收口。status 仍负责 `error` / `aborted` / hard timeout，消息窥探失败不改变原轮询路径。
- 活动时间取 `lastActiveAt` 与 `updatedAt` 中较新的一个，避免 `lastActiveAt` 停在用户消息时间、`updatedAt` 已推进到远端活动时误触 quiet timeout。
- resume path 在发送新 prompt 前会 best-effort 读取当前 Mavis 会话尾部消息，把 `lastSeenMessageId` / `lastSeenMessageTimestamp` / `lastUserMessageTimestamp` 作为本轮游标基线写入 binding；这样上一轮 timeout 后迟到的 assistant 文本不会在下一轮被误当成本轮回复。
- 续聊 `communicationSend` 支持通用配置 `CTI_MAVIS_BRIDGE_SESSION_ID`（alias：`MAVIS_BRIDGE_SESSION_ID`，仅 load 兼容；`saveConfig` 只写主命名）。当 bridge daemon 进程没有继承 `$__MAVIS_PARENT_SESSION_ID` 时，用该 Mavis sender session 调 `communication send --from ... --to <mvsSessionId>`；仍禁止传 bridge sessionId。
- 判据：MiniMax 已在 Mavis messages 中返回 assistant 文本但 status 尚未翻 `finished` 时，Feishu 不得先报“模型没有返回可展示结果”；已有 binding 的下一轮 prompt 不得因缺少 `--from` 回落 Codex。

外部 Agent Executor v3.14 Mavis communication 回复采集（2026-07-01）：

- Mavis 续聊走 `communication send` 后，真实回答不一定落成目标 session 的普通 assistant `msg_type=1` 文本；MiniMax Code 可能先把答复写入 `mavis communication messages --from <targetMvsSessionId> --to <bridgeSenderSessionId>` 的出站记录。即使该出站记录因为源 session 已 archived 而标记 `status=failed`，`content` 仍是本轮应交付给 Feishu 的用户可见结果。
- `mavis-cli-client.ts` 增加 `communicationMessages({ from, to, limit, status })` 读取封装，参数构造集中在 `buildMavisCommunicationMessagesArgs`。`mavis-executor-provider.ts:streamUntilFinish` 在普通 `messages(limit=50)` 窥探之外，best-effort 拉取 `status=all` 的 communication 出站记录，并按 `from_session === binding.mvsSessionId`、`to_session === CTI_MAVIS_BRIDGE_SESSION_ID`、`command === 'prompt'`、`content` 非空、`lastDispatchAt/lastSeenCommunication*` 之后这几个通用条件过滤。
- `mavis-session-bindings.json` 新增 `lastSeenCommunicationId` / `lastSeenCommunicationTimestamp` 游标，只记录 id 与时间，不记录 communication 原文、错误栈、secret 或 diff。普通 session message 游标和 communication 游标相互独立，避免上一轮迟到 assistant 或旧 communication 回复被下一轮复用。
- `quietTimeoutMs` 改为软空闲信号：超过 quiet 窗口只做轮询退避，不再立即 `abort` 并返回 timeout；只有 `hardTimeoutMs` 到达后才 best-effort 发送 `communication abort` 并进入 `terminal=timeout`。这保证 Mavis 已经接单但状态字段停止更新时，Feishu 卡片不会抢先报“模型没有返回可展示结果”。
- 判据：Mavis UI 已显示 reply/communication send 但 Feishu 卡片为空时，provider 必须能从 communication 出站记录收口为 `text` SSE；同一 binding 的旧 communication id/timestamp 不得被再次交付；quiet timeout 之后、hard timeout 之前到达的 communication 回复仍应完成本轮。

外部 Agent Executor v3.15 Mavis SSE 收口（2026-07-01）：

- `mavis-executor-provider.ts` 的 post-dispatch 结果已经能从普通 session messages / communication 出站记录拿到 `finalText` 后，必须通过 bridge 标准 SSE envelope 外发：`data: {"type":"text","data":"..."}`。禁止在 provider 内手写另一套 `event: text` + `data: {"text":...}` 形状；bridge-core 的 `consumeStream` 只消费统一 envelope，非标准形状会导致 binding 已记录 `lastFinalText`，但 Feishu 最终卡片仍因 `responseText` 为空显示“模型没有返回可展示结果”。
- Mavis provider 的 `sse(event, data)` 现在统一代理到 `sse-utils.ts:sseEvent`；最终 assistant 文本以字符串 data 发出，`status` / `tool_use` / `tool_result` / `result` 等结构化事件仍由 `sseEvent` 负责 JSON 序列化。新增回归断言 `mavis-executor-provider.test.ts` 中成功文本必须能解析成 bridge 标准 `text` event，避免后续 provider 再绕开统一 SSE 协议。

外部 Agent Executor v3.16 归档 sender 防护（2026-07-01）：

- `mavis-cli-client.ts` 在 `createSession()` / `info()` 的 session 归一化结果中保留 `compressed?: boolean`。Mavis CLI 用该字段表示 session 已归档/压缩；这种 session 仍可能 `status=finished`，但不能作为 `communication send --from` 的可回收件地址。
- `mavis-executor-provider.ts:preDispatch` 的 resume path 在确认目标 `mvsSessionId` 存在后，会调用 `resolveBridgeSenderForResume()` 校验 `CTI_MAVIS_BRIDGE_SESSION_ID`：缺省时仍沿用旧行为（不传 `from`，交给 Mavis CLI 环境兜底）；配置存在时必须形态合法、`info()` 可读且 `compressed !== true`。若 sender invalid / unavailable / archived，则删除旧 binding 并走 `session new --from root`，不再调用 `communicationSend`。
- 设计取舍：归档 sender 下强行续聊会让目标 MiniMax/Mavis agent 把 Feishu prompt 当成“来自另一个 Mavis session 的请求”，随后尝试把答案回报给已归档 source，造成长时间等待和“session 已归档、发不出去”的元信息。新建普通 Mavis session 会牺牲旧 target session 的内部连续性，但 bridge 仍会注入必要上下文，且能优先保证 Feishu 用户收到真实可见答案。
- 判据：配置的 sender 被 Mavis 标记 `compressed: true` 时，provider 不得调用 `communicationSend({ from: archivedSender, ... })`；必须创建新的 `mvs_...` session 并更新 `mavis-session-bindings.json`。测试覆盖归档 sender、`compressed` 归一化和坏 sender 不进入 communication resume。

外部 Agent Executor v3.17 Windows shim argv 防护（2026-07-01）：

- `mavis-cli-client.ts:buildMavisSpawnSpec` 对 Windows `.cmd/.bat` CLI 路径增加可解析 shim 的直连分支：若批处理只设置环境变量并把 `%*` 转发给真实 executable/script（例如 Electron/Node CLI shim），runtime 会读取该 shim，保留 `set KEY=VALUE` 环境变量，然后直接 `spawn(realExe, [script, ...args])`。无法解析的自定义 `.cmd/.bat` 仍回退到旧的 `ComSpec /d /s /c <cliPath> ...args` 路径。
- 根因：飞书图片/表情 prompt 会包含换行或附件描述；批处理里的 `%*` 会让 Windows shell 对参数做二次解析，可能把多行 prompt 截断，导致 `mavis session new [options] <agent>` 收不到最后的 `agent` 位置参数，pre-dispatch 报 `missing required argument 'agent'` 后诚实回落 Codex。直连真实 exe 后，prompt 仍作为单个 argv 传入，不再经过 batch `%*`。
- 判据：多行 prompt 通过 `.cmd` shim 时，`buildMavisSpawnSpec` 必须产出真实 executable、script 前缀参数和原始 `hello\r\nworld` argv；只有不可解析 shim 才允许走 `cmd.exe` fallback。测试覆盖可解析 shim、未知 shim fallback 和普通 executable 直连。

外部 Agent Executor v3.18 图片/表情附件桥接（2026-07-01）：

- `mavis-executor-provider.ts` 在 pre-dispatch 阶段统一处理 `StreamChatParams.files` 中的 `image/*` 附件；新建 session 与续聊 `communicationSend` 均调用同一套附件物化逻辑，避免一条路径能看图、另一条路径退化成 file_key 文本。
- 当前 Mavis CLI 的 `session new --prompt` 和 `communication send --content` 只提供文本入口，没有原生附件参数。因此 bridge 先通过共享 `TurnStorageHost` 把图片/表情包归一化到 `CTI_UPLOAD_CACHE_DIR\<sessionId>\<turnId>`，再把绝对本地路径附到 prompt 中，并明确要求 Mavis 使用可用的视觉工具（如 `matrix_describe_images`）读取该路径，而不是根据 file_key 猜测图像内容。
- 安全边界：记忆仓库中的耐久媒体可只读复用；旧工作区 `.codepilot-uploads`、项目内临时文件和其他外部可读路径一律复制进本轮受控 upload 目录再暴露给 Mavis。Mavis 与 Ignis 共用 Conversation Engine 已暂存的 `filePath`，不再各自生成平铺缓存，也不把临时输入图继续留在 Unity/仓库默认工作目录。
- 判据：飞书图片/表情包由 `mavis-agent` 执行时，MiniMax Code 端应看到 `Bridge-provided local input files` 与本轮 session/turn `Local path`，并能基于真实图片路径调用视觉工具；不能只收到 file_key 文本，也不能出现新的 `mavis-input` 或 `ignis-attachment-*` 平铺文件。测试覆盖 base64 落盘、旧工作区路径迁出、工作区外路径复制和 resume path 附件传递。

外部 Agent Executor v3.19 可见进度与来源会话连续性（2026-07-01）：

- `bridge-core` 的 `StreamChatParams` 现在携带 `sourceChannelType/sourceChatId/sourceThreadId`，`bridge-manager` 从入站地址传入来源身份；`mavis-session-bindings.json` 继续以 bridge session id 为主键，但 binding 会额外保存通用来源通道 / chat / thread 以及 Feishu 兼容别名。`mavis-session-store.ts:findBindingBySource()` 用这些字段查找最新 binding，不把逻辑写死到某个飞书消息文本或某个 Mavis session。
- `mavis-executor-provider.ts:preDispatch` 的续接顺序是：先按当前 bridge session id 精确命中，再按来源通道 / chat / thread 续接；若按来源找到旧 binding，会把它迁移到新的 bridge session id 后再 dispatch。这样 live 同步、fingerprint 改变、CodePilot 会话重绑或内部 session id 变化时，同一飞书会话仍优先复用原 Mavis session，避免每段对话都新建上下文。
- `streamUntilFinish()` 会把 Mavis 轮询到的工具阶段和可展示 `thinking_content` 归一化为脱敏 `progress` SSE；最终 `msg_content` 或 communication 出站正文拆成多个 `text` SSE chunk，并限制最大 chunk 数和小延迟，给 Feishu CardKit 留出可见打字机刷新窗口。该链路只展示用户可见处理过程和工具进展，不外发 secret、原始协议 JSON、未脱敏日志或不适合群聊的调试内容。
- Feishu workflow card 的等待态会同时保留固定 workflow 步骤和 provider 传来的具体 progress detail；当 Mavis 正在思考或调用工具时，卡片不再被“正在回复...”这类静态文案遮住。测试覆盖 source chat 续接、Mavis progress 外显、最终文本分块和 progress card 步骤/细节并存。

```mermaid
flowchart TD
  Hub[HubLlmProvider.streamChat] --> BuildReq[构造 ExecutorRequest<br/>requestedExecutorId = hint ?? defaultExecutor ?? sessionDefault ?? auto]
  BuildReq --> Reg[ExecutorProviderRegistry.resolveForRequest]
  Reg --> Sel[selectExecutor via buildExecutorManifests]
  Sel -->|external executor id| Ext[MavisExecutorProvider.preDispatch]
  Sel -->|codex/claude/oss-ollama| Default[defaultProvider / Codex 主链]
  Ext -->|未提交且允许恢复| Fallback[回落已配置主执行器]
  Ext -->|提交结果不明| NoFall
  Ext -->|本轮绑定核验成功| Post[streamUntilFinish poll + diff]
  Post -->|status=finished| Emit[emit text / diff / result]
  Post -->|status=aborted/error/timeout| NoFall[禁止回落<br/>emit error SSE]
  Fallback --> Default
```

以下为旧版路由规则，未使用 3.6 显式启用列表时保留：

- 仅旧路由：`@codex`、`@claude`、`@local`、`@本地`、`@ollama`、`@codex-oss` 显式覆盖当前会话路由；`@local` / `@本地` 现在指向 `codex`，语义是本轮 Codex 使用 `local_api` 模型来源，不再进入独立 `codex-local-fallback` 执行器。
- 控制面板可写入全局默认 executor；旧 session 默认只作为兼容 fallback，优先级低于全局默认。
- 没有显式覆盖时，按 capability、executor priority 和当前真实 provider 偏好做自动选择。
- 本地 agent 的历史工具边界仍由 `ToolSandboxPolicy` 声明，但不再参与 Codex CLI 模型来源切换；本地 API 作为 Codex 模型来源时承接同等 Codex agent 工具能力。
- Feishu 轻聊天新增 `light_chat` prompt profile：当 reply surface 为轻量状态、`ExecutionRequirement.kind=none`、无附件/工具/图片理解/文档/仓库意图且输入较短时，runtime 先用本地或低成本 provider 处理；本地不可用时仍回退 official Codex，但只传 assistant 身份、Feishu inbound actor context（sender/chat/wake/native mentions/第三人称防误触证据）、Feishu emoji/sticker 策略、轻量回复契约、必要的 `Feishu recent conversation context` 和最近 0-2 条历史，不再携带 workspace、MCP、Unity、文件产物等长上下文。该路径写入 route summary 和 `WorkflowRun.execution.promptProfile=light_chat`；复杂任务继续走原 Codex / JSON 工具证据链。

```mermaid
flowchart TD
  Inbound[Feishu 入站请求] --> CoreAdapter[bridge-core 适配和上下文]
  CoreAdapter --> Workflow[bridge-runtime workflow run]
  Workflow --> Registry[ExecutorRegistry]
  Registry --> Router[ExecutorRouter capability + 显式覆盖 + 会话偏好]
  Router --> CodexExecutor[codex executor]
  Router --> ClaudeExecutor[claude-cli executor]
  Router --> CodexLocalSource[codex local_api model source]
  CodexExecutor --> CodexRouting{Codex routing mode}
  CodexRouting -->|manual| ManualSource[CTI_CODEX_MODEL_SOURCE]
  CodexRouting -->|auto_failover| Chain[CTI_CODEX_API_FALLBACK_CHAIN]
  ManualSource --> Provider[CodexProvider official/local_api/external_api]
  Chain --> Provider
  ClaudeExecutor --> Provider
  LocalAgentExecutor --> Provider
  Provider --> FinalResponse[cti-final / 可见结果]
  FinalResponse --> WorkflowDone[workflow delivered 或 failed]
  WorkflowDone --> RetryState{失败且满足恢复准入}
  RetryState -->|是| RetryQueue[retry_pending]
  RetryQueue --> RetryWorker[bridge-runtime retry worker]
  RetryWorker --> RetryMode{已保存生成结果}
  RetryMode -->|否：执行重试| Provider
  RetryMode -->|是：显式仅投递重试| StoredResult[Runtime outbox]
  StoredResult --> RetryDelivery[重验范围与 Hash / 跳过已确认部分]
  RetryDelivery --> WorkflowDone
  RetryState -->|否| NotRecoverable[not_recoverable failed]
```

当前默认策略是 `Codex CLI agent + 可选模型 API 链`：

- `CTI_CODEX_ROUTING_MODE=manual|auto_failover` 控制是否启用自动切换；默认 `manual`。
- 手动模式只读取 `CTI_CODEX_MODEL_SOURCE=official|local_api|external_api`，不会因为工具探测、安全策略或旧兜底键自动转官方 Codex。
- 自动切换模式读取 `CTI_CODEX_API_FALLBACK_CHAIN`，默认推荐 `local_api,external_api`；链里没有 `official` 时运行时不允许调用官方 Codex。
- 自动切换只处理模型/API 层失败，例如额度、鉴权、连接失败、超时、5xx、405、本地 API 不兼容；任务执行失败、工具失败、权限失败或用户请求本身失败不会换模型重跑。
- `WorkflowRun.execution` 会记录 `attemptedSources` 和 `selectedSource`，配合 `modelSource/model/baseUrl/tokenUsage` 让控制面板展示实际执行来源。

本地 API 作为 Codex 模型来源：

- 设置页选择“本地 API”或自动链命中 `local_api` 时，运行时不再通过 `@openai/codex-sdk` 访问本地 `/v1/responses`，而是进入本地 provider registry。
- 当前 registry 内置 `ollama` 和 `lmstudio` 两个 Codex CLI OSS agent adapter，分别生成 `codex exec --oss --local-provider ollama --model <CTI_LOCAL_AI_MODEL>` 和 `codex exec --oss --local-provider lmstudio --model <CTI_LOCAL_AI_MODEL>`。
- 手动选择 OSS 且启用 Windows 工具隔离时，Hub 保留用户选定的 Provider。普通回复由禁工具 CLI 推理；工具请求的 CLI 只规划和整理回复，由共享 Runtime 循环调用 AppContainer 工具。受限 CLI、规划与终答用同一有界严格 UTF-8 进程入口，从独立临时目录运行，禁工具且不继承项目挂载或全局 Codex 配置。完整 JSONL、一次终态与退出码均通过才接收推理输出；断流、工具事件或失败终态拒绝派发或成功。这一隔离区分 OSS 推理进程的只读 Codex 沙箱和 Runtime 工具的 AppContainer。
- `vllm`、`openai-compatible` 和 `custom` 默认使用 `chat_completions`；显式完整 `/responses` 地址选择 `responses` 推理传输。两个协议都复用 `CodexLocalCliProvider` 的正式 JSON 工具循环。registry 分开报告原生 `supportsCodexAgent`、默认 adapter 与 Runtime 实际传输，不证明远端模型已通过工具或附件验收。兼容 API 和隔离 OSS 均独立按配置准入有界图片及文本，OSS 图片以合成名称的本轮临时字节文件交给 CLI，PDF 仍只走已启用的手动兼容 API。附件输入和工具回合完成后才签发相应证据。
- `CTI_LOCAL_AI_BASE_URL` 用于兼容 HTTP 聊天、探测和原生 OSS。OSS 的两条启动路径均通过 `model-api-endpoints.ts` 规范化为 API 根，再显式注入进程的 `CODEX_OSS_BASE_URL`，保留路径前缀、禁止 URL 凭据、查询和片段。原生 CLI 使用 Responses 协议；配置 API Key 时在请求前拒绝，需鉴权的模型服务可使用自定义兼容 API。模型名来自 `CTI_LOCAL_AI_MODEL`。每次受限启动独占临时 Home，规划和终答不继承彼此初始化的目录。仅在回合开始前识别确切的模型元数据降级提示；完整终态仍必需。
- 兼容 HTTP API 的 AppContainer 工具循环从保存配置读取 `CTI_LOCAL_AI_TOOL_STEP_LIMIT`，允许 4–12 步，缺失或无效使用 4。面板通过共享设置字段 `localAiToolStepLimit` 编辑；Chat Completions 和 Responses 复用同一计数。超过默认上限的规划及终答保留各步证据的有界摘录，继续使用唯一隔离副本、同一取消链和工具级权限。只读或文本编辑的上限核对在隔离清理后发起，无执行入口。受限 OSS、manifest、本地非隔离执行和模型检查不消费该设置。
- Runtime `model-api-transport.ts` 唯一实现文本兼容推理的 HTTP 生命周期、Bearer、父取消和用量原始返回；`OllamaProvider` 在其上保留轻聊假执行文案门禁，正式工具规划与终答使用原始传输及真实工具历史，不能关闭轻聊门禁来冒充工具完成。兼容调用不启动 Codex CLI，不继承其 Home、插件、Shell 或工作目录能力；工具仍由已有 Runtime 校验和执行。推理响应按实际字节流有界读取，默认 4 MiB，内部请求上限不超过 16 MiB；Content-Length 预检不能替代流量计数。严格 UTF-8 跨分片解码后才解析 JSON，超量、非法编码与格式错误使用固定诊断并终止连接，不回显端点内容；该限制不声明覆盖独立 models/能力探测接口。
- JSON 文件工具只消费 `resolveProviderWorkspace` 的本轮主目录与临时挂载；缺少有效目录时拒绝，不回退 cwd，不合并全局注册上界、Unity 默认目录或所有产物 manifest 根。`workspace-path-access.ts` 同时检查词法范围、realpath、禁止根和新输出的现存父目录；验证元数据不写入模型参数，执行入口再次复核，目录列举与搜索过滤越界链接和禁止项。MCP 的 schema discovery 和真实调用在既有全局权限检查之外再次验证本轮 cwd。产物目录只向产物动作授予单独输出能力，不进入普通文件根。
- 模型规划的本地读取可以根据真实结果继续下一步，通过已注册的 `capability_router.model_tool_loop` 规则申请完成；首次输出 `final_response` 不能替代工具证据，达到步骤上限仍未完成时返回阻塞。终答整理期间取消不能回退为成功回复。`read_file / list_dir / search_files` 的源路径和失败结果不自动收集为附件，只有成功产物工具输出继续走既有 `cti-final` 交付链。

工具回合中的推理与执行关系：

```mermaid
flowchart LR
  Source[模型来源注册表] --> CLI[Ollama 或 LM Studio OSS CLI]
  Source --> HTTP[自定义兼容 HTTP 推理]
  Manifest[已匹配动作 manifest] --> Restricted[禁工具且无挂载的模型规划]
  Restricted --> Check[有效计划与动作边界检查]
  Check --> Host
  CLI --> Plan[模型规划]
  HTTP --> Plan
  Plan --> Host[本轮工作区校验与 Runtime 工具执行]
  Host --> Evidence[真实工具历史与产物]
  Evidence --> Plan
  Evidence --> Final[模型整理终答]
  Final --> Delivery[cti-final 与平台交付]
```

- 2026-11-18 的本机 HTTP 集成覆盖保存/加载三种兼容来源、正式 Provider、多步文件探索、MCP schema 与真实 ID 传递、产物生成及交付 envelope、规划/终答取消和附件拒绝；所有服务均为本机 fixture，未使用生产凭据或外部模型。文件检查不是 OS 隔离，直接 Shell 的进程、网络与凭据边界仍需统一；当前阶段不能宣称完整隔离 Agent 已验收。
- local profile 使用独立 `CODEX_HOME`：`CTI_HOME\runtime\codex-home-local-primary`，避免与官方 / 外部 API 的会话、模型名和 resume thread 混用。local primary / fallback 不共享全局 `plugins`，生成 `config.toml` 时也会剥离 `[plugins.*]`、`[marketplaces.*]`、`[desktop.*]`、`[memories]`、`personality` 和 `notify` 等桌面配置，并清理旧 local HOME 下的 `plugins` 与 `.tmp\plugins`，避免桌面插件市场同步、坏 manifest、通知 hook 或桌面 profile 配置拖住本地 Codex agent。
- `manifest-codex-provider.ts` 从 Runtime `main.ts` 独立，负责已由 `config/action-manifests.d` 明确匹配的 `mcp_tool_call / unity_mcp_execute_code / shell_artifact` 计划与执行；旧 `config/local-agent-tools.d` 只读兼容，同 id 时新目录优先。匹配继续支持 `keywords / keywordGroups / regex / contextualRegex + contextRegex`。当前选中的 Provider（含自定义 API）只接收空历史、新线程、最小本轮工作区摘要及选定动作，使用 `response_only` 禁工具推理；受控 collector 拒绝工具事件、错误和超限输出，并传播父取消及消费端取消。只有有效 JSON 且仍位于已选动作边界才由外层执行一次；无效、报错、取消、超时不得执行预设 fallback。外层重新消费 `TurnWorkspacePlan` 并验证 MCP cwd 的物理范围，配置全局根和默认 Unity 目录不进入 Prompt 或本轮工具根；产物目录只单独授权给产物动作。携带真实附件的请求保留普通 Provider 链，避免捷径丢失输入。生产 `resolveProvider -> manifest wrapper -> Hub -> custom API -> MCP` 的本机真实 HTTP 集成已覆盖一次执行、产物与用量；未触碰生产模型或平台。
- 本地 CLI 的 classifier、response_only、JSON 工具规划和终答整理统一使用 `buildRestrictedCodexExecArgs`，禁用工具特性、读取用户配置和项目文档，且不传附加目录或图片。受限进程使用 `CTI_HOME/runtime/codex-restricted/local-cli` 独立 Home 与环境变量白名单，不继承飞书等无关凭据或官方登录；真实夹具子进程已检查启动参数、cwd、Home 和环境。该约束不替代 Shell/MCP 的操作系统隔离验收。
- `McpBridge` 的 HTTP initialize/initialized、能力发现和工具调用，以及 stdio 请求，统一接受 `McpOperationOptions.signal/timeoutMs`；默认单次传输预算 30 秒，显式预算限制在 1 毫秒至 10 分钟。Unity 项目探测也传播同一父取消。manifest 外层、本地 JSON 工具循环与 LocalAgent 的直接调用/能力查询传播真实回合信号，Ignis 等待使用专门预算。取消或超时中断 HTTP 请求，stdio 则释放等待者和 timer 并终止真实进程树；取消前已开始的远端动作仍可能完成，结果不得解释为远端回滚。自动 session 刷新重试只用于 `tools/list / resources/read`，`tools/call` 的会话错误不再触发重放。真实本机 TCP 夹具已覆盖各阶段断开与零重放，Windows stdio 夹具已核验 Node 后代进程退出。服务启动/健康检查、直接 Shell 及平台自身任务撤销仍需独立收口。
- 本地 CLI agent 环境会清理 `OPENAI_API_KEY`、`CODEX_API_KEY`、`CTI_CODEX_API_KEY` 和 `CTI_CODEX_BASE_URL`，避免本地模型任务意外继承付费侧凭据。
- 本地 CLI agent 默认追加 `--ignore-user-config`，避免桌面 Codex 插件、远程同步或全局 provider 配置干扰本地模型；需要继承用户配置时可显式设置 `CTI_CODEX_LOCAL_IGNORE_USER_CONFIG=false`。
- `codex exec --json` 的 JSONL `turn.completed.usage` 会汇总进 `WorkflowRun.tokenUsage`；`WorkflowRun.execution.provider` 记录 adapter id，例如 `ollama` 或 `lmstudio`。本地 Codex CLI 子进程有整轮超时保护，默认 5 分钟，`CTI_BRIDGE_PROCESSING_TIMEOUT_MS>0` 可覆盖，`<=0` 可显式关闭；Windows 下超时或 abort 使用进程树终止，避免只杀 `cmd.exe` 而留下 `node codex.js` / `codex.exe` 僵住会话。
- 本地 API 的 `local_read_required`、`tool_required` 和 `artifact_required` 任务会优先进入 JSON 工具协议；当用户原文和 manifest 足以安全推断出只读目录/文件/搜索、显式 shell 命令、已注册 MCP tool action、已注册 Unity MCP `execute_code` 别名或已注册产物工具时，runtime 会先生成确定性 `tool_request`，并跳过 MCP `tools/list` schema discovery，避免已配置动作为了“补 schema”先触碰外部 MCP 服务；只有无法确定工具动作时，才会把相关 MCP schema 和可用工具目录注入给本地模型，要求模型输出 `{"action":"tool_request","tool":"list_dir|read_file|search_files|shell|shell_artifact|mcp_call|unity_mcp_execute_code","args":{...}}`。`config/action-manifests.d` 的工具匹配支持普通 `keywords/regex` 和上下文匹配 `contextualRegex + contextRegex`：前者用于“Unitymcp 截一个 Game 图”“桌面截图”等明确请求；后者用于“截个图给我”这类短句，只有当前工作区、system context 或绑定上下文命中 Unity/Assets/ProjectSettings 等语境时才会选中 Unity Game View 截图动作。runtime 始终验证工具名、参数、允许根、MCP manifest 和产物路径后执行工具，并把真实 `JsonToolResult` 回填到下一轮规划上下文；如果首个结果只是搜索、读取或列表，且原始意图仍需要执行动作，模型可继续基于返回的真实 path/id/name 规划下一次 `tool_request`，最多执行受控多步工具循环。执行期间 runtime 会发出 `progress` SSE 事件，文案由本轮 `ExecutionRequirement`、工具族、MCP schema 参数和真实 `tool_result` 生成，不输出固定“处理思路 / 执行结果 / 正在组织上下文”模板；例如 `web-search` 会显示实时网页或新闻证据、实际搜索 query 和搜索工具结果阶段。bridge-core 将 provider progress、记忆证据、工具事件和 agent 收口阶段合成为默认开启的 Feishu streaming card “思考路径”预览。等待态卡片只承载用户可见的模型处理路线、依据和阶段结果，不进入最终回复、会话历史或 `cti-final` 结果块。任务完成后同一张 streaming card 会关闭流式模式并更新为结果正文；如果终答文本包含“处理思路 / 执行结果”，收尾卡片正文只保留结果段，可展示的处理思路、依据和通用工具轨迹进入默认收起的“执行过程”折叠面板，由用户手动展开查看。工具动作完成后，runtime 会把用户原文和真实工具历史交给本地模型做终答整理，并封装为 Markdown `cti-final`；该终答允许展示简短用户可见处理路线，但禁止泄漏隐藏推理链、`JsonTool`、`tool_request/tool_result` 协议或原始 MCP JSON。`JsonToolResult` 会按显式产物契约提取真实存在的本地图片/文件路径，成功时优先生成 `cti-final.images/files` 结果块；因此 MCP 截图、桌面截图、导出文件等产物会进入 Feishu 附件发送链路，而不是以普通文本路径结束。
- MCP 查询结果还必须满足用户请求的信息粒度。若用户要求节点名称、路径或对象详情，但工具结果只包含对象 ID、分页游标和计数，没有 `name/path/title/label` 等可展示字段，runtime 会把该轮判为未完成并要求继续读取详情；若本轮没有拿到详情，最终回复必须说明具体阻塞，不能由终答整理模型把 ID 猜成对象详情。Unity `find_gameobjects` 只返回 `instanceIDs` 时适用同一条通用 ID-only 规则。
- 正式 JSON 工具循环最多派发四步。模型计划的只读任务完成真实读取后，后续计划中的严格 `final_response` 可直接作为答复；Runtime 确认隔离清理后即交付，省去重复推理。若第四步成功读取但仍无终答，清理后把有界工具历史交给同一个 Provider 做一次无工具收尾；摘要预算为每步留空间。显式证据不足、非法终态或收尾追加工具均保持未完成。执行、文件生成和附件回执仍有各自门禁。
- 回复风格是独立的展示上下文：控制面板保存的 `CTI_REPLY_STYLE_HINT` 会映射为 `bridge_reply_style_hint`，bridge-core 在 `conversation-engine` 中构造 `replyPresentation.replyStyleHint` 并随 `StreamChatParams` 传给 provider。普通 Codex turn、本地 API 的 Codex CLI turn、外部 API turn 和工具后终答整理层都必须使用同一语气提示；等待态卡片可以展示用户可见处理依据，最终回复必须先判定可见 `intent/state`（`chat / investigate / need_info / done`），查证完成后只回结果，除用户明确要求 walkthrough 外不复述工具流水、路径、命令、内部协议或逐步执行过程。agent 的默认执行姿态是主动完成：可通过安全上下文、附件、reply 元数据、记忆 evidence、manifest 或低风险读/列/检查推进时先尝试，不把可执行请求退回成教程或泛泛拒绝；确实缺信息时只问最小缺口，部分完成时保留已验证进展并说明具体阻塞。这一姿态不改变 Owner/Operator 门禁、平台权限或真实工具证据要求。Feishu 艾特回复必须基于明确姓名、当前消息 native mentions、被回复消息、可能关联上文或唯一群成员匹配来反思应艾特谁；对象含糊时只问最小澄清，不猜测发起人或引用消息作者。控制面板的“回复风格快捷设置”和“自定义整理”都提供就地保存入口；本地 AI 整理只返回可编辑草稿；写配置仍需用户显式保存。
- 记忆检索不再作为最终回复快捷出口。`store.decideMemoryReply()` 仍负责判断显式记忆查询、检索相关命中并构造记忆上下文；即使命中高置信结构化记忆，bridge-core 也会把命中内容转成 agent system prompt，经 `conversation-engine` 和 provider 生成最终回复，再由出站 review 校验。显式记忆回忆的 `MemoryQueryPlan` 会同步传入 `ExecutionRequirement` 分类；这类请求以记忆命中作为证据来源，不因“场景 / 节点”等业务词误触发 Unity/MCP 工具门槛。Feishu streaming card 会展示“判断证据/工具/记忆上下文、检索到记忆、交给 agent 整理”等用户可见处理路线；这些等待态内容不写入会话历史，也不展示隐藏推理链。
- 飞书私聊和群聊共用展示策略，独立教程的模型精简仍只面向符合条件的本人私聊。`isCompactFeishuQuestion` 只影响展示：短问答延迟 12 秒显示轻量等待态，真实工具或进度事件可提前升级。快速、无工具且无结构化交付的普通回答由 `formatCompactFeishuAnswer` 保留正文并附耗时、模型与用量，按一条纯文字投递；代码、表格、长文本、提及及富内容保留原有格式。
- 已开始的进度卡由同一原消息收尾。先显示可核验的当前步骤，完成后正文优先；“执行过程”和“模型与用量”按内容分别折叠，独立完成符只留在页脚。成功教程卡用受控问题标题，避免把第一步挪到标题；失败、中断、部分完成、等待授权和投递失败不得标完成。授权入口必须获得交互卡回执；未确认时撤销本次挑战并提示投递问题，不把授权链接塞进进度卡。历史证据排除折叠用量，原始命令、密钥、内部协议名和未脱敏路径不外发。
- Feishu final card 收口同样受编码卫生约束：runtime 终答归一化、bridge-core Markdown/card 渲染和文档记录都必须保留 UTF-8 中文可读性，不能把内部协议名、乱码占位或旧式模板段落直接展示给用户。CardKit header 是 plain text，标题摘要必须移除原生 `<at ...>` 标签并只保留可见名称，正文再按结构化 mention 渲染原生提及。
- 源码编码卫生由 `bridge-runtime/src/source-encoding.ts` 统一扫描。扫描范围覆盖 bridge-core、bridge-runtime、控制面板和脚本中的运行源码，默认排除 `__tests__`、构建产物和 release；规则检查 UTF-8 BOM、`U+FFFD`、典型 UTF-8/GBK mojibake token、异常长问号串和临时 `if (false && ...)` 分支。检测器样本只能放在 `cti-encoding-allow-start/end` 块内；`source-encoding.test.ts` 和 `scripts/update-architecture-docs.ps1` 使用同一类规则，防止中文回复、卡片文案、脚本输出和运行源码再次带入编码损坏。
- 源码扫描之外，Bridge 最终交付还会在本地附件路径解析后、Answer Review 前调用 Runtime 的 `ArtifactEncodingInspectorHost`。检查返回 issue 或 Host 异常时，回复改为明确的“未完成”，清空 images/files，只展示文件名、ZIP entry 和问题类型，不展示绝对路径，也不再发送原文件；无附件或检查通过时保持原交付行为。
- JSON 工具协议当前支持 `list_dir`、`read_file`、`search_files`、`shell`、`shell_artifact`、`mcp_call` 和 `unity_mcp_execute_code`。runtime 会先把本轮 `requiredToolFamilies` 映射成允许工具目录，例如 `mcp/unity-mcp` 只能规划 MCP 工具，`artifact` 会暴露 MCP/Unity MCP 产物动作和 `shell_artifact`，`shell` 才允许普通命令工具，`filesystem/read/search` 才允许本地读取类工具；模型输出的 `tool_request` 不在目录内时会被拒绝并要求重试，避免 Unity/MCP 或产物任务绕到 shell 假完成。读文件类工具限制在当前工作目录、默认工作区、Unity 工程路径、允许根和 Codex additional directories 内；越权路径、UNC 路径、`.env`、`auth.json`、`config.env` 等敏感文件会被拒绝。`shell` 仅校验 cwd 必须在允许根内，按当前权限模式执行用户明确要求的本地命令，并由 runtime 控制超时、输出截断和日志脱敏。`shell_artifact` 由 `config/action-manifests.d/*.json` 的 `shellArtifact` 块声明安全命令、cwd、超时、产物路径和验证规则；执行后只信任显式 `artifacts/artifactPaths`，避免把命令文本里出现的可执行文件路径误当附件。`mcp_call` 校验 manifest hint、工具名和参数大小后通过 `McpBridge.callTool()` 调用已声明的 MCP manifest；`McpBridge` 保留 HTTP/stdio MCP `tools/call` 的 `{ ok, content, error }` 结果，标准 `isError=true` 或结构化错误字段会映射为 `JsonToolResult.ok=false`，不会增加成功工具证据。
- HTTP MCP 调用由 `McpBridge` 统一执行握手、协商协议 header 与缓存。先校验当前 initialize 回执的 ID、支持的协议版本和 capabilities，再核对 `notifications/initialized` 的空 202；协商完成后可复用带会话 ID 或未分配会话 ID 的握手结果。已有会话只有在 HTTP 404 或同一请求的 RPC 错误码 `-32001` 时认定失效，只读发现和资源查询最多再握手一次；`tools/call` 不自动重放，连接中断也不能证明远端副作用回滚。HTTP 与 stdio 继续共用 manifest 准入，各自校验传输回执。
- Unity Editor 内 C# 执行不走 shell/file 工具。`unity_mcp_execute_code` 会通过 `McpBridge -> Unity MCP -> execute_code` 发送 `{ action:"execute", code, compiler, safety_checks }`，适用于 Unity MCP C# 片段和 `config/action-manifests.d/*.json` 声明的 Unity MCP C# 工具别名；Game view 截图等非 C# Unity 动作使用同一 manifest 目录声明为 `mcp_tool_call`，例如 `manage_camera`。具体工具如何匹配用户文本、调用哪个 MCP tool、传什么参数都由 manifest 配置决定，provider 主逻辑不写死某个工具名或命令。
- 本机数值回环 HTTP Unity Editor 的单张 Game View 路径回包由共享 `TurnToolExecutor` 交接。通过工作区与实际 Editor 项目预检后，只向 Editor 传项目 `Temp` 下的随机目标。`unity-screenshot-artifact.ts` 对照返回的相对和绝对路径，最多另等 5 秒接收本次完整输出，核对普通单链接文件、身份稳定性、16 MiB 字节上限以及 PNG 块校验和结束标记。同一份字节独占写入当前受管产物目录，正式工具结果仅发表受管文件，后续由 Turn Storage 签发本轮登记。取消、缺图、错项目或路径冲突不发布图或重放。Unity Temp 原件留给 Editor 自己管理；显式项目保存、其它截图模式、任意 SDK 路径和远端 Editor 继续走各自边界。实际 Editor 不在本地 AppContainer 内。
- 工具执行成功后，runtime 使用确定性最终化输出目录、文件、搜索结果或命令 stdout/stderr/exitCode，避免出现“工具已执行但用户看不到结果”的假完成；该路径必须有 runtime 或模型提出的 JSON 工具请求和成功工具结果。
- 只有模糊请求才进入本地模型 JSON 规划；如果本地模型没有输出可解析 JSON，runtime 仍只会在能从请求中保守推出只读目录/文件/搜索目标，或用户原文明确给出完整命令时补全白名单工具请求。runtime 规划或兜底补全都会在 workflow 中标记 `jsonToolFallbackUsed=true`，模型自主规划的多步 MCP 调用则保留每一步 `tool_use` / `tool_result` 证据。
- Workflow 摘要会记录 `toolUseCount`、`toolResultCount`、`successfulToolResultCount`、`failedToolResultCount`、`failedToolErrors`、`toolNames`、`evidenceProtocol=json_tool_request`、`requestedTool`、`executedTool`、`jsonToolRetryAttempted`，以及 shell / shell artifact 的 `shellExitCode` / `shellDurationMs`；schema 也预留 `progressCardCreated`、`progressCardFinalized` 和 `progressCardFallbackReason`，供 CardKit 进度卡片状态写入。控制面板在最近 Workflow 与会话运行历程中显示“JSON 工具协议已满足”、工具计数、失败原因摘要和实际工具名。
- 旧键 `CTI_CODEX_LOCAL_FALLBACK_ENABLED`、`CTI_CODEX_FAILURE_FALLBACK_MODE`、`CTI_CODEX_LOCAL_FALLBACK_REASONING_EFFORT`、`CTI_LOCAL_AGENT_MODE`、`CTI_LOCAL_TOOL_CALL_REQUIRED`、`CTI_EXECUTION_REQUIRED_ROUTE` 不再作为运行时策略入口；控制面板也不再读取或写回这些本地 agent 兜底设置。
- 探测状态仍写入 `runtime\local-llm-status.json` 和 `runtime\local-model-capabilities.json`，用于说明本地模型能力，不再触发自动改交官方 Codex。本地轻量路由协议对新请求使用 `use_local_profile` 表示“选择本地模型 profile/source”，旧 `answer_local` 只在解析历史 payload 时兼容并立即归一化；状态统计主字段是 `localProfileHits`，旧 `localOnlyAnswers` 只作为运行副本和旧面板兼容镜像。
- Feishu 轻聊天本地 fast path 使用独立短预算，默认 2000ms，不再继承普通本地推理的 45 秒预算。provider 健康状态按 `kind + endpoint + model` 建立内存熔断：传输、超时或服务错误后默认开路 60 秒，冷却后只允许一个 half-open 探测；开路期间直接切换下一来源。同一轮本地 fast path 已失败时，后续 Codex 自动来源链会排除相同 `local_api`，避免重复等待；Codex fallback 成功也不会覆盖本地服务的不可达状态。
- Codex `auto_failover` 的每个候选都有“首个有效 text/tool/result 事件”期限，默认 2000ms。候选只输出内部 status 或完全不返回时会取消当前 reader 并切换下一来源；一旦产生真实正文或工具事件，就锁定该来源并直接流式输出，禁止在已执行后换源造成重复动作。记忆写入意图分类使用独立 4000ms 预算，超时后回到 bridge-core 既有保守结构化解析。
- 对 `git status`、当前分支、最近提交、暂存区内容、读取文件和搜索文本这类只读且有固定工具计划的请求，Codex 主模型失败后可以走受控本地工具兜底；该路径由 runtime 自己执行 shell/read/search，不让本地文本模型编造结果，也不承接写入、Unity/Blender/MCP 多步编排或高风险动作。
- 对 `artifact_required/tool_required` 且匹配受控 manifest 的请求，`manifest-codex-provider.ts` 使用无工作区挂载、禁工具的 `response_only` 推理规划，外层 Runtime 是唯一动作执行方，并复用本轮 `TurnWorkspacePlan`。Provider 错误、取消、超时、工具事件、无效 JSON 或超出所选动作边界时失败关闭，不执行预设 fallback。真实附件保留普通 Provider 链；正式 JSON 工具循环根据实际工具结果整理终答，不能把模型失败转成未经规划的执行。
- MCP 运维小活：状态、启动、停止、工具列表、显式 HTTP tool call。`hybrid` / `codex_only` 模式下这些请求先交给 Codex 主链路；本地 MCP 快路径只在 `local_only` 或 Codex 明确失败后的受控兜底里执行。
- Ignis 创意生成快路径：原画、生成图、视频、模型、canvas、file_id、turn_id 的提交和查询。
- 本地快路径在进入 Ignis、MCP、本地执行器前，统一先做“询问 / 操作”判定；歧义默认按询问处理，只允许只读查询，不直接触发生成、启动、停止、写入或 `git pull`。
- 所有 fast-path handler 在触碰 MCP manifest、启动服务、调用工具或执行本地计划前，都必须重新做 intent preflight；旧 MCP 快路径入口也委托到同一套判断，避免绕过新版规则。
- Ignis 的“最近几次 / 历史 / 整理成列表”优先走历史列表意图，不再因为出现 “Ignis + 检查” 就误落到状态检查。
- Ignis 状态、安装、配置、工具列表类问题不进入生成接口；只有明确创意生成意图才提交任务。
- MCP 快路径只在明确动词下才执行启动、停止、重启和显式 tool call；只说“看看 MCP”时默认返回基于合并 manifest 的动态状态/帮助，不自动操作任何 MCP，也不维护硬编码入口列表。
- Unity/Blender 场景、节点、Prefab、模型、截图、导入导出这类实际工作即使写了 `unitymcp` / `blendermcp`，也不允许被本地 MCP 状态快路径抢答，必须回到 Codex 主脑做正式工具编排。
- 历史本地执行器仍保留只读规则和 sandbox 工具边界，但不再作为普通飞书消息的最终回复 provider；需要使用本地模型时由 Codex agent 切换到 `local_api` 模型来源后继续执行。
- `关机`、`shutdown`、重启机器等系统级动作现在直接标记为高风险请求，不允许走本地省流路径。
- 对 Unity、Blender、MCP、仓库、文件、图片和历史这类可执行请求，回复契约要求“解决问题优先”：必须基于真实工具结果、真实命令结果或明确阻塞原因回报；不得用通用教程、占位表格或示例脚本替代执行结果。
- 对已经明确提到 `unitymcp`、Unity、Prefab、场景或对象名的具体工具任务，Codex / 本地 Agent 失败后的用户可见回复不能再要求用户“指定 MCP 入口”或返回 MCP 入口列表；出站收口会把这种伪澄清改写成未完成阻塞说明。
- Codex/MCP 执行链失败时，Unity/Blender/MCP/文档等需要真实工具输出的任务默认返回确定性 `未完成 + 阻塞原因`，不再降级给本地模型生成教程。自动切换只覆盖模型/API 层失败；MCP 状态类问题在失败兜底里会读取 suite manifest 与用户 overlay，并用 `codex mcp list` 判断 stdio MCP 是否已注册，已注册但未握手时显示“待 Codex 会话握手时加载”。
- Unity 截图/预览任务要求当前轮真实刷新或截图产物；如果 MCP 握手、场景刷新或截图阻塞，回复必须文本说明阻塞，不得从历史 capture 目录挑旧图回传。Unity HTTP MCP 的裸 `/mcp` 406 响应视为服务已响应但握手头不完整，后续应使用 `Accept: application/json, text/event-stream` 和正式 MCP initialize/list-tools 流程确认工具可用性。
- bridge runtime 会为 Codex 主 profile 使用独立 `CTI_CODEX_HOME`，同步全局认证和共享资源时剔除全局顶层 `model = ...`、`features.*` 和默认的 `mcp_servers.*`，避免本机 Codex UI 的模型配置或离线桌面 MCP 拖垮飞书 bridge。只有显式设置 `CTI_CODEX_INHERIT_GLOBAL_MCP=true` 时，bridge Codex 才继承桌面全局 MCP 配置；运行版通过 `CTI_CODEX_MODEL_SOURCE=official|local_api|external_api` 选择官方 Codex、本地 API 或外部 API 作为主模型来源。外部 API 继续使用 `CTI_CODEX_BASE_URL`、`CTI_CODEX_API_KEY`、`CTI_CODEX_MODEL`、`CTI_CODEX_PASS_MODEL` 和 `CTI_CODEX_REASONING_EFFORT`，本地 API 复用 `CTI_LOCAL_AI_*`。
- bridge runtime 通过外部 `@openai/codex-sdk` 启动 Codex CLI 子进程；该 SDK 版本必须跟进当前 Codex CLI 状态库 schema。live 同步流程会在复制源码和 package 后检查并安装所需 SDK 版本，避免旧 SDK 读新 `CODEX_HOME` 状态库时直接退出。
- Ignis 生成类任务提交后会等待完成并下载可回传资产，最终回复走 `cti-final`，避免向飞书裸发 CLI JSON 或大段技术字段。
- Ignis 仅在“该/这张/刚才/上一版/继续”等明确引用时复用上一轮 session 和参考图；普通新生成请求默认新开会话。
- Ignis 产物由 Runtime `ignis-asset-download.ts` 验证固定 HTTPS CDN 文件 ID，不跟随重定向。完整响应按实际字节流入本轮独占目录；默认最多 8 件、单件 128 MiB、合计 256 MiB、整批 60 秒。父取消不登记半文件，候选附件还受飞书单文件上限约束。
- `isolated-asset-export.ts` 只接受本轮受管的 Ignis 模型以及受信工具清单中 `blender` 的固定 `blender.exe` 入口。转换器复用 AppContainer 原生 owner，以空的只读目录启动，按 Hash 投影完整工具依赖、固定 Python 脚本和模型。Runtime 校验 FBX/PNG 文件头、路径与大小，并按逐项字节 Hash 验证 ZIP，不向宿主解包。命令 Job、profile 与副本清理回执齐全后，在受管产物目录按原相对路径保存并复验后登记。Blender 的 FBX 纹理和视频引用只写包内相对路径。缺配置或失败时保留原始文件，报告转换未完成。Blender 4.5.15 已在真实 AppContainer 验证 GLB、内嵌 GLTF 及两类输出，真实飞书交付待验收。
- 本地模型默认仍使用 Ollama，默认地址 `http://127.0.0.1:11434`，默认模型 `qwen2.5-coder:7b`；也可以通过 `CTI_LOCAL_AI_KIND`、`CTI_LOCAL_AI_BASE_URL`、`CTI_LOCAL_AI_MODEL`、`CTI_LOCAL_AI_API_KEY` 和 `CTI_LOCAL_AI_TIMEOUT_MS` 切到 LM Studio、vLLM 或其他 OpenAI-compatible Chat Completions 服务。旧 `llama.cpp` server、GGUF 路径和 `127.0.0.1:8080` 默认地址不再是运行来源。
- 兼容 HTTP 端点由 Runtime `model-api-endpoints.ts` 统一构造：服务或网关根补 `/v1`，显式版本根与完整 `chat/completions / responses / models` 地址复用原根，保留网关前缀与查询参数，拒绝非 HTTP(S)、内嵌用户名/密码和 URL 片段。模型目录从同一根派生；推理和凭据能力绑定使用选定的完整端点。Ollama 原生 `/api/tags` 和 Codex SDK 保持独立适配。请求禁止自动重定向。
- `ModelApiTransport.complete` 将父回合 signal 与请求期限传播到实际 fetch 和响应体读取，取消与超时使用独立错误码；路由、回答、执行规划、轻聊和兼容工具终答均复用，`OllamaProvider.complete` 另外保留轻聊文案门禁。Hub 的用户取消不计入服务故障或熔断，不触发模型切换，观察到的 Workflow 收口为 `cancelled`，不排队重试。2026-11-18 的本机 HTTP fixture 验证真实配置往返、中文、Bearer、模型、用量、请求头/响应体阶段取消、超时、重定向拦截及 Hub 取消，不代表外部模型能力或 OS 隔离验收。
- 2026-11-18 本机原生沙箱探测：`:workspace` 能启动受限命令；当前默认 Windows 后端拒绝 `:root=deny` 的严格只挂载策略，显式 MXC 返回当前执行器不可用。专用夹具未被改变；不能把命令启动成功当作越界禁读或完整隔离证明，也未修改系统沙箱配置、安装后端或启动生产 Bridge。
- 同日补充实际边界探测：裸 `:workspace` 允许修改工作区外、同属系统临时范围的兄弟夹具，并可连接本机 TCP；显式把临时范围设为只读、仅本轮工作区可写且 `network.enabled=false` 后，工作区内写入成功、兄弟夹具写入被拒绝且前像保持，仍可读取兄弟文件和连接本机 TCP。此结果只描述专用本机夹具，不证明其他路径或公网行为；该后端不能据此验收为严格禁读/禁网络的通用执行宿主。`wsl.exe --status` 返回 50 且无可读输出，不能据此断言已安装发行版可用。未更改系统配置或安装组件。
- 扩展目录会把 `qwen3-coder-next:latest`、`qwen3-coder-next:q4_K_M`、`qwen3-coder:30b`、`qwen3-coder:30b-a3b-q4_K_M`、`qwen3-coder:30b-a3b-q8_0`、`qwen3:14b`、`qwen3:30b`、`qwen3:32b`、`qwen2.5:32b` 标为本地工具候选，安装后仍必须先跑工具探测；默认 `qwen2.5-coder:7b` 定位为文本、总结和保守兜底，不宣称可稳定执行工具。
- 设置页“执行器与模型 → Codex → 模型设置”中的本地 API 通过模型目录读取当前服务实际提供的候选，选择后可保存并重启 Bridge。用户仍可手动输入模型名；扩展目录用于安装管理，不替代当前服务的可用性查询。
- 设置页的“自动识别可用模型”复用 `codex.modelCatalog.list/refresh -> CodexModelCatalogGateway -> codex-model-catalog-cli` 只读链路，按已保存的服务配置分别读取官方 Codex、外部兼容 API 或本地模型目录。浏览器通过 `@codex-im-suite/contracts/panel-settings` 共享类型消费候选；自动识别偏好只在浏览器保存，查询和选择不自动改写模型配置，服务地址变更须保存后重新加载。
- 截至 2026-06-05，`settings.saveAndRestartBridge` 会先保存 `CTI_CODEX_MODEL_SOURCE`、`CTI_CODEX_ROUTING_MODE`、`CTI_CODEX_API_FALLBACK_CHAIN` 和 `CTI_LOCAL_AI_*`。如果手动来源是 `local_api`，或自动切换链包含 `local_api`，宿主会先准备本地 API 后端再重启 Bridge；Ollama 通过 `scripts/local-llm/start-local-llm.ps1` 启动或复用服务并继承模型目录，非 Ollama 本地后端只做健康探测并记录状态。
- 扩展页的 Ollama 模型安装走控制面板后端 job：`extension.model.install.start` 启动 `ollama pull`，`extension.installJobs` 轮询进度，`extension.model.install.cancel` 暂停当前拉取，`extension.model.remove` 执行 `ollama rm`，`extension.model.use` 写入本地模型配置并重启 Bridge。模型目录通过 `CTI_OLLAMA_MODELS_DIR` / `OLLAMA_MODELS` 持久化，受控启动的 Ollama 进程会继承该目录。

兼容 API 接入不代表以下业务能力已完成真实验收：

- Unity / Blender / MCP 多步编排及截图、渲染、导入、场景操作必须有已配置的工具 schema、真实目标和执行证据；本机 HTTP fixture 只证明共享循环接线。Ignis 专用转换入口已验证官方便携 Blender 在 AppContainer 转换合成资产，Unity 2022.3.27f1 在独立临时项目成功导入并绑定包内贴图。该验收不覆盖 Unity MCP、现有项目或真实飞书。手工脚本不作为自动回退入口。
- 飞书文档创建依赖索引 Host、平台权限和资源授权。adapter 的 `deleteDocument` 仅提供 Docx 回收站删除传输：只接受文档 ID，验证平台结果，未知结果不自动重放；尚未新增聊天删除动作，不能把底层方法与索引移除能力当作已接通的 Owner 授权删除主链。
- 兼容 Chat Completions 可独立启用已准入图片、UTF-8 文本和 PDF 附件。飞书按受控下载的文件字节识别 PDF 标记，Runtime 复核规范 Base64、原始字节量、ID、文件头尾及单件/合计预算。PDF 使用合成名称随本轮消息发送，不发原名、磁盘路径或 URL；Hub 只准入手动指定的兼容 API，任何不匹配、拒绝或受限推理都不给出附件回执、不转其他服务。输入回执只证明成功请求带有真实字节；PDF 页面内容由端点处理，不代表 Bridge 解析或核对了页面。复合任务继续走原生隔离工具和独立工具/产物证据。
- 项目级复杂重构、长任务恢复和 Shell 隔离仍需独立验证，不能以模型服务健康或有限步工具循环通过替代。

```mermaid
flowchart TD
  Request[入站请求] --> Mode{Codex 路由模式}
  Mode -->|manual| Manual[CTI_CODEX_MODEL_SOURCE]
  Mode -->|auto_failover| Chain[CTI_CODEX_API_FALLBACK_CHAIN]
  Manual --> Codex[Codex Provider 与模型来源适配]
  Chain --> Attempt[按链尝试 local_api / external_api / official]
  Attempt --> Codex
  Codex -->|成功| FinalReply[cti-final 结果块]
  Codex -->|模型/API 失败且链内还有来源| Attempt
  Codex -->|任务/工具/权限失败| Blocker[未完成 + 阻塞原因]
  Blocker --> FinalReply
```

### 2.4 统一计划任务

计划任务运行态唯一位于 `CTI_HOME\data\scheduled-tasks`，不属于项目工作区、Agent Home 或记忆库。`bridge-core` 只处理结构化动作、权限、真实飞书证据和交付呈现；`bridge-runtime` 负责时间计算、持久化、slot 幂等、执行、恢复与投递。

**3.0.1 暂停与恢复。** `ScheduledTasksPage` 用 `createScheduleSync` 串行提交，`ScheduledTaskGateway` 和前端都核对任务、期望版本加一和目标启停状态。匹配的回执立即更新该行，随后回读同一运行根的 list/status。冲突只刷新，旧快照不能反盖新状态；未核实前禁用写操作。上次执行和投递不参与启停判定。

**已保存的互动打卡。** Runtime 的 `scheduled-tasks/check-in-host.ts` 校验旧任务并生成卡片，准入时记录 `checkInVersion`。发送要求互动卡和真实消息 ID，不回退为文本。Core 的 `channels/feishu/cards/scheduled-check-in.ts` 按 SDK 事件校验原群、原消息、操作者和当前群权限；Runtime 按运行 ID 摘要读取执行成功且已送达的实例，在查验群成员前后复核版本、范围和时限。单 daemon 的 `check-ins.ts` 按任务与计划槽原子保存真实点击，不以投递或聊天推断打卡。此兼容不开放模型新建打卡或恢复旧版全部历史问答。

```mermaid
flowchart TD
  UI[面板恢复] --> CAS{任务版本匹配}
  CAS -->|是| On[确认启用并回读]
  CAS -->|否| Read[只回读最新状态]
  On --> Tick[调度器按原规则准入]
  Tick --> Card[原群互动卡及消息回执]
  Card --> Click[原生点击与成员复核]
  Click -->|有效且匹配| Ledger[(每轮每人一次)]
```

**历史分叉记录，以下仅描述 0.4 当时的接线。** 截至 2026-11-11，开发版保留 `application/scheduled-task-read-policy.ts` 纯策略，但当前开发主链尚未包含 live 0.4 的互动打卡创建与读取接线；不得将开发版全量同步为该 live 的修复。live 通过同一 Scheduled Task Host 的 `list/history` 和持久化 `check-ins` 读取真实点击记录，再由当前渠道解析参与者名字，将受控统计交给 Provider。普通“查打卡记录”和含打卡对象的质疑追问也要读取该账本；考勤与混合修改请求保持原路由，聊天历史未命中不能代替账本查询。Host 读取失败与成功零条必须分开呈现，新鲜账本证据优先于旧助手失败结论。最终打卡查询正文由同一纯策略生成，并在 Manager 的模型候选入口收口；模型仍经过原有回合，但不能再把账本改写为提醒计划或宣称没有姓名。本月按任务时区计算，输出总人次、参与者次数、最近一轮和最多 12 个有打卡时间段的明细；“现在谁打卡”只展示最近轮次的真实名单，姓名未解析时保留人数并明确说明。

此分叉场景的纯策略修复由 `scripts/sync-live-skill.ps1 -ScheduledTaskReadPolicyOnly` 受控窄同步：先构建策略与候选 runtime 并检查语法，保存 plan、前像与候选 hash；仅在 Bridge/supervisor 停止且所有 live 基线 hash 未变时，使用 `-PreparedReadPolicy <plan.json>` 原子替换策略源码、对应 Core JS/map 和已知 runtime 模块。此模式仅额外调整已验证 live Manager 源码/JS 的策略 import 和最终候选收口行，以及 daemon 中相同收口行；未知或重复接线拒绝应用，其他代码字节保持原样。失败回滚已写文件并保留前像；独立 `read-policy-deployment-receipt.json` 记录部署范围，不修改全量 `.suite-release.json`，不触碰任务数据、SDK、配置或面板。后续全量发布前仍需解决源码分叉。

```mermaid
sequenceDiagram
  participant User as 飞书用户
  participant Core as bridge-core
  participant Host as Scheduled Task Host
  participant Store as 原子 Store 与运行账本
  participant Executor as notify / agent_turn / controlled_tool
  participant Feishu as Feishu Delivery

  User->>Core: 自然语言或卡片 callback
  Core->>Core: 重建 actor、chat、session 和权限证据
  Core->>Host: cti-scheduled-task / cti-reminder
  Host->>Store: 保存任务并计算 nextRunAt
  Store-->>Host: taskId、version、state
  Host-->>User: 任务确认卡
  Host->>Store: 到点按 slotKey 准入运行
  Host->>Executor: 执行动作
  Executor-->>Store: executionStatus 与 deliveryPayload
  Store->>Feishu: 独立投递
  Feishu-->>Store: deliveryStatus
```

关键约束：

- `notify` 发送固定内容；`agent_turn` 每次运行重新生成结果；`controlled_tool` 只调用 Runtime registry 中 Owner-only 的受控工具。
- 同一计划槽使用稳定 `slotKey`，运行记录保存执行状态、投递状态和恢复信息。Bridge 重启后只恢复可证明安全的运行；未知副作用不自动重放。
- 执行成功但飞书投递失败时保存原 delivery payload，只重试投递，不重新运行 Agent。
- `agent_turn` 的绑定工作区每次重新解析，不可用时失败关闭。`workspaceMode=none` 会为当前回合创建只读临时空白沙箱，构造唯一 `TurnWorkspacePlan` 并传给所有 Provider；沙箱不挂载注册项目、`CTI_HOME`、记忆库或上传缓存，回合结束后立即清理，因此不会回退默认 cwd。
- `scheduled-task-cli.mjs` 提供 Store 级 list/get/pause/resume/delete/history/status 和旧 direct reminder 迁移，向控制面板 Gateway 输出纯 JSON。同一运行根的在线 Bridge 提供 run-now/cancel-run，面板按 capabilities 开放；retry-delivery 仍禁用。
- 旧 `data\todos\direct-reminders\*.md` 只读兼容；迁移默认 dry-run，Apply 前检查 Bridge/watcher、校验 source hash、备份、冲突不覆盖并写迁移清单。新提醒不再进入记忆 Markdown。
- `extensions/skills/manage-codex-im-scheduled-tasks` 只指导 Agent 选择动作和协议，不直接操作 Store 或飞书 API；`config/skills.d/manage-codex-im-scheduled-tasks.json` 把它注册到控制面板和统一 Skill 生命周期，避免源码存在但运行入口不可发现。

## 3. 核心包职责

### 3.1 packages/bridge-core

核心职责：

- Channel adapter 抽象。
- Feishu/Lark 适配器。
- 消息路由和 session 绑定。
- 权限请求和高危操作门禁。
- 飞书 Markdown/card/image/file/reply 发送。
- 图片出站只使用当前回复显式给出的图片路径：`cti-final.images` 或当前可见文本中的本地图片路径。出站层不再扫描最近 assistant 历史消息补发旧图，避免截图/预览任务失败时把历史截图误当成当前结果。
- 最终结果块解析和出站收口。
- `cti-scheduled-task` 动作块解析、可信飞书目标/actor/session 重建、权限门禁和伪完成拦截。
- `cti-reminder` 与 `/remind` 低风险单次提醒兼容，并优先转换为统一 `at + notify` 计划任务。
- `cti-direct-message` 动作块解析、Feishu 私发/跨会话目标解析、owner 二次确认、发送请求转交和伪完成拦截。
- 运行审计落盘。

关键能力：

- Feishu 群聊原生 reply。
- 群聊 reply 只表示引用消息，不自动 @ 提问人。已有结构化 `cti-final.mentions` 仍必须与真实 mention evidence 求交集，模型不能自行创造 ID。对于没有结构化 ID 的显示名执行请求，bridge-manager 先从当前用户原文提取明确目标，用 adapter inspector 对当前群官方成员/机器人 evidence 做 Provider 前只读预检；最终交付再由 FeishuAdapter 唯一解析，Agent 是否主动写出裸 `@显示名` 不再决定平台查询是否发生。用户未明确要求执行、模型单方面出现名字、题面/引用/说明中的裸 @、历史名字、广播和关系描述不会触发 resolver。未命中、歧义或平台查询失败时只移除未验证的 `@` 标记、追加未投递状态，保留正常答案、Markdown 模式和附件。
- “怎么 at / 为什么 at 不了 / at 后不回复”这类解释或诊断型 mention 问题不会触发原生 mention 发送，正文中的 `@名字` 只作为示例或问题对象展示；其他普通出站文本同样不走 resolver 快捷解析。
- Feishu mention 规则不得写死某个机器人名或现场玩法词。紧凑称呼句只使用 adapter 当前助手身份、本轮 `feishuBotWake.alias` 或原生 @ 作为唤醒证据；流程规则、步骤说明、等待别人点名、未来“我会/主持人会/参与者会 @”和“一个/某个/另一个/你们/成员/机器人”等泛指目标只作为上下文交给 agent，不触发 native mention 补全、resolver/inspection 或假 @ 拦截。
- Feishu 私发和跨会话发送走 `cti-direct-message` 受控动作：模型只声明目标和正文，bridge-core 校验用户原文与动作目标一致的明确授权，FeishuAdapter 复用 mention 候选解析为唯一用户 ID 后调用平台一对一发送；“我 / 本人 / 发起人 / 发送者”会解析为本轮 sender ID，成员列表不可用时也能给当前发送者私发，但不会把群名当人名。name-only `targetType=user` 仍属于普通人员私发；只有声明 `targetId/chatId/sessionId` 或 `targetType=chat` 的跨群、跨会话或按 ID 发送才升级为 owner-only，并在源会话展示目标名称、类型、平台 ID 和确认卡。私发表情包只能消费 bridge 本轮基于真实候选附件签发的 `VerifiedMediaAction`，以 `msg_type=sticker` 发送；用户文字、模型 marker 或未验证 file_key 不能单独授权媒体。确认卡和源群结果不回显待发送正文，目标不唯一、确认过期、非 owner 点击或 resolver 不支持时只返回未完成。
- 群聊 mention 判定优先使用事件 `mentions`，事件缺字段时再解析正文里的飞书 at 标记，避免“已 @ 机器人但消息未入会话”。
- 飞书富文本默认走卡片；满足短问答展示条件时走一次纯文本投递。
- Feishu streaming card 等待态只展示当前一步用户可见思考动作：卡片正文由彩色阶段标题、灰色小字正文和通用阶段轨迹组成，随着模型/provider progress、记忆证据、工具事件或收口阶段刷新，不累计历史步骤，不写入最终回复或会话历史。允许展示经过改写的“处理思路 / 依据 / 正在识别或核对的对象”，但必须过滤工具名、路径、命令、`JsonTool/tool_*`、MCP 原始事件和 `agent` 内部结果块；当 provider 已给出安全且更具体的进度内容时，不用“正在回复...”这类泛化文案遮住它。
- Feishu streaming card 会在 adapter 侧做增量刷新：每个新思考动作先显示题头，再逐步补齐灰色正文，形成可见的打字机效果；如果下一步到来，会取消上一轮增量刷新并切到新内容。
- streaming card 的传输状态与业务结果分开判定：provider 正常结束不等于任务完成。最终可见正文明确以“未完成 / 失败 / 阻塞 / 已拦截 / 无法完成”开头时，bridge-manager 会用 `error` 收尾并把 continuation 状态记为未完成；`buildFinalCardJson()` 还会从可见正文二次校验，统一使用红色 header 和 `×` footer，避免紫色完成卡包裹失败结果。
- `FeishuTurnActionRegistry` 只接受可信回合签发、已绑定平台卡片消息 ID 的一次性随机键。原生回调核对卡片、聊天和点击人；`feishu-turn-actions.ts` 再验原消息、当前会话、角色、工作区及群限制。取消键最多 60 分钟，只停止对应活动回合；补交键最多 15 分钟，发送结果未知时换发最长两分钟的确认键。超时、重复、跨群、跨用户或进程重启均不能恢复操作权。
- Runtime 的 `feishu-delivery-action.ts` 只为失败且可补交的文件或图片计划签发手机操作，排除未确认的云副作用、旧交互卡和一次性媒体动作。入队前比对原身份、投递计划与分项状态；worker 领取后在两分钟内核验进程内批准、当前权限和重开的 outbox，再由既有 Journal 核验路径与字节，跳过已确认项。持久化的 `requestedBy=feishu_card` 不能单独授权，补交不重跑 Agent。
- Feishu adapter 启动时会通过 `/bot/v3/info` 读取机器人身份，保存 `open_id/bot_id` 用于 mention 识别，并提取 `name/app_name/i18n_name` 作为本通道的助手显示名。bridge-core 会把该显示名作为高优先级 system context 注入本轮 provider，并放在 system prompt 前部，避免 provider 截断长系统提示时丢失渠道身份。用户问“你是谁 / 自我介绍”时，机器人以飞书应用名作为自己的名字，`Codex` 只作为底层执行引擎说明，不再默认自称 Codex。普通聊天、自我介绍、问候和确认不再走 bridge-core 本地硬编码秒答，而是统一进入配置的 provider/API 模型，由模型结合通道身份和上下文生成回复。
- Feishu 群聊和其他共享会话仍按 session lock 串行处理普通消息；截至 2026-06-05，如果同一 session 已有未完成请求，新消息入队时会先发送一条可见确认，说明上一条还在处理且会按顺序继续回复。这条确认不替代最终回复，也不改变 provider 执行顺序。
- Feishu 文本、Markdown card 和 streaming final card 出站都支持通用 reaction hint：普通文本或最终结果开头的 `[表情]` 会先尝试转成被回复消息上的原生 reaction，再发送或渲染剥离 hint 后的正文；对于 `[微笑]`、`[赞]`、`[OK]`、`[BULL]` 等已知 hint，即使 reaction API 不可用、权限失败或没有可回复的源消息，也会剥离 hint 并用对应 Unicode emoji 作为可见兜底，避免把 `[微笑]` 这类内部发送指令展示给用户。未知 reaction 类型失败时保留原文，避免吞掉用户本来想发送的括号文本。provider prompt 会提示模型只在轻量聊天、确认、问候、表情包接话等场景偶尔使用 Feishu 原生 reaction hint，并必须按实际意图选择；不能把 `SMILE` 当默认表情，语气中性、正式、阻塞或不明确时应不加表情。
- Feishu reaction hint 不再由 adapter 内硬编码别名表维护。开发版 catalog 位于 `config/feishu-emoji.d/*.json`，`suite.manifest.json` 声明 `config.feishuEmojiCatalogDir`，live 同步脚本会复制到运行版 `config\feishu-emoji.d`；每个条目声明 `emojiType`、中英文别名、语气/意图和 Unicode fallback。adapter 加载 catalog 后解析 `[微笑]`、`[火]` 等别名，也允许合法的未知 `emoji_type` 透传给飞书 API；出站成功/失败和入站 reaction 事件会写入 `CTI_HOME\data\feishu-emoji-profile.json`，按 chat/user 统计偏好，再通过 `getEmojiPresentationPrompt()` 注入轻量聊天 prompt。profile 只影响表达选择，不作为工具执行证据，也不能覆盖正式工具结果、阻塞或安全回复的收口规则。
- Feishu 入站 `sticker` 表情包消息会先按 `file_key` 记录到记忆仓库 `data/im/feishu/stickers/stickers.json`。adapter 通过独立 `FeishuStickerMediaCache` 优先复用记忆仓库 `data/im/feishu/stickers/media` 中已经存在的同 `file_key` 图片；没有 media 时会用当前消息资源做一次图片获取尝试，成功则按文件头嗅探真实 MIME，并以 `.png/.jpg/.gif/.webp` 等真实扩展名写入 media，再作为 provider 的视觉语气参考，让模型判断情绪、态度或玩笑语气后直接接话，但最终回复不能写成“图片里是……”的说明报告。资源获取失败时在该 sticker 记录上写入 `mediaDownloadFailedAt/mediaDownloadError`，同一资源会进入 15 分钟冷却；冷却期内不重复请求，期满后可由后续消息再次尝试，避免永久放弃仍可恢复的图片。记忆 media 命中或本轮下载成功时标记 `messageKind=feishu_sticker_image`；没有 media 时退回 `messageKind=feishu_sticker_unknown|feishu_sticker_known` 和 `raw.sticker.fileKey` 元数据。历史同步只登记 `msg_type=sticker` 的 `file_key`、消息来源和水位，不批量下载媒体；对于旧本地索引中只有 `[sticker]`、没有 `file_key` 的记录，系统不会伪造图片内容。用户显式要求发/回表情包时只能复用已有可信语义；若可信候选缺媒体，最多补取一个已验证候选并缓存，不能扫描工作区、批量回捞历史或只凭 `file_key` 猜图案和意图。
- Feishu 出站 sticker 仍由模型返回的 `[表情包]` / `[表情包:别名]` hint 触发，adapter 只复用记忆仓库 `stickers.json` 里真实存在且未禁用的 `file_key`；裸 `[表情包]` 会优先通过名称、描述、意图、语气、用法、示例和避用场景与当前回复语义匹配后选择。语义分词会对中文轻聊天助词做通用归一化，例如把“啦 / 喽 / 咯”按“了”的语气变体参与 n-gram 匹配，使“来啦来啦”和“我来了”这类同义表达先命中语义候选。显式“发/回/随便来个表情包”请求会额外把候选图片交给 agent，并要求返回隐藏 `cti-sticker-candidate-analysis`：其中 `annotations` 是基于本轮候选图片的看图语义，`selectedFileKey` 只在图片语义适合当前请求时填写。bridge-manager 只接受 `attachedFileKeys` 白名单内的候选，且要求看图 annotation 同时具备有效置信度、达到自动发送门槛、包含具体画面/情绪/用途/语气语义，才会补精确 `[表情包:file_key]`；模型幻觉出的未附加 `fileKey`、缺少语义 annotation、缺置信度、低置信视觉标注、只有“表情包/用于聊天”这类泛词或不可读图片不会触发精确发送。FeishuAdapter 也会对模型直接输出的精确平台 `file_key` 做同一可信语义校验：该 key 必须存在于本地表情包库，且来自带置信度的视觉语义或人工审核语义，不能用未核验用户解释、source-less 旧语义、泛泛语义或低置信标注绕过。若这是用户明确要求“发/回/来个表情包”后由 bridge-manager 补出的轻量 hint，且剩余回复文本太泛导致没有重合命中，adapter 只允许从已有可靠语义档案且未被 `avoidWhen` 排除的 sticker 兜底选择；不会在缺少可靠语义时按最近或高频候选轮换，不能伪造别名或 file_key。
- Feishu 普通图片如果没有附带文字指令，bridge-core 不再把 provider prompt 写成 `Describe this image.`。图片-only 消息会被视为一种对话消息载体，模型需要先结合图片内容和会话上下文推断用户的沟通意图与期望动作，再回应这个意图；只有用户明确要求描述/转写时才做纯 OCR、标题化或图像说明。如果真实意图仍不明确，才问一个简短澄清问题。
- Feishu P2P 私聊 WS 可能漏事件，adapter 会通过历史轮询恢复新消息；恢复消息必须保留 `root_id`、`parent_id`、`thread_id` 和 `upper_message_id` 等 reply 元数据。若用户回复上一条图片、文件或富文本图片继续提问，adapter 会用这些元数据补取被回复消息附件，并把原图作为本轮 provider attachment 传入模型，而不是只给当前文本。
- Feishu `sticker` 入站会同时写入结构化 `messageKind=feishu_sticker_image|feishu_sticker_unknown|feishu_sticker_known`，并且只在有可信历史档案时把 `label/description/intent/tone/aliases` 作为事实参考上下文注入。可信档案必须来自人工审核或带有效置信度的视觉标注，并且不是泛泛“这是表情包”语义；source-less 旧档案、缺置信度视觉档案和用户解释只作为“待核验历史语义线索”注入，不能标成 known。`ExecutionRequirement` 和 `ReplySurfaceMode` 优先识别该结构化事件，表情包消息按轻量聊天处理，不会因为说明文本里出现“图片 / 图案 / 下载”或 adapter 复用了记忆 media 附件而误触发 `artifact_required` / workflow card；真正图片附件、截图、Unity/MCP 和文件产物请求仍按原有证据门槛执行。
- 记忆仓库中的 `stickers.json` 支持表情包语义档案字段：`label`、`description`、`intent`、`tone`、`usage`、`avoidWhen`、`examples`、`annotationConfidence`、`annotationSource`、`annotationVerifiedAt` 和未核验 `userAnnotation`，并向后兼容 `disabled`、`disabledReason`、`lastEditedAt`。用户回复某个表情包，或紧接着用自然语言说明“这个表情包表示/叫/意思是/适合用于...”时，adapter 只把名称、含义、语气和适用场景写入 `userAnnotation` evidence；其中原生 reply 必须精确指向已记录的 sticker 原消息，不能在回复机器人卡片、普通文本任务或其他消息时退回“最近未标注表情包”；无 reply 的说明必须显式出现“表情包 / 表情 / sticker”，普通“这个群是干啥的 / 这个项目是...”这类任务句不进入 sticker 学习链。如果本地已有 media，会把该图片作为本轮附件交给 agent 视觉核验。只有 `annotationSource=vision` 的看图标注或 `annotationSource=manual` 的人工审核语义会进入主字段、prompt 候选和后续发送选择；旧版本中由文本解释写入且 `learnedFromMessageId` 不等于原 sticker `messageId` 的记录会自动降级为 user evidence。控制面板“记忆”页的“Feishu 表情包库”可查看缩略图、搜索、重命名、编辑语义、合并别名、禁用或恢复误学语义，并按真实 MIME、扩展名不一致、可信语义、仅用户解释、下载失败、已缓存待视觉标注和仅历史 key 分区显示审计状态；默认列表不显示纯历史 key 或纯媒体下载失败壳，后者只在“媒体失败”筛选中作为异常证据查看；`memory.auditFeishuStickers` 用同一读库口径返回计数诊断。禁用项不会进入 prompt、语义匹配或裸 `[表情包]` 候选。
- Feishu 出站支持通用 sticker hint：模型可在最终可见结果开头输出 `[表情包]`、`[表情包:别名]`、`[sticker:file_key]`，也兼容模型偶发的 `[表情:别名]`；adapter 只会在别名或显式合法 `file_key` 解析到已记录且可信的表情包时发送真实 `msg_type=sticker`，再从文本/card 正文剥离 hint。具体别名必须命中来源为视觉/人工审核或已核验的可靠语义档案，`source=user` 的用户解释 alias、source-less 旧文本教学残留、缺置信度视觉标注和泛泛语义不会触发发送；未命中时只发送剩余普通文本，不 fallback 到任意表情包，禁止伪造或错发表情包资源。bridge-manager 会通过 `getStickerPresentationPrompt()` 注入当前 chat 已学习且未禁用、且来源为视觉/人工审核的表情包库，轻量聊天优先鼓励模型使用语义匹配的 `[表情包:别名]`。对于单个通用请求，adapter 已有可信 `preferredFileKey` 时只作为候选 evidence 注入 provider；AI/provider 输出 `[表情包]` 后，bridge 才可用本轮可信候选补成真实 sticker，禁止 provider 前直投或改走 imagegen。没有可信候选时，候选图片会作为本轮附件进入受控视觉分析。若模型已唯一输出属于本轮实际附图的精确 `[表情包:file_key]`，却完全漏写隐藏 `cti-sticker-candidate-analysis` 块，bridge 仅可一次性投递这一真实选择，绝不写入长期可信语义；一旦存在分析块，仍必须通过有效置信度和具体画面/情绪/用途语义门槛。sticker 发送会先尝试回复原消息；如果 reply-scoped sticker API 失败，则记录原因并退到同一 `chatId` 的 `im.message.create` 直发同一个 `file_key`，避免 hint 被卡片清理后静默退化成纯文本。
- 一次性选择通过 `VerifiedMediaAction` 跨 `bridge-manager -> BaseChannelAdapter -> FeishuAdapter` 传递，普通投递和 streaming final card 共用同一交付校验：只有 bridge 根据本轮真实附件和模型唯一精确选择构造、且动作 `key` 与可见 hint 完全一致的许可，才能临时越过长期语义档案门禁；许可不落库，模型或用户文本中的裸 key、来源不符或 key 不一致的动作仍按原门禁降级为文字。
- Feishu 出站的 sticker/reaction hint 属于用户不可见动作指令。若 hint 已成功转换为原生表情包或 reaction，而剩余正文只有独立完成/失败标记（例如 bridge 追加的 `✅`），adapter 会把最终卡片收口为通用动作结果，例如“表情包已发送。”或“已回应。”，不会再把剥离状态标记后的空正文误判为“模型没有返回可展示结果”；普通文本发送路径也会抑制这类单独状态标记，避免动作成功后多发一条无意义文本。
- Feishu final card 标题从最终正文提取，但“失败 / 未完成 / 报错 / 错误 / 阻塞”只有出现在标题开头时才归类为失败标题；成功摘要正文中转述群聊里的“报错”等词，不会把卡片标题误判成“未完成”。
- 表情包发送记录区分 `lastSeenAt` 和 `lastUsedAt`。`lastSeenAt` 只表示最近收到或学习到该表情包；`lastUsedAt` 表示机器人最近发出该表情包。轻量聊天的表达优先级为“语义匹配表情包 > 非 SMILE 的明确 reaction > 文本回复 > SMILE 兜底”，正式工具结果、错误、阻塞和文件/命令输出不主动添加表情。裸 `[表情包]` 只表示“按已学习语义为当前回复选择表情包”：候选必须有名称/描述/意图/语气/用法等可靠标注，并优先和剩余正文达到语义命中门槛；显式轻量请求的正文太泛时，也只能从已标注候选中兜底，不能用仅有 `file_key`、默认别名、最近收到时间或使用次数的资源轮换发送，未命中时降级为可读文字或 reaction。`[微笑]`、`[赞]`、`[OK]` 等 reaction hint 仍会转成 Feishu reaction 并在失败时用 Unicode 兜底，但 reaction profile 的出站成功次数只作为弱信号，`SMILE` 不再因历史成功多而成为默认首选。
- Feishu 回复展示由 `ReplySurfaceMode` 分层：`workflow_card` 由真实 workflow/progress 事件驱动，例如记忆命中、桥接前置检查、provider progress、工具事件、权限等待或已经存在的 workflow 检查点；`light_status` 用于表情包、问候、确认和暂未出现真实 workflow 事件的轻量消息，延迟短暂显示“正在回复…”状态且不展示工具选择、证据判断或上下文步骤；`plain_delivery` 用于不支持卡片或无需等待态的普通投递表面，不表示内容快答。轻量消息若很快完成，不创建进度卡；若状态卡已经出现，后续真实 progress/tool 事件会把同一张卡升级为 workflow 展示，最终结果也复用同一张卡收口。
- 飞书 Docx、Sheets、Base 入站链接会先走运行时云文档 host；bridge-core 只接收结构化结果，不持有应用 token 或用户 OAuth token。runtime 先尝试应用身份，失败且确需读取发起人私有资源时才触发官方 OAuth；普通 bot 消息链不进入 OAuth。云文档内容会被整理成 `Feishu cloud document evidence prompt (agent context, not a final reply)` 注入 agent system prompt，由 agent 回答、总结或分析，不作为固定摘要或确定性内容回复。
- `/feishu` 是 Owner 诊断入口：按飞书开放平台能力列出消息、资源、历史、reaction、CardKit、应用 token 云文档直读、用户 OAuth fallback、Docx、Sheets、Base 等所需 scope，并和 `CTI_FEISHU_GRANTED_SCOPES` 做本地差异检查；不会读取或显示 App Secret。
- 图片和文件由结果块显式声明，桥接不再靠正文猜路径。
- 飞书本地图片和本地文件分别走原生 image/file 消息回传；`.glb` 等非图片资产不能退化成仅发本地路径。
- 超过飞书 IM 单文件上传限制的生成资产改发文档链接或下载链接，不再假装“已发送文件”。
- 本地 `cti-final.files` 文件超过飞书 30MB 单文件限制时，出站层不再分卷，而是走 artifact delivery provider；飞书场景优先支持 `feishu_docx`，会自动创建新版云文档、把文件作为 `docx_file` 附件挂入文档，并回文档链接；也保留 `local_http` 作为公网目录备用方案。
- 计划任务是受控 Host action，不是内容快答：Codex 可通过 `cti-scheduled-task` 创建周期或动态任务，`cti-reminder` 只作为单次低风险兼容协议。自然语言请求必须先交给 agent 判断，不能由 bridge 在 provider 前正则直建。可见回复只展示真实 Scheduled Task Host 执行摘要，防止 Codex 或本地 profile 自行声称“已创建系统计划任务 / 已实际发送”。
- 新计划任务确认卡使用 `scheduled-task:pause|resume|run|history|delete|retry-delivery:*` callback，并复用统一任务角色门禁。旧记忆待办/旧 direct reminder 的完成卡仍保留 `reminder:complete:<reminderId>` 只读兼容；两类 callback 不混用。计划任务 `notifyTargets` 只来自本轮 Feishu 原生 mention 和受控 resolver evidence，到点投递通过结构化 mentions 原生 @ 对应成员。
- 在线扩展安装只由 `/ext search`、`/ext install`、`/ext remove` 和扩展安装/移除确认卡进入确定性链路；自然语言里的“搜索模型 / 找插件 / 装 skill”必须先进入 agent/provider 判断，不再在 provider 前扫描用户文本触发目录搜索。搜索只展示候选，安装和移除必须发确认卡片。卡片按钮 callback data 使用 `extinstall:confirm:<nonce>` 或 `extinstall:remove:<nonce>`，不复用 `perm:*` 权限按钮。
- 扩展安装和移除确认只允许同一 chat、同一 Feishu user 且具备 `Owner` 角色的发起人点击；bridge-core 只做命令解析、权限和卡片交互，不直接写扩展目录。
- 用户回复到上一条图片/文件时，Feishu adapter 会尽量读取被回复消息并把附件并入本次请求。
- `bridge-runtime-audit.json` 记录最后阶段、最后消息、WS 状态、p2p 补捞状态。
- 权限门禁统一通过 `hasRole(message, role)` 判定；`Owner` 包含 `Operator` 和 `Viewer` 能力，`Operator` 包含 `Viewer` 能力。关机、发布、越权路径和 mutating 直达命令只允许 `Owner`，普通工具授权和中风险运维允许 `Operator` 或 `Owner`。

### 3.2 packages/bridge-runtime

核心职责：

- 读取 `config.env`。
- 启动 daemon/supervisor。
- 接入 Codex / Claude CLI provider。
- 接入本地模型 API 作为 Codex agent 的 `local_api` 模型来源（默认 Ollama，也支持可验证的 OpenAI-compatible 后端）。
- 保留历史本地执行器的只读和受控工具边界，不作为绕过 agent 的独立最终回复入口。
- MCP manifest 解析和调用。
- 本地 JSON store。
- 记忆检索、Feishu 历史索引、`memory-profiles.json` 轻量画像索引和 Markdown 知识库索引。
- workflow / executor 观测、运行中请求恢复信息持久化、bridge 重启后的可恢复状态识别和 retry worker。
- workflow contract adapter：`workflow-runs.json` 继续使用 `workflow-runtime/v1`，通过共享可选字段兼容扩展，并映射到 `WorkflowRunContract`，让控制面板和后续 node agent 不再直接耦合内部 JSON 字段。
- Workflow 投递恢复：`workflow-delivery-outbox.ts` 在 `CTI_HOME/runtime/workflow-delivery` 保存生成结果、最终安全发送计划、附件 Hash、分项回执及受控云操作结果；正文与路径不进入面板 `delivery` 摘要。普通聊天由生产 Provider 工厂外层 observer 创建 Workflow，以宿主函数回调交接 `workflow-turn-delivery.ts` 句柄，嵌套 Hub 通过 Runtime 私有 Symbol 共用同一运行所有权；模型/SSE 不提供关联身份。Conversation Engine 在助手历史写入前通知 Core 建立不可重执行屏障和 outbox；平台操作开始前再落盘安全计划，`application/reply-delivery.ts` 统一普通回合与恢复发送的正文/图片/文件顺序。流式卡片成功作为正文回执，附件失败不得标记 Workflow 成功；取消后的迟到回执保留但不能改回成功。
- 云文档创建/导览及超大文件上传在调用前记录 effect，成功结果持久化并在恢复时复用，未知 effect 禁止重做。文档最终计划只包含真实结果链接或明确失败；创建后索引失败继续交付真实链接。普通聊天 outbox 设置 `requiresPreparedPlan`。创建文档前通过可信 `prepareDocumentRecovery` 保存空正文模板和原附件 Hash；恢复可依据已确认且通过精确 URL/字段校验的文档及导览回执补完最终计划，按当前工作区重新核验附件路径和原字节，不重新执行 Agent、创建文档、写历史或更新导览。本地索引未重新核验时在恢复文案中明确说明；模板不保存旧 mention、卡片回调或媒体授权。无模板、回执不合法或任一 effect 未确认时继续阻塞，禁止用原模型正文回退。该路径不提供通用副作用对账、chunk 回执或跨文件事务。
- 附件投递门禁：隐式图片仅在候选准备阶段发现，realpath 必须留在本轮目录范围；普通会话不继承全局附加目录作为图片来源，结构化 envelope 使用显式列表。候选经过工具证据检查，普通、主动和 legacy 发送均只消费检查后清单，不能再从原始正文补图。带 Journal 的普通、主动和恢复发送将编码检查延后至 Runtime 准入之后，通过 `ReplyDeliveryJournal.inspectPendingAttachments` 先验证未发送附件的当前路径及原 Hash，再调用 `ArtifactEncodingInspectorHost` 执行当前编码策略，dispatch 前继续核验字节；已确认附件不再读取。此链缺 Journal 检查能力、编码 Host 缺失/报错/拒绝时只交付固定失败诊断，不记录原计划正文或附件回执，Workflow 保持失败。无 Journal 的旧宿主在候选阶段检查编码，检查失败清空附件。outbox 摘要将未知 effect 优先投影为 unknown，整体 Workflow 仍有独立 effect 完成门禁。
- 截图与终态：SDK 普通飞书 Shell 截图在本轮工作区已有写权限且未指定特定工具族时，得到受管根下的新 PNG 输出目录。`codex-screenshot-output.ts` 匹配引用该路径的 SDK 命令开始及完成，核对起始时文件不存在、零退出、实际文件和 PNG 文件头。出站 Journal 必须再匹配同一回合登记的 Shell 回执及原 Hash，模型终答的路径不能代替登记。它不扫描系统临时目录，也不扩大只读或计划模式权限。带 Journal 的普通飞书产物任务先确认附件回执，再发送成功正文或完成卡；校验或发送失败由独立诊断收口，不记成原计划正文已交付。执行证据不满足时清空候选附件，不能由负面文案或原始正文恢复发送。
- 手动重试由 Runtime 选择 `retry.mode=delivery`，执行次数与投递次数分开；恢复重新核验当前 Registry、会话工作区、附件路径和字节，跳过成功部分，不再准备云文档、调用 Provider 或重复写聊天历史。表情包恢复发送须重新取得当前语义授权；超大文件通知失败可复用已确认上传结果。发送中崩溃及失败返回保守视为未知，禁止自动补发；显式重试可能重复未知部分，正文内部 chunk 尚无独立回执，不能宣称平台 exactly-once。outbox 与 run 摘要没有跨文件事务，任一缺失或损坏保持失败关闭。

```mermaid
flowchart LR
  Provider[Runtime Provider 外层观察] -->|宿主回调| Handle[回合交付句柄]
  Engine[Conversation Engine 最终执行结果] -->|历史写入前| Barrier[不可重执行屏障和 outbox]
  Handle --> Barrier
  Core[Core 最终策略和受控云操作] --> Plan[安全交付计划]
  Barrier --> Plan
  Plan --> Parts[卡片或正文及附件分项回执]
  Parts -->|全部确认且未取消| Complete[Workflow 成功]
  Parts -->|未知或失败| Retry[显式仅投递重试]
```

普通回合安全字段、effect 回执及受控媒体恢复使用 `workflow-delivery/v2`，新 reader 只读兼容旧 v1，并拒绝将新字段混入 v1；旧 reader 因版本不同拒读，避免降级运行时忽略 `requiresPreparedPlan` 后误发原模型正文。发送等待接收父取消，挂起的平台请求不会永久占据普通回合；原请求的迟到结果仍由 journal 保存，不再启动后续附件，也不能恢复已取消的 Workflow。

飞书产物型回合收到可信 Provider 失败终态时，Core 只把成功工具结果的受管文件登记 ID 交给 Runtime。Runtime 核对原消息和回合，校验受管清单、路径和登记 Hash，在写助手历史前冻结私有 `workflow-delivery/v3` 计划；说明、原消息与有序文件及 Hash 绑定公开状态中的结果 Hash。面板只看到补交类型与分项计数。只有显式补交才复用现有投递队列和回执，并重新验证当前项目权限、会话绑定和未送文件。补交成功后原执行仍为失败；取消、无可信登记和计划不一致均不发送。项目路径的原件即便被通用登记链复制，也不构成补交凭据。

SDK、受限 OSS CLI 和兼容 API 经正式 Provider 的进程内 `onProviderTerminalFailure` 把选定候选的可信终态交给 Core。工具回合的兼容 API 与受限 OSS CLI 在隔离回合清理后才上报。兼容 API 共享 HTTP 传输对超时、非成功状态、未收到 HTTP 响应、正文实际传输中断和无效响应分别给出固定结果；缺失 SSE 终态仍是不完整响应。工具结束后的这类失败与是否有输入附件无关；纯文字请求只有在取得完整推理响应而正文不适合展示时，才可继续用真实工具结果作摘要。受限 OSS CLI 区分正常退出但没有完整终态、输出协议异常、进程失败和截止。失败提示和 v3 补交不从 SSE 或远端错误文本取授权：仅已登记、绑定原回合的产物可显式补交，不重跑模型和工具，原执行保持失败。直接回复的失败、取消和清理未知不授权建立补交计划或签发附件回执。

后台执行重试的产物任务在真实 worker 领取后、调用模型前绑定独立 turnId，保留前一回合 ID 和原消息绑定。后台响应消费只配对本次工具调用与成功结果，再请求 Turn Storage 在新回合受管目录登记，拒绝旧产物和项目源文件。发生可信 Provider 终态错误时，通过共享 `workflow-turn-delivery.ts` 冻结可显式补交的文件及 Hash，保留具体执行失败；匹配调用、原消息、工作区与当前用户通道绑定仍须通过既有投递门禁。没有可用计划继续失败关闭。

明确配置自动切源时，兼容 API 的未收 HTTP 响应故障只允许在无附件、无可见或工具输出的候选间切换。放弃的候选不向外报告私有终态；响应正文中断、已开始执行和剩余来源为空由当前候选收口。混合 Hub 接到可信终态直接交付失败，不能再调用另一条执行链。

Workflow 进入失败时，由状态存储统一记录固定分类和重试建议。无法安全重跑的执行使用 `unavailable` 并记录 `workflow.retry.blocked`，保留已有尝试次数和原失败；真正用完自动尝试次数使用 `exhausted`。面板将前者显示为「不可重跑」，仍按独立交付状态提供投递或补交入口。持久化错误文字只可使重试更保守，不为任何回合授予补交或执行权限。

普通聊天明确要求生成文件时，`ExecutionRequirement` 将它路由到产物任务，要求真实工具与附件证据。Conversation Engine 对与本轮调用匹配的成功结果调用 TurnStorage 实例，带上可信工作区计划。登记接受同一回合的受管输出，或将本轮允许的工作区文件导入独立产物目录。Runtime 的 Workflow outbox 对最终附件独立校验允许根、保护名称、重定向、硬链接和字节 Hash，再按分项平台回执收口。

普通命令和 AppContainer 的 `shell_artifact` 共用 `shell-artifact-checkpoint.ts`：相对输出以命令 `cwd` 为基准，命令前后比较每个声明文件的 SHA-256，只有整批文件均新增或改变才形成产物证据。隔离命令在副本中核对实际目录与可写挂载，可继承前序步骤新建的目录。Job 结束后，登记再核对副本输出的大小、SHA-256 和发布副本字节。核验失败不会回滚命令；未声明的其他变更由工作区审阅流程处理。

正式兼容 API、受限 CLI 与配置动作共用 `local-agent-tool-protocol.ts` 的严格工具请求解析。模型须返回一个 `action/tool/args` 对象，允许单独的完整 JSON 围栏，拒绝正文夹带的动作、多个对象、额外顶层字段及任意嵌套的重复键。普通工具循环最多用固定提示修复一次，连续无效时不派发或换成预设动作；在调用模型前已独立选定的确定性动作仍按原准入执行。合法请求仍由本轮工作区、工具目录和执行器验证。

Runtime 确认拒绝首步工具计划时，通过可信 `onProviderTerminalFailure` 通知 Core；该信号与推理传输失败及收尾失败分开。Core 保留一次失败回合，并向原消息发送固定原因，不再走无证据重试。Workflow 用固定失败诊断阻止自动重跑；首步没有派发动作，也不开放产物补交。没有收到可信终态的历史普通回合仍按各自证据处理。

普通兼容 API 工具与配置动作在 MCP 提交后无法确认效果时，同样通过进程内回调结束本轮。HTTP 在初始化成功后、提交 `tools/call` 前记录提交；普通 stdio 在实际写入调用帧前记录；隔离 stdio 在验证并暂存请求后、交给原生 Job 前保守记录。初始化、目录或依赖检查失败不构成提交。Core 提示核对现场并阻断无证据重试，Workflow 阻断执行重放；已登记文件仍只走原消息绑定的显式补交。提交不代表 MCP 服务已执行。

产物任务的 MCP 成功只确认工具回执；若任务仍缺文件，普通兼容 API 可以规划不同的下一步，但不原样连续提交上一项成功调用。等价判断使用真实服务 ID、工具名和参数，忽略会被 Runtime 覆盖的产物根。配置动作及兼容 API 收尾时缺文件通过可信终态保留失败，任务账本不把成功的工具步骤升级为整轮完成。Unity 当前项目身份探针是独立的只读预检，不计入业务派发或截图输出判断。

产物意图可跨分句绑定：用户先明确要求生成报告、明细、清单或表格，再明确要求以附件交付时，从执行需求分类器进入产物回合。教程、否定和只提到现有附件不会由此触发生成。

普通兼容 API 的模型规划路径在 MCP 或 AppContainer Shell 返回首份受管产物后继续询问下一步。模型可根据真实回执给出下一项工具请求、严格的完成帧或明确未完成帧；本轮共用原步数、截止时间及本地隔离副本，不连续重放同一 MCP 调用。达到派发上限后只接受完成判断，不能再调工具。成功答复仍需清理确认和产物复核；部分完成走 Runtime 可信失败，已登记文件沿 Workflow 在原消息下显式补交。后续 Shell 退出失败保留真实退出诊断，后续 MCP 提交后无回执仍保留未知结果。整轮限时可在确认下一步时取消尚未关闭的副本，未提交的工作区审阅不冒充可用审阅，也不撤销已核验的独立附件。

独立安装形态从实际面板保存回环 API，再由候选 daemon 驱动本机 HTTP MCP 验证多份产物与补交。两条用例检查精确工具顺序、受管目录字节、结果绑定和重启后拒绝执行重放；没有启动真实飞书渠道时，补交验收到持久化的文件和消息绑定为止。

LocalAgent 的显式 MCP 调用也向聊天和任务账本报告同一可信终态。命令头决定服务和工具；后面的 JSON 只作参数。重复字段或无唯一目标在派发前拒绝，参数中提及其他服务或启停文字不会更换动作。已派发但断线或隔离账本未收口时，显示结果待核对；调用成功但缺交付文件时，保留工具成功和整轮失败两项事实。两者均不自动重做，也不允许从任务历史重新执行。父取消在隔离清理后单独以 `cancelled` 传播，不发布成功终答。

通用 MCP 的本地附件从回包的 `structuredContent` 或完整 JSON 的显式产物字段选取，范围限于本轮受管产物目录。先检查路径范围和受保护名称，再检查目录是否重定向，以及文件是否是无硬链接的普通文件。只读回合没有产物；专用 Unity 截图和隔离 MCP 继续使用各自的受管交接。JSON 工具的终答和 Turn Storage 登记只消费执行器选出的 `data.artifacts`，普通 Shell 输出与原始回包只提供执行信息。`shell_artifact` 仍需确认声明的文件字节确实变化；通用 MCP 的路径准入本身不证明文件是本次调用新建的。

项目内明确的文本编辑通过 Core 的 `text-edit` 工具族区别于只读和附件请求。兼容 API/受限 OSS 的 JSON 规划仅在本轮有可写 Windows AppContainer 投影时开放 `edit_file` 与结构化读取；该工具不执行 Shell。Runtime 在副本中核验字面路径、现存父目录、普通单链接文件和严格 UTF-8；按唯一原文片段替换，或用 `oldText: null` 独占新建。单个文件内容上限 64 KiB。写入前请求审阅，写后复核最终字节，已派发的编辑记录为不可重放。只读和模型自述均不能结束任务；成功回复由 Runtime 在清理后核对本轮已提交且含净变更的审阅，再报告可审阅结果。审阅不是附件、正式项目写入或新的写回授权。

编辑回合的四步预算只约束工具派发。用完后，若已清理并核验到净变更，Runtime 至多再请求一次禁用工具的完成裁决，严格接受完成对象，正文由 Runtime 自行生成。规划或收尾的 Provider 失败保留原失败阶段；若隔离 owner 清理后能再次核验本轮的净变更，可信进程内失败回调携带审阅条目数，Core 向用户提示从运行历程查看。Workflow 保持失败，禁止重跑；审阅不走产物补交，也不写回项目。

Shell、可写隔离 stdio MCP 和 LocalAgent 结构化写入共用同一份工作区审阅。Runtime owner 记录实际请求审阅的 lease，在关闭确认后按精确 requestId 复用面板的已提交审阅核验，通过才向成功回复或失败提示附加净变更条目数。兼容 API 或受限 OSS 收尾中断时，原诊断可同时列出可补交的已登记附件与另行审阅的副本变更。配置型动作和 LocalAgent 也使用同一数量提示；没有净变更、取消、清理未知或读取失败时不声称有可审阅结果。显示不改变执行状态、出站附件集合或 Owner 写回门禁，也不代表远端 MCP 已隔离。
- 扩展目录 host：Skill 搜索、准备安装和确认安装转交同一 `SkillLifecycleService`；MCP、模型和 Plugin 等非 Skill 类型继续保留原 Control API 兼容入口。旧 `extension.remote.install` 即使命中 Skill 也会后端转交 lifecycle，不允许绕过来源与审批策略。
- Skill Registry / Lifecycle：扫描并合并 manifest、草稿、禁用项和正式安装项；通过官方 `skill-creator` / `skill-installer` 脚本执行创建、校验和安装，统一处理审批、审计、原子替换与回滚。
- Prompt Snapshot Store：接收 bridge-core 生成的脱敏 Snapshot，以原子 JSON 文件保存短期运行证据；Snapshot 写入失败只影响观察能力，不阻断 provider 或消息交付。
- 统一计划任务：`scheduled-tasks/*` 负责 at/every/cron、原子 Store、CAS、quarantine、slot 准入、运行账本、执行/投递分离、重试、重启恢复和旧 direct reminder 迁移；`scheduled-task-host.ts` 适配 bridge-core Host 与飞书卡片，`scheduled-task-cli.ts` 为控制面板和人工诊断提供正式入口。
- Agent Home / Self-Maintenance Host：从配置的记忆根读取三份核心 Prompt 文档和当前稳定工作区档案，调用独立 JSON classifier 裁决候选纠错、结果归档和已有规则效果，并在 runtime 存储层执行 evidence 校验、受控 patch/upsert、事务恢复、规则生命周期、版本备份、脱敏指标、非破坏归档、审计、回滚与索引重建；凡机器状态提供人类可读视图，必须在同一写锁事务内刷新确定性 Markdown 投影，投影失败回滚机器 mutation，受控区块外用户正文保持不变。每轮 `ensureAgentHome` 还会无时间戳噪声地刷新人类文档治理清单。仓库侧 `check-human-documentation.mjs` 根据真实 Git diff 拦截“实现已变但开发日志/架构文档未同步”的阶段提交，不自动生成语义正文。bridge-core 只传结构化回合事实和 classifier 跳过事件，不知道 `E:\cli-md` 等具体路径。
- Sticker Semantic Evolution Host：runtime 独占 revision、delivery、feedback、版本、迁移和人类投影写入；classifier 使用 strict JSON、禁工具、无工作目录并校验真实 evidence/scope ID。Prompt builder 只为当前 global/chat/user 范围生成独立 `expression.sticker-semantics` section，归档、拒绝、回归和未核验语义不进入可用策略；CLI stdout 保持纯 JSON。
- Feishu OAuth 和云文档 host：先用应用 `tenant_access_token` 读取 Docx / Sheets / Base，应用无权且任务需要用户私有资源时再使用发起人 OAuth token。官方层使用 `accounts.feishu.cn/open-apis/authen/v1/authorize`、PKCE 和 `accounts.feishu.cn/oauth/v3/token` 完成授权、换取与刷新；治理层按用户隔离 state，并为同一用户保存可并存的最小 scope 加密 Token grant，兼容读取旧版单 Token 文件；按任务计算最小 scope，以 `userId + normalized scopes` 去重授权卡，并将多个等待任务持久化到同一 state 后逐个恢复。callback 模式按需启动公网回调监听，manual 模式让用户把 `code/state` 回调 URL 发回飞书；读取失败时会按具体接口返回需要检查的只读 scope，避免把权限不足伪装成空内容。
- Feishu CLI 用户授权 host：接收 bridge-core 从真实工具对提取的 `cti-feishu-cli-user-auth/v1` challenge，只允许 Owner 为本机共享 `lark-cli` 用户身份授权。Card 2.0 按最小 scope 展示 `open_url` 按钮，后台 runner 用 argv 调用官方 `auth login --device-code`；同 Owner 与 scope 的并发任务共用一次轮询，成功自动恢复，拒绝/过期发送红色未完成结果。该 host 不持久化 device code、URL 或 token，也不替代 FeishuAdapter 的 bot 长连接。

关键能力：

- 使用启用列表时，运行时只从该机器人已启用的执行器中选择。临时指令和会话偏好不修改 `CTI_DEFAULT_EXECUTOR_ID`；服务页展示运行报告，选择入口见「3.6 多机器人与并发执行器」。
- Codex CLI 主模型来源由 `CTI_CODEX_MODEL_SOURCE` 控制，可选官方 Codex、本地 API 或外部 API；本地 API 使用 `CTI_LOCAL_AI_*`，外部 API 使用 `CTI_CODEX_*`。
- Codex CLI 模型来源由 `CTI_CODEX_ROUTING_MODE`、`CTI_CODEX_MODEL_SOURCE` 和 `CTI_CODEX_API_FALLBACK_CHAIN` 控制；本地 API / 外部 API / 官方 Codex 都是同一个 Codex agent 的模型来源。自动切换只在模型/API 层失败后按链尝试，链里没有 `official` 时不会调用官方 Codex。
- 记忆索引分五层：Markdown 分区知识库索引、当前会话压缩摘要、按人/按聊天隔离的临时 profile、Feishu 历史片段、`audit.json` 已发结果；不再创建或检索 global profile。运行时按本轮 `memoryMode` 决定是否生成 `MemoryQueryPlan`：普通聊天默认 `off`，不预跑记忆检索；明确回忆请求为 `recall`，工具、Unity/MCP、文件等执行类请求可用 `augment` 少量补充上下文。检索结果会标注来源、置信度、可回答性、质量和结构化 key/value；模型上下文只注入当前用户、当前群和公共长期分区内命中的少量片段，当前请求始终优先。
- Feishu 历史回看是“远端历史 + 本地归档”的双证据链：远端 `feishu-history` 负责确认聊天消息水位和用户原话，本地 `messages` / `message-archives` 用于补回 bot 自己的 `cti-final` 最终答复。检索器不会把 `tool_use`、`tool_result`、命令、路径或日志当成用户答案；即使缺少最终结果块，主记忆摘要也只保留 assistant 的可见文本块，工具审计仍留在 workflow/audit/压缩摘要等专门通道。
- 明确回忆类请求会走 `MemoryReplyDecision`：只有 `quality=high` 的高置信结构化命中才允许作为最终回复证据进入 agent；结构化映射既支持 key 正向命中，也支持按 value/描述反查对应 key，例如“某个场景叫啥”可命中“`scene_id` == 场景描述”表项。最终回答必须按用户意图整理：问“所有 / 全部 / 列表 / 对应表”时保留命中的完整结构化项，只问单个名称时才收窄到匹配项；模糊、多命中、关系图扩展或需要综合的问题只把记忆作为受限上下文交给 Codex，并要求不跑工具、不搜仓库、不编造；未命中时由 agent 明确收口“没找到相关记忆”。普通任务只做上下文增强，不允许因为关键词命中绕过主执行链。
- 记忆意图先于任何长期写入执行：每个无附件、非 sticker 的可处理文本都会调用 `MemoryIntentHost`，独立判断 `ignore / clarify / write` 与 `temporary / user / group / long_term` 范围，不能用“记住 / 记录”等关键词正则作为写入开关。范围、对象或具体事实不能唯一确认时为 `clarify`，bridge 不写入、由主 agent 追问最小缺口；分类器不可用也不回退表格/键值解析写入。`temporary` 只保留在当前 session；持久化范围必须同时满足 human 来源、置信度阈值和结构化候选，并写入带 frontmatter `schema: codex-im-suite/memory/v3` 的白名单分区：`memory/users/<channel>/<userId>/用户印象.md`、`memory/groups/<channel>/<chatId>/群聊记忆.md` 或 `memory/long-term/公共长期记忆.md`。分类、写入与检索只提供 evidence，最终答复仍由主 agent 生成，不允许固定“已记录”回复。
- Markdown 知识库默认位于 `E:\cli-md`，生成 `E:\cli-md\.cti-index\knowledge.json`。索引器优先扫描并接受 `memory/*` 下 schema、scope、channel/user/chat 身份边界匹配的 v3 Markdown，同时在兼容期只读接受 `data/memory/v2`；旧 `data/explicit-memories`、旧 `data/memory`、`docs/*`、根目录笔记和 `data/documents` 不进入知识索引。知识单元分为 `事实 / 结论 / 待办 / 资源`，保留来源文件和片段；显式前缀优先决定分类，Markdown 表格 key/value 会按路径/链接/文件扩展名/Prefab/UIScene/预制体/路径、决策规则词、待办风险词等保守推断分类。
- 知识索引重建后会同步生成 `.cti-index/memory-graph.json`。关系图只来自通过统一 memory source policy 的结构化 key/value、同文件上下文和冲突标记；边类型包括 `maps_to`、`reverse_lookup`、`related_to`、`conflicts_with` 等。精确 key 命中仍优先，关系扩展只作为次级候选和 Codex 上下文增强，不提升为 direct memory reply。控制面板“记忆”页默认用关系树展示选中记忆的对应内容、相关对象、待办提醒、可能冲突和来源文件；TanStack Table 网格、联系权重、索引路径和需要检查的回复保留在高级诊断里。
- 记忆整理草稿保存到 `.cti-index/memory-optimization-drafts`，状态保存到 `.cti-index/memory-optimizer-state.json`。草稿 schema 为 `codex-im-suite/memory-optimization-draft/v1`，包含 `archive` 等动作、原因、置信度、风险、来源分组、默认勾选状态和源文件定位；应用草稿只执行前端传入的 `selectedActionIds`，不会默认批量应用所有动作。v2 用户记忆、群聊记忆和长期记忆可默认勾选低风险重复归档；整理器不再生成 `data/explicit-memories/memory-summary.md`，也不把 docs、根目录笔记或文档索引作为可整理来源。应用前会校验草稿生成时的 `sourceIndexGeneratedAt` 是否仍匹配当前 `knowledge.json.generatedAt`，不匹配时要求重新生成草稿。
- 出站前新增答案审查收口：`bridge-core` 把用户原文、候选回复、memory plan/hits、channel/chat/user 和执行证据交给 runtime/store 的 `reviewOutboundAnswer`。v1 规则检查 mojibake、`cti-final` 残留、低价值兜底、工具假完成、内部工具协议泄漏、缺少成功工具证据的执行完成声明、本地读取缺工具证据和 `memory_key_mismatch`，默认写 `CTI_HOME\data\answer-review-audit.json`；普通 warning 只有显式配置 `block_or_replace` 时才改变飞书可见文本。内部工具协议泄漏会硬替换：如果本轮是明确记忆召回且有高置信结构化命中，审查层先用同一套 `MemoryReplyDecision` 重组用户可见答案；否则替换为不含内部工具名的短阻塞，避免把 provider 内部状态发给用户。
- 出站前还有一层硬验证：`cti-final.images/files` 中声明的本地路径必须真实存在；对于“查看本地目录 / 读取文件 / 搜索项目 / 创建 / 生成 / 写入 / 保存 / 执行”等真实执行请求，只要候选回复声称已经执行或创建了结果，但本轮没有成功 `tool_result`，bridge 会直接把可见回复改为“未完成”，并附上本轮工具证据计数。普通聊天、问候、确认和 `feishu_sticker_*` 表情包轻量消息即使文本里出现“图片 / 已收到”等词，也不会进入这层工具证据拦截。Unity/MCP、web-search 和截图/图片产物类请求在默认模式下也会生成严格 `ExecutionRequirement`，并按 `requiredToolFamilies` 校验工具名，避免普通 `Bash/Edit` 或无关工具结果冒充 Unity MCP、MCP 搜索或产物工具成功。`cti-final` 会先交给出站层解析和本地路径校验，再决定是否拦截，避免通用 no-evidence 文案覆盖“路径不存在”等更具体阻塞。
- `bridge-core` 默认不再对所有疑似命令文本强制生成 `tool_required/local_read_required/artifact_required`，普通聊天、模糊问答和低风险判断仍交给 Codex CLI / agentcli 自主决定；但 Unity/MCP、web-search 和截图/图片产物这类必须依赖外部状态或真实产物的请求默认要求工具证据，不再依赖 `CTI_STRICT_TOOL_ROUTING=true` 才生效。`CTI_STRICT_TOOL_ROUTING=true` 仍用于扩大兼容部署的强制证据范围。Feishu 进度展示不按用户原文或工具类别提前打开 workflow card；它只跟随本轮真实 workflow/progress 事件自动升级展示。若 provider 流结束但没有任何可见最终文本，bridge 会返回“未完成：模型没有返回可展示结果。”，并把 Feishu final card 渲染成带正文的失败结果卡。
- 出站 delivery layer 默认按聊天维度限流，配置键为 `bridge_delivery_rate_limit_max_messages` 和 `bridge_delivery_rate_limit_window_ms`，默认 20 条/分钟；`max_messages<=0` 表示禁用本地限流。该配置只影响 bridge 自身发送节流，不改变平台 429 后的重试和退避。
- 历史乱码修复入口为 `scripts/repair-history-mojibake.ps1`。默认 dry-run 扫描 `CTI_HOME\data` 历史、Feishu 历史索引、记忆 Markdown、记忆仓库 `data/im` 与 `data/projects` 下的长期 JSON 资产，以及 `.cti-index`；显式 `-Apply` 时备份原文件、修复典型 mojibake、重建 `knowledge.json` 和 `reminders.json`，`-Restore <manifest>` 可回滚备份。单个历史文件读取、备份或写入失败时不会中断整轮修复，而是在 `files[].unresolved/error` 和 `unresolvedFileCount` 中报告，便于处理 Windows 锁定文件后再次运行。
- 运行时在 Feishu 历史入库/检索、记忆 profile 入库、Markdown 知识索引和待办提醒派生前会先修复或拒绝疑似坏文本，避免错码继续进入 Codex 记忆上下文或主动提醒标题。
- 控制面板可归档和恢复单个知识单元：归档时按知识单元的来源文件和片段精确删除源 Markdown 中对应行，再把原始行和元信息写入 `archive\knowledge-units\*.md`；恢复时只允许读取该归档目录内的文件，并校验归档记录的源文件仍在记忆仓库内，然后回写原始 Markdown 行并重建索引。`archive` 目录被索引器跳过，因此归档项不会在下一次重建后回到知识单元列表；归档区支持手动恢复或永久删除归档文件。
- 记忆 Markdown 中普通 `kind=todo` 仍由旧提醒索引只读兼容，用于历史待办和完成按钮；它不自动提升为通用计划任务。
- 新单次提醒、周期任务和动态 Agent job 统一进入 Scheduled Task Store。自然语言请求先由 agent 判断 `notify / agent_turn / controlled_tool`；周期请求输出 `cti-scheduled-task`，单次低风险提醒的 `cti-reminder` 和 `/remind` 由 bridge-core 转成 `at + notify`。Codex 只声明可决定字段，不直接写 Store、Windows 计划任务或飞书 API。
- 主动推送状态写入 `.cti-index\reminder-state.json`，记录 `pending`、已发送、失败、跳过原因和完成字段，保证“到点单条提醒一次”不会重复发送。
- 主动推送默认关闭；启用 `CTI_TODO_PUSH_ENABLED=true` 后按 `CTI_TODO_PUSH_CHANNELS` 加载 PushProvider。v1 飞书 provider 复用 bridge-core 的发送收口、去重和审计；微信 provider 只返回 `unsupported`，面板显示“未接入”。
- `completeReminder()` 是飞书卡片和控制面板共用的完成收口：直接提醒必须把 `data\todos\direct-reminders\*.md` 中的 `状态: 未完成` 改成 `状态: 完成` 并重建索引；普通记忆待办只在精确匹配同一待办行时自动改源文件，否则仅记录完成状态和需手动确认的原因。
- 旧 direct reminder Markdown 不再接收新写入；迁移器只转换未完成、时间和飞书目标有效的旧文件，并使用 source hash 防重复。缺失字段或损坏文件进入 `blocked`，不会猜测目标。
- 待办来源会话必须来自 Markdown frontmatter 或结构化字段 `channelType`、`chatId`、`chatType`、`messageId`、`displayName`。直接提醒创建时会把 `chatType=group/p2p` 和可选 `notifyTargets` 一并写入源 Markdown、`reminders.json` 和 `reminder-state.json`，用于区分群聊、私聊目标和到点要原生 @ 的成员。来源无法确认时进入“待补来源”状态，不回退 owner 私聊，也不猜测 chatId。
- 旧规则 Markdown 归档入口为 `scripts/memory/archive-legacy-rules.ps1`，默认 dry-run；显式 `-Apply` 时才移动到 `archive\legacy-rules` 并生成 `AUTHORITATIVE-RULES.md`。
- v2 记忆硬重置入口为 `scripts/memory/reset-memory-v2.ps1`，默认 dry-run；显式 `-Apply` 时会先检查未来 pending 提醒、bridge 运行状态和记忆索引 watcher 状态，备份旧 `knowledge.json` / `memory-graph.json` / 旧记忆分区 / 旧 `memory-profiles.json`，再清空旧索引并创建空的 `data/memory/v2` 分区。发现未来提醒或 bridge/watcher 仍在运行时默认中止；未来提醒需人工确认后传入 `-AllowFutureReminders`，运行态竞态需先停止 bridge，或显式传入 `-AllowRunningBridge` 接受写回风险。
- `bridge-core` 会在收到普通消息和生成最终回复后写入记忆事件；纯问候、感谢、确认、短接话和已学习表情包接话不再走确定性短回复，也不默认携带完整 Codex 上下文。Feishu 群聊被 @ 或回复触发时，adapter 会按需补入被回复消息和最近少量同群消息作为 `Feishu recent conversation context`，用于理解“刚刚/这个/你怎么看/怎么起名/回复一下”等轻量接话，不等同于全量历史检索；若 Feishu 事件缺少可确认的 `parent_id/root_id/upper_message_id`，短回复命令会扩大有界近邻窗口，并只把候选消息标为 `[可能关联上文]`，提醒 agent 这是 best-effort 上文锚点而非确认引用。当前消息的原生 @ 对象会进入 `Feishu inbound actor context`，用于区分发送者、被 @ 的人/机器人和可能的回复目标。明确要求总结或查看群历史的说法会先走 `parseHistoryIntentV2()`，范围词包括“群聊 / 聊天 / 消息 / 记录 / 群里 / 群内 / 本群 / 这个群”，也包括“上面消息 / 上面那条卡片 / 上文 / 前面消息 / 上一条 / 上几条”等回看上方消息表达；命中后会同步并检索 Feishu 历史索引，生成受控历史上下文 / evidence prompt 注入 agent system prompt，由 agent 总结或回答，而不是降级为 `light_chat` 的近邻上下文。默认轻量接话才进入 `light_chat` 链路，使用轻量 reply surface、短历史窗口、按需记忆策略和 Feishu 表情表达策略；只有文件、命令、MCP、Unity、Blender、飞书文档、截图/图片理解、发布、错误排障、阻塞或正式交付请求才进入完整工具链。
- `memory-profiles.json` 只用于当前用户和当前群的有界临时上下文摘要；它不创建全局档案、不能写入记忆仓库、不能把未分类的聊天内容提升为长期事实，也不能绕过主 agent 直接作答。bot/system 消息可作为有界上下文 evidence，但不能提升进入任何 durable 分区。
- MCP 工作目录检查，防止误连其他项目。
- 路径配置页只把默认工作目录、允许根目录、记忆仓库和 Codex 附加目录作为一等配置；默认工作目录只表示 agent 的起步项目，允许根目录表示可访问范围。临时图片/附件缓存默认进入 `CTI_HOME\runtime\uploads` 或 `CTI_UPLOAD_CACHE_DIR`，Feishu 表情包长期资产进入记忆仓库 `data/im/feishu/stickers`，不再把 Unity 工程或仓库根目录当缓存桶。Unity 工程、常用场景、素材目录等项目事实应通过记忆仓库的项目事实记录显式保存，避免全局路径字段把单个项目固化进 bridge。
- `workflow-runs.json` 保存最近 workflow run、事件、recovery 和 retry 状态；它是控制面板展示执行历程、手动重试失败 run 和 bridge 重启后自动续跑的事实来源。
- 扩展确认动作写入 `C:\Users\admin\.claude-to-im\data\extension-install-actions.json`，默认 TTL 10 分钟；确认时校验 nonce、chat、user 和过期时间，通过后调用 Control API 的 `extension.remote.install` 或 `extension.remote.remove`。

### 3.3 packages/contracts

共享契约包，定位为控制面、runtime、node agent 和扩展市场之间的类型边界。

用途：

- 定义 Control API 通用响应、错误、命令、服务状态和运行单元 DTO。
- 定义 `WorkflowRunContract`、checkpoint、trace event、recovery 和 delivery 字段。
- `workflow.ts` 的 `projectTaskState` 与 `taskUsage` 统一面板的任务状态、提示操作和用量。文档输入已复核、投递状态、原执行与部分产物补交独立判定；未知值不按零计算。这里不签发重试许可。
- `group-permissions.ts` 与 `group-permissions.schema.json` 定义群、成员、禁用功能及带版本的读写协议；Web 使用浏览器安全子路径，C# DTO 逐字段比对 schema。
- 定义 node agent heartbeat、capability inventory、action lease 和 log stream 的第一阶段 schema。
- 定义 extension capability、trust policy、credential scope 和 manifest 风险等级字段。
- 保存 JSON schema snapshot，支持后续 backward-compat fixture 和跨语言 DTO 对齐。

当前边界：

- TypeScript 是第一阶段事实来源，C# Control API 和 React 前端先消费等价字段结构。
- 第一阶段只做契约和只读状态，不引入数据库、远端执行租约或公网 marketplace。
- `scripts/build-packages.ps1` 会先构建 `contracts`，再构建 bridge/runtime/MCP 包。

### 3.4 packages/mcp-picture

图片相关 MCP，定位为独立能力包。

用途：

- 图片标注。
- 视觉布局辅助。
- 图片工作流中间能力。
- 生成图片默认或相对 `output_path` 必须结合 runtime 注入的 `artifact_root` 解析；缺少受控根时失败关闭，禁止回退 `process.cwd()\output`。显式绝对路径保留给已通过上层项目写入门禁的调用。

### 3.5 packages/mcp-unity-prefab

Unity Prefab MCP，定位为独立 Unity 资源分析/生成能力。

用途：

- Prefab 扫描。
- Prefab 数据服务。
- Unity 资源侧辅助。
- Prefab 预览图的默认/相对输出同样基于 `artifact_root`，`render-sheet.ts` 只接收解析后的受控路径，不再把相对路径拼到 MCP 进程 cwd。

### 3.6 packages/mcp-ignis

Ignis CLI MCP，定位为创意生成能力包。

用途：

- 原画、概念图、生成图、视频和 3D 模型任务提交。
- `turn_id`、`session_id`、`canvas_id`、`file_id` 的结果查询。
- 本地参考文件上传到 Ignis。
- 会话历史、可用 Ignis 内部技能和中断追问恢复。

接口：

- HTTP MCP：给面板和受控本地能力使用，默认 `http://127.0.0.1:8787/mcp`。
- stdio MCP：给 Codex `codex mcp add` 注册使用。
- 本机 CLI 配置：`C:\Users\admin\.ignis\config.json`。

安全边界：

- Ignis config URL 和 token 不进入仓库、release 包或日志。
- 生成任务默认异步提交；桥接内部保存 `turn_id`、`session_id`、`canvas_id` 和 `file_id`，飞书侧默认只发送用户可见摘要和可回传附件。
- 自动模型资产后处理只读取本轮已下载的 Ignis GLB/GLTF，并使用声明的 Blender AppContainer 工具包。宿主 `BLENDER_EXE` 只供手工脚本使用，自动后处理未配置或未通过校验时保留原件并报告失败。

## 4. 控制面板

```mermaid
flowchart TD
  Ledger[运行记录、会话与计划快照] --> View[任务状态和用量投影]
  View --> Desk[工作台：需要处理与最近任务]
  Desk -->|选择任务| Detail[任务详情与分项回执]
  Detail -->|原会话| History[会话详情]
  Detail -->|本机核对私聊回执| Desktop[打开既有 Codex 会话]
  Detail -->|取消或重试| Gate[Control API 和当前版本 Gateway]
  Gate -->|请求| Runtime[在线 Bridge 复核并执行]
  Runtime -->|状态与回执| Ledger
  Permissions[权限页：群聊] -->|校验及版本化写入| Limits[群和成员限制快照]
  Limits -->|读取当前限制| Runtime
```

桌面工作台在窗口可见时用 `workflow.listRuns` 读取近期运行记录，按更新时间合并，活动期 3 秒、空闲期 15 秒；不为刷新任务计时重复构建 Git、扩展和历史快照。浏览器复用状态事件流。首份状态优先由宿主推送，未及时到达时补读一次。未绑定渠道、会话和聊天的内部记录只留在专业运行历程；超过 24 小时且没有可用操作的普通失败保留在最近任务。授权与部分完成独立标示。

`PanelShell` 负责连接状态、版本、模式与导航；`workbench-model.ts` 按时间合并具有明确会话地址的 Workflow 和有运行记录的计划任务，只有通道、聊天和会话三项唯一匹配才关联原会话。`WorkbenchPage` 优先展示异常服务和待处理任务，支持搜索、筛选和详情。工作台与运行历程共享重试决策展示，执行重试和未知送达需明确确认。Bridge 在线与飞书 WS 连接分别投影，操作受理不表示执行或交付完成。

Unity AIBridge 作为本机桌面工具显示在统一服务页；`tool.aibridge` 清单跟随面板版本，工程来自当前 `CTI_HOME` 的项目注册表。原生宿主在注册工程根下用该工程的 `.aibridge/cli/AIBridgeCLI.exe` 发送固定 `editor get_state`，复用 `RuntimeCliProcess` 的超时、取消和清理，每次只显示可核验的回包状态。该入口不向 HTTP Control API、飞书或模型开放，也不进入 Agent 工具目录。Unity MCP 的启用状态单独由 MCP 清单控制，默认暂停；恢复不会宣称已连接 Editor。

位置：

- `apps/control-panel`
- `apps/control-panel/web`

职责：

- 启停 Feishu bridge。
- 查看真实进程状态。
- 查看 Feishu WS 和私聊补捞状态。
- 查看 Codex / Ollama 模型来源和本地能力状态。
- 启停和检查 MCP。
- 自动发现 `mcp.d`、`skills.d`、`plugins.d`。
- 展示 suite 版本、扩展协议版本、启用扩展数量、缺失依赖和本机配置覆盖数量。
- 通过“设置”弹窗修改非敏感路径配置和回复风格配置。
- 通过“查看会话”弹窗查看会话、历史索引检索和同步状态。
- WebView 会话列表会合并 `bindings.json`、`sessions.json`、Feishu chat index 和 `feishu-history-index.json`：`localMessageCount` 表示本地 bridge session 消息数，`remoteMessageCount` 表示已同步的飞书远端历史条数；来源标签按远端当前可见、本地绑定和远端历史索引统一推导，避免把已有远端历史误显示成“仅本地”。
- 查看 workflow run、执行器目录、最近路由及机器人默认；在本机有绑定的会话详情里设置或清除该会话的选择。
- 查看计划任务总数、启用/暂停/运行/失败/隔离统计、nextRunAt、执行状态、投递状态和运行历史。正式 CLI Gateway 按窗口来源选择 Runtime；立即运行与取消仅在同一 `CTI_HOME` 的 Bridge 控制入口在线时开放，分别绑定任务版本和具体 runId。调度器负责运行准入、取消信号、最终账本和投递回执；面板只确认受理。正在投递或收尾的实例拒绝取消，仅重试投递依然禁用。
- 查看节点拓扑、heartbeat、capability inventory 和 fake remote node 状态。
- 管理 IM 用户权限、角色和最近会话参与人。
- 本机备份发布和主干发布预检。
- 查看可操作系统蓝图、机器人八层架构、Prompt Snapshot、Memory 关系与资产索引；Memory 同时展示 Agent Home 自维护档案、版本备份、classifier 调用/跳过与耗时、规则成熟度、锁/哈希冲突和最近更新时间，专业网格、关系缓存和运行诊断默认收进高级区域。
- 通过「设置 → 执行器与模型」管理启用列表和默认执行器，逐项查看模型设置。Codex 可设置并检查官方、本地 API 或外部 API 来源；DeepSeek Harness 密钥只在本机原生窗口输入，本机面板区分保存、可读性和运行报告。

控制面板采用 `Control API + React/Vite + 可选 WinForms/WebView2 壳`：

- Control API 是状态读取、白名单命令分发、会话详情、媒体缓存、workflow/executor/permissions 和本机脚本调用的统一后端。
- WinForms 负责窗口生命周期、WebView2 Runtime 检测，并独立启动本机 Control API。桌面窗口固定由打包的 `https://control-panel.local/index.html` 投影；原生通道在导航、入站消息和出站状态时校验文档地址。会话附件缓存为桌面使用原生虚拟媒体域，浏览器的 HTTP 资源地址保留原投影。
- WinForms 标题从二进制所在目录判断面板来源；此判定独立于开发根覆盖、当前目录、Bridge 的运行路径及同步状态，不向 Control API 添加字段。
- `panel-navigation.ts` 默认进入日常模式，显示工作台、会话、计划任务、能力、权限、设置；能力以页签聚合 Skills、MCP、模型与插件。专业模式保留运行、机器人、能力、治理分组，系统蓝图独立于工作台。手动切换记入本机偏好，专业页面深链自动展开专业导航，旧节点、执行器与扩展地址仍可用。
- 前端通过 `HostBridge` 自动探测传输层：WebView2 内仍可走 `window.chrome.webview`，普通浏览器走 HTTP API 和 SSE。
- 前端只能通过 HostBridge 请求后端执行白名单命令，不能直接运行 shell、PowerShell、Git 或文件系统操作。
- Control API 默认只监听 `127.0.0.1:8788`；只有显式配置 `CTI_CONTROL_API_ALLOW_REMOTE=true` 和 `CTI_CONTROL_API_AUTH_TOKEN` 后才允许非本机访问。
- 本机 Control API 允许端口自动避让：如果 `8788` 已被旧面板或 API-only 服务占用，宿主会尝试后续端口；桌面虚拟域不受端口切换影响。远程监听和显式公网 base URL 不做自动避让。HTTP 启动失败会留下诊断，桌面仍加载原生页面；仅 API 模式保留失败退出。
- 远程 token 默认角色是 `viewer`；`CTI_CONTROL_API_AUTH_ROLE=operator|owner` 决定远程请求能否进入中风险或高风险命令。
- 远程 Owner 高危命令默认关闭，必须额外配置 `CTI_CONTROL_API_ALLOW_REMOTE_DANGEROUS=true` 才能继续进入权限门禁。
- 本机缺少 WebView2 Runtime 时，宿主显示轻量降级页和安装提示，不回退旧完整 WinForms 面板。
- `overview` 路由为工作台；侧栏、列表、任务详情与设置随窗口宽度调整。群聊限制编辑器在选择“权限 → 群聊”后按需加载。
- WinForms 宿主新增统一运行单元注册表，桥接服务、Codex CLI、Bridge Skill 更新单元、Ollama、MCP 和扩展 manifest 在前端统一收敛成一套卡片和动作模型。
- 内建服务运行单元现在从 `config/runtime.d/*.json` 读取，协议由 `suite.manifest.json` 中的 `runtime-manifest/v1` 声明；MCP / skill / plugin 继续走 `config/*.d` 的 `extension-manifest/v1`。
- 运行单元动作允许按 manifest 暴露安装入口和更新入口；skill、部分 MCP 和内建服务都只能声明白名单模板，宿主据此生成固定命令，不接受前端传入任意 shell。
- `tool.larkCli` 额外暴露受控“登录/授权”动作。控制面板只打开官方 `lark-cli auth login` 窗口并在之后调用 `doctor/whoami` 检查，不接管 Bridge 的事件消费、不持久化授权票据；除 `%APPDATA%\npm` 外还会发现 LarkShell 沙箱实际安装目录。Bridge 状态展示以 `status.json + PID + Node 进程名` 为主，守护脚本命令行复核因 Windows 权限不可读时显示降级说明。
- 统一 `update` 协议支持 `npm_global_package`、`skill_git_repo`、`skill_codex_copy`、`suite_live_sync` 四种模板。服务页和扩展页共用同一套可更新判断、禁用原因和 post-check 刷新逻辑。
- `service.feishuCli` 保留兼容 id，但当前显示为 Bridge Skill 更新单元，只负责 bridge skill / runtime 包的来源诊断与自更新；独立的 `tool.larkCli` 对应官方 `@larksuite/cli`，由通用 `npm_global_package` 模板维护版本并用 `version + doctor + whoami` 检查可用性。`service.bridge` 继续只负责 daemon 状态、日志和启停。
- 控制面板通过受控 `LarkCliGateway` 调用官方 CLI 的固定白名单能力：群列表、消息分页、群成员、消息资源下载、测试文本发送和已确认机器人出站消息撤回。Gateway 不接受任意命令、不暴露 `event consume`，下载只能写入面板媒体缓存的安全相对路径，撤回只在本地确认目标属于机器人出站消息后传递 `--yes`；测试发送为每次动作生成独立幂等键，避免合法重复消息被官方侧去重。
- `/feishu` 能力诊断会展示 `CTI_FEISHUCLI_ENABLED` / `CTI_FEISHUCLI_PATH` 的辅助诊断状态，但 CLI 不参与 `parseHistoryIntentV2()`、原生 @ 判断、WS/p2p 入站、自动回复或 Agent 最终投递。面板人工同步可使用 CLI 更新供用户查看的远端会话/媒体缓存；机器人运行时历史 evidence 仍由 FeishuAdapter 的 OpenAPI / 长连接链路证明。
- 复制安装的 skill 会在安装目录写入 `.cti-install.json` 保存 `installKind`、`installedAt`、`sourceRoot` 和 `installScript`；历史安装若缺失元数据，宿主会按 live 路径、`.git` 仓库和 `sourceRootHint` 回退推断来源，无法确认时禁用自动更新。
- `suite_live_sync` 触发自更新时，若当前就是 live 控制面板本体，宿主会先安排面板文件替换后的自动重开；它只保证面板自己恢复，不会把 bridge daemon 的重启偷偷并入“同步”动作。
- 能力区拆为 `Skills / MCP / 模型与插件` 三个正式页面；旧 `#extensions` 映射到 `#skills`，旧 `#nodes` / `#executors` 映射到服务页对应 tab，不继续维护平行页面。
- Skills 页只调用 `skill.*` lifecycle 命令，展示已安装、草稿、能力目录和审批队列；MCP、模型和 Plugin 仍使用各自现有命令，页面之间不重复数据和动作。
- MCP 页运行状态按健康检查、Codex 注册和托管进程综合判断；`bundled`、`external` 只作为安装来源展示，不再直接映射成“待处理”状态。
- MCP 凭证由同版本 Runtime 收口。随包普通 stdio 清单用 `requiredEnvironment` 声明键名；有效覆盖可以变更启用与展示状态，变更执行入口、目录、环境或隔离声明不能继承原凭证授权。Runtime 先查当前 Windows 账号以 DPAPI 加密的服务凭证，再查所选 `CTI_HOME/config.env`，最后从当前 Windows 用户的持久环境按名读取；配置中的显式空值阻止回退到用户环境。凭证库与状态根、服务 ID 和键绑定，在后续调用时重新读取。原值只注入目标普通 stdio 进程；全局 Codex 注册、隔离副本、飞书消息和模型参数不作为凭证入口。
- 本机 WebView2 的 `runtime.listUnits` 通过 `SuiteTargetResolver` 和受限 CLI 查询上述凭证的名称、状态及来源；远程 Control API 不投影凭证信息。状态查询不会联网、启动服务或修改配置，凭证是否可用与服务启用、实际 MCP 检查、Agent 工具权限是不同状态。CLI 的本机隐藏输入是写入入口，不能由模型发指令或经飞书普通聊天触发。
- 在真实且新鲜的飞书 Owner 私聊中，Core 直接将明确的授权、撤销、修复、切换和状态请求交给可信 Runtime Host。Windows 本机凭证 CLI 也可用 `--delegate` / `--revoke` 管理委托，`--stage` 通过隐藏输入暂存单键服务的加密替换凭证。授权记录绑定当前状态根、随包清单、随包启动脚本及当前覆盖字节；请求不接受自定义启动器或原值。修复采用已审阅的随包配置，旧覆盖原文不动；撤销或绑定漂移后恢复旧选择。凭证切换校验委托轮次、当前生效绑定和活动槽前像，原子替换活动 DPAPI 记录；不复用过期暂存值。模型、Shell 和远程 Control API 均不能创建委托或提交原值。此入口不改变 MCP 隔离或平台授权，不签发、吊销外部令牌。面板清单启用项仍表示磁盘上的配置，依托 Runtime 凭证状态与飞书维护状态判断委托是否生效。
- 安装运行版已有其他补丁时，PowerShell 7 的 `scripts/sync-live-skill.ps1 -McpCredentialMaintenanceOnly` 只接受审阅过的固定五文件计划：daemon 的必要接线、凭证 Host、状态及录入 CLI、随包 TAPD 启动脚本。基线和候选验证、Bridge 与 Supervisor 停止确认、逐文件备份与替换、回滚和独立回执由专用部署脚本收口；保留配置、清单覆盖、Core、面板和全量发布指纹。旧版原生投影组件未升级时，受控 daemon 必须在投影前拒绝与当前凭证库重叠的挂载，并在投影回执上保留保护名称复核。
- HTTP MCP 的面板健康检查不再把裸 `/mcp` 的 406 或 HTTP 可达当作可执行可用；普通 `healthCheck.kind=http` 只证明 endpoint 或 MCP protocol 可达。需要证明后端已连接真实宿主时，manifest 必须声明 `healthCheck.kind=mcp-http-resource`、`resourceUri`、`successRegex` 和 `failureRegex`，控制面板和 runtime 都会先 MCP `initialize`，再读取该资源并按声明条件判断健康。
- 面板按 manifest 的资源匹配规则显示 Unity MCP 探测摘要。Runtime 另对声明 `mcpforunity://instances` 的服务验证资源 URI 和结构化实例计数；HTTP 在线、握手成功都不代表 Editor 已连接。Ignis 等没有声明该资源的 MCP 不进入此检查。
- Runtime 的健康、发现与执行共用该资源检查。实例数为零或回执不可验证时，不继续项目身份探针、列工具或业务调用；正式自定义 API、配置型动作和 LocalAgent 直调保留具体原因。普通聊天不使用旧探测 URL 或 Shell 启动命令绕过服务控制授权。
- 会话区新增 WebView 详情抽屉，宿主通过 `history.getSessionDetail` 返回完整消息流；旧 `ConversationViewerForm` 保留为兼容调试入口。
- 会话详情现在会解析消息类型、消息 ID 和附件元数据；对飞书图片/文件消息，宿主会通过受控 `LarkCliGateway` 调用官方消息资源下载能力，缓存到 `CTI_HOME\\runtime\\control-panel-media`，并通过 Control API `/media/*` 暴露给前端。前端直接展示图片缩略图和附件状态，不再只显示 `[图片]` 这类占位文本。
- 会话详情对 Feishu `interactive` 卡片走 `ConversationHistoryDisplay.ResolveMessageDisplay()` 展示解析：宿主从远端历史的 `RawContent` 递归提取 `header.title`、markdown/plain_text、按钮文案和 summary 等用户可见字段，返回 `cardContent` 与 `rawContentPreview` 给 WebView；前端在消息旁以“卡片内容”块展示，不再只依赖 `[卡片消息]` 或客户端升级占位。飞书返回的“请升级至最新版本客户端，以查看内容”只视为客户端兼容噪声：面板会剔除该占位并保留标题/摘要等真实前缀，纯占位时显示“卡片正文暂不可解析”，不会把升级提示当正文。`ResolveCardResourceReferences()` 会递归识别卡片里的 `image_key/imageKey/file_key/fileKey`，复用飞书消息资源下载和缓存链路把卡片内图片/文件作为附件展示。只有旧索引缺少原始卡片 payload 时才退回审计摘要或可解释的不可解析提示。
- 会话详情支持强制刷新，宿主会绕过详情缓存重新读取会话历史；旧索引中图片/文件消息缺少资源键时，会触发会话级远端重同步。
- 会话详情会读取 `data/outbound-refs.json` 中的机器人出站消息引用，只对已确认由本机器人发出的 Feishu `senderType=app` 消息显示“撤回”按钮；撤回资格必须同时匹配 channel、当前 chat 和 platform messageId。旧历史消息缺少出站引用时，只有 `senderId` 命中 `CTI_FEISHU_APP_ID` 或 `CTI_FEISHU_BOT_APP_IDS` 的当前机器人 app id 才显示撤回，避免误撤其他应用卡片。`history.recallBotMessage` 与按钮显示复用同一目标解析：已知出站 ref 直接撤回；旧历史当前 bot app 消息会先补一条 `history` 类型追踪记录，再通过受控 `LarkCliGateway` 调用官方撤回命令，并在这一已确认边界传递 `--yes`。成功后标记 `recalledAt`，失败时记录 `recallError` 并在详情页展示；前端也会显示“撤回消息”执行状态，避免按钮失败静默。
- 会话详情读取旧本地消息时仍保留显示层 mojibake 修复；需要改写历史 JSON 或记忆索引时走 `scripts/repair-history-mojibake.ps1 -Apply`，由备份 manifest 承担回滚。
- 会话详情会按 `sessionId` / `chatId` 关联 `workflow-runs.json`，展示 executor、阶段状态、prompt 摘要、prompt profile、recovery / retry 状态、模型来源、模型名、token / cache 汇总和事件时间线，方便回溯一次飞书请求从接收、路由、执行、重试到交付或失败的运行历程。
- 执行器页的“最近 Workflow”与会话详情的“运行历程”都只消费 run 顶层摘要字段，不再反向解析 `events[].data` 拼模型、token 或证据信息，避免前端与运行时事件细节耦合。run 顶层 `execution` 会展示 `requiredEvidenceKind`、`evidenceSatisfied`、`noEvidenceRetryAttempted` 和 `requiredToolFamilies`，用于定位模型是否按要求调用了工具。
- 执行器页的“最近执行记录”展示最近 5 条带执行器的任务，并直接显示开始时间与耗时；会话详情“运行历程”额外展示开始、结束和耗时，用来快速判断一条 run 是瞬时失败、正常完成还是仍在执行。
- 工作台和会话详情的重试入口通过 `WorkflowGateway -> workflow-control-cli -> Runtime` 提交命令，宿主不直接改写 `workflow-runs.json`。已有生成结果时显示“重试投递”和分项确认数，Runtime 只允许投递路径；未知发送结果提示可能重复。执行重试在输入不完整或副作用不明确时拒绝，Runtime 离线返回不可用；按钮可见不等于已获准执行。
- `RuntimeCliProcess` 为 Workflow、计划任务、活动回复和模型目录 Gateway 提供共用进程生命周期：参数使用 ArgumentList、禁用 shell、stdin 关闭、stdout/stderr 按 UTF-8 解码并各限 1 Mi 字符、超时终止仍在运行的进程树。该层只治理 CLI 生命周期，不声明为操作系统隔离沙箱。面板 .NET 默认扫描排除 `web/node_modules`，WebView 资源仍由显式 `wwwroot` 内容项发布。
- 顶栏显示受管摘要或面板构建版本；开发差异通过目标诊断脚本核对。
- `scripts/sync-live-skill.ps1 -ControlPanelOnly` 默认只构建和部署 `apps/control-panel/web` 与 `CodexImSuiteControlPanel.exe`，成功后才处理 `dist/control-panel` 进程锁。预制候选须核对新旧面板哈希；显式提供已审阅的配套哈希时，可同时安装固定文件 `dist/mcp-credential-status-cli.mjs`，发现不同的现存文件即拒绝覆盖。失败时恢复旧面板并移除本次创建且哈希仍匹配的配套文件。旧面板回退副本位于系统临时目录，`control-panel-deployment-receipt.json` 记录独立部署哈希、回退路径和配套文件信息。此入口不更新全量 `.suite-release.json`、常驻 Bridge、Core、凭证录入 CLI 或 WebView2 用户数据。
- 面板部署状态由发布目录、实际 exe/Web 资源与独立回执核对；Bridge/core 的内容差异和全量同步时间独立保留。commit 不同仅表示来源不同，不能单独推断 Live 落后；面板内容已更新而 Bridge/core 存在差异时展示版本分叉，不能靠重写旧指纹伪造整套已同步。
- 控制面板唯一正式 exe 入口是 `CodexImSuiteControlPanel.exe`；live 同步、doctor、fingerprint 和内容 hash 都只认该入口。旧 `ClaudeToImControlPanel.exe` 不再发布，若 live 目录仍残留会在同步时清理。
- “权限”页读取 `permissions.json` 和最近会话参与人，支持按渠道、角色、名称或 ID 过滤，能把用户设置为 `Viewer`、`Operator` 或 `Owner`，并同步兼容 env 后重启 bridge。
- 会话详情的参与人列表不再只提供一次性“加 Owner”，而是进入同一套权限库，可直接设置三档角色；显示名优先来自飞书历史，拿不到时显示原始 ID。
- 设置页新增 `path.pickFolder` / `path.pickFile` / `path.openAny` 等目录选择协议，路径字段支持拖拽、回填和快速打开。
- WebView 通过 `settings.listReplyPresets` 和 `settings.applyReplyPreset` 使用预设。 `settings.summarizeReplyStyle` 返回草稿，只有用户显式保存时才写入配置。
- Git 提交、推送和发布预检由开发者在面板外执行。
- Ollama 状态卡只展示当前 daemon 生命周期内的最近路由；bridge 重启时会清掉旧的 fallback / refusal 瞬时状态，避免把历史 `usage limit` 或旧兜底信息当成当前异常。
- bridge 启动时会立即写入 `executor-status.json` 的 executor 基线状态；即使还没有新的飞书请求进入 provider，控制面板也能看到执行器目录、全局默认 executor 和兼容的会话默认 executor，不再把缺失状态文件误解为辅助器异常。
- `nodes.list` 报告真实本机节点，区分本机快照、Bridge 进程和飞书连接，不创建模拟远端节点。
- “专业 → 运行 → 系统蓝图”只用“正常 / 需要处理 / 未启用”展示用户入口、Bridge 收发、AI 执行、MCP/记忆/提醒辅助和最终回复链路；AI 执行节点按“Codex agent + 模型来源/自动切换链”口径解释当前状态，不再把本地 API 展示成独立兜底执行器。当前蓝图已重构为“主链路 / 辅助能力 / 处理面板”的两段式导航：上半部分负责快速定位节点状态与入口，下半部分集中承载主动作、跳转和不可用原因，仍复用 `runtime.invokeAction` 和现有页面跳转来检查状态、启动/重启服务、处理 MCP、刷新记忆或进入设置，避免普通用户先看到内部协议字段。
- “记忆索引”页第一屏优先展示关系树，左侧按来源展示 v2 用户记忆、群聊记忆、长期记忆和索引引用；右侧展开对应内容、相关对象、提醒关系、冲突和来源文件。原始知识单元表、相关对象表、联系表、路径、权重和答案审查 warning 保留在默认收起的高级诊断里。
- “记忆索引”页只保留知识/事实、会话/历史、Skill 元数据引用、关系、搜索、来源打开和表情包资产管理；知识单元行不再提供归档动作，Skill 索引固定不含正文。
- 提醒检查、完成、测试发送和来源打开迁移到“运行 → 会话”；记忆优化草稿、选择动作、应用、撤销、定期整理以及归档恢复/删除迁移到“治理 → 设置”。旧 command 名称保持不变，只调整页面归属。
- “记忆”页同时提供“表情包语义进化”和只读兼容资产视图。语义进化页通过 HostBridge 调用 `memory.stickerSemantics.*`，展示四种 revision 状态、global/chat/user scope、patch、结构化 avoid rule、独立支持/矛盾会话数、接受/拒绝/回滚以及人类档案同步状态；所有 mutation 都带 `expectedBaseHash` 进入 `StickerSemanticGateway -> sticker-semantic-cli.mjs`。旧 `memory.updateFeishuSticker` 等命令只保留到同一 Gateway 的兼容映射，C# 不再拥有 `WriteStore/SetArchived/DeleteArchived` 事实源。
- 记忆仓库路径现在强制落在默认工作目录外；如果 `CTI_MEMORY_REPO_DIR` 指向默认工作目录或其子目录，宿主和运行时都会自动回退到默认记忆仓库。Windows 默认记忆仓库为 `E:\cli-md`。原始 Feishu history、history index、message archives、审计和运行状态继续留在 `CTI_HOME\data` / `CTI_HOME\runtime`；只有主动记录或长期可复用的摘要、语义、表情包和项目事实进入记忆仓库。Codex / agent 工具环境会显式透传解析后的 `CTI_HOME`，历史检索脚本也在 env 缺失时优先发现 `%USERPROFILE%\.claude-to-im\data`，避免把旧 `E:\cli-md\data\messages` 副本当作当前飞书聊天记录。
- 记忆 Markdown 不再因为关键词命中就绕过 agent。明确“回忆 / 搜索 / 上次 / 记得”类请求和符合记忆键形态的短问题会检索记忆；是否可作为高置信答案证据由通用 `MemoryReplyDecision.type='high_confidence_evidence'` 按结构化命中、质量和置信度判断，不再在 bridge-core 里为单个词条写快路径。agent 终答整理时会继续看用户意图：列表/全量请求输出全部命中的键值，单项查询才输出单个匹配项。其他请求只把相关记忆作为上下文注入主执行链。
- 桥接运行时的 `data/memory-profiles.json` 只保留按用户 ID 与 chatId 隔离的有界会话/群聊摘要；加载旧文件时会丢弃 global profile，落盘时也不会保留全局画像。它是临时检索候选，不能代替记忆意图分类、不能写入记忆仓库，也不能绕过主 agent 形成快捷答案。新长期事实通过受控链写入记忆仓库的 `codex-im-suite/memory/v3` 分区：`memory/users/<channel>/<userId>/`、`memory/groups/<channel>/<chatId>/` 或 `memory/long-term/`；旧 `data/memory/v2` 只读兼容，旧的 `data/explicit-memories` 和未分区 `data/memory` 不参与记忆检索。

面板原则：

- 面板只做 orchestration，不承载桥接业务逻辑。
- 日常入口优先展示可处理的任务与原因；节点、执行器和诊断由服务与专业页面承接。
- 服务按钮放在对应服务卡里。
- 状态优先读真实进程和运行审计，不再只信旧 `status.json`。

HostBridge 命令协议：

```json
{ "id": "request-id", "type": "command", "command": "state.refresh", "payload": {} }
```

响应：

```json
{ "id": "request-id", "type": "result", "ok": true, "data": {} }
```

宿主推送：

```json
{ "type": "state", "data": {} }
```

当前核心白名单命令分组：

- 状态与服务：`state.refresh`、`panel.*`、`bridge.*`、`codex.*`、`localLlm.*`、`ollama.*`
- 运行版更新：`live.openUpdateCenter` 仅本机主安装版 WebView2，无参数。
- Workflow 和执行器：`workflow.listRuns`、`workflow.getRun`、`workflow.getEvents`、`workflow.retryRun`、`workflow.cancelActiveReply`、`workflow.desktopLink`、`workflow.desktopOpen`、`executor.list`、`executor.check`、`executor.setSessionDefault`。重试/补交与桌面 `workflow.inspectWorkspaceReview` 共用隔离自检的发行目录定位，目标 CLI 缺失时不跨版本回退；定位结果只表明调用的 CLI 来自哪个版本，不代表已识别 daemon 版本。
- 节点：`nodes.list`
- 权限：`permissions.list`、`permissions.upsert`、`permissions.remove`、`permissions.syncFromConfig`、`permissions.applyAndRestart`、`permissions.groups.get`、`permissions.groups.save`
- 运行单元：`runtime.listUnits`、`runtime.invokeAction`
- 扩展：`extension.enable`、`extension.disable`、`extension.remove`、`extension.install`
- 扩展导入：`extension.detectImport`、`extension.importFromFolder`
- 在线扩展目录：`extension.catalog.list`、`extension.catalog.refresh`、`extension.remote.preview`、`extension.remote.install`、`extension.remote.remove`
- 会话：`history.listSessions`、`history.getSessionDetail`、`history.recallBotMessage`
- 记忆：`memory.status`、`memory.search`、`memory.openSource`、`memory.reminders`、`memory.checkReminders`、`memory.testReminder`、`memory.restoreArchive`、`memory.optimizeStatus`、`memory.optimizePreview`、`memory.optimizeApply`、`memory.optimizeUndo`、`memory.optimizeDiscard`、`memory.optimizeSchedule`
- 设置与路径：`settings.read`、`settings.save`、`settings.listReplyPresets`、`settings.applyReplyPreset`、`settings.summarizeReplyStyle`、`path.pickFolder`、`path.pickFile`、`path.openAny`
- 共享设置快照的 `runtimeBackend` 对应 `CTI_RUNTIME`。旧客户端缺字段时保留原值；旧 `auto` 仍优先 Claude。未固定机器人在本机显式编辑列表或默认值时，设置页按默认执行器同步提交兼容引擎（Claude CLI 用 `claude`，其余用 `codex`），不是把其他执行器的任务交给 Codex。固定机器人的默认值由主面板维护。模型和语音单独保存不切换引擎。是否准备本地 API 还须核验已启用 Codex 及其模型来源。
- 历史消息解析会优先提取 Feishu `text / post / interactive` 内容；`interactive` 原始卡片 JSON 会被转换为通用展示字段，卡片消息不再统一显示成 `[卡片消息]` 占位。对旧索引里遗留的卡片占位，控制面板会按 `messageId` 从 `data/audit.json` 回填可见摘要，并忽略 audit 里同样只有客户端升级提示的无效摘要。远端同步若发现 `body.content` 只有兼容占位，会保留整条 Feishu message item 作为 `RawContent`，让后续详情解析继续寻找嵌套卡片正文、summary、`image_key/file_key` 和附件资源，尽量不要求用户手动全量重同步。
- 历史消息解析会保留飞书 `image / file` 资源键和文件名，也会从 `interactive` 卡片 JSON 里递归提取内嵌 `image_key/file_key` 作为附件资源；旧索引缺少资源元数据时，详情页会触发一次会话级 full sync 尝试补齐。资源下载失败或权限不足时，前端显示明确的附件占位和状态，不伪装成已加载图片。

Control API HTTP 接口：

- `GET /healthz`
- `GET /api/state`
- `POST /api/commands`
- `GET /api/events`
- `GET /api/session/{chatId}/{sessionId}`
- `GET /media/{resourceId}`

远程部署入口：

- `scripts/start-control-api.ps1` 可直接启动 API-only 模式。
- `CTI_CONTROL_API_HOST` / `CTI_CONTROL_API_PORT` 控制监听地址。
- `CTI_CONTROL_API_PUBLIC_BASE_URL` 用于反向代理或公网地址下生成媒体 URL。
- `CTI_CONTROL_API_AUTH_ROLE` 控制远程 token 的角色等级，默认 `viewer`。
- 非本机请求通过 `Authorization: Bearer <token>` 或 `?token=<token>` 认证；浏览器模式会保存 URL 里的 token 并用于 HTTP/SSE 请求。

## 5. Manifest 驱动扩展

截至 2026-04-22，扩展 manifest 使用 `extension-manifest/v1` 协议。`suite.manifest.json` 是协议版本和 manifest 目录的入口，`scripts/validate-extension-manifests.ps1` 负责校验现有 MCP、skill、plugin 清单。

所有扩展 manifest 都必须声明：

- `id`
- `displayName`
- `type`
- `version`
- `compatibility`
- `category`
- `optional`
- `installState`
- `source`
- `enabled`
- `description`

通用字段含义：

- `compatibility.protocol` 固定为 `extension-manifest/v1`。
- `compatibility.suite` 声明兼容的 suite 版本范围。
- `category` 用于面板展示和运营分组。
- `optional` 表示缺失时是否阻断主流程。
- `installState` 表示 `bundled`、`external`、`configured` 或 `missing`。
- `source` 指向项目内路径、外部插件标识或外部安装源。
- `aliases` 给运行时提供自然语言匹配词，MCP 快路径按 manifest 动态解析目标，不再维护固定 MCP 名称列表。
- `installer` / `bootstrap` 用于声明可由控制面板触发的安装脚本；宿主通过白名单环境变量把扩展 ID、类型、source 和 manifest 路径传给安装脚本，不允许前端直接执行 shell。

截至 2026-05-22，控制面板在线扩展目录升级到 v2 三层聚合：

- 静态层来自 `config/extension-catalog.json`；动态层默认定期抓取 `npm / PyPI / GitHub / Hugging Face / Ollama Library / Official MCP Registry` 六类来源；自定义层通过 `CTI_EXTENSION_CATALOG_URLS` 追加。
- 动态层缓存落在 `C:\Users\admin\.claude-to-im\runtime\extension-catalog-dynamic-cache.json`；默认每 24 小时刷新一次，可通过 `CTI_EXTENSION_CATALOG_DYNAMIC_*` 调整来源、Top N 和刷新周期。动态刷新失败时回退到最近缓存，不阻断面板目录页。
- 下载和安装内容只落在 `C:\Users\admin\.claude-to-im\extensions`，不进入 `release` 或源码仓库。
- 用户安装生成的 manifest overlay 位于 `extensions\manifests\mcp.d`、`extensions\manifests\skills.d`、`extensions\manifests\plugins.d`，面板、`mcp-bridge`、`install-suite-skills.ps1` 和 `register-external-mcps.ps1` 会和 `config/*.d` 合并读取；`config/runtime.d` 只用于 suite 内建服务，不接受用户 overlay。
- 允许的安装 handler 固定为 `skill.copy`、`mcp.npm`、`mcp.uvx`、`mcp.zip`、`ollama.pull`、`manifest.record` 和 `codex-plugin.record`；HTTPS URL 预览只接受单个 catalog item JSON 或带 `extension.json` 的 zip。
- stdio MCP overlay manifest 可以声明 `env`；`register-external-mcps.ps1` 会把这些键值展开为 `codex mcp add --env KEY=VALUE` 参数。搜索、抓取、外部 API 这类扩展应通过 manifest/env 传入服务地址或密钥引用，不在注册脚本里写死具体 MCP 名称或参数。
- 面板快照会给每条目录项补充 `sourceLayer`、`sourceName`、`fetchedAt`、`rankBasis` 和 `rankOrder`，让用户区分“静态种子 / 动态排行 / 自定义 URL”三层来源；相同 `type + id` 冲突时按 `custom_url > seed > dynamic` 取优先项。
- 目录快照会同时识别 `installed-lock.json`、本机 Ollama `/api/tags`、内置 `config/*.d` manifest 和用户 overlay manifest。内置 config 记录显示为已安装但不可从目录删除，只有用户 overlay 或安装锁记录显示可“移除记录”。
- “移除记录”只删除 suite 生成的用户覆盖层 manifest、launcher 或安装锁记录；不删除 Ollama 模型本体、OpenAI bundled 插件缓存或外部包管理器内容。
- 精选目录条目有 `sha256` 时安装前校验；没有校验值的 URL 被标记为不可信，必须由用户确认。远程 Control API 安装和移除要求 Owner；飞书入口还会先发 Owner 确认卡片。
- Codex app plugin 条目可以出现在目录中作为 `codex-plugin.record` 记录项，例如 Browser 插件记录为 `source=codex-plugin:browser-use`；安装只写 suite 记录，移除只删除 suite 记录。

### 5.1 MCP

目录：

- `config/mcp.d`
- `C:\Users\admin\.claude-to-im\extensions\manifests\mcp.d`

当前 MCP：

- `unityMCP`
- `blenderMCP`
- `pictureMCP`
- `unityPrefabMCP`
- `ignisMCP`

每个 MCP 通过 JSON manifest 声明：

- `id`
- `displayName`
- `type`
- `version`
- `compatibility`
- `category`
- `optional`
- `installState`
- `source`
- `aliases`
- `enabled`
- `launcher`
- `stopLauncher`
- `cwd`
- `env`
- `healthCheck`
- `registerName`
- `description`
- `installer`

`healthCheck.kind=http` 只表示端口或 HTTP endpoint 可达。资源级 manifest 声明 `kind=mcp-http-resource`、`resourceUri` 及匹配条件；控制面板按声明匹配资源摘要。Runtime 对 `mcpforunity://instances` 单独核验：资源必须唯一匹配所请求的 URI，正文须为严格 JSON，顶层或 `data` 中有唯一非负整数 `instance_count`，如同时列出实例则数量须一致。计数大于零只证明有注册实例；发现与执行还须用只读 `execute_code` 读取 `UnityEngine.Application.dataPath`，校验当前 Editor 项目与 manifest `cwd` / `CTI_UNITY_PROJECT_PATH` 及允许根目录一致。

MCP 安全规则：

- MCP manifest 必须显式声明 `cwd`；缺失时不再回退到 suite root 或跳过工作区校验。
- MCP manifest 的 `cwd` 必须真实存在且是目录；不存在时健康检查、启动、列工具和调用工具都会失败，不再 fallback 到 suite root 隐藏配置错误。
- MCP 的 `cwd` 必须命中当前默认工作区、允许根目录、Unity 工程路径或用户扩展包根目录。
- 不符合时拒绝启动、检查、列工具和调用工具；Unity MCP 在 `tools/list` 和 `tools/call` 前还会校验当前 Editor 项目一致性，避免把 ST3/ST4 之类错绑项目的工具目录或工具结果交给 agent。`scripts/validate-extension-manifests.ps1` 也会在发布前拦截缺 `cwd` 的 MCP manifest。
- 产物类 `mcp_call` 由 runtime 使用本轮 `TurnStorageHost` 返回的目录强制覆盖注入 `artifact_root`；模型传入的同名字段不可信。Picture MCP 与 Unity Prefab MCP 的默认或相对输出只能位于该根内，`../` 越界会拒绝，缺根会失败关闭；绝对 `output_path` 是兼容的显式输出入口，必须由后续项目注册表和写入门禁裁决，MCP 不得自行猜测项目根。
- `mcp-bridge` 对 HTTP MCP 和 stdio MCP 都提供统一的 `tools/list` 与 `tools/call` 能力。Runtime 的 stdio 实际传输由 `mcp-stdio-transport.ts` 拥有：初始化、initialized 通知和目标请求严格按序，响应绑定当前请求且 result/error 互斥；合法平台通知不作为请求结果。stdout/stderr 按原始字节合计计算，默认 4 MiB、可信内部请求最高 16 MiB，出站单帧最多 1 MiB；两路严格流式 UTF-8 解码包括 EOF，stderr 不进入异常文案。环境复用 `runtime-process.ts` 白名单，仅叠加 manifest 显式服务变量，拒绝大小写重名、NUL、超量及 Node/.NET loader 注入项。PowerShell launcher 使用绝对系统入口、UTF-16LE EncodedCommand 和显式 UTF-8。失败只输出固定诊断，不自动重放工具；清理复用公共进程终止入口并等待 close，未确认时阻塞且保留原始失败码。父先退出时 taskkill 可能无法证明 detached 后代清理，不能以 close 或该传输模块宣称 OS 隔离；MCP 依赖打包、同回合投影及 AppContainer 装配仍待完成。

Runtime 的 MCP 服务控制复用 `runtime-process.ts`，只继承环境白名单并叠加 manifest 显式服务变量及可信 suite/Unity 路径；manifest 环境文本与路径插值分离，只展开已知占位符，token/参数/URL 片段保持字面值，不做 path.normalize；拒绝重名、NUL、超量与 loader 注入，严格流式 UTF-8/EOF 并按 stdout/stderr 原始字节合计预算。PowerShell 使用绝对系统入口、EncodedCommand 和显式三种 UTF-8 编码；启动/停止统一等待脚本退出或取消清理，输出不进入控制回执。HTTP launcher 可将长期服务交给其自己的 supervisor，但控制脚本完成不证明服务健康、停止状态或 detached 后代已清理。

`checkHealth/startService/stopService` 接受同一取消与截止时间选项，健康默认 5 秒、控制默认 60 秒。普通健康 GET 禁止重定向并立即取消正文，只报告状态码与传输可达；注册探测只消费有界成功退出的 stdout，资源探测复用有界 MCP HTTP 并返回固定摘要，不外发远端正文、端点和项目绝对路径。LocalAgent 普通 MCP 和 Ignis 等待/预检传递本轮信号，启动后健康失败产生失败终态，不继续执行工具。上述为服务控制和进程边界，不提供 MCP OS 隔离或远端副作用回滚。

公共进程底座对被消费的文本使用严格 UTF-8；仅可信 Runtime 直接调用、正文完全不消费的原生诊断可显式 `discardOutput`，stdout/stderr 返回空值但原始字节预算、超时、取消和清理保持不变。该选项未暴露给模型、MCP 协议或 Shell 工具。NodeClient 实机夹具的 `icacls` 授权只消费退出码，明确丢弃本机代码页诊断；后续真实隔离执行仍验证权限、取消与清理，不用解码替换字符放宽协议。
- Unity 截图、Blender 操作等复杂任务默认走 Codex 主脑，不由本地 MCP 快路径接管。
- Ignis MCP 允许本地模型快路径直接提交和查询创意生成任务，但不接收仓库内保存的密钥。

```mermaid
flowchart LR
  SuiteManifest[suite.manifest.json] --> Protocol[extension-manifest/v1]
  Protocol --> ManifestDir[config/mcp.d]
  Catalog[extension-catalog/v2 在线目录] --> UserOverlay[CTI_HOME extensions/manifests]
  UserOverlay --> Loader[MCP manifest loader]
  ManifestDir --> Loader[MCP manifest loader]
  Loader --> AliasMatch[按 aliases 和 displayName 匹配目标]
  Loader --> WorkspaceCheck{cwd 是否允许}
  WorkspaceCheck -->|否| Reject[拒绝启动或调用]
  WorkspaceCheck -->|是| Register[注册到 Codex]
  WorkspaceCheck -->|是| StartStop[面板启动和停止]
  WorkspaceCheck -->|是| Health[健康检查]
  WorkspaceCheck -->|是| ToolCall[本地工具协议列工具和调用]
  StartStop --> ManagedProcess[托管进程]
  Health --> HttpMcp[HTTP MCP]
  Health --> StdioMcp[stdio MCP]
  ToolCall --> HttpMcp
  ToolCall --> StdioMcp
```

### 5.2 Skills

目录：

- `config/skills.d`
- `extensions/skills`
- `C:\Users\admin\.claude-to-im\extensions\manifests\skills.d`
- `CTI_HOME\extensions\drafts\skills`
- `CODEX_HOME\skills`

运行边界：

- `config/skills.d` 和 suite `extensions/skills` 是随项目发布的声明/备份来源；`CODEX_HOME\skills` 是正式安装事实目录。
- Registry 文件为 `CTI_HOME\data\skill-registry.json`，损坏时可从 `.bak` 恢复；禁用 Skill 迁移到 `CTI_HOME\extensions\disabled\skills` 后仍保持可见。
- 自建草稿位于 `CTI_HOME\extensions\drafts\skills`；安装 staging、backup 分别位于 `CTI_HOME\extensions\staging\skills`、`CTI_HOME\extensions\backups\skills`。
- 面板和飞书只调用 runtime lifecycle，不直接复制目录或拼接安装命令。官方脚本路径从 `CODEX_HOME` 推导，进程调用使用参数数组，不执行 shell 插值。

当前纳入项目备份的 skills：

- `memory-repo-retrieval`
- `feishu-document-generation`
- `unity-mcp-orchestrator`
- `blender-mcp-glb-unity-pipeline`
- `github-bmad-master`
- `github-memory-protocol`
- `ignis-cli`

同步到本机 Codex：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-suite-skills.ps1
```

### 5.3 Plugins

目录：

- `config/plugins.d`
- `C:\Users\admin\.claude-to-im\extensions\manifests\plugins.d`

当前记录：

- `browser-use`
- `build-web-apps`
- `game-studio`

## 6. 本地 API 模型来源

飞书 `resource-content-type.ts` 负责 SDK 与 HTTP 文件响应的文本类型识别，复用 `input-evidence.ts` 的文本 MIME。JSON 必须有明确的文件附件标记，HTTP 回退还须是对应消息资源的未重定向完整 200；SDK 状态响应不注入，HTTP 状态仍进入平台错误诊断。文本不按文件名或未知二进制猜测；图片和 PDF 继续按文件头识别。兼容 API 在 Provider 层独立核验当轮开关、严格 UTF-8 和预算，输入回执由实际提交的附件生成。

面板模型目录、兼容文本推理与工具能力探测由 `ModelApiGateway -> model-api-control-cli.mjs -> model-api-control.ts` 进入 Runtime；输入/结果以 `packages/contracts/src/model-api.ts`、`schemas/model-api.schema.json` 的 `cti-model-api-probe/v2` 为准，C# 仅维护逐字段核对的薄 DTO。健康探测只读模型目录并核验配置模型；`inference` / `inference-stream` 使用正式 `ModelApiTransport` 发送一条固定的无工具消息，不以目录可用为前置条件。测试区分完整 SSE 与同请求 JSON 降级，不返回模型正文，也不保存能力状态。工具探测要求唯一 function 调用及精确 marker JSON，不执行模型返回的工具。Codex API 配置检查与原生 Codex CLI OSS 不在此次兼容推理验收范围内。

v2 明确区分 `keep / set / clear`。只有用户为本次测试明确填写的新值才通过 Unicode 环境变量传入 CLI；已保存密钥留在 Runtime，只有 provider 及完整规范化服务地址（包括端口、路径和查询）一致才使用。旧面板与新 Runtime 不混用诊断协议；混用时拒绝运行。非本机 Control API 的这些诊断要求 Operator，审计不记诊断或保存设置 payload。诊断结果只保留地址 origin。面板保存从本次读取的配置行检查旧值：已有密钥时，变更保存地址文本（或本地 provider 类型）需要显式替换或清除；检查不执行模型请求，也不是跨进程配置事务。

```mermaid
flowchart LR
  Panel[面板模型诊断] --> Gateway[模型探测 Gateway]
  Gateway --> CLI[Runtime 探测 CLI]
  CLI --> Probe[工具能力探测]
  CLI --> TextProbe[无工具文本探测]
  CLI --> StyleDraft[回复风格草稿]
  CLI --> Catalog[模型目录]
  Probe --> HTTP[共享有界 HTTP 边界]
  TextProbe --> HTTP
  StyleDraft --> HTTP
  Catalog --> HTTP
  Inference[正式兼容 API 推理] --> HTTP
  HTTP -->|流式响应| SSE[SSE 完整性验证]
  SSE -->|普通回答| Preview[有界临时预览]
  SSE -->|完整响应| Commit[终答或工具规划]
  Probe -->|当前配置精确一致| Profile[能力记录]
```

面板 `reply-style` 动作同样经模型 Gateway 和 Runtime CLI，使用独立 `cti-model-api-reply-style/v1` 请求/结果。Runtime 读取已保存的本地模型配置，以固定风格提示和用户提交的文本发起单个请求，不预查目录，也不使用 Agent、工具、历史、附件或其他提供者。请求上限为 2000 个 UTF-16 单元，响应上限为 32 KiB，HTTP 时限为 30 秒。只返回通过检查的单行草稿或固定失败状态，草稿不写配置、不记录日志。非本机 Control API 要求 Operator 或以上，审计只留调用状态等元数据；面板关闭或调用方断开会取消所属 CLI。

上述 Runtime HTTP 调用在 `model-api-transport.ts` 共用默认 4 MiB、内部上限 16 MiB 的实际响应字节预算、严格 UTF-8、禁止重定向、父取消和超时；`http-response-body.ts` 收口 JSON 与 SSE 的有界读取。HTTP 非成功状态不读取远端正文，超量或格式失败立即停止连接。能力诊断不保存模型原文或错误响应片段。取消不覆盖能力状态，目录取消覆盖外部 API 分支和官方目录补充查询。工具测试结束后由可信 CLI 重新读本机配置，provider、规范化端点、model 和 key 一致时才保存，结果 `persisted` 明示是否落盘；未保存或已变化的配置只返回本次结果。能力记录与运行摘要仍是两文件写入，其事务、全部存储 schema 和锁恢复尚未完成。

`model-api-json.ts` 统一模型 HTTP 正文及 Chat Completions、Responses 的每条 SSE JSON 记录。在有界 UTF-8 解码后，解析器要求单个对象，拒绝任意层级的重复键（含转义后同名）及超过 64 层的嵌套，再交给各协议的终态和字段校验。原始 `[DONE]` 仅由各协议裁决。模型目录和工具能力使用同样的普通 JSON 检查；工具探测规则摘要已升级，旧通过状态需要重新测试。歧义响应无法派发动作或成为终答，用户仅看到固定协议诊断；已有合格产物仍可通过原回合补交，其执行失败不变。

当前本地 API 链路：

- 默认 Ollama server，也可配置 LM Studio、vLLM、OpenAI-compatible 或 custom
- 默认地址 `http://127.0.0.1:11434`
- 默认模型 `qwen2.5-coder:7b`
- 兼容 API 端点由 `model-api-endpoints.ts` 解析，保留网关前缀和版本；原生 Ollama 模型目录仍可使用 `GET /api/tags`
- Codex agent 执行能力由 provider registry 声明；当前只有 `ollama` 和 `lmstudio` 支持 `codex exec --oss --local-provider ...`

定位：

- `ollama / lmstudio` 的原生 OSS CLI 与 `custom / openai-compatible / vllm` 的 Runtime HTTP + JSON 工具循环分别由 provider registry 声明；原生 CLI 支持与 Runtime Agent 支持是不同能力。
- 面板配置写入 `CTI_LOCAL_AI_*`，Provider 根据本轮工作区计划调用模型来源；轻聊推理与真实工具执行分别保留证据门禁。
- Runtime 进入 Codex 链并选中“本地 API”（手动配置或自动切换命中 `local_api`）时复用正式 Provider 装配，兼容 API 不因缺少原生 OSS CLI 而自动禁止 Runtime 工具链。兼容 API 默认只发送聊天文本。`model-api-input.ts` 独立准入 `CTI_LOCAL_AI_IMAGE_INPUT` 的 PNG、JPEG、WebP 和 `CTI_LOCAL_AI_TEXT_FILE_INPUT` 的 UTF-8 纯文本、Markdown、CSV、TSV、JSON。它检查本轮已有字节、ID、媒体签名或严格 UTF-8、单件/总量及数量，任意输入非法则整批在调用模型和工具前拒绝。图片使用 `image_url` data URI；文本保留在带 JSON 数据段的用户消息，Context Broker 规则仅在有文本附件时注入。有图才使用多段内容；附件不带文件名和本地路径，不读取磁盘或 URL。开关只允许发送指定附件，不证明模型理解能力。
- 纯图片任务只经过推理；取得有效响应后由 Provider 发出 `cti-input-evidence/v1`，只包含真实发送的 ID 和媒体类型。图片加工具的回合保留原来的工作区、工具和产物门禁；规划和终答都带同一组已准入图片，跳过纯文本的确定性快捷计划及模型规划失败后的工具兜底。终答失败仅报告已完成的执行阶段。音视频、其他文件和真实外部模型及平台验收仍待完成。
- 开启 `CTI_LOCAL_AI_STREAM` 时，正式兼容 Provider 请求 Chat Completions SSE；网关忽略流式时同一请求可返回完整 JSON。`model-api-event-stream.ts` 检查独立记录、事件数预算和内容，只有单一 choice 以 `finish_reason: stop` 结束且随后收到 `[DONE]` 才接受结果；仅有任一信号或存在不支持的工具输出均拒绝。普通回答至多发布 8192 UTF-16 代码单元的临时 `preview_delta`，由 `delivery_layer.inference_preview` 归属；预览不写入最终正文、动作、输入证据或交付。工具规划、受限回合和终答整理等完整响应才处理。自动来源一旦发布预览即固定当前候选，断流交付失败，不静默重跑。
- `model-api-responses.ts` 适配完整 `/responses` 资源。现有 system/assistant/user 消息转换为该协议的输入，图片和 PDF 使用 `input_image` 与 `input_file`；请求带 `store: false` 和本次输出预算，不携带旧响应 ID 或平台工具。JSON 和 SSE 只采用唯一的 `final_answer`，可忽略此前的显式 `commentary` 和推理项；兼容旧网关的单条无阶段助手文本。SSE 复用同一字节预算、UTF-8、取消和分帧；只有同一响应 ID 的 `response.completed` 快照才可以完成。以 item ID、输出索引和内容索引核对增量与各类 done 正文。只有明确的终答首段可增量预览，其余文本待完整快照确认后按内容顺序显示。拒答、不完整、远端工具项和 `[DONE]` 均不能代替完成。Probe 可忽略合规过程消息，仍须验证唯一函数与精确 marker，不执行该函数。`store: false` 是请求设置，第三方服务保留策略需独立核对。
- Codex Hub 手动固定兼容 API 时，普通回合统一使用正式兼容 Provider，覆盖流式、普通 JSON、附件与工具；受限推理和显式外部执行器的分派保持原有优先级。`hybrid` 和 `local_only` 不再把手动来源送入旧轻聊或本地兜底；终态错误按所选 Provider 收口，保留实际失败，不改换模型。外层负责普通聊天交付的 `executor.executing` 事件与内层 Workflow 合用 `publicModelApiOrigin`，请求仍使用完整端点。
- 不走 SSE 的 Chat Completions 推理由 `model-api-transport.ts` 统一校验 JSON。仅接受唯一文本分支；`finish_reason` 若出现必须为 `stop`，拒答、原生工具调用和错误载荷即使伴有正文也不通过。普通聊天、计划、附件、终答整理与面板文本探测使用同一入口；独立结构化工具探测保留自己的 marker 门禁。终答响应未通过传输校验时保持失败，不能从成功工具历史构造成功终态。
- 配置与请求仍走完整的兼容模型端点及凭据。`model-api-endpoints.ts` 的 `publicModelApiOrigin` 只用于运行观测；新执行器目录、模型状态事件、Workflow 执行摘要和本地模型状态的地址仅含协议、主机和端口。面板服务状态不再回显原配置地址。`local-model-capabilities/v2` 用 provider、完整规范端点、模型与密钥的 SHA-256 组合摘要绑定已验证结果，只保存源地址和受控探测事实；不匹配或旧版记录视为未测试，读取不改原文件。历史 Workflow 文件不做批量迁移。
- `readSingleModelApiJsonChoice` 由直接文本与工具探测共用。探测另检结束语义和完整的唯一 function 调用；只有单字段且值精确匹配的 marker JSON 形成证据。允许兼容网关省略结束原因，显式原因有冲突时失败。能力绑定摘要包括当前探测规则版本，读取通过记录时再检查固定探测摘要。`cti-model-api-probe/v2` 仍用原字段，schema 和 C# 同时要求 `passed` 恰有一条命名证据，其他结果不报告已确认工具名。空模型名不触发模型请求。
- `ExecutionRequirement.requiredToolFamilies` 会驱动本地 JSON 工具协议暴露哪些工具族；`strictToolEvidence` 由工具族是否涉及本地状态、shell、文件、产物、Unity/Blender 等可验证执行面推导。严格证据任务必须拿到匹配工具族的成功 `tool_result` 才能完成，例如 Unity MCP 请求必须出现 `mcp_call` / `unity_mcp_execute_code` / Unity MCP 工具证据，不能由普通 shell、Edit 或无关工具结果满足。非严格工具族会优先尝试 manifest/MCP 工具，工具不可用时允许官方/外部模型基于自身能力回答，但不能声称工具成功。MCP discovery fallback 只读取 `requiredToolFamilies` 和 MCP catalog/schema，不在 provider 层维护另一套用户句式特例。
- `config/action-manifests.d` 是当前通用工具动作 manifest 目录，协议为 `action-manifest/v1`，用于把高置信短句映射为 `mcp_call`、`unity_mcp_execute_code` 或 `shell_artifact`。`config/local-agent-tools.d` 只作为历史兼容 overlay 读取，不再承载内置动作；同一 `id` 同时出现在新旧目录时，新目录优先，旧条目会被诊断为 duplicate 并忽略。用户安装层 `extensions\manifests\action-manifests.d` 可用同一协议覆盖内置 action，同级重复只保留优先级更高的定义并输出诊断。runtime 加载和发布前校验都会对坏 JSON、缺 `id`、缺 `mcp.tool`、缺 `shellArtifact.artifactPaths` 等问题输出诊断并跳过或拦截，不能静默丢弃。面向通用中台的新动作必须进入 `action-manifests.d` 或未来的统一 extension capability，不再扩展旧 `local-agent-tools.d`。

脚本：

- `scripts/local-llm/setup-ollama.ps1`
- `scripts/local-llm/stop-local-llm.ps1`
- `scripts/local-llm/healthcheck-local-llm.ps1`
- `scripts/export-glb-asset-package.ps1`

新配置优先级：

- `CTI_LOCAL_AI_KIND`：`ollama`、`lmstudio`、`vllm`、`openai-compatible` 或 `custom`。
- `CTI_LOCAL_AI_BASE_URL` / `CTI_LOCAL_AI_MODEL` / `CTI_LOCAL_AI_API_KEY` / `CTI_LOCAL_AI_TIMEOUT_MS`：本地 AI 请求入口、模型、可选 Bearer key 和超时。
- 面板 Web 与原生宿主通过 `PanelSettingsStateContract` 交换三个布尔开关，保存到 Runtime 已有的 `config.env`。兼容服务、地址或模型变更后，附件开关须重新显式启用；旧 payload 在目标不变时保留省略项。流式独立保留。开关不会进入 Agent 代写配置入口，也不代表完成了端点能力验证。
- `CTI_LOCAL_AI_IMAGE_INPUT`：默认 `false`。正式 `local_api` 兼容接口可启用图片输入；切换端点或模型须重新确认其数据接收和图片输入能力。
- `CTI_LOCAL_AI_TEXT_FILE_INPUT`：默认 `false`。只对同一正式入口独立启用受限 UTF-8 文本附件。
- `CTI_LOCAL_AI_PDF_INPUT`：默认 `false`。只对手动选定的兼容 API 入口启用本轮 PDF；不经 Files API、外链或自动切换。设置面板更换服务、地址或模型时需要重新选择。
- `CTI_LOCAL_AI_STREAM`：默认 `false`。用于正式 `local_api` 兼容推理；面板测试按当前开关选择普通或流式文本探测。工具探测和模型目录仍用普通 JSON。
- `CTI_CODEX_ROUTING_MODE`：`manual` 或 `auto_failover`，决定手动来源还是自动切换链。
- `CTI_DEFAULT_EXECUTOR_ID`：当前机器人默认执行器。设置 `CTI_ENABLED_EXECUTOR_IDS` 后必须属于该列表，本轮可信指令和会话偏好依次优先于默认；未设置列表时保留旧版兼容顺序。
- `CTI_DSH_MODEL`：DeepSeek Harness 使用的模型，空值沿用 Flash；只接受 `deepseek-flash` 或 `deepseek-v4-pro`。模型授权在本机原生窗口单独设置。
- `CTI_CODEX_MODEL_SOURCE`：`official`、`local_api` 或 `external_api`，手动模式下决定 Codex CLI 模型来源。
- `CTI_CODEX_API_FALLBACK_CHAIN`：自动切换模式下的来源顺序，默认 `local_api,external_api`；只有显式包含 `official` 才允许调用官方 Codex。
- `CTI_LIGHT_CHAT_FAST_PATH_ENABLED`、`CTI_LIGHT_CHAT_FAST_PATH_TIMEOUT_MS`、`CTI_LIGHT_CHAT_HISTORY_LIMIT`、`CTI_LIGHT_CHAT_MAX_INPUT_CHARS`：控制 Feishu 轻聊天 fast path，默认启用、独立预算 2000ms、最多保留 2 条短历史、输入上限 280 字符；禁用后普通 provider 路由仍按原策略执行。`CTI_PROVIDER_CIRCUIT_COOLDOWN_MS` 控制本地 provider 熔断冷却，默认 60000ms；`CTI_CODEX_FAILOVER_CANDIDATE_TIMEOUT_MS` 控制 Codex 自动来源候选首个有效事件期限，默认 2000ms；`CTI_MEMORY_INTENT_TIMEOUT_MS` 控制记忆意图分类预算，默认及最低有效值为 30000ms、最大 60000ms。`CTI_CODEX_RESET_STATE=true` 只用于诊断确认 Codex 状态库不兼容后的单次重置，默认保留健康状态库。`CTI_CODEX_BLOCKED_SKILLS` 以逗号或分号追加 bridge Codex Home 禁用 skill，`github-memory-protocol` 始终默认禁用。`CTI_FEISHU_LIGHT_CONTEXT_LIMIT` / `bridge_feishu_light_context_limit` 控制 Feishu 群聊轻量上下文补捞数量，默认 6 条、最大 12 条，只用于被 @ 或回复触发的短接话上下文。
- Feishu 轻聊天 fast path 会排除带明确可读对象的短句，例如 URL、文件路径、当前工作目录、仓库/项目目录、MCP manifest 或附件语义；这些请求即使语气很短，也会交给普通 provider/工具证据链判断，避免把“帮我看一下这个对象”误当闲聊。
- `CTI_CODEX_INHERIT_GLOBAL_MCP`：是否让 bridge Codex 继承桌面全局 `mcp_servers.*`，默认 `false`；普通飞书运行态不依赖桌面 MCP，避免外部 MCP 离线导致主模型失败。
- `CTI_CODEX_LOCAL_IGNORE_USER_CONFIG`：本地 Codex CLI OSS agent 是否忽略桌面用户配置，默认 `true`；这不会禁用内置 shell/file agent 能力，但会减少插件和全局 provider 配置干扰。
- `@openai/codex-sdk`：bridge-runtime 的外部可选依赖，当前随 suite 锁定到 `0.132.0`；live 同步会校验运行副本中的实际安装版本。
- `CTI_CODEX_FAILURE_FALLBACK_MODE`、`CTI_CODEX_LOCAL_FALLBACK_ENABLED`、`CTI_CODEX_LOCAL_FALLBACK_REASONING_EFFORT`：历史兜底键，已退出主策略入口；当前运行时和控制面板设置不再读取或写回。
- `CTI_MEMORY_OPTIMIZER_ENABLED` / `CTI_MEMORY_OPTIMIZER_INTERVAL_DAYS` / `CTI_MEMORY_OPTIMIZER_MODEL_SOURCE`：控制记忆定期整理草稿，默认关闭、7 天、`codex_primary`。
- `CTI_OLLAMA_*` 保留兼容；未设置 `CTI_LOCAL_AI_*` 时继续作为默认值来源。

旧 `CTI_LOCAL_LLM_SERVER_EXE`、`CTI_LOCAL_LLM_MODEL_PATH`、`CTI_LOCAL_LLM_SERVER_ARGS`、`llama-server.exe` 和 GGUF 路径配置已废弃。`CTI_LOCAL_LLM_*` 中的路由键暂时保留为兼容项；用户可见配置统一通过面板「执行器与模型」管理启用列表和各执行器的模型设置。

Ignis 会话映射：

- `C:\Users\admin\.claude-to-im\runtime\ignis-sessions.json`
- 按飞书 chat/session 保存最近 `turn_id`、`session_id`、`canvas_id` 和 `file_id`。
- 支持“继续上一版”“查上一个结果”“等待完成”等追问；只有明确引用语义才复用上一轮参考资产。

## 7. 记忆与历史

本地桥接数据默认在：

- `C:\Users\admin\.claude-to-im\data`

主要文件：

- `sessions.json`
- `bindings.json`
- `permissions.json`
- `permission-links.json`
- `feishu-oauth-tokens.json`
- `messages`
- `message-archives`
- `feishu-chat-index.json`
- `feishu-p2p-user-index.json`
- `feishu-history-index.json`
- `feishu-history`
- `outbound-refs.json`

记忆策略：

- 远端 Feishu 历史是主来源。
- 本地索引用于检索、加速、压缩和容灾。
- 云历史索引同步由 `channels/feishu/history/indexed-history-sync.ts` 统一执行：增量模式读取本地最新时间水位，并在整页均无更新消息时停止后续分页；全量模式读取全部页面，即使过滤后为空也写入完成快照。平台鉴权、消息类型正文解析和真实 OpenAPI 分页仍留在 adapter，索引持久化由 Host 提供。
- 当前群的索引查询参数与 Host 缺失失败关闭由 `indexed-history-retrieval.ts` 统一裁决，索引结果到用户任务 prompt 由 `indexed-history-prompt.ts` 确定性构造；adapter 只触发同步、注入受控 `retrieveRelevantFeishuHistory` 能力并装配结果。旧 direct recent-message 云端旁路及重复 Prompt 已删除，不允许在索引 Host 缺失时绕开当前群隔离。
- light context 的候选选择与时间边界已迁入 `light-context-selection.ts`，确保 receive_v1 异步准备不会把当前消息之后出现的平台消息注入本轮；回复附件的资源类型、精确原消息绑定、顺序和去重由 `attachment-recovery.ts` 生成下载计划。adapter 仍维护 native mention、outbound audit/card 壳恢复、evidence 置信度、真实附件下载和 prompt 说明；这些平台/资源职责不会下沉到纯选择器。
- Feishu 云历史可能只保留或只索引到用户问题、卡片摘要或平台可见占位；bot 自己的最终回复还要从本地 `messages` / `message-archives` 回捞。运行时检索命中历史用户请求时，会把相邻 assistant 最终答复作为同一条 evidence 返回；结构化 assistant 消息优先提取 `cti-final.text` 作为用户真正看见的答案，缺少最终结果块时也只使用可见 text block，不把进度中的 `tool_use`、`tool_result`、命令、路径或日志混入主记忆文本。
- AI 不直接吃全量历史，而是按 `memoryMode=off|recall|augment` 决定是否检索相关片段；普通聊天默认不检索，显式回忆和执行类任务才按需调用记忆工具。
- 短期会话历史只保留近期窗口；普通聊天只带少量最近消息，`historyLimit=0` 表示完全不注入短期历史。runtime 会定期把过长消息流归档，默认只保留最近活跃消息，并且记忆检索读取归档时限制为最近少量归档文件，避免历史越积越长后拖慢每轮回复。
- Markdown 知识库默认位于 `E:\cli-md`，运行时优先监听并索引 `memory/*` 下通过 `codex-im-suite/memory/v3` schema 和身份边界校验的 Markdown；旧 `data/memory/v2` 只读兼容，统一生成 `.cti-index\knowledge.json`。
- IM/bridge 的长期记忆保存只能通过受控 memory v3 写入链进入上述仓库；agent 不得使用 `github-memory-protocol`、`~/.codex/memory` / `C:\Users\admin\.codex\memory`、项目 Markdown 或聊天日志来替代记忆仓库。没有成功写入 evidence 时，最终回复不能声称“已记住/已保存”：Delivery 会剥离未经证实的记忆成功行；纯记忆请求只返回未保存/最小澄清，复合请求则保留已完成的普通正文、结构化 mention、附件和其他真实动作，并追加独立记忆状态，禁止一个记忆子任务失败覆盖整轮成功结果。Agent Home 的身份/规则/工具自维护走独立 Self-Maintenance evidence 门禁：核心只做受控 patch，工作档案只做稳定 key upsert，规则回归只记录状态并走显式受控回滚，不与用户/群/公共长期记忆写入混用。
- Provider 运行态与 bridge-core 最终交付共用 `isExecutionEvidenceSatisfied()` 工具家族裁决；workflow 不再因任意 Bash/Edit 成功就宣称 Unity MCP、MCP 或其他指定能力已满足，面板状态与最终卡片保持同一证据口径。
- 运行时 watcher 同步写入 `.cti-index\status.json`，包含 `watching`、`watcherPid`、`watcherStartedAt`、`lastEventAt`、`lastIndexedAt` 和 `statusUpdatedAt`；控制面板用该心跳判断真实监听状态。
- 知识单元分为 `事实 / 结论 / 待办 / 资源`，结果保留来源路径、片段和冲突标记。
- `memory.status` 会返回 `sourceCoverage`，按 v2 来源路径汇总知识单元数、最近更新时间、来源分组、默认风险和是否可自动整理；`memory.search` 支持 `sourceGroup`、`offset`、`limit`，默认轻量显示但可分页查看完整匹配列表。控制面板直接读取旧 `knowledge.json` 时也会复用 v2 过滤口径，旧残留条目不会显示。
- 记忆整理草稿包含 `sourceSummary`、动作来源分组、默认勾选和人工复核标记；应用时必须传 `selectedActionIds`，并在 `sourceIndexGeneratedAt` 与当前 `knowledge.json.generatedAt` 不一致时拒绝旧草稿。
- 归档恢复入口只允许读取 `E:\cli-md\archive\knowledge-units` 内文件，并校验归档记录的源文件仍在记忆仓库内；单条恢复和草稿撤销都会重建知识索引和提醒索引。
- 待办提醒索引为派生文件：`.cti-index\reminders.json` 保存待发送、已发送、跳过和失败的展示数据，`.cti-index\reminder-state.json` 保存 `pending / sent / failed / skipped` 推送状态和最近结果。控制面板“会话”页显示提醒时间、来源类型、来源会话、来源片段、完成和飞书测试发送入口。
- Memory 页面额外消费控制面板从 Skill Registry 投影出的 `cti-memory-skill-asset-index/v1`；该对象只含引用和治理元数据，`skillBody` 固定为空，不参与长期记忆写入。
- `sourceType=direct` 的提醒来自 `cti-reminder` 或 `/remind`，源文件落在 `data\todos\direct-reminders`；面板会把它和普通 `sourceType=memory` 待办区分展示。
- Codex CLI 模型/API 不可用时，只有自动切换链中声明的后续来源会被尝试；任务、工具、权限或 MCP 失败不得换模型重跑，也不得降级成教程式回复。
- Provider 错误外发统一经过安全摘要收口：`tool_result` SSE、`tool_use_id`、本地路径、转义 JSON 和高乱码密度内容不会作为正文发送到 Feishu，也不会写入会话记忆。若已有 workflow/light card，只更新同一张卡为安全未完成摘要；确需补发时只发一条短文本，并按 chat 做短窗口失败熔断，避免错误被切成多条群消息。

## 8. 结果封装协议

桥接已经从“猜测裁剪结果”改成结果块协议。

Codex 应输出：

````text
```cti-final
{
  "kind": "text",
  "text": "最终发给用户的内容",
  "images": [],
  "files": [],
  "reply_mode": "markdown"
}
```
````

桥接行为：

- 优先解析 `cti-final`。
- 命中后只发送结果块内容。
- Markdown 统一走 Feishu card。
- 图片和文件由结果块显式声明。
- 协议失败时保守兜底，不再强行猜半截结果。

直接提醒动作块：

````text
```cti-reminder
{
  "title": "看电脑",
  "dueAt": "2026-04-29T19:42:00+08:00",
  "timezone": "Asia/Shanghai",
  "target": "current_chat",
  "notifyTargets": [{ "userId": "ou_xxx", "name": "刘丹" }],
  "sourcePrompt": "帮我设置个代办，两分钟后给我发消息提醒我看电脑"
}
```
````

桥接行为：

- `cti-scheduled-task` 用于周期、动态 Agent 和受控工具任务；`cti-reminder` 或 `/remind` 只创建单次低风险 `at + notify`。自然语言提醒必须先进入 agent/provider 判断，不能由 bridge-core 在 provider 前正则直建。未来关机、关闭屏幕、运行命令、发送文件等执行型定时请求不是低风险提醒，必须进入 Owner 和受控工具链。
- bridge-core 校验动作块后调用 bridge-runtime Scheduled Task Host，真实任务写入 `CTI_HOME\data\scheduled-tasks`。动作块中的 `notifyTargets` 只保留可发送 mention 所需结构化字段；模型提供的 actor、chatId、sourceSessionId 或工作区字段被忽略并审计。Host 成功后，该 bridge-owned action 计入本轮执行证据，避免真实执行摘要被无工具证据防线误判为模型伪完成。
- 如果 Codex 只声称“已创建系统计划任务 / 已实际发送 / 已设置提醒”但没有动作块，bridge-core 直接拦截原回复并返回未进入统一提醒系统；即使原请求文本能被时间解析器识别，也不会补建提醒。

## 9. 打包与发布

打包进程测试接到候选面板目录时，用面板、Runtime 和脚本原件在临时目录重建安装布局；真实用户目录与安装记录不参与。整轮时限用例使用回环 Responses 服务和真实 Windows AppContainer，在终答未返回时验证 HTTP 请求取消、原生清理、文件补交计划及原消息绑定，并在新 daemon 实例确认不能重新执行。无活动渠道的进程只验证投递计划持久化，真实飞书发送另行验收。

在 Windows，面板通过一次 `daemon.ps1 restart` 请求重启，`stop / restart / uninstall-service` 共用 Workflow 排空检查。账本无活动记录才进入 Supervisor，缺失文件按初次启动处理，错误格式、未知状态或不可读快照则推迟；决策日志只记录来源、状态和数量。重启串行运行独立的 stop 与 start 命令，启动确认来自 Supervisor 核对实际进程和状态后的回执。便携包和安装载荷均包含 daemon、排空脚本与 Supervisor；`npm run check` 用临时账本和假 Supervisor 执行 Windows 回归。此检查不根据任务年龄清理历史记录。

本机备份打包：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\package-release.ps1
```

本机备份发布：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\publish-backup.ps1
```

本机备份发布脚本职责：

- 构建 package；构建顺序先走 `packages/contracts`，再构建 bridge/runtime/MCP 包，保证共享 DTO 和 schema 先产出。`scripts/build-packages.ps1` 不再内联一份只生成 daemon 的 runtime esbuild 配置，而是调用 `packages/bridge-runtime` 自己的 build script，使 `daemon.mjs`、`memory-optimizer-cli.mjs` 和 `skill-lifecycle-cli.mjs` 共享同一构建事实源。
- 构建控制面板。
- 用开发版生成 live skill。
- 组装 portable。
- 生成 `release\codex-im-suite-portable.zip` 便携分发包；整个生成目录独立于 Git。
- 组装 installer。
- 完整 Windows 发布通过 `scripts/shared.ps1` 的 Runtime 文件清单检查 daemon、模型 API CLI、隔离自检 CLI、隔离 MCP worker 及原生 Host 的四个文件。portable 和 installer 在覆盖旧目录前检查输入，并在写发布指纹前检查复制结果；完整 live 同步在检查构建输出后才停止目标进程，复制后复验。分叉体检把缺件与 Hash 不一致分开报告，源和目标一起缺件时也会失败。仅面板或已有窄同步不执行完整 Runtime 发布检查，文件齐备也不代表服务已经启动或通过真实端点验收。
- 执行发布前分叉体检，比较开发版、live skill、portable、installer payload 的关键文件 hash、manifest、构建时间、commit 和 `.suite-release.json` 指纹。
- 分叉体检成功后先执行本机分发文件存档，失败时不进入源码提交。
- 生成 `publish-summary.md`。
- 追加 `release-notes.md`。
- 本机备份发布启动前拒绝已有暂存内容；暂存源码时排除发布目录、个人配置与指定本机样本，提交前复核索引。
- 如果当前提交仍有 LFS 文件，仅对 HEAD 执行预同步，不遍历所有分支的历史 ZIP。
- git push。

主干发布预检：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\prepare-main-release.ps1
```

主干发布预检职责：

- 校验 `extension-manifest/v1`。
- 检查架构文档维护状态。
- 扫描疑似密钥和 token。
- 构建 package 和控制面板；package 构建同样先构建 `packages/contracts`，控制面板发布输出目录会先做运行进程检查并清空，避免旧 Vite hash 资产残留影响 fork health。
- 组装 portable 和 installer。
- 执行 portable / installer payload 分叉体检；live skill 按主干预检策略跳过。
- 生成 `publish-summary.md` 并追加 `release-notes.md`。
- 不同步 live skill，不自动 commit，不自动 push。

主干发行标签：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\create-main-release-tag.ps1
```

标签脚本只做只读门禁和 `git tag -a v<version>`：要求工作区干净，默认要求位于 `main`，并重新执行扩展 manifest 严格校验。`prepare-main-release.ps1` 不负责打 tag，避免预检生成的摘要或打包产物把工作区变脏后阻断标签创建。

`main` 是稳定产品主干，`codex/dev` 是日常集成分支，功能分支使用 `codex/<topic>`。合入 `main` 前必须完成构建、测试、扩展 manifest 校验、架构文档检查和发布摘要。

```mermaid
flowchart TD
  DevTree[开发版 codex-im-suite] --> BuildPackages[build-packages.ps1]
  DevTree --> ValidateManifest[validate-extension-manifests.ps1]
  BuildPackages --> SyncLive[sync-live-skill.ps1]
  SyncLive --> LiveRuntime[本机 live skill 运行副本]
  DevTree --> ArchCheck[update-architecture-docs.ps1]
  BuildPackages --> Assemble[assemble-portable.ps1]
  Assemble --> Portable[release/portable]
  Portable --> Zip[本机便携 ZIP]
  Portable --> Installer[Windows installer]
  LiveRuntime --> ForkHealth[test-release-fork-health.ps1]
  Portable --> ForkHealth
  Installer --> ForkHealth
  ForkHealth -->|本机备份| LocalArchive[archive-release.mjs]
  Zip --> LocalArchive
  LocalArchive --> PublishSummary[publish-summary.md]
  ForkHealth -->|主干预检| PublishSummary
  DevTree --> MainPreflight[prepare-main-release.ps1]
  MainPreflight --> ValidateManifest
  MainPreflight --> ArchCheck
  MainPreflight --> Assemble
  PublishSummary --> ReleaseNotes[release-notes.md]
  ReleaseNotes --> Git[git commit 和 push]
  Git --> Tag[create-main-release-tag.ps1]
```

同步方向固定为 `suite -> live`。`scripts/import-live-to-suite.ps1` 只用于手动救回 live 中的历史改动，默认 dry-run，不属于主干发布链路。发布和同步脚本在覆盖控制面板发布目录、live、portable 或 installer payload 前会检查这些目录下的运行进程；默认只结束目标目录内的进程后继续更新，不按进程名全局结束。需要恢复阻断模式时，传 `-NoForceUpdate` 或设置 `CTI_RELEASE_FORCE_UPDATE=false`。

live skill 同步时，`scripts/sync-live-skill.ps1` 会先构建 `packages/bridge-core` 和 `packages/bridge-runtime`，再把开发版源码和构建产物写入：

- `C:\Users\admin\.codex\skills\claude-to-im`
- `C:\Users\admin\.codex\skills\claude-to-im-core`

其中 MCP / Skill / Plugin 扩展清单必须从开发版唯一来源 `config/mcp.d`、`config/skills.d`、`config/plugins.d` 复制到 live skill 顶层的 `mcp.d`、`skills.d`、`plugins.d`，工具动作清单必须从 `config/action-manifests.d` 复制到 live skill 的 `config\action-manifests.d`，供运行版控制面板在脱离 suiteRoot 时读取。同步脚本会清理 live 内置旧 `config\local-agent-tools.d`。发布指纹和 `test-release-fork-health.ps1` 会按逻辑 manifest 命名空间统计 extension / runtime / action 清单；开发版、portable 和 installer 使用 `config/*.d` 布局，live runtime 的顶层 `mcp.d` / `skills.d` / `plugins.d` 会规范化为同一逻辑路径后参与 hash，避免发布健康检查漏掉清单漂移。不要从旧 `packages/bridge-runtime/mcp.d` 或旧本地工具目录恢复运行版清单。

同步控制面板发布目录时必须排除 `CodexImSuiteControlPanel.exe.WebView2` 用户数据目录，避免 WebView2 Cookie/Cache 临时文件被 robocopy 镜像到 live skill。

### 9.1.1 Provider 无关模型用量账本

`packages/contracts/src/usage.ts` 和 `schemas/usage.schema.json` 定义 `cti-model-usage/v1`。Runtime 的 `packages/bridge-runtime/src/usage-meter.ts` 只接收已经归一化的 Provider、模型、Token、缓存 Token、延迟、费率和费用，不保存完整 Prompt、回复、密钥或附件；写入使用 `atomic-text-file.ts` 的 UTF-8 原子替换和 Windows 锁重试。Provider 回报费用优先，本地价格表只在回报缺失时计算，价格未知保持 `null`。该模块是可替换 Provider 的共享基础设施，当前不改变 Coordinator/Primary 路由，也不启用 Jev。

### 9.1 入口定位

日常维护入口：

- 主源码：`C:\Users\admin\Documents\New project\codex-im-suite`
- 面板源码：`apps/control-panel`
- 目标检查：`scripts/doctor-suite-targets.ps1`
- Windows PowerShell 5.1 UTF-8 Profile：`scripts/windows-powershell-utf8-profile.ps1` 以稳定受控区块支持 Apply/Check/Remove；受控区块同时设置控制台/管道 UTF-8 与 `Get-Content:Encoding=UTF8` 默认值。Apply 先备份，并同时运行真实 `PowerShell 5.1 -> Node stdin` 与无 BOM 中文文件普通 `Get-Content -Raw` 探针，任一失败都恢复 before-image。`bootstrap-suite.ps1` 安装，doctor 只读检查并给出修复命令；显式 `-NoProfile` 的调用仍需自行声明编码。

非日常源码入口：

- `.codex\skills\claude-to-im*` 是运行副本。
- `release/portable` 和 `release/installer` 是发布产物。
- 旧 `packages/bridge-runtime/tools/ControlPanel` 和 `packages/bridge-runtime/tools/Installer` 已移除，不作为面板或安装器维护入口。

## 10. 当前安全边界

- 默认工作区来自 `CTI_DEFAULT_WORKDIR`；Unity 项目身份来自 `CTI_UNITY_PROJECT_PATH` / MCP manifest `cwd` / allowed roots，不再固定到历史 ST3。
- 非授权路径默认拒绝。
- MCP 工作目录必须在允许范围内。
- 高危操作走 `Owner` 门禁，中风险运维走 `Operator` 或 `Owner` 门禁。
- 本地模型不能绕过权限。
- 本地模型不能伪造执行结果。
- 私有 token/config 不进入 Git。
- Ignis token 只保存在 `C:\Users\admin\.ignis\config.json`，发布和同步流程不得复制该文件。

## 11. 运行状态排障入口

优先看：

- `C:\Users\admin\.claude-to-im\runtime\bridge-runtime-audit.json`
- `C:\Users\admin\.claude-to-im\runtime\workflow-runs.json`
- `C:\Users\admin\.claude-to-im\logs\bridge.log`
- 控制面板服务总览

关键字段：

- `lastStage`
- `lastInboundMessage`
- `lastActiveRequest`
- `lastCompletedRequest`
- `workflow.status`
- `workflow.recovery.kind`
- `workflow.retry.status`
- `scheduled task nextRunAt / runningRunId / lastExecutionStatus / lastDeliveryStatus`
- `feishuWs`
- `feishuP2pPoll`
- `lastUnhandledError`
