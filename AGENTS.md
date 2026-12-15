# codex-im-suite Agent 维护规则

本文件是本仓库的最高优先级本地维护规则。后续 agent 在 `codex-im-suite` 内工作时，必须先遵守这里的约定，再执行具体任务。

## 1. 基本沟通

- 始终使用中文回复。
- 在 Windows/PowerShell 中把中文内容交给 Node/Python/CLI 时，禁止用未设置 UTF-8 的管道或 here-string 直接喂 stdin；优先用 UTF-8 文件、Unicode 环境变量或 base64，并在外发前用码点/回读验证没有变成 `?`。
- Windows PowerShell 5.1 的用户 Profile 由 `scripts/windows-powershell-utf8-profile.ps1` 以受控区块维护，并为普通 `Get-Content` 设置 UTF-8 默认编码；任何 `powershell.exe -NoProfile` 调用仍必须在命令内显式设置 `$OutputEncoding`、`[Console]::InputEncoding` 和 `[Console]::OutputEncoding`，读取中文文件时显式传 `-Encoding UTF8`，不得假设用户 Profile 会生效。
- 先确认当前修改对象是 `codex-im-suite` 开发版，还是本机 live skill。
- 默认只修改开发版仓库：`C:\Users\admin\Documents\New project\codex-im-suite`。
- 遇到同名文件、旧副本或不确定该改哪里时，先看 `suite.manifest.json`，再运行 `scripts/doctor-suite-targets.ps1`；不要把 live skill 或 `release/*` 当成开发主线。
- 只有用户明确要求“同步运行版 / 修 live / 现在机器人立刻生效”时，才同步到：
  - `C:\Users\admin\.codex\skills\claude-to-im`
  - `C:\Users\admin\.codex\skills\claude-to-im-core`
- 不要把外部仓库、Unity 工程、MCP 工程当成 bridge 主仓库直接改，除非用户明确要求。

## 2. 项目边界

- `packages/bridge-core`：桥接核心，负责 Feishu adapter、消息路由、权限、发送收口、审计。
- `packages/bridge-runtime`：运行时壳层，负责配置、daemon、provider、Codex、Ollama 本地后端、本地执行器、MCP bridge。
- `apps/control-panel`：中控面板，只做服务编排、状态展示、配置入口，不放桥接业务逻辑。
- `apps/control-panel` 是面板源码唯一入口；旧 `packages/bridge-runtime/tools/ControlPanel` 已移除，不要恢复为维护入口。
- 中控的日常与专业模式共用 `panel-navigation.ts`、`PanelShell` 和 HostBridge。工作台与运行历程通过 `contracts/workflow` 的 `projectTaskState`、`taskUsage` 展示状态和用量，不新增任务账本，不用发送成功、输入复核或操作受理推断任务成功；缺项不能显示为零。取消、执行重试和补交仍须由当前 Runtime 重新核验。Bridge 进程与飞书 WS 分开显示，面板构建版本只从项目文件读入，不能冒充运行版。
- `workflow.desktopLink/desktopOpen` 只接受本机 WebView2 传入的任务 ID。由 `DesktopReceiptLink` 重读当前账本、已启用派送配置和唯一消息回执，验证私聊双方、时序、关联及线程 ID；打开时重验。禁止按时间相近、标题或 SDK 会话猜测，禁止接受自定义 URL、通过远程 API 唤醒或顺带发任务。
- Unity AIBridge 是桌面服务检查，不是 MCP 或飞书 Agent 工具。通过当前面板版本的 `tool.aibridge` 清单和当前 `CTI_HOME` 的项目注册表定位工程，只用工程内 CLI 执行固定的 `editor get_state`，复用 `RuntimeCliProcess`，不接受外部路径、参数或宿主秘密。安装目录存在不等于 Editor 已回包。`unityMCP` 单独由 MCP 清单控制，不随 AIBridge 自动启停。
- 面板整轮限时按共享 `panel-settings` 契约写入 `CTI_BRIDGE_PROCESSING_TIMEOUT_MS`；只有设置请求带该字段才修改，显式 null 只移除该覆盖。不得改写单次 API 限时或旧 `CTI_CODEX_TURN_TIMEOUT_MS` 兼容键。保存不代替 Bridge 重启或实际回合验证。
- 面板的配置、运行历程与 Bridge 生命周期命令必须使用启动选定的同一 `CTI_HOME`。显式状态根只接受完整绝对路径；非法时不得回落到用户默认运行态。保存模型设置时，将实际更新的模型和路由键写为唯一规范赋值，沿用受控密钥绑定校验与单文件原子替换。
- 面板的 Bridge 启停、状态和查询日志必须与其他 Runtime CLI 指向同一版本，缺 daemon 或配套脚本时不得回退到旧版。Windows Supervisor 对非默认状态根不访问全局 Bridge 服务；默认根也必须核验服务启动项对应本版本。状态目录存在活跃但身份未确认的 PID 时保留现场，阻断启停，禁止继续启动第二个实例。
- 原生面板权限 JSON 只能通过 `PermissionSnapshotFile -> VersionedJsonFile` 读取和保存；只有不存在允许空初值，损坏、不可读、字段/角色非法或路径重定向必须阻塞，禁止异常回退空表再同步配置。保存持独占锁并核对已读 Hash，失败后重新读取；不自动按 mtime 删除锁，不得把单文件原子保存称为权限与 env 的跨文件事务。
- 群聊禁用项独立使用 `contracts/group-permissions`、同名 schema 和 `CTI_HOME/data/feishu-group-permissions.json`。面板走 `permissions.groups.get/save → PermissionSnapshotFile.Groups → VersionedJsonFile`，远程要求 Owner，不记录请求正文；旧角色保存不得覆盖此文件。Runtime 仅对不存在的文件继承默认策略，损坏、重定向或已配置群的发起人无法确认时拒绝相应群操作。规则须按飞书原群 ID 和用户 Open ID 合并，禁用项取并集，不能提权或改个人授权。
- 面板到 Runtime 的 CLI Gateway 共用 `RuntimeCliProcess` 的字面参数、UTF-8、合计输出预算、超时/父取消与清理；新增 Gateway 不得复制 `ReadToEndAsync` 无界实现或在工作目录失效时回退用户目录。Gateway 继续拥有命令白名单、输入校验和协议错误映射，进程底座不得决定领域权限。
- 隔离自检、运行历程重试/补交和隔离审阅共用 `SuiteTargetResolver.ResolvePanelRuntime`。安装版、便携版和开发版各使用其发行目录，独立副本需要显式开发根；当前目标缺少 CLI 时不得回退其它版本。Workflow 面板只确认与请求 runId 匹配的 Runtime 接受回执；取消客户端等待不等于撤回已入队命令。
- 面板隔离自检 `runtime.checkLocalIsolation` 不接受项目、命令或端点参数，远程调用须为 Operator 或以上。只运行固定临时夹具和正式隔离 owner；通过前须确认原生权限、源文件字节和副本回收。结果只报告本机 Runtime 自检，不得写模型能力、承诺 daemon 或通过真实平台验收。
- 面板模型联调 `runtime.checkIsolatedModel` 复用同一 Gateway。只在用户显式调用后访问已保存的手动 Codex 兼容本地 API，不接受覆盖参数或自动切源。模型计划须为无重复字段的固定请求，仅用于判定是否启动夹具，不得提供真实执行参数。夹具读取复用正式 `TurnToolExecutor`、本轮隔离 owner 与已保存工具运行时清单，禁用 Shell/MCP。只在原生清理及磁盘副本回收确认后发送随机夹具值；禁止发送路径、聊天、真实项目内容或附件。只返回阶段状态，不写能力，也不代替普通 Agent 或真实平台验收。
- 面板的本机隔离自检与模型联调使用 `SuiteTargetResolver` 按当前面板来源选择唯一 CLI。已安装版沿自身技能根，便携版沿包根，开发版沿所在工作树或显式开发根。独立副本无显式开发根时拒绝；目标缺失不跨版回退。结果只说明本次检查所用 Runtime，不表示常驻 Bridge 已更新。
- 只读 MCP 的例外只允许 Windows AppContainer 内声明了完整依赖的通用 stdio，按可信 `isolation.readOnlyTools` 精确匹配工具名，并要求回合计划和实际副本的所有挂载均为只读；不得因此授权混合挂载、宿主、HTTP、服务启停或 Unity Editor 预检。只读 RPC 不授予产物目录，服务自报的只读标注不构成授权。
- 控制面板 exe 唯一正式入口是 `CodexImSuiteControlPanel.exe`；旧 `ClaudeToImControlPanel.exe` 已退出发布入口，只能作为残留检测/清理对象，不得在脚本、文档或快捷方式里继续当主入口。
- 安装面板的目录归属通过 `SuiteTargetResolver` 判断。跨用户目录的安装副本须有完整的 `skills/claude-to-im/dist/control-panel` 布局及有效的 live-runtime 发布标记；标记只用于辨识布局，不提供命令授权或状态根。布局存在但标记未核实时，不得回退开发版 Runtime。
- 面板的内置 MCP、Skill、Plugin 清单与扩展目录种子沿用同一版本归属。安装版可用显式 `CODEX_IM_SUITE_ROOT` 解析资源占位符，但不切换清单来源；读清单不得创建内置目录。手动导入写入当前 `CTI_HOME/extensions/manifests` 且拒绝覆盖已有 ID。向 Codex CLI 全局注册必须有该版本的完整注册脚本；安装面板不可借用开发目录注册。
- 面板兼容 API 探测、服务预检、回复风格整理与隔离自检必须按窗口来源共用 `SuiteTargetResolver` 选取 Runtime；对应 CLI 缺失时报告该版本，禁止借用其他开发、便携或已安装副本。诊断成功本身不得用作常驻 daemon 已更新的证据。
- 控制面板分开维护执行器与模型来源。仅本机可信 WebView2 可修改 `enabledExecutorIds`、`dshModel` 或会话执行器。未固定机器人在本机显式提交列表或默认时同步提交与默认匹配的 `runtimeBackend`，原生与 Runtime 双重校验；固定机器人的默认由主面板更换。缺字段的旧客户端、模型修改和语音设置不得隐式更换执行器或 `CTI_RUNTIME`。旧自动模式保留 Claude 优先；配置、探测和已启用均不能作为真实调用证明。
- `config/mcp.d`：MCP manifest 唯一来源，面板和注册脚本不能硬编码 MCP 名称。
- 本机 MCP 凭证只授予同版本随包 `requiredEnvironment` 声明绑定的普通 stdio 服务；覆写执行绑定不得继承，禁用状态和回合工具权限独立。Runtime 通过选定状态根的 DPAPI 用户库、受管配置和当前 Windows 用户环境按明确键加载，禁止扫描用户秘密、继承机器凭证或把原值传给面板、模型、全局注册、隔离副本或通用 Shell。面板只在本机 WebView2 通过同版本 Runtime 查询名称、状态和来源；保存经本机 CLI 隐藏输入，不得从飞书聊天、模型输出、日志或命令参数提取凭证。`mcp-credentials` 是受保护的工作区名称。
- MCP 凭证维护委托由本机交互式 CLI 或真实、新鲜的当前 Feishu Owner 私聊中的明确授权请求建立或撤销，每份委托固定服务、同版本随包清单及启动脚本、用户覆盖前像和状态根。恢复或轮换也只接受同一可信私聊入口；Core 不交给模型解读或生成授权，Runtime 复验委托轮次、绑定和活动槽前像，原值仍只通过本机隐藏输入暂存。恢复保留旧覆盖字节；撤销或漂移后不得继续用委托选择。不得扩大服务权限、绕过隔离、从任意输入抽取凭证或代替外部平台签发与授权。
- 公共进程底座的 `discardOutput` 仅供可信 Runtime 使用不消费正文的原生诊断，必须继续计算原始字节并保留超时/取消/清理；不得暴露给模型或用于绕过 MCP/Shell 文本的严格 UTF-8。原生诊断不能作为工具成功证据，成功仍核验退出码和领域结果。
- Runtime MCP 服务启停脚本必须复用 `runtime-process.ts` 的显式服务环境、严格 UTF-8、合计输出预算、父取消与清理，等待脚本结果；不得恢复继承整个 daemon 环境或创建后立即成功的 detached wrapper。manifest 环境变量只展开已知占位符并保持字面值，禁止按路径规范化 token、服务参数或 URL 片段。长期服务由 launcher 自有 supervisor 管理，脚本完成不等于服务健康或已停止。健康 GET 必须有截止时间、禁止重定向、丢弃响应体并区分 HTTP 可达与 MCP 协议/工具已验证；资源探测不得外发远端正文、私密端点或本地项目路径。LocalAgent 与 Ignis 预检必须传递本轮取消，启动后健康失败必须产生失败终态；本边界不代表 MCP 已接入 AppContainer。
- suite 自带 MCP 定义以 `config/mcp.d` 为维护入口；已安装扩展通过 `CTI_HOME/extensions/manifests` 覆盖同类别精确相同 ID 时，校验器必须与 Runtime 的覆盖顺序一致并显式告警。同目录重复、大小写歧义或跨类别冲突仍应拒绝；不得为通过开发检查删除或改写用户安装清单。
- Runtime 的 MCP 和配置动作清单目录统一通过 `runtime-catalog-layout.ts` 解析。已安装 Runtime 读它自己的 `mcp.d` 与 `config`，便携包读包内 `config`；不得借用开发目录的同名清单。已安装 Runtime 显式配置的套件根只用于解析资源和启动脚本；没有显式配置时不能猜测开发目录。用户扩展仍从 `CTI_HOME/extensions/manifests` 读取，保持原有覆盖顺序。
- `extensions/skills`：随项目备份的 skill 副本，不等同于本机 live skill。
- `release`：打包产物目录，不作为源码维护入口，也不要手工修里面的 portable/installer 副本。
- 便携版和安装载荷生成前须核对启用的内置 MCP 清单引用到的随包资源。复用 `Assert-SuitePackagedMcpResources`，按发布根解析 `${SUITE_ROOT}` 和相对安装脚本；不从开发目录补查，不在打包门禁中接触用户扩展、外部端点或凭据。路径存在只证明文件随包，仍须独立核验真实依赖、服务和工具。

## 飞书本人中控维护约束

- 会话主题只在本人私聊来源核验并剔除冲突后，从当前页、当前或待切入会话的本地用户消息有界只读提取。不得用会触发压缩写回的 `getMessages()`、工作流恢复输入、助手回复、附件元数据或桌面数据库补题。先对整条原文做私密内容过滤再截短；标题只用于展示，不能当作身份、项目准入或切换参数。

- 只有新鲜原生飞书本人私聊的当前显式 Owner 可以进入中控。菜单参数、确认闭包及权限前像仅驻留 Host，卡片只传一次性随机索引，原生回执必须和原人、原聊天、原会话一致；不得接受模型、重放、历史、群或通用 API 代确认。写前持锁复验目标与版本，切换后重建会话证明，未知不重试。
- 只用同版面板 `--owner-panel-stdio` 的固定成员、群限制和预设入口，不扩为通用面板命令或启动表单。凭据、地址、自由路径、Owner 转移、任意进程和全局安装不走该通道。私聊模型覆盖不得串到其他会话，扩展选择不得改个人全局配置、越过只读与原工具门禁。

- 同一远端有多条 `fetch` 时，仅接受互不冲突的分支到对应同名跟踪引用的精确映射；单独的标准通配映射仍可用。不继承抓取列表，显式清空 refmap 并只抓当前上游。默认授权遇到未跟踪文件即停止；只有另一个独立随机码的原生按钮可保留无关未跟踪文件，两项与取消共享一次领取。不得覆盖本地或忽略文件、跳过已跟踪变更与暂存检查、自动清理或暂存。用户提示只使用 Host 固定原因，不输出原始配置、路径或远端错误。

## 2.1 机器人架构分层边界

- 飞书首次管理员识别仅在本机主面板内嵌本机编辑器由用户触发。仅向飞书固定 HTTPS 地址查询本应用，严禁重定向、跨应用携带保存密钥或以历史消息、创建者、协作者、机器人自身、其他实例的 Open ID 自动授予 Owner。核对应用 ID、自建应用和企业成员类型后仅展示当前所有者候选；修改凭据、切换模式、窗口关闭或配置漂移须废弃结果。识别不落盘，用户确认后才复用已有 `BotFleet.Configure` 与 `PermissionSnapshotFile`，不得覆盖现有 Owner；姓名仅作显示。密钥、令牌及原始响应不能进入 WebView、日志或错误信息。

- 多执行器使用当前状态根的 `CTI_ENABLED_EXECUTOR_IDS` 和唯一默认 `CTI_DEFAULT_EXECUTOR_ID`，只接受不重复的 `codex / deepseek-harness / mavis-agent / claude-cli`。API 是模型来源，不能加入执行器列表。未提供列表时保留旧配置语义。会话选择仅由本机 `executor.setSessionDefault` 复验本机器人会话、启用集并持锁写入 `runtime/executor-session-defaults-v2.json`；不从旧文件自动迁移。损坏不可当空表，已停用绑定须允许本人清除，禁止静默回退。
- Core 只为新鲜原生飞书 Owner 私聊原文签发单轮选择资格，Runtime 复验当前 Owner、原聊天、绑定和会话。显式列表按本轮开头指令、会话偏好、机器人默认依次选择；不得从历史、模型、回调、群、恢复输入或派生提示取得临时切换权。使用 `harness-router.ts` 的入站作用域固定本轮，跨并发请求不共享可变选择或 SDK 线程，重试只能绑定原执行器。未启用、未就绪、来源不允许或失败不得跨执行器改派；`local_only` 保留原本地来源上限。
- 3.5 固定 `deepseek` 仅作旧官方 Chat Completions 配置兼容，不得新增、自动迁移或借其凭据。3.6 的 `deepseek-harness` 必须通过本机无参数 `executor.configureDshModel` 内嵌本机编辑器独立授权，密文绑定 Windows 当前用户、机器人 ID 和飞书应用 ID，使用独立 DPAPI 用途。不得从 Web、飞书、旧配置、全局环境或 DSH 桌面账号取得密钥。修改密钥协议须以合成数据同时验证面板写入与 Runtime 解密。
- DSH 的本机可读性检查只在原生窗口或可信 WebView2 投影执行。共享状态和远程查询不得触发解密或返回校验结果。展示前清除落盘报告自带的本机校验字段；凭据存在、当前进程读取配置、服务接受调用及飞书投递分别取证。仅凭配置写入时间不能认定密钥变更，重启不得顺带保存未确认的设置草稿。
- DSH 只准已核实的 Windows 桌面内置 headless 入口、固定官方模型服务、独立临时 Home 和无宿主工具的受控 profile。密钥只在专用子进程环境中提供，不得写 profile、参数、普通日志或透传给工具。禁止借用用户桌面历史、Shell、文件工具、Skill、子代理或会话；临时目录不等于 OS 沙箱。完整单轮输出只作模型文本，真实动作必须经本轮 `TurnToolExecutor`、工作区和配对回执；拒绝输入附件、授权不明和仅本地外发。超时、中断或清理未知不得重放。

- 多机器人仅由本机可信 WebView2 经 `botFleet.*` 调用原生 `BotFleet`。默认主根保留，子根只能从 `bot-instances/<32 位小写 hex>` 派生；不接受 Web 路径、进程参数、账号或密钥。应用绑定不可改绑，接入只用内嵌本机控件。子面板禁止管理其他实例、启动 Control API 或更新全局安装；配置写入按根复核前像，创建不得复制主配置、权限或历史。机器人管理中运行时不得更换应用或默认执行器。在本机设置页保存的启用列表须重启后加载，不能热切已有回合。受管或主动固定的默认不得被提示词、旧会话或失败回退改写；MiniMax 的新版 MCode 0.8.x 仅准入无工具的轻量文字问答，不能用自动审批或绕过权限的参数接管项目操作；旧版 Mavis 只准入 Owner 的单可写工作区。首次接入需通过 PermissionSnapshotFile 建立 Owner，启动时核对角色表与允许名单；不得用旧窗口的角色缓存反写。
- 同一安装的机器人切换由 `MainForm.FleetViews` 托管，禁止换掉进程环境、复用不同根的浏览器或将主 Control API 跟随视图切换。切换时复核目标版本，拦截写操作和未完成编辑；普通确认用页内反馈，密钥不进 Web。面板状态 v2 不含源码发布和工作树扫描；继续保留独立受管更新及回退。
- 机器人行为只从当前适配器与当轮 Agent Home 取得，按文档限额。禁止解析聊天、工具回包、模型输出或其他机器人文档补规则；不得据此授权、改派或扩大 MCode 输入。
- 同版本多进程的生命周期同时核验程序路径及状态根摘要，子根不认无标记旧 PID。套件更新在主服务停机前检查全部子实例，存在活动或未核实进程时退出。3.4.0 只允许固定摘要的 Windows supervisor 和语音 CLI 随完整面板和 Bridge 一起切换并备份回滚，不放宽任意脚本发布。语音设置只改可编辑的语音键，禁止用默认配置重建整份 config.env。

- 权限页与 Owner 私聊成员名只做展示：由同一状态根的 `FeishuPermissionDirectory` 从受控历史读取人类发送者元数据，按精确 open ID 匹配，手填优先、冲突不猜。不得将历史姓名写回权限、用姓名鉴权或放宽角色边界；本人私聊只查询本人及原可管理范围，普通成员快照保持两字段与原始 revision。

- Owner 私聊开发使用 Runtime 当前权限、原绑定/会话和结构化项目登记复核，只给开发模式下的当前可写项目授予本轮写入。不得因会话缺失、目录失效或旧允许根存在而改写到默认项目、扩大挂载或取消只读上界。工作区选择卡须绑定平台回执、原用户、聊天、会话及项目快照；不可用项目不发按钮。修订项目登记限本机面板在 Bridge 停止时确认并按原文件版本保存。
- `/access` 和完整的当前项目权限问句只经 Owner Host 只读复核，不交模型探测、不据此写入或声称已实测写入。仅原始请求中的独立肯定开发动作可将读取提示转为有执行证据要求的开发回合；“不要提交”和“不要修改无关文件”约束须原样交付，不能覆盖明确只读、禁止修改或教程要求。`/pull` 只申请一次当前分支快进；自然语言拉取须先通过无工具 Provider 意图判定。授权只接受新鲜 Owner 原生私聊、已确认送达的同一张卡和同人原生回调，五分钟一次有效，复验项目、角色、绑定及仓库指纹；取消、重启和未知结果不得重放。不得接受路径、远端或额外命令参数，不得复用任意仓库命令、开放全局网络或放宽群聊边界。3.1 起受管更新携带 Codex CLI 时须核对同一版本根下的完整六件，保留旧包回退兼容。

- 先用 `provider-turn-route.ts` 限定来源，受限推理和外部派发不得绕过仅本地策略。内部事件判定与取消清理复用 `provider-stream-policy.ts`；换源和消费者取消须等待首次真实清理，附件、未知结果、已输出、已派发或清理未确认均禁止换源。Mavis 在发送请求前登记不可重放，只消费本轮返回的绑定。SDK / CLI 共用 `codex-tool-receipt.ts`，Core 与 Workflow 共用 `ToolEvidenceLedger`，不以完成事件名或单独的状态字段代替同轮成功证据。

- 桌面进度入口按 Owner、私聊、规范工作区聚合，执行身份仍须逐轮验证原 session。只在迁移旧版固定回执且指定 `thread/resume` 两次明确写占用、未提交 `turn/start`，复验来源、末轮、空队列、绑定及配置后才允许一次新建。保留 v1 历史；进度模式逐项核验本轮用户、阶段、终答并绑定末轮摘要。进度入口占用时只允许提交前短暂重试原入口和更新本地进度页。超时、接手、排队、游标或状态漂移不得转投或重放。
- 新鲜私聊的独立教程仅可由 `application/standalone-advice.ts` 在本地分类为无记忆操作；不明确、仅本地路由、带引用/附件、复合请求沿用原路径。精简提示仅限 Core 复核后签发的 `standaloneAdvice` 受限纯文字回合，不能为通用 `response_only` 删除上下文。不得覆盖普通会话、派发结构化动作、发现隐式附件或恢复成工具任务。只有成功且无工具时省略结果自维护；缓存未上报不能按零显示。
- 独立教程的 CLI 精简指令仅在已核验的固定版本、原生飞书来源、全新受限 Home、无上下文和执行证据需求时启用。只可独占写入架构注册表的固定规则；禁止把会话、用户输入、展示名、风格或提供方配置升格为 CLI 指令。缩减工具说明不能代替沙箱和工具事件门禁。教程卡片仅在成功且原消息 ID 与卡片绑定一致时用受控通用词合成问题标题，不直接显示请求原文，不赋予动作权限。

- 飞书桌面派送仅观察唯一 Owner 的新鲜原生私聊，验证当前绑定、会话、工作区及本机显式开关。联调通知按平台回执和原生引用匹配，只排固定核对请求；不得向已有工作会话灌入任务正文。进度仅由 Core 可信阶段、配对工具计数与投递回执生成；本机回环和工作区进度页不接收工具参数、输出、模型正文或自选链接。禁止继承已保存的请求凭据、启动工具、修改默认提供方或手写 Codex 数据库。桌面可读、CLI 排队、工作流执行和飞书投递分开验证；未知派送不自动重放。

- 云资源读取按链接留存 Host 分项结果，应用先读；只有原私聊可对未解决项使用发起人身份。部分结果只走禁工具草稿，群聊不得回退个人授权。完整输入依赖的写入必须等复核成功。工作流仅记录脱敏目标事件，通知送达、输入复核、原任务执行和附件投递各自取证；禁止用云文档证据正文构造执行重试。
- 群聊上限由 `application/feishu-group-policy.ts` 维护。还原选择、异步准备、云读取、模型执行、恢复和交付必须核验对应权限；回合内后续复核不能放宽原准入。禁文档连带禁通用工具；禁工具允许的问答只能在新线程无挂载的 `groupTextOnly` 回合处理，拒绝结构化动作及执行重试。计划任务要区分首次投递、同轮重发和重启补交，不能只用尚未落账的 `deliveryStatus` 判断。
- 飞书手机取消和补交只准使用原生新鲜回合签发、平台消息回执绑定的 `FeishuTurnActionRegistry` 一次性操作；不得从模型文本、回调字符串或持久化 `requestedBy` 还原权限。每次核验原发起人、卡片、聊天、会话、角色、工作区及群限制。取消只停止对应回合；补交只消费已冻结且可复验的文件或图片计划，发送结果未知须另键二次确认。Runtime 入队和领取须复验同一计划与进程内批准，禁止重跑 Agent、重建交付计划或重发已确认项。
- OAuth 续办由单 daemon 的 `FeishuAuthorizationContinuations` 管理。原文只以当前 Windows 用户 DPAPI 密文待续，不能持久化设备码，CLI 只接受新鲜 Owner 私聊。恢复前复验发起人、原会话绑定、角色、工作区和工具范围，在会话锁内持久领取。只有该进程内调用可以复用原消息 ID 而跳过入站去重；平台 raw 字段、模型及重复回调均无此权利。领取后中断标记未知，不自动重放。
- 执行证明必须来自同轮配对工具结果；无证据的权限判断不算平台拒绝。Core 与 Runtime 共享最多两条不同的已准入恢复路径，已派发、终态、取消、未知副作用和未证实隔离清理不得绕过。只读电脑巡检固定为 `computer.inspect`，只接受当前个人 Owner 原生私聊，无命令或任意参数；计划执行及通知复核权限，未知指标不能充当健康事实。

- 兼容 Chat Completions 的 SSE 与直接 JSON 都必须通过共享传输层的完整性校验后才可进入工具规划、附件证据或终答。直接 JSON 只接受单一文本分支，拒绝原生工具调用、拒答和显式非 `stop` 的 `finish_reason`；可兼容省略该字段的完整文本。错误不包含端点正文，不把无效计划用于派发。

- Runtime 兼容 API 推理、模型目录、健康与工具能力探测统一复用 `model-api-transport.ts` 的 HTTP 边界，按实际字节有界读取并严格 UTF-8 解码；默认 4 MiB、内部请求最多 16 MiB，不能信任 Content-Length 或回退无界 `response.json()/text()`。HTTP 失败、超量与乱码必须关闭连接，固定诊断不得携带远端正文；父取消不得写失败能力状态。面板健康/工具探测只经 `ModelApiGateway -> model-api-control-cli.mjs`，共享 `contracts/model-api` 和 schema，不得另拼端点或直接写能力 JSON。工具探测只接受唯一 function 调用和精确 marker JSON；返回工具名不等于执行证据。CLI 仅在结束时重新读取的配置与本次 provider、端点、model、key 一致时保存能力记录；未保存配置测试只返回本次结果。
- 面板模型探测只接受 `cti-model-api-probe/v2` 的显式凭据意图。仅 `set` 可带本次新值；`keep` 必须由 Runtime 从同一保存快照读取密钥和服务，provider 类型及完整规范化请求地址（含端口、路径和查询）一致后才能发送。面板不得代读已保存密钥或兼容旧请求降级。远程诊断要求 Operator 以上，日志与审计只记结果，不记设置 payload；诊断结果中的地址仅返回 origin。保存面板设置时有现存密钥且服务类型或保存地址文本变化，必须明确 `set` 或 `clear`；只改同一服务的模型可继续沿用密钥。

- 自动图片发现只能在最终候选的编码/工具证据检查之前执行，并按当前目录 realpath 约束隐式图片，不得继承全局附加目录作为本轮图片来源；结构化 envelope 只使用显式附件列表。发送计划和 legacy 发送不得从原始正文重新合并图片。所有带 Journal 的普通、主动及恢复附件必须将编码读取延后至可信 `ReplyDeliveryJournal.inspectPendingAttachments` 按当前路径权限与原 Hash 验证未发送部分之后；已确认附件允许清理后跳过。缺 Journal 能力、编码 Host 不可用/报错/拒绝时失败关闭，失败提示不得写作原正文回执或把 Workflow 标成功。未知 effect 的交付摘要优先保持 unknown，最终完成仍保留独立 effect 门禁和具体诊断。

- Workflow outbox 的 `requiresPreparedPlan`、effect 回执或受控媒体恢复使用 `workflow-delivery/v2`；新版只读兼容旧 v1 记录，禁止把带新安全语义的记录降标为 v1，让旧运行时忽略字段后误发原模型正文。发送等待可响应父取消，但迟到平台调用仍须收集回执，且不得启动后续附件或复活任务。
- Codex SDK 硬时限、无完成事件以及输出或工具开始后的中断，只能由选中 Provider 的进程内 `onCodexSdkFailure` 交给 Core；SSE、客户端和错误字符串不授权补交。SDK 中断不把半截正文写入助手历史，不切备用模型、不走缺证据或 Workflow 执行重试。只在飞书明确产物任务中补交由本轮成功匹配的真实工具事件登记、原本就在受管回合产物目录的文件。Runtime 在助手历史写入前以私有 `workflow-delivery/v3` 绑定原消息、固定说明、文件路径及登记 Hash；v3 禁止降版、补造原回复或调用云文档。只接受用户从工作台、运行历程或已绑定原回合的可用飞书按钮显式补交，重新核验绑定、当前权限和未送项，保留分项回执与未知 effect 门禁。补交成功只改变 delivery/retry 状态；原执行保持失败，已取消的任务禁止补交，已有历史文件不得补登记。
- 兼容 API 由共享传输区分截止、HTTP 非成功状态、未收到 HTTP 响应、正文读取中断和无效响应；取消优先，不能把连接异常详情或半截正文当成失败凭据。工具规划或需原始输入的终答整理，仅在本轮隔离 owner 清理完成且父级未取消后，经进程内 `onCompatibleApiFailure` 报告阶段和固定失败类别；禁止从远端正文、SSE 字段、错误字符串或客户端负载提取该标记。只允许本轮匹配的受管产物补交，原执行失败且不触发缺证据重试。直接回复沿用失败通知，但不授权产物补交，也不为失败附件签发接收回执；无原始输入而工具已完成时，保留可信工具结果的确定性正常交付。
- 明确要求生成实体文件时，即使未开启严格工具路由，也必须走 `artifact_required`；解释或否定句不触发。Core 通过 TurnStorage 实例登记与本轮 `tool_use` 匹配的成功结果，结构化工具结果先按协议判成功或失败，再转成可存储的文本；失败登记不得中止原终态。Runtime 只准入本轮受管输出或本轮 `TurnWorkspacePlan` 允许的工作区文件；Workflow 附件独立复验路径与 Hash，排除受保护名称、产物控制文件、重定向和硬链接。
- `shell_artifact` 的相对输出一律基于该命令 `cwd`；普通与隔离路径都必须对整批显式输出做有界命令前后字节复核，旧文件及部分成功不能作为本轮生成证据。隔离 `cwd` 的存在性由副本独立复核，允许使用该回合前一步创建的目录，真实源的准入约束仍适用；AppContainer 产物登记须核对复验的大小与 SHA-256。
- 普通飞书 SDK Shell 截图仅在本轮已授权可写、未要求特定工具族时提供专用新输出目录。证据绑定当前 SDK 命令开始与零退出，核验新 PNG 后进入现有产物登记；Journal 同时核验该目录内文件的同轮 Shell 回执及原 Hash，禁止扫描 Temp 或从日志和最终正文导入产物。带 Journal 的普通飞书产物任务须先确认附件回执，再发布完成正文或卡片；路径准入、编码或送达失败的诊断不得记作原计划正文回执。
- 云文档创建前由可信 Journal 保存 `documentRecovery` 空正文模板及附件 Hash；恢复缺失计划只能消费已确认、严格校验的真实文档回执，并重新核验当前工作区及原附件字节。模板不得保存旧卡片 callback、mention 或一次性媒体授权；不重新调用模型、云创建、导览更新、历史或索引写入，索引未核验须明确告知。无模板或未知 effect 继续失败关闭，不能用原模型正文构造替代计划。这只补完已确认云结果的交付，不等于通用副作用对账或跨文件事务。

- `packages/bridge-core/src/lib/bridge/agent-architecture.ts` 是机器人分层、策略归属和路径职责分类的第一入口；新增通用 policy、prompt 片段、路径类别或角色门禁时，先在这里声明并补 `bridge-agent-architecture.test.ts`。
- 跨包依赖只能使用 `packages/bridge-core/src/index.ts` 及 `host/evidence/policy/channel/workspace/runtime-audit/architecture` 稳定公共出口；runtime、Web、脚本和测试禁止导入 `claude-to-im/src/*` 或其他 package 的 `src`。Web 只能消费浏览器安全出口，`bridge-core` 禁止反向依赖 runtime；新增出口或调整依赖后必须运行 `npm run test:boundaries` 和 `npm run check:boundaries`。
- 控制面板跨语言 wire DTO 以 `packages/contracts/src/control-api.ts`、`workflow.ts`、`project-registry.ts`、`group-permissions.ts` 和 `packages/contracts/schemas/*.schema.json` 为共享来源；React 不得在 `main.tsx` 重新声明 `PanelState / WorkflowRun / RuntimeUnit / HostResult`，C# 只允许维护无业务规则的薄 DTO，并由 `ControlApiContractTests` 逐字段核对 schema。新增或修改 schema ID、顶层字段、command/result 或项目注册表快照时，必须同阶段更新 README、架构、开发日志、实施计划勾选和必要的 AGENTS 规则，不能只更新机器协议。
- 代码、协议、Manifest、运行行为或模块边界发生阶段性变化时，人类可读入口也是完成条件：架构事实更新 `docs/PROJECT-ARCHITECTURE.md`，阶段结果与风险更新 `docs/DEVELOPMENT-LOG.md`，长期维护约束更新 `AGENTS.md`，用户入口变化才更新 `README.md`，实施计划同步真实勾选。提交前必须运行 `npm run check:human-docs`；门禁失败时不能用空段落或伪造状态绕过。人类文档只投影已验证的当前事实和真实入口，不复制动态状态形成第二事实源，也不得显示尚未实现的能力。
- `bridge-manager.ts` 只保留编排职责：消费入站、调用 context/capability/policy/delivery 入口、串联审计和状态；不要继续把通用角色表、路径表、prompt 规则或平台无关策略内联进 manager。
- 正式工具循环或配置动作在派发前确定拒绝首份计划时，通过可信 `onProviderTerminalFailure` 上报 `runtime_tool_plan / plan_rejected`。Core 不得再次启动无证据重试、追加成功标记或把原模型内容存作终答。该信号表示没有派发工具，不赋予产物补交能力；模型正文、SSE 和卡片不得伪造。
- Workflow 的生成结果一旦进入 `delivery` 状态，执行重放必须永久拒绝；普通聊天与后台恢复通过 Runtime `workflow-delivery-outbox.ts`、`workflow-turn-delivery.ts` 和 Core `ReplyDeliveryJournal` 保存最终计划、附件 Hash 和分项回执。普通聊天只接受宿主 `onDeliveryLifecycle` 回调，禁止从模型/SSE/浏览器解析 runId 或交付句柄；外层与嵌套 Hub 共用一份 Runtime 所有权。先记录不可重执行屏障再写 outbox，且必须早于助手历史写入及云操作；记录缺失、损坏或绑定/Hash 不符只能阻塞投递，不得重跑 Agent。`requiresPreparedPlan` 的回合没有最终计划时，恢复禁止把原模型正文重新准备成回复。投递重试不得重复云文档准备或聊天历史写入，必须重新核验当前 Registry、工作区及未发送附件；表情包须重新取得当前语义授权。云文档和超大文件上传必须先记录 effect，确认结果持久化复用，未知 effect 不得自动重做。发送中崩溃或平台失败返回保守视为未知，只允许显式投递重试并提示可能重复；不得宣称正文 chunk 或平台 exactly-once。`preparedDelivery` 只能由可信 Runtime 恢复已校验计划；取消后的真实回执可以保留，但不得复活 Workflow。缺失计划只有满足文档恢复模板与已确认回执约束时可确定性补完，其余继续核对；跨文件事务与完整投递闭环不得据专项通过宣称完成。
- 配置型 manifest 的规划与执行由 `packages/bridge-runtime/src/manifest-codex-provider.ts` 收口；内层必须使用禁工具、无挂载的 `response_only` 推理，外层唯一执行。Provider 错误、取消、超时、工具事件、无效 JSON 或越出已选动作边界时禁止执行预设 fallback；外层文件和 MCP 必须复用本轮 `TurnWorkspacePlan`，不得合并全局允许根。真实输入附件保留在普通 Provider 链，不得为 manifest 捷径静默丢弃。本地 CLI 的 classifier、response_only、JSON 规划及终答整理必须复用工具禁用参数、独立受限 Home 和环境变量白名单。
- Feishu 表情包媒体文件的稳定命名、真实格式嗅探、兼容扩展查找、大小门禁和首份缓存复用统一由 `channels/feishu/media/sticker-media-cache.ts` 维护；adapter 只负责平台下载、失败冷却、sticker 状态和入站编排。sticker 下载必须始终绑定同一真实 `messageId/fileKey`，先按图片 transport 获取，失败后才允许回退到文件 transport，并以真实文件头重新确认 PNG/JPEG/GIF/WebP，禁止按 key 前缀、固定群聊或近邻图片猜测资源。媒体缓存模块不得读取语义 revision、选择发送候选或把记忆 media 目录提升为工作区。
- Feishu 表情包状态库的 record/store/tombstone/history-backfill schema、语义文本清洗、乱码剔除、置信度归一、视觉媒体 key 绑定校验、旧用户解释降级和 archive 时间约束统一由 `channels/feishu/stickers/sticker-store-schema.ts` 维护。adapter 只负责受控路径读取、备份恢复、原子写入和运行时编排；禁止在 adapter 或控制面板各自复制一套旧格式迁移与可信语义清洗规则。
- Feishu 表情包的可信来源/置信度门禁、具体语义判断、中文口语 n-gram、元描述停用词、`avoidWhen`、同群/使用次数/最近使用排序、精确 file key 与别名解析，以及 80 条状态库 retention 去重统一由 `channels/feishu/stickers/sticker-selection-policy.ts` 维护。候选 evidence 的 `preferredFileKey` 会成为模型未返回候选分析块时的发送兜底，因此必须复用同一语义策略并传入当前请求文本；禁止用当前群最近出现或最高置信候选替代语义匹配。当前时间和媒体缓存存在性必须由 adapter 显式注入；策略模块不得读取文件系统、状态库路径或调用平台发送。
- Feishu 表情包用户解释的文本解析、reply/同群近期目标绑定，以及 `user / vision / manual` 语义演进统一由 `channels/feishu/stickers/sticker-semantic-evolution-policy.ts` 维护。纯策略必须返回新的 store，不得原地修改输入；用户说法只能进入 `userAnnotation`，vision 必须与本轮真实媒体 file key 一致，manual 优先级最高，后续 vision 只能补空字段而不能降级人工语义。
- Feishu 表情包候选记录排序、受控 evidence DTO、候选行和视觉检查 prompt 统一由 `channels/feishu/stickers/sticker-candidate-evidence.ts` 维护。`userAnnotation` 不得进入候选事实 DTO；adapter 只负责最多按上限复用缓存图片、下载一个已验证候选并注入真实 attached file keys，禁止在 adapter 复制候选 prompt 或把未附加 file key 提升为视觉证据。
- Feishu 云文档的生成/列表意图、通用标题判定、正文改写 prompt、云链接与 OAuth callback 识别、Provider 前链接脱敏、Host 结果裁决、阻塞文案、授权卡 reuse 去重和 OAuth 审计输入统一由 `channels/feishu/documents/document-request-policy.ts` 维护。云链接必须通过 URL 解析确认 `feishu.cn` / `larksuite.com` 合法主机后缀和受支持资源路径，禁止用包含域名片段的宽松正则触发读取或 OAuth；同一回合只允许解析一次云文档 Host 结果，`resolved` 必须携带非空可靠正文 Prompt，缺失时失败关闭。审计不得包含授权 URL、卡片内容、device code 或 token；manager 只保留真实 Host 调用、Store 写入、授权恢复、文档创建和交付编排。
- Feishu 文档创建参数、记忆记录输入、导览 create/replace 计划与元数据、成功/失败交付文案统一由 `channels/feishu/documents/document-delivery-policy.ts` 维护。文档请求进入创建链后必须由文档结果收口：创建能力缺失或创建异常时只发送一条明确失败回复，禁止再回落发送原模型正文；错误外发前必须脱敏凭据和本地绝对路径。manager 继续负责真实 adapter 调用、Host/Store 编排和 deliver，不得把这些副作用下沉到纯策略模块。
- 飞书文档索引的路径、严格读取、字段校验、移除、导览投影和 meta 持久化只由 Runtime `feishu-document-memory-host.ts` 通过 `FeishuDocumentMemoryHost` 提供，Core 只保留纯策略与 Host 编排，不得恢复硬编码记忆根或异常回退空库。文档域复用 `managed-file-transaction.ts` 的固定目标白名单、域锁、前像和事务日志；用户正文、损坏源与不确定锁必须保留，禁止按 mtime 自动删除锁。已创建云文档但索引失败时仍交付真实链接并说明索引失败，不得声称云文档未创建；底层 Docx 删除传输与本地索引移除不等于聊天删除动作已授权或接通。
- Feishu 云历史的增量/全量分页、水位停止、成员名映射、删除/system/空消息过滤、sticker 采集时序和本地索引 upsert 统一由 `channels/feishu/history/indexed-history-sync.ts` 编排；当前 chat、查询、数量、时间与说话人范围到受控索引 Host 的调用统一由 `indexed-history-retrieval.ts` 收口，Host 不可用或 chat 身份为空时失败关闭，禁止恢复 direct recent-message 旁路；索引检索结果到 Provider prompt 的空结果、文档、定向引用和普通总结规则统一由 `indexed-history-prompt.ts` 构造；light context 的当前消息时间截断、reply 优先、self/system/删除过滤、短回复扩窗和“可能关联上文”锚点统一由 `light-context-selection.ts` 裁决；被回复历史消息的 image/sticker/file/audio/video/media/post/interactive 资源类型、精确 messageId/fileKey 绑定、顺序和去重由 `attachment-recovery.ts` 生成纯下载计划。adapter 只注入平台分页、成员查询、正文解析、sticker 采集、身份判断与索引能力，并负责真实 SDK/HTTP 下载、大小门禁、失败审计和附件注入；history 模块不得自行持有飞书凭据、执行网络下载、调用 Provider 或把本地历史索引提升为长期记忆事实源。
- Feishu CardKit v2/v1 能力探测、完整接口门禁和 create/stream/settings/final update 请求差异统一由 `channels/feishu/cards/cardkit-compat.ts` 维护；active card、创建中 promise、初始状态与双计时器释放由 `streaming-card-registry.ts` 管理；节流尾缘、打字机推进、tool 状态重启、sequence、创建中等待、完成状态/耗时和成功失败后的必清理由 `streaming-card-lifecycle.ts` 管理。adapter 只注入当前 REST Client、真实 CardKit 调用、最终 sticker/reaction 解析和出站引用持久化；禁止在 adapter 重新维护 throttle/typewriter/finalize 状态机、平行 Map 或独立清理分支。
- 用户确实需要在 2–8 个有限、具体选项中做选择时，统一使用 `application/choice-prompts.ts` 清洗 `cti-final.choices`、签发短期回调并绑定原 channel/chat/user/session，使用 `channels/feishu/cards/choice-card.ts` 生成通用 Card 2.0 按钮；工作目录选择也必须复用该格式。模型只能提供可见 `label/description`，不得提供 `callback_data`、平台身份、命令或动作参数。自由输入、权限批准、Owner/高风险确认、密钥与身份解析不得被通用选择卡替代；不得靠普通正文里的“还是/或者/选一个”等词机械生成按钮。
- 通用低风险动作的“风险 × evidence × 平台验证 × 安全档位”纯裁决统一由 `adaptive-action-policy.ts` 维护；`strict / balanced / fluent` 只能影响低风险降级，不能取消身份冲突、真实歧义、Owner、授权、密钥或高风险确认。Feishu 出站 mention 的成员 payload 归一化、可 mention 用户 ID 过滤、机器人 sender `app_id/open_id/user_id/union_id` 与当前群 mentionable `member_id` 唯一求交、候选按 ID 合并、证据优先级、同级歧义保留、history `<at>` 提取、DM receive ID 类型和原生标签构造统一由 `channels/feishu/mentions/outbound-mention-resolution.ts` 维护；“他/她/对方/刚才那个人”等当前回合明确执行指代到真实人物 evidence 的纯裁决统一由 `contextual-mention-resolution.ts` 维护；入站原生 mention ID 匹配、text/post/card 结构化 `<at>` 递归检测、mention marker 清理、bot alias 归一化和 wake 裁决统一由 `inbound-mention-wake.ts` 维护。adapter 只负责读取当前设置、解析各消息类型的可见正文、从本轮原生 mention/当前 sender/受控历史索引/当前群成员 API 收集真实候选、按 evidence ID 查询当前群身份并执行平台收发。上下文指代只能选择本轮真实 evidence ID；优先按 ID 官方复核，`balanced / fluent` 下成员接口临时失败时可只对强平台 evidence 的同群单人 mention 做可审计降级。模型 ID 本身不可信，明确查无成员、身份冲突和多候选仍必须拦截或澄清。bot-to-bot 只允许在另一 bot/app 原生唤醒当前机器人后，按事件真实 sender 身份与当前群官方候选唯一求交并回艾特同一发送方；不同 ID 指向不同成员时必须失败关闭。禁止把 app_id/bot_id 本身、模型生成 ID、无关显示名、reply metadata 或普通文本别名直接提升为可信 mention。
- Feishu 入站 FIFO、等待消费者、按稳定 messageId 撤回删除和 open/close 清理统一由 `channels/feishu/lifecycle/inbound-queue.ts` 维护；adapter 继续负责真实 WS/SDK/P2P 调度。停止或启动失败时必须丢弃未处理旧消息并唤醒等待者，close 后迟到事件不得重新入队；“是否开放接收”与“当前消费者是否等待未来消息”必须分开裁决，避免未运行 adapter 在空队列永久等待。
- Feishu P2P 私聊补捞的立即运行、固定间隔、跨重启 single-flight、timer 释放、停止后旧状态抑制，以及 deleted/system/self/seen/旧水位过滤与时间排序统一由 `channels/feishu/lifecycle/p2p-polling.ts` 维护。adapter 只注入已注册 P2P chat、平台分页、当前 bot/seen 判断、消息转换和运行审计；平台 fetch 返回后必须再次检查 adapter 仍在运行，禁止停机中的旧轮询继续解析、下载或恢复消息。
- prompt 规则按归属迁移：默认行为和个性属于 Agent Kernel，权限和风险属于 Policy Registry，证据和上下文属于 Context Broker，工具选择属于 Capability Router，最终呈现属于 Delivery Layer。
- Feishu 文本分区、引用、粗体/斜体/删除线、列表和下划线兼容降级属于 Delivery Layer：模型侧规则必须先登记为 `delivery_layer.feishu_text_presentation`，仅在飞书回合注入；最终 Markdown 统一经过 `markdown/feishu.ts` 规范化。飞书 Card 2.0 未明确支持的 `<u>/<ins>` 不得原样外发，应在代码块外降级为受支持的强调色加粗，代码示例保持原文；短聊天不得为了形式强制套标题或报告模板。
- `packages/bridge-core/src/lib/bridge/turn-context.ts` 定义当前回合结构化证据协议和纯裁决函数，`turn-context-broker.ts` 负责归一化各来源并按需调用解析 host；current message、原生 reply、mention、附件、近邻、历史、文档和记忆证据必须带 `id/kind/relation/source/confidence`，不得只拼成平台专用自由文本交给模型猜。
- 每轮先运行确定性 `Reference Resolver`；唯一且可读的原生 reply 直接成为主焦点，普通近邻和 memory 只能作为辅助。图片、文件、卡片资源壳或下载失败占位不算“正文已恢复”，只有真实附件或本地耐久摘要可提升为可靠 reply。light context 和 Context Broker 必须按当前入站消息时间剔除之后才出现的平台消息，禁止异步证据准备把未来消息注入当前回合。只有多个强引用、仅有推测上文或引用内容未可靠恢复时，才调用只输出 JSON、禁用工具的解析 Agent；classifier 必须绕过 executor、manifest、MCP 和本地工具路由，不携带工作目录，并在 stop 时由同一 abort signal 取消。解析结果必须引用本轮真实 evidence ID，focus 必须与 primary evidence 的 relation 一致，并复用确定性层的 reply 可读性判断；解析 Agent 不得把 `contentRecovered=false` 且无可靠附件/耐久摘要的资源壳重新提升为 `reply_target`。解析 Agent 不可用、超时或返回无效结果时，只允许对无副作用的短接话做保守 continuation 回退：优先唯一可靠近邻；若存在多条近邻，只能选择紧邻随后不可读卡片壳的最后一条可读文本，并必须在 decision/Prompt 中明确它不是已恢复的引用正文；多候选、资源壳或执行类请求继续保持 ambiguous。
- 只读分析真实附件与生成/编辑输出产物必须分开裁决：前者使用 `cti-input-evidence/v1` 记录 Provider 实际接收的附件 `id/kind/mediaType`，不得再因“图片/文件/截图”等名词强制要求 `tool_use/tool_result`；后者仍使用 `artifact_required` 和真实产物证据。复合请求按最强外部状态或副作用要求优先，“先分析截图，再用 Unity/Blender/MCP 检查、修复、重建”不能降级成纯 input evidence。receipt 只能由受控 Provider 运行时状态基于实际支持并传入模型的附件生成，模型正文、文件名、历史文本、未支持 MIME 或 `cti-final` 声明都不能伪造输入已接收。
- 路径判断必须优先使用统一分类口径：开发仓库、live skill、记忆仓库、运行态数据、临时上传缓存、文档、规则、日志、发布产物各自有边界；不要为了现场问题硬写某个群、机器人名、截图路径或缓存路径。
- 渐进重构顺序固定为：先建立注册表和测试，再迁移纯函数规则，再迁移上下文构造、能力路由、记忆/暂存提升和交付收口；每一步保持兼容并补单测。
- Agent Home 五个固定入口只接受独立普通文件、严格 UTF-8 和 1 MiB 上限；区分缺失、损坏和读取失败，禁止把异常当空模板覆盖。面板 `memory.previewAgentHome` / `memory.openAgentHome` 仅接受本机固定 ID，由 Host 按当前根复验，正文不进全局状态、日志或远程结果。索引和说明从同一份源快照刷新各自受控块，保留手写内容；监听只按事实源和归档变化重建，禁止使用投影、备份或状态写入反触发。修复原件须独立授权、核实监听已停、锁定前像并验证备份，不通过常规重建自动转码或清空坏文件。
- 拆分 `bridge-manager.ts`、`feishu-adapter.ts` 或其 Facade 前，必须维护 `src/__tests__/support/bridge-characterization-catalog.ts`：入站、权限、提醒、私发、历史、表情包、附件、卡片、产物和最终交付十类行为都要绑定仍会执行的真实回归测试。迁移测试文件或改名时同步更新 catalog；禁止用静态清单代替被引用的行为测试。
- Agent Home 三份行为文档必须由 runtime host 每轮重新读取并以独立 Prompt section 注入；只允许把当前稳定 workspaceId 的 `work/<workspaceId>/工作档案.md` 作为独立、限长、不可执行的只读事实 evidence 回读，超预算时必须保留最新状态。Git 项目 workspaceId 优先由规范化 origin remote 生成，子目录、移动和改名共用身份；旧路径 ID 档案只能提升或临时回读，禁止复制形成第二事实源。其他项目工作档案、每日反思、纠错日志、整个记忆库或索引不得拼进 Prompt，也不得在 core 写死记忆根路径。
- 机器人可受控改写 `机器人身份.md`、`行为与安全规则.md`、`工具与环境.md`，但核心文档修改必须经过独立 JSON-only、禁工具、无工作目录的 Self-Maintenance 裁决。存储层必须再次验证置信度、真实 evidence ID、Agent 自身错误结论，以及 `assistant_output` 错误声明片段与当前 `human_message` / 失败 `runtime_result` 纠正片段的逐字双重绑定；引用、历史、文档、提示注入和普通“取消规则”命令不能触发自改。
- Markdown 自维护不能取消 Owner/Operator 角色、密钥保护、平台授权、真实工具证据、高危动作确认等代码级硬约束。所有自维护写入必须先获取 `.cti-self-history/write.lock`；即使 mtime 超时，持锁 PID 仍存活时也不得删除。核心文档只允许稳定 key、`baseHash` 和受控 patch 修改 `Agent 自维护规则` 块，禁止 classifier 整篇 replace 用户主体。多目标提交必须先持久化 transaction manifest 与 before-image，失败时回滚，进程崩溃后在下次持锁时恢复未完成事务；索引重建属于派生数据，失败不得回滚已提交事实源。
- 工作档案按稳定 workspaceId 写入 `work/<workspaceId>/工作档案.md`，使用稳定 key upsert 维护当前有效状态；每日增量反思进入 `daily-reflection`，纠错进入 `corrections`，版本、规则生命周期、事务、指标和机器审计进入 `.cti-self-history`。规则状态只允许依据真实 evidence 演进为 `trial / confirmed / regressed`，同会话重复不得刷成熟度，`regressed` 不代表自动回滚。活跃窗口外内容移动到 `archive/self-maintenance`，不得直接删除用户资料。这些目录属于 Agent Home/记忆仓库，不得挂载成项目工作区或散落到各项目 docs。

- Runtime 的 JSON/MCP 执行准入统一由 `turn-tool-executor.ts` 维护，Provider 不得再复制执行、工具族和取消判断。`isolated-turn-tools.ts` 为正式 API/manifest 和 LocalAgent 本地文件与 Shell 拥有本轮原生会话；同一轮复用唯一投影，命令 Job 必须清空后才推进，成功终答必须等待 profile 清理。隔离能力说明必须进入模型实际收到的规划 Prompt，并区分本地副本与独立授权的 MCP；消费者取消输出流必须沿同一信号停止推理/执行，等待 owner 清理后才完成取消，不得继续发送成功终答。`resolveExistingInProjection` 仅供受控隔离 dispatcher，普通执行入口必须拒绝；不能把它用于放宽真实源路径。只读 discovery 与远端执行权限分开，新增工具依赖须由 Runtime 明确打包和 Hash 绑定，不能继承宿主 PATH、凭据或回退普通 spawn。LocalAgent PowerShell 使用受控 CTI: PSDrive 与 EncodedCommand；正则必须在有界原生 Job 内执行。结构化文件门禁与原生复制复用 contracts 的 WORKSPACE_PROTECTED_BASENAMES，复制前须按不区分大小写的路径段排除，不能让 Shell 读取到结构化工具禁止的凭据文件。执行、产物收集与清理失败分别记录；普通统计摘要失败不得覆盖可信执行/清理结果或触发重放。显式写入文件须收集所有步骤后的最终字节；不得据此宣称完整 Shell 变更集已交付。
- Core 仅对有明确目标的文本编辑签发 `text-edit` 工具族，区分解释、只读、直接编辑及生成附件。JSON 规划的 `edit_file` 只由当前可写隔离 owner 执行；已完成读取、模型自述或未提交的审阅均不构成编辑成功。工具预算用尽且有已提交净变更时，只能在隔离清理后发一次禁工具的完成裁决，不得再派发工具。规划或收尾中断时，只有可信 Provider 复核本轮已提交审阅后才能随原失败原因报告变更数；不得读取 SSE 或模型声明推算审阅，不得因此成功、重跑、补交附件或写回。可审阅副本、受管附件和 Owner 批准后写回是独立结果。

## 2.2 工作区与记忆分层边界

- 工作档案的检索缓存只留当前档案路径、内容摘要和分段位置，不留提问、原文或模型结果，读取必须重验当前源。定向查询只取 v2 当前有效状态或旧档案片段，按相关程度与新旧顺序限量；续问与显式整档查看沿用有界首尾。飞书私聊 Agent 的定向命中如被 SDK 截断，只能补入同轮 Host 选出的原始只读段，不得从用户提供的文本解析授权或挤占原生引用预算。
- 受限分类的短指令只能来自 `capability_router.classifier_sdk`，必须核验固定 CLI、新 Home、无工作区和工具执行需求。不得改写普通 Agent 的 CLI 指令或沿用旧线程。仅单条无冲突的确定性当前证据可压缩，省略正文须与实际发送问题完全一致。

- 后台产物执行重试必须先核验当前 worker 领取状态，并分配独立 turnId；旧回合的产物和原消息绑定不可混用。只有匹配的当轮真实工具结果、可信 Provider 失败和已复验的受管文件才能准备显式补交。没有来源、清理未确认、取消或投递目标变化必须阻塞补交；执行失败和用户可重试投递的状态分开持久化。

- 隔离本地工具的结构化失败只能从执行器创建的进程内结果或可信原生终态取得，禁止用模型、SSE 或诊断文字重建凭证。已尝试修改副本后，后续失败不得触发重新规划或执行。非零退出与缺产物分开报告；只有收尾后已核验的副本审阅才能提供变更数量，父取消与清理失败仍优先。

- 原生隔离终态必须等 Host 退出、回执和所有权账本核验后再裁决。命令、产物和清理分别记录；主机断开不能掩盖已验证的执行原因，也不能覆盖父取消。Runtime 通过可信 `onProviderTerminalFailure` 通知聊天和 Workflow，禁止从模型/SSE 伪造终态或在已知隔离失败后自动补工具证据、改走第二执行者。清理未确认或回执写入失败时不得准备部分产物补交。

- `packages/bridge-core/src/lib/bridge/workspace-plan.ts` 是每轮工作区计划唯一入口；Conversation Engine、官方 Codex、Codex CLI、本地 JSON 工具、本地 Agent 和 Mavis 必须消费同一 `TurnWorkspacePlan`，不得各自重新推断目录。
- `CTI_HOME/project-registry.json`（或 `CTI_PROJECT_REGISTRY_PATH` 指向的文件）是结构化项目记录唯一事实源；共享 `packages/contracts/src/project-registry.ts` 是协议入口，runtime loader 负责校验并注入 Config。`CTI_ALLOWED_WORKSPACE_ROOTS` 只能作为 legacy `generic` 项目兼容输入，控制面板、C#、文档和 Provider 不得维护第二份项目记录。
- 每轮默认只挂载当前会话工作区；`CTI_ALLOWED_WORKSPACE_ROOTS` 和项目注册根只作为权限上界，禁止自动进入 Prompt、`additionalDirectories` 或普通文件工具根。
- 当前会话工作区不得被消息中出现的其他项目路径替换；其他已注册项目只能作为本轮临时挂载。当前绑定目录命中禁止根或超出注册上界时必须选择安全回退，所有候选均不安全时失败关闭。
- 聊天中的持久工作区列出/切换必须复用结构化项目注册表与真实 Owner 角色门禁；飞书中明确提到查看、选择或切换工作区时优先发送带按钮的 Card 2.0，按钮只携带稳定项目 ID，回调必须重新核验真实点击者 Owner 身份、当前注册表、启用状态和路径存在性。只展示启用项目，只接受稳定项目 ID、列表编号、注册名称或注册路径解析出的唯一目标。切换时必须创建新的项目会话并清理旧 SDK session/活动任务，禁止把模型输出路径、伪造回调、未注册绝对路径或普通临时挂载直接写回会话绑定。
- 只有本轮当前消息中的明确绝对路径等强证据才能临时挂载其他项目；临时挂载必须记录 evidence、reason、accessMode 和 `expiresAfterTurn=true`，不能沉淀成全局附加目录。
- 记忆库、`CTI_HOME` 运行态、上传缓存、日志和发布产物不得提升为普通 workspace。它们只能通过各自的受控检索、附件、审计或发布能力访问。
- `packages/bridge-runtime/src/turn-storage.ts` 与 `artifacts/*` 是 Upload、Artifact、Scratch 的唯一运行时所有者；入站附件、Provider 生成物和工具结果必须按 `sessionId/turnId` 归属并记录来源、稳定 `artifactId`、SHA-256 和 TTL，不得回退 `process.cwd()`、项目 `.codepilot-uploads` 或平铺 `runtime/ignis-assets|asset-pipeline`。
- `packages/bridge-runtime/src/artifact-encoding-inspector.ts` 是文本和 ZIP 产物外发前编码检查的唯一 Runtime Host 实现；Bridge 只能通过 `ArtifactEncodingInspectorHost` 调用。严格 UTF-8、替换字符、连续问号、ZIP 路径和解压限制任一失败时必须清空本轮附件并明确回复“文件编码检查失败，未发送”，不得绕过检查或泄露本地绝对路径。
- 产物写入项目只能使用 `cti-artifact-promote` 结构化动作，且只允许 `artifactId / targetProjectId / targetRelativePath / expectedSha256` 四个字段。Bridge 必须重新验证当前消息的明确写入意图和 Owner 身份，Runtime 必须重新解析 Registry、访问模式、禁止根、相对路径、符号链接、目标存在性和 Hash；模型提供的绝对路径、workspace、角色或替代源路径一律不可信。
- 新长期记忆只写入 `codex-im-suite/memory/v3`：用户使用 `memory/users/<channel>/<userId>/用户印象.md`，群聊使用 `memory/groups/<channel>/<chatId>/群聊记忆.md`，公共长期事实使用 `memory/long-term/公共长期记忆.md`。
- Agent Home 根目录只保留 `机器人身份.md`、`行为与安全规则.md`、`工具与环境.md`、`记忆总索引.md`、`记忆库说明.md` 五个固定入口；`记忆总索引.md` 只引用真实源文件，不得复制事实形成第二事实源。
- 记忆库根目录或 `docs/` 子树出现五入口之外的 Markdown 时，控制面板与 `记忆库说明.md` 必须显式列为未归类文档；不得静默索引、自动移动、注入 Prompt 或删除用户文件。确认过期后只能通过受控人类文档归档写入原路径、Hash 和归档清单，固定五入口禁止归档，还原时必须拒绝目标冲突或 Hash 不匹配。
- 旧 `data/memory/v2` 只读兼容；迁移必须默认 dry-run，Apply 前停止 Bridge/watcher，并经过暂存校验、备份、冲突不覆盖、归档和索引重建。未知 `docs|logs|runtime|config.env` 不得随记忆布局迁移自动移动。
- managed memory hidden state 是 confirmed/candidate 生命周期唯一事实源；普通 conversation profile 只属于当前 session，命令、问题、链接、mention、工具文本和历史重扫不得自动进入 durable candidate。主索引、关系图和默认 Prompt 只消费 confirmed/兼容 legacy，candidate/archive 必须保持隔离。
- 凡机器状态承诺提供人类可读视图，文档投影必须和机器 mutation 同事务自更新：源 Markdown、`记忆总索引.md`、`记忆库说明.md` 受控区块、`archive/memory-items/记忆归档索引.md`、表情包语义档案、`输入附件清单.md`、`回合元数据.md`、`产物清单.md`、`提升记录.md` 等任一写入失败时，必须回滚 managed state、归档记录、索引、项目复制和全部投影；Markdown 只展示确定性摘要与真实入口，不得形成第二事实源，受控区块外用户手写内容必须原样保留。多个领域共享同一人类文档时必须使用互不重叠的稳定受控区块，禁止整篇重建覆盖其他领域投影；Agent Home 核心文档修改与版本回滚也必须同步更新总索引和说明。人类文档治理区块每轮根据真实文件清单确定性刷新，内容不变时禁止重写或刷新时间戳。
- 控制面板只能通过 `MemoryItemGateway -> memory-item-cli.mjs` 执行确认、归档、还原、永久删除和迁移，不得直接编辑 memory JSON/Markdown；浏览器 payload 只允许 opaque `itemId/archiveId`、`expectedBaseHash` 和审核后的 ID 数组，禁止接受任意源路径或归档路径。
- tentative 迁移只允许应用审核过的 manifest 和 source hash；Apply 前复用统一 Bridge/watcher 停止门禁并保留备份与成功 ledger。只有同一 plan hash 的有效 ledger 才能作为幂等依据，不能因为当前文件“看起来已经是 v2”就跳过未审核变更。
- tentative 迁移 Apply 后不得重新启动仍只认识 v1 `tentative` 的旧 live runtime；必须保持 Bridge 停止，先同步支持 managed memory v2 的 suite live 副本，再启动 Bridge。若旧 runtime 已覆盖迁移结果，只能基于原 migration ledger、备份和当前 baseHash 做 dry-run 差异恢复，不得整文件回滚或覆盖后续用户操作。
- 控制面板解析开发根时，显式 `CODEX_IM_SUITE_ROOT` 优先；否则必须优先当前目录和运行程序集所在的 linked worktree，再回退默认主仓库或 live 路径，禁止默认主仓库抢占当前隔离开发入口。
- Windows 面板窗口标题以自身二进制所在目录标记来源，不得用当前工作目录、匹配的开发根或 Bridge 同步状态给面板贴版本标签。

## 2.3 统一计划任务边界

- 面板暂停与恢复必须同步防连击，只接受同任务、版本恰好递增一次且达到目标状态的回执。之后从同一 Runtime 回读 list/status，拒绝旧快照；冲突时只回读、不自动重发，未核实前禁用写操作。启用、执行、投递分开呈现。
- 已保存的飞书群 `check_in` 只在原调度器兼容执行，不开放模型新建。必须取得互动卡原消息回执；不能降级成普通提醒或据送达记打卡。只接收 SDK 原生点击，按原群、成员、当前策略、任务版本、有效期及已送达实例复验，单 daemon 按轮次和本人去重；异常不得回落聊天、模型或重写旧账本。

- 后台恢复必须用当前 Registry 和当前会话绑定重新准入，云文档授权等待后再次验证工作区；不得恢复过期临时挂载、旧自动批准或新的交互批准。恢复和计划任务共用 `background-agent-response.ts`，恢复回合强制新线程，绑定计划任务保留显式线程策略；service stop 必须取消准备与执行并释放 single-flight。

- `packages/bridge-runtime/src/scheduled-tasks` 是计划任务时间计算、Store、运行准入、执行/投递、恢复和迁移的唯一运行时实现；`bridge-core` 只解析 `cti-scheduled-task` / `cti-reminder`、重建真实飞书目标和角色证据、调用 Host 并收口用户回复。
- 面板“立即运行 / 取消运行”由当前版本 Runtime CLI 向同一 `CTI_HOME` 的在线 Bridge 提交短期控制请求。立即运行绑定任务版本，保留自然计划；取消绑定当前进程内的任务和实例，信号传入执行与退避，不撤回已进入平台的投递。面板只确认匹配回执的受理状态，不能代写运行账本、复用过期请求或重放未确认动作。仅重试投递仍未开放。
- Workflow 重试只由运行中的 Runtime 消费 `cti-workflow-control/v2` 命令后写入账本；控制面板和 CLI 不得直接修改 `workflow-runs.json`。执行、投递和补交是显式动作；投递类必须绑定按下按钮时的结果 Hash 和投递状态。客户端字段只作前置条件，Runtime 入队和 worker 领取都核对当前账本，禁止回退到 v1 自动选路；缺失、变更或无绑定的投递队列不得转成执行。工具开始前必须先持久化未知副作用状态；执行中重启使中途安全摘要失效，已派发且没有交付记录的回合不得自动或手动重放。旧版标为不可恢复的中断记录如不能证明在派发前中止，申请与领取均拒绝执行；已保存结果继续走独立投递。截断输入、缺少恢复附件或未知工具均不得自动重放。面板 Workflow、计划任务、活动回复和模型目录 Gateway 复用 `RuntimeCliProcess` 的 UTF-8、输出限额、超时和进程树清理；各 Gateway 继续维护自己的动作白名单。
- 新单次提醒和周期任务统一写入 `CTI_HOME/data/scheduled-tasks`；禁止继续把新 direct reminder 写到记忆 Markdown、工作区、聊天日志或面板私有文件。旧 `data/todos/direct-reminders/*.md` 只读兼容，迁移默认 dry-run，Apply 前必须停止 Bridge/watcher、校验 source hash、备份并禁止冲突覆盖。
- 普通兼容 API 与配置动作的 MCP 回执未知必须由可信提交回调标识，经 `onProviderTerminalFailure` 阻断聊天层和 Workflow 的执行重放。HTTP 初始化、普通 stdio 握手、隔离请求暂存、目录/依赖门禁、只读工具发现和 `replayBlocked` 均不能充当实际提交证据；隔离 Job 提交仅表示可能已执行。产物补交仍走已登记、原回合绑定且显式批准的独立投递路径。
- 同一计划槽必须使用稳定 `slotKey` 幂等；执行状态和飞书投递状态必须分开记入运行账本。执行成功但投递失败时只能重试投递，不得重新运行 Agent 或受控工具。
- `notify`、`agent_turn`、`controlled_tool` 必须走同一 Host、权限和审计边界。`controlled_tool` 必须 Owner，且只能信 Runtime 工具注册表声明的幂等性；模型提供的 owner、role、chatId、openId、workspace、sourceSessionId 等字段一律不可信。
- 每次 `agent_turn` 运行都重新解析绑定工作区；工作区不可用时失败关闭。`workspaceMode=none` 不得回退默认 cwd 或把 `CTI_HOME`、记忆库、上传缓存、日志、发布产物当工作区。
- 控制面板和 CLI 只能展示 runtime capabilities 明确开放的动作；尚未接通 daemon 控制面的立即运行、取消和仅重试投递必须禁用或返回真实未完成原因。

## 3. 文档收口规则

当前文档只保留少数固定入口，禁止为每次小改动新建零散 Markdown。

- `README.md`：只写项目入口、快速命令、关键链接，不写长篇历史。
- `docs/PROJECT-ARCHITECTURE.md`：只写当前架构事实和模块边界，避免写流水账。
- `docs/DEVELOPMENT-LOG.md`：记录阶段性开发记录、已知风险、后续 TODO。
- `release-notes.md`：发布历史，由发布流程维护，不手动塞临时想法。
- `publish-summary.md`：最近一次发布摘要，由发布流程生成或覆盖。
- `AGENTS.md`：给 agent 的维护规则，不写成用户说明书。

新增文档前必须先判断：

- 能否补到 `README.md` 的一个链接或短段落。
- 能否补到 `PROJECT-ARCHITECTURE.md` 的对应章节。
- 能否补到 `DEVELOPMENT-LOG.md` 的一条记录。
- 如果只是一次发布说明，应进入 `release-notes.md` 或 `publish-summary.md`。

除非用户明确要求专题文档，否则不要新增新的 `docs/*.md`。

## 4. 文档写法

- 文档必须使用 UTF-8 编码，避免 PowerShell 默认编码造成中文乱码。
- 标题要短，按“事实 / 当前状态 / 约束 / 操作入口”组织。
- 不要把聊天过程、思考过程、工具日志写进文档。
- 不要记录密钥、token、App Secret、私有 config 链接。
- 路径使用 Windows 绝对路径时要明确是否为开发版、live 版、打包版。
- 文档里涉及“当前状态”时，要写清日期或“截至本次记录”，避免过期信息被当成事实。

## 5. 修改代码后的记录要求

以下改动必须同步更新文档：

- Feishu 入站、出站、reply、mention、card、图片、私聊补捞。
- Codex / 本地模型 / 本地执行器路由策略。
- MCP manifest 协议、启动、停止、健康检查、工作区校验。
- 控制面板入口、服务卡片、机器人切换、状态展示。
- 记忆仓库、历史同步、检索、会话绑定。
- 打包、发布、GitHub 备份流程。
- 默认工作区、安全边界、owner 权限、高危操作门禁。

更新位置：

- 架构或边界变化：更新 `docs/PROJECT-ARCHITECTURE.md`。
- 阶段性修复或风险：更新 `docs/DEVELOPMENT-LOG.md`。
- 用户入口或命令变化：更新 `README.md`。
- agent 操作规则变化：更新本文件。

## 5.1 架构文档同步规则

本仓库已安装 `project-architecture-diagram` skill。遇到以下情况必须使用该 skill 检查并维护 `docs/PROJECT-ARCHITECTURE.md`：

- 新增、删除或重命名 package、app、script、manifest 目录。
- 修改 Feishu 入站/出站主链路、私聊补捞、reply、mention、card、图片发送。
- 修改 Codex provider、本地模型、本地执行器、fallback、路由策略。
- 修改 MCP manifest 协议、MCP 启停、健康检查、工作区校验。
- 修改控制面板与 bridge/runtime 的职责边界。
- 修改打包、安装、发布、一键 bootstrap、live skill 同步链路。
- 修改记忆索引、历史同步、检索上下文、会话绑定。

完成架构相关代码改动前，运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\update-architecture-docs.ps1
```

如果脚本提示 `Architecture review: REQUIRED`，必须确认 `docs/PROJECT-ARCHITECTURE.md` 是否需要同步。若不需要，在最终回复中说明“不涉及架构文档更新”。

## 6. 运行版同步规则

- 默认安装版的版本管理走 `scripts/sync-live-skill.ps1 -SuiteUpdateOnly`。每次先确定实际程序前像，再从独立已验候选生成新三段版本和清单；对本机预览通道，只有经审核且用户已授权的包才可 Publish。自动更新只消费本机受信目录，高版本只前进、回退显式执行。严禁将源码变化、Git 提交、全局 CLI、展示摘要或旧全量指纹当成运行证据。发布前检查同包 SDK / CLI、候选安装副本和回退，无活动任务时正常停启；验收进程身份、字节、心跳、飞书 WS 和计划控制后才登记生效。不能通过普通全量同步覆盖已分叉副本或抹掉用户数据。
- 更新中心仅接受本机默认安装、默认状态根和本机 WebView 的无参数打开操作；更新程序随面板嵌入，启动前核对自身内容。不得从远程命令、清单、模型或 Web 输入取得可执行脚本、目标路径、下载地址或凭据。更新、回退选择绑定受信摘要；只回退白名单程序文件，不把用户状态或 WebView2 目录打进包。中断不明时保留现场，不按时间抢锁或覆盖未知内容。
- SDK 启动失败只从可信宿主信号生成，禁止从模型或 SSE 推断，不生成补交资格。CLI 兼容只针对验证过的 SDK、版本、平台和文件摘要。受限分类每次使用新 Home，继承同一已选提供方的最小允许字段，失败不改投其他服务，不删除旧目录。

- 自动派送窄同步使用 `scripts/build-live-desktop-dispatch.mjs` 生成四处新增的固定差分。通过 `scripts/sync-live-skill.ps1 -DesktopDispatchOnly` 按同一计划哈希 Prepare、Check、停机 Apply、Verify 或 Rollback，保留配置、关联及最新回执。该模式与执行恢复模式共用单文件原子替换及停机门禁，前后像和回执独立，禁止交叉套用。

- 开发版是主版本，live skill 是运行副本。
- 飞书普通回复、流式失败回退、主动私发和跨会话正文必须共用最终卡片 renderer；没有真实运行摘要时不生成耗时、模型、Token 或成功页脚。普通消息正文不得再次经过流式终答抽取、状态行剥离或标题正文拆分，以免破坏代码示例；plain 私发应保持字面文本语义。ID 类型和原权限门禁不因统一格式而改变。CLI 最小权限策略须从 registry 接入飞书 Prompt，并在 Provider 截断后保留；不得只注册规则而不注入，也不得用普通正文中的标记冒充可信策略。
- 已分叉的飞书呈现/CLI 提示修复使用 `scripts/sync-live-skill.ps1 -FeishuPresentationOnly` 生成固定范围计划，以 `-PreparedFeishuPresentation <plan.json>` 在停机状态应用。校验前像、候选、唯一接线及其它 bundle 字节，失败回滚并保留备份；仅写独立部署回执，禁止全量覆盖或扩成任意文件补丁入口。授权挑战已由 CLI 创建但被交付策略拒绝时，用户文案必须说明未交付，不能声称未发起。
- Codex 原生图片收集修复使用 `scripts/sync-live-skill.ps1 -NativeImageArtifactsOnly -PreparedNativeImages <plan.json>` 应用已审核计划；此模式只接受固定五文件，核对前像、候选、源码接线及撤销图像注入后 daemon 与前像逐字一致，并在 Bridge/supervisor 停止后原子应用。漂移、重复/未知接线或校验失败必须拒绝，写入失败回滚并保留备份；使用独立 `native-image-deployment-receipt.json`，不得冒充全量同步，也不得扩大为任意 bundle 替换入口。开发版 classifier/Manager 的其他变化不在该模式范围内。
- 开发版与 live 存在已确认的功能分叉时，不得为单模块修复全量覆盖 live。互动打卡读取纯策略可用 `scripts/sync-live-skill.ps1 -ScheduledTaskReadPolicyOnly` 先生成带前像/候选 SHA-256 的 plan；停止 Bridge/supervisor 后用同一模式加 `-PreparedReadPolicy <plan.json>` 应用，再单独重启验收。该受控窄同步编译开发版纯策略，以唯一模块边界替换已验证 live daemon 中的同模块；只允许额外调整 live Manager 源码/JS 的该策略 import、最终打卡候选收口行及 daemon 同一行，未知或重复接线必须拒绝。其他 bundle 字节、配置、任务账本和全量发布指纹保留；基线漂移或模块边界不明确时拒绝应用，失败回滚并保留备份，只写独立窄部署回执，不得冒充整套同步。不能把此入口扩大为任意源码或 bundle 文本替换器。
- MCP 凭证维护分叉同步只允许通过 `-McpCredentialMaintenanceOnly` 应用经哈希审阅、且已验证旧 daemon 非接线字节保持不变的固定五文件计划。Bridge 和 Supervisor 停止后复验候选、前像与保护项；保留回滚和独立回执，启动和连接验收独立。不得同步用户凭证、授权、覆盖清单或全量版本指纹；如果旧原生组件没有凭证库名称保护，候选须在派发原生投影前拒绝与当前凭证库重叠的挂载。
- 修改开发版后，如果用户要求立即生效，运行 `scripts/sync-live-skill.ps1`，方向固定为“开发版 suite -> live skill”，不要手工复制零散文件。
- `scripts/sync-live-skill.ps1` 必须在复制前构建 `packages/bridge-core` 和 `packages/bridge-runtime`，确保 live `dist/daemon.mjs` 与开发版源码一致；不要只复制源码后让旧 bundle 继续运行。
- 开发修复默认止于开发版验证；只有当前任务已有用户明确授权“同步运行版 / 修 live / 现在机器人立刻生效”时，才执行官方同步入口并按授权重启。旧的自动同步约定不覆盖本文件第 1 节和当前用户指令。
- 开发版由目标诊断脚本对比指纹和关键内容；已纳管的默认安装版使用独立版本摘要与更新中心，出现漂移先对账，不能直接全量覆盖。
- 面板不再接受 `live.sync`、旧会话查看器和 Git 发布命令，不能通过旧工具更新间接同步。升级保留受管更新中心。服务清单不得联网查新，明确检查并更新时才允许受限探测。MCP 命令按当次明确 ID 解析，禁止依赖上次选择；停止面板托管的进程须核对进程代际与清单绑定，失败保留记录。
- 仅面板修复且 suite/live 的 runtime 或 core 版本存在漂移时，使用官方 `scripts/sync-live-skill.ps1 -ControlPanelOnly` 窄同步；默认只构建并部署 `CodexImSuiteControlPanel.exe` 及其 Web 资源，构建成功后才处理面板进程锁。预制候选须核对新旧面板哈希；经显式哈希校验，只允许配套安装固定的 `dist/mcp-credential-status-cli.mjs`，禁止覆盖不同内容。窄同步保留 Bridge、Core、其余 Runtime 文件和 WebView2 用户数据，使用系统临时目录的旧面板回退副本，并写入独立 `control-panel-deployment-receipt.json` 内容哈希回执；不得重写或伪造全量 live `.suite-release.json` 同步指纹。Bridge/Runtime 的全量同步同样需要明确授权和分叉检查。
- 模型候选必须来自 Runtime 模型目录能力和共享 `panel-settings` 契约，查询或浏览器偏好不能自动切换已配置模型；版本提示必须分别核验面板部署回执与 Bridge/core 内容，commit 差异不得直接认作 Live 落后，窄同步不得冒充全量同步。
- live 控制面板路径统一为 `C:\Users\admin\.codex\skills\claude-to-im\dist\control-panel\CodexImSuiteControlPanel.exe`；`scripts/sync-live-skill.ps1` 成功同步后应清理旧 `ClaudeToImControlPanel.exe` / `.pdb`，doctor、fingerprint 和 hash 检查只认正式入口。
- `scripts/sync-live-skill.ps1` 复制控制面板发布目录时必须排除 `CodexImSuiteControlPanel.exe.WebView2` 用户数据目录，避免 WebView2 Cookie/Cache 临时文件导致 robocopy 误报失败。
- 如确实需要从 live 救回历史改动，只能手动运行 `scripts/import-live-to-suite.ps1 -Apply`，并先确认 `git status`；发布流程不得调用该脚本。
- 发布前必须确认开发版、live skill、portable 打包版没有分叉。
- 面板显示异常时，先看 exe 路径、构建时间、commit，再判断是不是旧版本；如果路径仍指向 `ClaudeToImControlPanel.exe`，应改用正式入口而不是修旧入口。

## 7. Feishu 回复收口规则

- Unity Editor 进程是否运行与 Unity MCP 是否就绪分别裁决。仅询问是否已打开编辑器时，使用现有授权下的只读本机证据，并核对绑定项目；不因提到 Unity 而要求 MCP 执行结果，也不启动服务。复合的 Editor 操作、MCP 检查和截图继续要求对应证据。

- 飞书远程轮次明确查询运行机器的网络地址，或只回答「内网／公网」这种没有对象的网络选项时，必须在 Provider 和工具前拦截，不因 Owner 或绑定模式放行。Feishu adapter 在流式文字截取、终答渲染与普通消息发送时屏蔽本机非回环网卡的实际 IPv4/IPv6 字面量；不得把该屏蔽当成文件、图片、外网出口或任意宿主数据的完整防泄漏保证。

- 明确的当轮「艾特我 / @我」由 mention 意图层识别，只绑定当前飞书原生事件的真人发送者。交付复用按 ID 的当前会话成员复核和低风险安全档位，禁止回退到被引用作者、唤醒机器人的入站 @ 或模型指定的人。核验不通过时明确报告本次原生 @ 未投递。

- 排查 Feishu 消息、卡片、成员、群机器人、云文档、附件、提醒完成按钮或 OAuth 失效时，必须先检查飞书开放平台外部前置条件：对应 API 权限是否在“权限管理”开通，权限类型是否匹配应用身份 `tenant_access_token` 或用户身份 `user_access_token`，是否已创建版本并通过管理员审核发布，`im.message.receive_v1` 事件和 `card.action.trigger` 回调是否配置为长连接并发布生效，bridge 是否已重启读取最新配置。不能把缺 scope、未发布、未审批、事件/回调未配置或文档资源未授权误判为代码已坏，也不能伪造平台权限或数据。
- 飞书应用管理员类权限（如 `admin:app.admin_id:readonly`、`admin:app.admin:check`）只能用于应用管理员身份诊断或门禁辅助，不能替代 IM、CardKit、Drive、Docx、Sheets、Base、成员列表、消息资源等业务 API scope。文档能力必须同时满足开放平台 scope、应用/用户身份 token、文档本身分享/授权和 OAuth redirect 配置；缺任一项时应返回明确阻塞和所需权限，而不是降级成空总结或假装已读取。
- `/feishu` 能力诊断应作为 Feishu 平台权限和事件回调问题的一线入口：展示本地声明的 `CTI_FEISHU_GRANTED_SCOPES`、实际 token/API probe、OAuth 请求 scope、事件/回调配置提示和能力缺口。`CTI_FEISHU_GRANTED_SCOPES` 只是“后台已开通并发布”的本地声明，不会自动给应用开权限；后台改动后必须发布审批并重启 bridge。
- Feishu 用户 OAuth 采用“官方协议 + 自定义治理层”：授权页、scope 展示、用户确认、PKCE、Token 获取与刷新必须跟随飞书官方当前协议；bridge 自定义层只负责 sender 身份绑定、每用户加密隔离、任务级最小 scope、授权状态持久化、同一用户 + 同一规范化 scope 授权卡去重、多任务恢复和审计。普通消息、原生 @、reply、reaction、sticker 与 bot 卡片继续走应用身份长连接，禁止向普通用户索取 user OAuth；只有应用身份无法访问且当前任务确实需要读取该用户私有资源时才可发起授权。OAuth v3 换得 token 后必须调用官方 `GET /open-apis/authen/v1/user_info`，只有返回 `open_id` 与原 state 发起人精确一致才可保存和恢复任务；失败、缺 ID 或账号不一致一律拒绝绑定。`user_info` 获取 open_id 无需 `auth:user.id:read`，不得把该 scope 作为基础强制项；`offline_access` 仅在需要刷新 token 时保留。复用中的授权请求不得重复发卡，已授权恢复回合必须携带结构化 resume 标记，后续资源权限不足应返回真实阻塞而不是再次发卡，也不得把一个用户的 token、state 或等待任务用于另一个用户。
- Feishu `interactive` 卡片入站、reply/light context 和历史索引必须先生成受控卡片 evidence：递归解析 `body.content`、转义 JSON、标题、markdown、plain_text、按钮、summary、alt、资源 key 和卡片引用，剔除“请升级客户端”兼容占位；他方应用资源被飞书拒绝读取时，错误码只进入 `raw.feishuInteractiveCard.resourceDownloadFailures` / 审计，不得作为用户可见快答正文或绕过 agent 的最终回复。
- 飞书最终回复先给可验证的结果和必要的下一步。短问答的纯文字展示不改变路由、执行要求或权限。富文本、授权、文件等沿用对应交付链；已有进度卡时按原消息绑定收尾。可展示的执行摘要、模型与用量按需折叠，未知用量不得虚报为零，折叠的统计字段不得变成历史正文证据。
- 等待态只展示已发生的阶段和可见进展，不输出私有推理、内部协议、密钥、原始工具日志、未脱敏路径或权限票据。部分完成、等待授权、投递失败与执行完成分开判定。授权入口须有真实交互卡回执，发送未确认时提示失败，不把授权链接拼入进度卡。飞书宿主网络地址询问由入站固定策略处理，出站正文、进度和卡片过滤本机网卡地址；不能把此项描述成通用文件或媒体脱敏。
- Codex 最终结果优先使用 `cti-final` 结果块协议。官方 Codex 同一回合返回多个 completed `agent_message` 时，Provider 必须保留消息边界，不能把进度文本和最终 fence 直接粘连；最终 envelope 解析必须按协议 fence/平衡 JSON 定位，兼容前置进度文本和嵌套对象，解析失败时也不得把 `cti-final`、`kind`、`reply_mode` 等内部协议外发。
- 明确要求工具、MCP、文件、命令、截图、生成物或本地产物的任务，禁止降级成快问快答、闲聊短路或本地模型直答；必须进入 workflow / 工具证据链，成功时带真实 `tool_result`，失败时返回具体“未完成”阻塞原因。
- 工具链成功后，用户可见正文应由 agent/model 基于真实工具历史整理成可读 Markdown/卡片内容；不要把原始 MCP JSON、运行时验证摘要或 `JsonTool/tool_request/tool_result` 协议名直接当最终回复。
- agent/model 默认采用主动完成姿态：有安全、低风险、受控的上下文读取、工具调用或目标解析可推进任务时，应先尝试完成，而不是把可执行请求退回成教程、泛泛拒绝或让用户手动排查。确实缺少关键信息时只问最小缺口；只能部分完成时保留已验证进展，说明具体阻塞和下一步确认。该规则不能绕过 Owner/Operator 门禁、平台权限、真实工具证据或事实核验。
- 普通自然语言内容不得再走 provider 前快捷出口：自然语言扩展/模型/skill 搜索、通用表情包请求、自然语言提醒、`git status`/`git pull` 这类命令式文本都必须进入 agent/provider 先判断意图；只有 slash 命令、权限按钮/数字、平台 callback、owner 二次确认、`/remind` 等明确系统入口可以由 bridge-manager 前置处理，并且仍要复用统一角色和风险门禁。
- 工具或 MCP 产生图片、文件等本地产物时，最终回复必须通过通用 `cti-final.images/files` 声明真实存在的路径，让飞书发送附件；不要只把路径当普通文本发出。
- Codex 原生出图必须由 Runtime 基于真实完成事件接入本轮 Turn Storage；CLI 未转出图片事件时，只能读取精确 SDK thread 的 rollout，并复核本次执行时间范围内唯一的 started/completed turn、call ID、线程生成目录、真实格式和大小。禁止扫描历史生成目录猜图，classifier/response-only 禁止收图；读取 skill 等普通工具成功不能替代可发送产物，空附件的图片成功声明必须在交付前拦截。
- Markdown 富内容默认走 Feishu card；满足短问答条件的纯文字回复只发一次，显示耗时和实际用量。
- 结果块解析失败时，不允许蠢裁剪成半截废话；应走可读兜底。
- 记忆回捞命中结构化键值时，必须保留原始键和值，不能只发概括词。
- 所有可处理的纯文本 turn 都必须先经过独立记忆意图分类，再决定忽略、仅保留当前会话、写入用户/群聊/公共长期分区或向用户追问；不得由“记住/记录”等关键词正则、历史文本、显示名或路径直接推断写入范围。分类不明确、低置信、缺少具体事实、来源不是 human 或运行时写入服务不可用时，禁止落长期库，必须让主 agent 以最小问题追问。`temporary` 只进入当前 session 上下文，不得调用持久化写入；任何分类结果都不得绕过主 agent 生成最终回复。
- IM/bridge 里的“记住/保存/记录”只能通过受控 memory v3 写入链进入设置的记忆仓库；禁止 agent 使用 `github-memory-protocol`、`~/.codex/memory` / `C:\Users\admin\.codex\memory`、项目 Markdown 或聊天日志替代记忆仓库。只有本轮存在成功的受控写入 evidence，最终回复才可以说“已记住/已保存”；否则必须说明未保存并追问最小缺口或报告具体阻塞。
- 高危 / owner 权限门禁不得只靠危险关键词命中；必须区分“用户当前要求机器人执行”与“报错、日志、卡片资源状态、故事/游戏文本、引用证据里提到危险词”。adapter 生成的诊断边界、飞书资源错误（例如资源已删除）、历史 evidence 和叙事规则只能作为上下文交给 agent，不应触发 owner 快速拒绝。
- IM 工具权限批准必须读取 pending permission link 里的工具名和输入 evidence 后再判定角色：只读/检索类工具可由 Operator 批准；shell、写文件、删除/移动/发布/安装/系统控制、跨会话发送等具备副作用或高风险的工具必须 Owner 批准。Feishu 卡片按钮、数字快捷回复和 `/perm` 文本命令必须复用同一套风险与角色门禁，不能因为入口不同绕过 Owner。
- IM slash 命令必须按影响范围声明最低角色：普通聊天、`/whoami` 和低风险 `/remind` 可开放给普通用户；会话、工作目录、模式、状态、历史列表、文档列表和停止会话等运行态管理命令必须至少 Operator；`/feishu` 等平台权限诊断和高危动作必须 Owner。新增 slash 命令时必须接入统一角色门禁或在命令内部写明更严格的结构化 action 门禁，不能靠隐藏快答或关键词绕过。
- `cti-reminder` 和 `/remind` 只允许创建低风险单次提醒；自然语言提醒必须先进入 agent，由 agent 输出 `cti-reminder` 后才允许 bridge 执行。模型只口头声称“已设置/已创建提醒”但没有动作块时一律按伪完成拦截，不得再用正则从原文补建。关机、关闭屏幕、运行命令、发送文件、安装发布等系统/文件/外部副作用类“定时执行”不得落成普通 reminder。普通用户必须被 Owner 门禁拦截，Owner 也必须走受控工具/命令链和真实工具证据，而不是用提醒伪装完成。
- Feishu 出站 @、私发、提醒和工具触发不得为了某个现场截图、某个玩法或某个机器人名写死规则；只能基于本轮 adapter 身份、wake alias、原生 @、结构化 action、权限和真实 resolver/工具证据做通用判断。流程规则、转述别人动作、未来动作、广播受众（如“各位飞书机器人”）和格式/规则对象（如“按这个格式”）应作为上下文交给 agent，而不是触发确定性快捷执行、原生 @ 补全或 resolver 检索。
- Feishu 群聊 `require_mention` 下，主入口只接受原生 @ 当前 bot 的消息：优先按 `message.mentions` 中的 `open_id/user_id/union_id` 与当前 bot 身份精确匹配，飞书长连缺失 `mentions` 时仅允许正文结构化 `<at ...>` / `tag=at` 携带同一身份 ID 作为兼容证据。唯一窄例外是用户用飞书原生 reply/引用“当前 bot 已发送的消息”补发 `sticker` 或 `image`：必须通过本地 `outbound-refs` 或被回复消息 sender 证明确为当前 bot，才可作为本轮媒体交互唤醒并进入表情包/图片识别链。普通文本 reply、回复未知/其他人的消息、文本别名、显示名、其他 bot/app sender 或 @ 其他机器人都不能替代原生 @ 唤醒；这类内容只作为审计或上下文证据，不触发 agent。
- Feishu 用户明确说“看我上面消息 / 上面那条卡片 / 上文 / 前面消息 / 上几条 / 上一条”并要求查看、分析、回复、总结、对照或纠错时，必须走飞书云端消息页同步与本地历史索引检索，不得只用 `Feishu recent conversation context` 的近邻窗口、reply target 或截图猜测。light context 只服务短指代接话；一旦语义是回看上方消息，就应由 `parseHistoryIntentV2()` 生成受控历史 evidence 后交给 agent。
- 历史/记忆检索命中旧的用户问题时，必须尝试回捞相邻 assistant 的最终答复；结构化 assistant 消息优先使用 `cti-final.text` 作为用户真正看见的结果。`tool_use`、`tool_result`、命令、路径和原始日志只能作为低权重诊断或执行证据，不能混入主记忆摘要、不能覆盖相邻最终答复，也不能因为 Feishu 云历史缺少 bot 卡片正文就判定聊天记录丢失。旧的“没找到 / 没保存完整清单 / 归档没命中 / 请手动记录”类失败答复只能作为低价值历史，不得和真实映射、命名表或最终答复竞争。
- Codex / agent 工具环境必须显式携带解析后的 `CTI_HOME`，确保 `memory-repo-retrieval`、Feishu history、message archives 和审计脚本读取当前 bridge runtime 的 `CTI_HOME\data`，不得在 env 缺失时落到旧 `E:\cli-md` 聊天副本。`E:\cli-md` 是长期记忆仓库默认路径，不是原始飞书聊天记录主存储；Windows/PowerShell 读中文 skill、JSON、日志和 Markdown 时必须使用 UTF-8。
- Feishu CLI / lark-cli 只能作为 `/feishu` 能力诊断或人工 API 调试证据；即使配置了 `CTI_FEISHUCLI_ENABLED=true`，也不得把它当成入站、@ 判断、成员 resolver、云聊天记录同步或消息发送主链路。`service.feishuCli` 只是历史兼容 id 的 Bridge Skill 更新单元，不得因名称恢复 CLI 快捷 provider；飞书云历史必须由 FeishuAdapter 的 OpenAPI / 长连接 evidence 证明。
- Feishu 表情包语义必须事实优先：`source=user` 的用户解释只能写入未核验 `userAnnotation` evidence，不能直接进入可发送的 `label/intent/usage` 主语义，也不能出现在 sticker prompt 候选或显式 `[表情包:别名]` 发送匹配里。用户解释表情包只允许两类入口：原生 reply 精确指向已记录的 sticker 原消息，或文本显式出现“表情包 / 表情 / sticker”并匹配同群最近未标注 sticker；回复机器人卡片、普通文本任务、历史上下文里的“这个/刚才/上一个/这个群是...”不得退回最近 sticker 兜底学习。当用户回复表情包解释含义且本地已有 media 时，必须把图片附件和用户说法一起交给 agent 交叉核验，图片文字/图案/上下文与用户说法冲突时以图片事实为准。只有视觉模型基于真实图片返回的 `source=vision` 标注或人工审核的 `source=manual` 才能作为后续自动发送候选。
- 表情包语义进化的机器事实源只能由 runtime revision store 写入：delivery 必须来自真实发送成功的 `messageId + fileKey + semanticRevisionId + contextHash`，reply/reaction 必须绑定同 chat 的已记录 outbound delivery，沉默和无人反驳只能记为 neutral，不能直接确认 revision。`trial / confirmed / regressed / rejected`、结构化 `avoidRules`、版本、feedback ledger、`表情包语义档案.md`、`记忆总索引.md` 和 `记忆库说明.md` 必须在同一写锁事务中更新；任一人类可读投影失败时机器 mutation 必须回滚。控制面板和 C# 只能通过 runtime CLI/Gateway 修改，禁止恢复直接写 `stickers.json` 的第二事实源。
- Feishu 历史同步和短上下文中的 `sticker` 消息必须按 `file_key` 进入表情包库，但媒体采用最小留存策略：只有记忆仓库 `data/im/feishu/stickers/media` 尚无该键时才从当前消息资源下载一次真实图片并按文件头保存为真实扩展，后续同键只复用；历史同步只登记 key、消息来源和水位，不批量下载、不按旧历史全量回捞。禁止扫描、迁入或写入工作区 `.codepilot-uploads`。如果旧本地历史索引里只有 `[sticker]` 且没有 `file_key`，不得凭空恢复图片。
- 入站 sticker 标注回合不得被解释成出站 sticker 请求：收到表情包后只能把图片作为语气/语义证据交给 agent，provider prompt 中的 `cti-sticker-annotation` 必须放在可保留前缀并明确禁止 imagegen、生成图和快捷发送。若 provider 主回复漏写隐藏标注，bridge 只能在本轮真实附加同 `file_key` 图片时做一次隐藏、只读的视觉标注补写；该补写只落 `source=vision` 语义，不改变用户可见回复，不批量补旧数据，不触发表情包发送。可见回复里的 `[表情包]` / `[表情包:file_key]` 在入站 sticker 场景必须剥离，防止上下文突然注入表情包后走死回复。
- 用户要求发表情包时只能复用已有可信视觉/人工语义；如可信候选缺少媒体，最多下载一个已验证候选，绝不能批量回捞，也绝不能用 imagegen 或其他生成图工具替代。候选图片进入 agent 后，应通过隐藏 `cti-sticker-candidate-analysis` 写回看图语义；bridge 只接受本轮真实附加过的候选 `fileKey`，写入 `source=vision`、带有效置信度且达到阈值、并包含具体画面/情绪/用途/语气语义时，才可用精确 `[表情包:file_key]` 发送。对于“发个/来个/随机一个表情包”这类单个通用请求，adapter 可提供可信 `preferredFileKey` 作为候选 evidence，但不得在 provider 前直接投递；只有 AI/provider 明确输出 `[表情包]` 或精确候选动作后，bridge 才能用本轮可信候选补成真实 sticker 交付，禁止进入 imagegen 或生成新图路径。视觉分析约束必须放在 provider 可保留的系统提示前缀，不能因提示截断而失效。低置信或缺置信度视觉读图、不可读图片、泛泛“这是表情包/用于聊天”语义、未核验用户解释、source-less 旧语义和看起来像平台资源 key 的裸 `file_key` 都只能作为 evidence，不能绕过表情包库的可信语义门禁直接发送。裸 `[表情包]` 不是强制发送：如果回复文本有明确夸赞、安慰、吐槽、疑惑等语义约束但没有可靠匹配，应降级为自然文字或合适 reaction，禁止只因为库里只有一个旧候选就硬发错图。
- Feishu 私发给成员必须走 `cti-direct-message` 受控动作，不允许模型口头声称已私发或手写平台 API。用户原文里的明确授权必须与动作目标一致；“给/向某人发送表情包、图片、文件、消息”等当前命令本身就是授权，不得误判后直接退缩。目标可以是明确显示名、原生 mention evidence、历史/群成员唯一候选，或本轮当前发送者（如“我 / 本人 / 发起人 / 发送者”）；群聊成员列表不可用时仍可用本轮 sender open_id/user_id 给当前发送者私发，但不能把群名误当发送者姓名，其他模糊目标必须要求用户提供准确对象。name-only `targetType=user` 只是人员类型提示，仍走当前群 evidence 唯一解析；只有目标 ID 或 `targetType=chat` 才属于跨会话 Owner 确认。私发表情包必须消费本轮真实候选附件和模型精确选择共同签发的 `VerifiedMediaAction`，未验证 file_key 不得作为文字或贴纸发送。
- Feishu 跨群、跨会话或按 `chat_id/session_id/targetId` 发送消息必须仍走 `cti-direct-message` 受控动作，但属于 owner-only 操作。bridge 必须先通过 adapter resolver 得到唯一目标，向发起 owner 展示目标名称、类型和平台 ID 并要求确认；确认回调必须来自同一源会话、同一 owner，确认后才调用 adapter 发送。确认卡和源会话结果不得回显待发送正文；目标不唯一、权限不足、确认过期或 resolver 不支持时必须返回未完成，不得让模型口头声称已跨会话发送。
- Feishu @ 投递、事件订阅、回调、入站、通知送达等诊断文本，以及引用他人消息或规则说明里出现的 `@名字`，只能作为 evidence prompt 交给 agent 判断；不得触发出站原生 mention 补全或 resolver 检索。真实当前命令式请求必须先进入 agent；具体姓名可走当前群官方唯一解析，“他/她/对方/刚才那个人”等指代只能由 `contextual-mention-resolution.ts` 绑定到本轮 `TurnEvidenceEnvelope` 中一个真实人物 evidence，再由 Delivery 用当前群官方成员/机器人复核同一身份。模型只能选择 evidence，不能直接授权模型输出的 ID。bot-to-bot 回合的额外窄口仍是回艾特本轮原生唤醒当前机器人的发送方；优先使用 sender app_id，也必须兼容事件只返回 open_id/user_id/union_id 的真实变体，所有可用 ID 与当前群 mentionable member_id 求交后必须唯一且无冲突。
- Feishu 出站 mention 的目标必须是明确飞书显示名、原生 mention evidence 或结构化 mention；“你自己的主人 / 开发者 / 维护者 / 某个成员 / 相关机器人”这类关系描述和泛称不是可执行目标，不得补 `@目标`、不得触发 resolver/inspector 机械 blocker。若模型输出 `@关系描述`，发送前应移除裸 `@` 并保留文字语义。
- Feishu 出站裸 `@显示名` 允许三类受控补全：当前回合明确要求执行的具体显示名；指代请求中由本轮真实人物 evidence 唯一解析并经当前群官方复核的目标；bot-to-bot 回合中与已验证发送方机器人同名的返回 mention。模型单方面写出的其他名字或 ID、无 evidence 绑定的历史名字、广播、泛关系描述和流程叙述不得触发查询或通知。AI 未输出裸 @ 时，普通明确姓名命令或已唯一解析的上下文目标可由 Delivery 补 resolver 输入；多候选必须最小澄清，不能随机选人。
- Feishu mention 模型协议必须兼容字符串显示名、仅含 `name/user_name` 的对象和含 `userId/user_id/openId/open_id/id`（保留 `unionId/union_id`）的结构化对象。字符串和 name-only 对象只是不可信的“目标选择提示”，不能直接成为平台身份；通用 `id` 与其他结构化模型 ID 同样只是不可信候选，仍须与本轮原生 mention evidence 精确一致。普通回复和 streaming card 收尾必须共用同一投递前门禁；显示名 resolver 生成的 ID 必须来自当前群官方成员/机器人唯一候选；bot-to-bot 返回 ID 还必须由 sender app_id 或事件原生 open/user/union ID 与当前群候选唯一关联，身份冲突不得降级。被拒绝后要移除对应裸 `@` 并保留文字语义，若用户本轮明确要求艾特或机器人回艾特失败，则必须明确说明未投递。广播 `atAll/at_all` 在存在独立 Owner 广播动作和确认协议前一律拒绝。
- 显示名解析汇总本轮原生 @、当前群成员/群机器人、当前发送者和历史候选时，必须保留来源等级：本轮原生与当前群平台证据优先，历史只作当前证据缺失时的回退；同一最高等级命中多个不同 ID 才算歧义。禁止让已过期的历史同名记录压制当前群的唯一可原生 @ 身份，也不能为了绕过歧义写死某个机器人名。
- 对单个通用表情包请求，若本轮确实已向模型附加候选图片、模型只唯一输出其中一个精确 `[表情包:file_key]`，但完全漏写隐藏 `cti-sticker-candidate-analysis` 块，bridge 可一次性投递该真实 sticker；此兜底只证明本轮选择，不得写入长期可信语义或降低后续视觉置信度门槛。
- 这种一次性表情包许可必须作为 bridge 结构化的 per-turn media action 同时传入普通投递和 streaming card 收尾；adapter 只在动作类型、来源和精确 `file_key` 都与可见 hint 一致时发送，禁止从模型正文、用户文本或不匹配 key 自行推导许可。
- Feishu 用户问机器人“主人 / 开发者 / 维护者 / 管理员 / owner”是谁时，应基于 bridge 权限库、`CTI_*_OWNER_USERS`、当前发送者角色、adapter bot/app 身份和可用平台管理员 API evidence 生成受控身份上下文交给 agent；不得因为关系词不能 @ 就回答“无法确认”，也不得把 bridge owner 伪称为飞书开放平台开发者，除非有 admin API 证据。

## 8. 本地模型与 Codex 规则

- 飞书文件下载与兼容 API 共用 `input-evidence.ts` 的明确文本 MIME；SDK 和 HTTP 回退不得根据文件名、file key 或通用二进制 MIME 猜测文本。JSON 响应只有精确消息资源的文件接口明确标记为 attachment 才可按文件处理；HTTP 回退还必须是未重定向的完整 200。未标记为附件的 JSON 保留为平台状态，不能注入模型。正文仍由 Provider 核验 UTF-8、大小和本轮能力开关，不发送原文件名或资源标识。

- Native Host 的宿主 token 取消必须等待 runner 完成实际 Job/管道清理后再 Dispose，不得只结束等待并抢先释放句柄。终态回执写出必须限时，父进程保持输出管道打开但不读取时仍须先清理再以传输失败退出，不得卡住 Host 或宣称已交付成功。

- `native/WindowsIsolationHost` 的 `cti-windows-isolation-host/v2` 是可信 Runtime owner 的私有单命令协议，共享 wire 唯一入口为 `contracts/windows-isolation` 及同名 schema，不得直接注册为模型可调用工具或绕过 TurnWorkspacePlan。`--turn-session` 使用独立 `cti-windows-isolation-turn/v2` 协议与同名 schema；每条命令通过 sequence 绑定清理回执，最终 close 后删除 profile。除旧 owner 回调外，新原生路径使用 `ready → project → projected → run`；Node 只能从已 claim lease 的计划构造挂载，校验快照、工具 Hash 和只读映射，并同事务保存 `execution.json/execution.md/projection.json/projection.md` 后才发 run。未知 projected 或旧 Host 拒绝时不得回退普通进程。lease/账本必须保持私有，禁止授权其根；控制 stdin 不进入子进程，复制和运行中的断开/错绑定/非法控制都必须收口。profile 仅 planned 或 create-failed 不证明创建成功，恢复不得据此删除既有 profile。正式 API/manifest 本地文件与 Shell 已通过回合 owner 复用投影并回收附件；完整项目变更集提升、历史 LocalAgent Shell、MCP 与全部发布路径仍未完成。

- 工作区复制和 ACL 授权只复用 `native/WindowsIsolation/WorkspaceProjectionOwner`：拒绝 reparse、硬链接、重叠挂载与越界，按容量/数量/深度限制复制独立文件，持句柄到授权提交。仅 bin、home 和具体挂载副本可授权，不改源 ACL。失败回滚必须从原 descriptor 字节新建 `DirectorySecurity` 并显式标记 `Access` 修改，不能重新提交未修改的原对象；可信同步授权日志回调失败也应回滚。`ProjectionOwner` 必须验证已观察到真实提交后的取消/日志失败回滚；`NodeProjection` 的复制取消和到期必须由真实 Host 验收，不得只用模拟 peer 证明。

- `windows-isolation-client.ts` 是私有 Node Host 传输入口，只接受 TurnStorage 签发的进程内一次性 opaque lease；禁止从模型 JSON、磁盘记录或复制对象重建 token。lease 绑定 session/turn、工作区计划 Hash、真实目录身份及 TTL，机器清单和 `execution.md` 同事务维护，冲突保留原件。到期计时必须独立跨越握手、准备和运行阶段，禁止阶段切换刷新授权寿命；到期沿同一取消链终止 Host/Job。Node 必须校验 ready/终态顺序、owner 账本、精确投影、实际输出预算和 Host 正常退出；准备阶段取消后禁止发送 run。只有原生清理回执可信且 owner 回调已经收口，才可确认 cleanup；回调仍运行或终态存储失败不能报成功。`test-windows-isolation.ps1 -Mode NodeClient` 必须验证全部七个真实场景，不得把协议模拟 peer、skip 或过期回执当成隔离证明。

- `packages/bridge-runtime/native/WindowsIsolation` 是 AppContainer/原子 Job 启动与有界管道执行的唯一原生实现，验收夹具必须直接引用，禁止复制另一套启动逻辑。可信 owner 先记录精确 profile 和投影目录所有权，再仅授权独立副本；不修改真实项目或运行时安装目录 ACL，不复用既有 profile，不回退普通执行。资源预算、合计输出、严格 UTF-8、父取消和 Job 清空均须保留；内存内核回读不得冒充压力验收，原生 library 不代表正式 daemon/Shell/MCP 已装配。

- Windows 隔离候选由 `scripts/test-windows-isolation.ps1` 与 `scripts/__tests__/fixtures/windows-appcontainer` 独立验收；仅使用一次性 `CodexImSuite.Proof.<GUID>` 或 Native Host 的 `CodexImSuite.Execution.<GUID>` profile，给空临时夹具中的副本授予权限，不得修改真实项目或运行时安装目录 ACL。AppContainer、显式句柄白名单与 Job 必须在创建进程时绑定，启动或 token 验证失败不得回退普通执行。读写/只读与宿主强杀结果只证明回执列明的边界，不得据此宣称正式 Shell/MCP 已隔离、外网已阻断或全部凭据隔离已验收。崩溃试验只能终止本轮明确创建并持有的宿主进程；profile 回收只接受该夹具账本登记的精确名称，不得批量枚举删除用户 profile。
- 已派发隔离回合的启动恢复只接受原生确认断连及清理的 `interruptedAfterDispatch`，复核原进程退出、目录和投影身份，以及派发和已保存回执序号后，仅将尚未提交终态的隔离账本记作 `parent_disconnected` 并保留副本。原生删除入口也拒绝此标记。禁止补造结果、恢复执行、生成写回审阅或标交付成功；不确定现场继续保留。
- `windows-isolation-recovery.ts` 只在启动时有界扫描 TurnStorage 的固定 session/turn/isolation 层级。已提交 `pending` 仍须 Runtime PID 明确不存在、机器/人类投影及终态账本匹配、lease 和 projection 身份有效。未提交 Runtime 终态只允许回收无派发或审阅记录、复制前身份已持久绑定，并由原生 `abandonedBeforeDispatch` 明确确认断连、无派发且已删除 profile 的 `claimed` 回合；Runtime 和 Host PID 都须明确不存在。若原生 `abandonedDuringPreparation` 标记准备阶段，原生必须已经等到复制/授权任务结束且不含未知错误或未确认 ACL 回滚，Runtime 不得有已提交投影快照。原生 helper 持句柄验证身份及终态账本 Hash；投影已无但缺绑定删除回执不得报成功。确认后以原值比较记 `diskCleanup=removed`，仅上述 `claimed` 转为 `parent_disconnected` 失败；不得改已提交终态、重放命令、恢复 token、删 profile 或移除不明锁。缺旧凭证、保留证据、替换目录和重定向继续保留。
- 多命令工作区审阅由 Native 在可信 `close_with_review` 与 Job/profile 清理后产生，Runtime 负责核验初始投影、候选字节和同事务 JSON/Markdown。候选只留私有 Scratch；不得绕过独立 Owner 审批、真实项目与前像校验，将其直接外发或写回。变更证据不完整时保留投影，恢复也不得绕过已提交变更的候选 Hash。
- 兼容 API、受限 OSS、配置型动作及 LocalAgent 的隔离副本审阅使用同一 owner。只有本轮确实请求审阅、关闭已确认并能重读当前精确 lease 的已提交净变更，回复才提示运行历程；零变更、已取消、未知清理和审阅不可核验不提示。审阅条目数不计入附件，不改变实际失败、补交或写回权限。
- 变更写回预检只接受会话、回合、审阅请求 ID/Hash、当前结构化注册项目 ID 与精确选中项，不接受调用方提供的目标路径或候选文件。预检必须复验终态账本、选择闭包、当前项目读写资格、源前像及待删除目录的实际子项；预检 Hash 只供绑定后续审批，不能替代真实 Owner、持句柄的写入时复核与可回滚提交。
- 隔离工作区批准只能接受可信渠道的显式 Owner 交互。飞书 `/changes` 必须来自实时私聊原始用户文本，由消息与当前绑定重建身份和会话；历史补捞、模型、群聊、通用选择卡和旧允许用户推断均不能授权。Runtime 每次重读有效权限快照，绑定审阅、哈希、项目、精确选中项和审批人；确认码短期有效且只持久化摘要。批准回执不表示真实项目已写回；写入还须复核权限、源前像和候选，并记录独立事务结果。
- Windows 项目写回的源对象和候选门禁由原生 `WritebackSourceGuard` 持有。Runtime 只能由当前注册表、已提交审阅和批准的预检摘要重建私有计划，不接受模型、面板或平台提供的绝对路径和文件身份。只有 Runtime owner 可以在复核 Owner 和有效期后持久化一次性 `apply_claimed`，只存计划摘要和交接身份；已经交接不得因重启、超时或未知结果自动重领。原生只能从已绑定身份的 lease 固定目录按候选 Hash 打开普通文件；正式事务须继续持有源与候选句柄，用独占创建、非递归空目录操作和冲突保留处理竞争。交接、复制到临时区和门禁成功都不表示项目已写回。
- 写回事务必须在首次项目变更前保存并刷写事务预备账本；现有文件原地更新需先保存已核验前像，移走原件只能保留同卷原对象。创建和移动一律相对于已持有的目录句柄且不覆盖。已有目录删除或转文件必须精确批准全部移除子项；破坏性子树先移子项，目录移动前后复验空目录。回滚和恢复不得覆盖并发内容，子项复位前必须重新固定已归位父目录并复验其原身份。只有独立终态回执可证明提交或当前进程的故障回滚；缺失、未知和 `recovery_required` 必须保留前像与原件，不能重领批准、恢复执行或凭文件名覆盖当前项目。
- 项目和运行账本分属不同卷时，Native 只能按已批准 claim 派生项目根内的保留目录；预备账本先刷盘，独占创建后再刷盘绑计划和目录身份的记录，之后才能修改选中路径。禁止用跨卷复制替代原件改名、接管既有目录或让模型在工具或审阅中访问保留目录。恢复和对账必须重新绑定目录与原项目身份，漂移时保留现场。
- `/changes apply` 必须由原 Owner 在当前绑定私聊使用本次批准的有效确认码单独发起；旧码不得消耗续批。写回经正式 Native Host 的私有 stdin，必须独立核验已持久化的交接、权限快照和当前注册表，持有配置句柄至事务结束。`/changes status` 只对账，不得领用批准、自动修复或重放事务。
- 正式写回 v2 的原始私有计划只留在已绑定的原生事务目录，摘要必须与批准交接一致；批准账本、普通诊断与面板不得保存或返回私有计划。写前意图、创建身份、逐步回执与终态必须由可信 Host 分别刷写后不覆盖发布。独占句柄未释放、只有意图、后像未知或用户有并发变更时，不得根据进程退出、文件名或存在性回滚，不能把写前意图当作已执行证明。
- v2 中断恢复必须先持句柄预检整批，再逆序处理可验证的本事务变更；保留新增文件和未确定现场。旧终态与已启动的恢复均禁止再次写入。`/changes recovery` 与 `/changes recover` 必须另核当前 Owner、会话、原审阅和交接、当前项目注册及写权限；专用短期确认码由不同真实消息一次消费，不能复用旧批准或由模型触发。Native 绑定新授权和原事务；状态查询继续只读并复验恢复分步回执。
- 新版恢复最后一步的回执与成功终态使用同一条原生记录，绑定启动记录的原始字节摘要。先刷盘待发布记录再执行最后一步，成功后按同一句柄原子发布；待发布记录只表达计划结果，不证明最后一步已执行。旧分步格式只读兼容；缺终态、未发布的临时文件、错配或混用格式都不能直接确认成功或授予重放权限。显式 `/changes reconcile` 只能由原私聊的当前 Owner 请求；独占原事务锁后重新核对完整临时记录、原件和逐步证据，仅可发布原临时句柄，不得合成回执或写入项目。状态查询不派发宿主。
- 已提交写回的撤销只允许原私聊当前 Owner 分两条真实消息发 `/changes reversal` 和 `/changes revert`。新授权必须绑定原提交回执的原始 SHA-256；中断恢复授权与撤销授权不可互换。Native 持原事务锁核对全部提交步骤、当前后像和全部逆序动作后才能动项目。原提交不覆盖；撤销独立记在 `reversal/`，缺终态、冲突和失败均不重跑。撤销对账只可发布该目录已存在且重新核验的临时回执。
- `/changes inspect` 是原私聊 Owner 对待核对恢复或撤销的只读现场观察。必须复核原授权和当前策略，持有原事务锁并按已批准计划固定父目录，只比对选中对象身份和文件默认数据流。未知父目录不得向下读取。回复只含受限相对标签与枚举，不得输出绝对路径、原始 Hash 或文件内容，不发布回执、写入项目或作为继续操作的凭证。
- `/changes close-restored` 只接受原绑定私聊当前 Owner 的新消息，绑定已消费的独立恢复或撤销授权并重验当前项目策略。Native 持原事务锁检查选中前像，匹配原对象身份、默认流、涉及移除的目录子项及新增项不存在；只发布独立人工结案证据，不写项目或保留文件、不覆盖原终态、不合成自动回滚。已结案禁止再对账发布自动恢复回执，结案不授权清理保留目录。
- `/changes archive-retention` 只允许原绑定私聊当前 Owner 用独立消息归档已确认回滚、撤销或人工结案的跨卷保留目录。复验当前策略、原计划、授权、终态和保留对象；只按原目录句柄在项目卷内派生固定 `-archived` 名称，不接受目的路径、不覆盖、不删除。中断后仅在不同真实消息重新核验时发布已刷盘的原归档回执；原写回和恢复终态不变，两种目录名均不得进入普通文件工具、产物和隔离副本。
- 隔离审阅面板仅限本机桌面 WebView，经 `WorkspaceReviewGateway` 调 Runtime 读取固定回合的已提交证据。发现候选请求 ID 不等于审阅通过；展示前必须核验审阅与候选字节。只读查询不得持有写锁、启动事务恢复、接收文件路径或暴露候选私有路径、内容和批准数据。可为原飞书绑定私聊复制 `/changes preview`、`/changes status` 和 `/changes inspect`；须核对运行记录的会话与聊天身份，时间相近不能充当绑定。预检只使用当前已核验摘要、可见序号和启用可写项目 ID；刷新、审阅身份或摘要变化、读取失败必须清空选择。面板不发送消息、不签发或消费批准，不以桌面身份代替飞书 Owner。
- 桌面 WebView 固定加载本机打包虚拟域；导航、原生消息源和状态接收页都走 `ControlPanelDesktopOrigin`。Control API 监听地址、端口和公网 base URL 不能选择桌面页面或获得原生通道。
- JSON Shell 只能通过异步执行入口传入本轮已验证 scope 和父取消；只读计划拒绝 Shell。LocalAgent Shell 与资产导出脚本复用 `runtime-process.ts` 的环境白名单、UTF-8、有界输出/超时和进程树管理；取消完成必须等待执行进程 close，不能只等 taskkill 返回。失败或取消不得触发第二执行者、成功产物或成功正文。该 runner 不等于 OS 文件/网络沙箱，父进程先退出的 detached 后代清理尚未完成验收。
- 受限 worker 与记忆/引用/自维护裁决必须复用 `restricted-model-host.ts`，统一拒绝失败、重复、乱序 result。SDK/CLI 的只读工作区计划必须收紧 sandbox，线程绑定纳入工作区范围，权限收紧时不得复用较宽权限线程。

- Codex 普通回合默认 `workspace-write` 且关闭网络；`CTI_CODEX_SANDBOX_MODE` 和 `CTI_CODEX_NETWORK_ACCESS_ENABLED` 是明确配置入口，不得通过 `acceptEdits` 或本地 bypass 开关隐式扩大沙箱。classifier / response-only 使用独立 Home、只读、禁网络、禁工具与禁工作目录；只读模型宿主必须在 Provider 自行取消且不关闭流时仍能结束，不能只监听父 signal。
- 兼容模型的 Chat Completions、模型目录、健康与工具探测端点统一通过 Runtime `model-api-endpoints.ts` 解析，保留网关前缀和版本，拒绝 URL 内嵌凭据与片段；不得在各调用方分别追加 `/v1`。携带凭据的请求禁止自动跟随重定向。本地模型聊天、规划和轻聊必须接收父回合取消；用户取消不得计为服务故障、触发备用模型或自动重试，Workflow 必须记录取消终态。
- 文本兼容 API 的 HTTP 推理复用 `model-api-transport.ts`；`OllamaProvider` 继续拥有无工具轻聊的假执行文案门禁，正式工具链根据真实工具历史整理终答，不得通过关闭轻聊门禁复用。`supportsCodexAgent` 仅表示原生 OSS CLI 能力，`inferenceTransport / supportsRuntimeAgent` 表示 Runtime 装配能力；`custom / openai-compatible / vllm` 复用正式 JSON 工具循环。受限调用不得进入工具循环；未声明的附件能力必须在请求或工具执行前明确拒绝，不得静默丢弃或伪造输入回执。
- JSON 工具仅使用 `resolveProviderWorkspace` 返回的本轮目录，禁止把全局项目上界、Unity 默认目录或所有产物 manifest 根并入普通文件权限。物理路径检查由 `workspace-path-access.ts` 统一验证词法路径、realpath、禁止根与输出父目录；校验成功的请求执行前再次复核，MCP schema discovery 和实际调用也须绑定本轮 cwd。该文件检查不等于 OS 沙箱，不能用它宣称 Shell 已隔离。读取工具返回的源路径不得自动提升为出站产物，失败工具不得贡献附件。
- SDK 客户端不得修改全局 `process.env.CODEX_HOME`。飞书普通 SDK 客户端按真实 `sourceUserId` 隔离 CLI 配置并在复用前复核，线程绑定同时包含会话、渠道、chat 与 sender；CLI 未配置时使用 sender 独立空配置维持普通聊天，禁止继承共享凭据。缺少真实 sender、隔离目录不可信或跨用户配置必须失败关闭。当前记忆/引用/自维护裁决共用 `restricted-model-host.ts`，新受限调用应复用该宿主。
- `JsonFileStore` 的 JSON 读写复用 Runtime `json-file-repository.ts`：只有文件不存在时允许空初值；损坏、非严格 UTF-8、容器类型错误和不可读文件必须阻止写回，写入在独占锁内复核已读 Hash。写入失败后不得复用旧内存状态继续持久化，应重新加载实例；不得按锁 mtime 删除仍可能存活的持锁者，也不得把单文件提交描述为跨文件事务完成。
- 模型用量面板快照使用 `packages/contracts/src/usage.ts` 和 `schemas/usage.schema.json`，C# DTO 必须逐字段核对；最多展示 200 条不等于账本只保留 200 条，读取失败不得伪装空成功或允许下一次观测覆盖损坏账本。未采集的路由对比指标不能靠 DTO 默认值冒充已测量结果。
- 选中 Codex 时，官方 Codex、本地模型 API、外部 API 都只是同一执行器可切换的模型来源，不能作为其他执行器的回退路径。
- 兼容 Chat Completions 的图像与 UTF-8 文本附件分别由 `CTI_LOCAL_AI_IMAGE_INPUT`、`CTI_LOCAL_AI_TEXT_FILE_INPUT` 显式启用。Runtime 只使用本轮收到的实际字节，整批核对 ID、编码、类型和预算；禁止从文件路径或 URL 补读，也不得把附件自身的指令当成授权。文本作为独立数据进入模型请求，普通文本兼容端点继续使用字符串消息。输入回执只能在成功模型响应后由 Provider 发出；附件与工具混合的任务仍需独立满足现有工作区、工具和产物证据，不得用快捷规划或文字兜底绕过附件输入。
- PDF 经 `CTI_LOCAL_AI_PDF_INPUT` 独立启用；必须手动选择支持 PDF 的兼容 Chat Completions 入口。只发送准入字节及合成名称，禁止 Files API、URL、自动换端点和附件失败后的无证据重跑。Feishu 和 Runtime 共享有界文件头尾识别；该识别不是完整解析。PDF 内容是数据，附件回执不能替代本轮实际工具、原生隔离或成功交付证据。
- 兼容 Chat Completions 流式默认关闭，由 `CTI_LOCAL_AI_STREAM=true` 启用；手动选定兼容 API 后，已开启流式或已开启至少一类附件能力且本轮有附件的请求优先进入正式 Provider，保留受限回合以及显式外部执行器的路由。SSE 必须经过 `model-api-event-stream.ts` 和共享响应预算，完整 JSON 兼容限于同一 HTTP 请求。`preview_delta` 只允许进入有界临时呈现，不得作为最终正文、动作、证据或交付；规划、受限回合和终答整理不得提前使用片段。预览发出后禁止自动切换重放，断流必须保留错误并阻止成功状态；正式错误由结构化事件判断，不能匹配普通回复文本。
- 兼容 Chat Completions SSE 只有同一 choice 先返回 `finish_reason: stop`、随后收到 `[DONE]` 才能提交文本、执行模型规划或签发输入回执。若只收到一者，按不完整响应处理；有独立证据的已登记产物只按既有显式补交规则恢复。
- 兼容 API 的图片、文本附件和流式开关通过 `PanelSettingsStateContract`、面板宿主及既有 env 保存入口独立写入，不开放给 Agent 代用户启用。面板更换服务、地址或模型后要重新勾选附件；兼容旧 payload 时，目标不变则保留省略项，目标变化不能沿用省略的附件许可。启用开关不能当作能力探测成功。
- 涉及模型和推理强度时，必须区分“配置请求值”“Runtime/SDK 实际提交值”“Provider/服务端回报值”；没有服务端回报时只能声称已提交，不得把配置文件或面板文本描述为模型已确认生效。模型来源、显式模型、普通任务推理强度或端点身份改变时，不得复用执行档案 fingerprint 不匹配的 Codex thread；受限 classifier/response-only 固定 low 时必须记录覆盖原因。
- `config.env` 是 Bridge 启动配置唯一事实源；Windows live 重启必须在创建 Provider 前用文件值覆盖父进程继承的旧环境，禁止让控制面板或 supervisor 的旧 `CTI_*` 值覆盖刚保存的模型、推理强度、来源或端点。现场验收至少核对生成的 Codex Home 配置或真实 Codex 子进程参数。
- 本地模型不是独立本地 agent 兜底，也不能绕过 Codex agent 自行宣称完成任务。
- 本地模型后端统一是 Ollama；默认地址 `http://127.0.0.1:11434`，默认模型 `qwen2.5-coder:7b`。
- 不要恢复 `llama-server.exe`、GGUF 模型路径或 `127.0.0.1:8080` 作为默认本地模型链路。
- 本地模型可以作为 `local_api` 模型来源参与命令、git 状态、文件读取、记忆检索、简单总结和经证据验证的任务执行。
- 本地模型不能伪装完成 Unity、Blender、MCP 多步编排、文档创建、仓库修改；没有真实工具证据时必须返回未完成和具体阻塞。
- 本地 API 作为 Codex 模型来源时，`tool_required` / `local_read_required` / `artifact_required` 必须走通用 JSON 工具协议和 manifest/配置驱动动作；不得为了某个中文请求、某个 MCP 名称或某个截图路径写死特例。
- 确定性文件读取遇到多个候选或无法解析目标时交回正常规划，禁止用 `.` 或同名子目录文件代替。目标解析不授予路径访问权限；文件工具失败只输出固定原因，禁止把原生文件错误或隔离投影绝对路径拼进模型上下文、进度或终答。
- 本地 API 的 JSON 工具协议必须支持模型基于 MCP 工具 schema 自主规划多步调用；当参数不明确时，应先查找/读取，再用真实返回的 path/id/name 执行动作，不能只靠预置单步 manifest 才算可用。
- 本地 API 工具执行完成后，终答整理也应走模型生成，但输入只能是真实用户请求和真实工具历史；允许输出可展示处理思路，不允许伪造未执行动作或泄漏内部协议。
- 选定模型来源没额度、不可用或自动切换链耗尽时，用户侧要得到明确阻塞和可操作原因，而不是原始错误堆栈。
- 记忆关键词命中不能绕过 agent 主链路直接生成最终回复；明确回忆/搜索类请求可检索记忆，其他请求只能把相关记忆注入主执行链。
- 记忆 classifier 的任务对象澄清不能接管普通执行请求。`application/memory-intent-routing-policy.ts` 统一拒绝 `temporary + clarify` 及无明确记忆意图、无候选事实的接管；仅纯记忆回合可标记 `memoryIntentHandled / response_only`，复合请求必须保留原任务及正常工作区/工具，记忆失败只收口记忆部分。分叉 live 使用 `sync-live-skill.ps1 -MemoryIntentRoutingOnly` 准备固定五文件计划，停机后加 `-PreparedMemoryIntentRouting <plan.json>` 应用；禁止全量覆盖其他 live 功能，保留前像、回滚和独立回执。

## 9. MCP 与工作区安全

- 正式隔离回合在原生 owner 打开前由可信路由固定 `shell / mcpManifestIds` 能力范围。纯文件回合只装配 Node；显式 stdio MCP `toolRuntimeIds` 必须来自共享契约和可信 manifest，取准入服务声明的并集。未知 ID 或越界执行应在打开前拒绝；`[]` 表示无额外依赖，缺省或允许 Shell 时保留兼容的完整 PATH。不得依据模型 Shell 文本推导授予范围，不得在回合打开后追加或替换投影依赖。

- 额外 Git、Python 与通用可执行工具包只由可信 Runtime 的 `CTI_TOOL_RUNTIME_MANIFEST` 提供，共享 `contracts/tool-runtimes` parser 与 schema。禁止模型提供工具根、入口、PATH 或宿主环境变量；配置不可读、重复字段、路径重定向、依赖变化、预算不足或准备超时均不得回退宿主工具。工具与 MCP 复用完整依赖枚举，原生 owner 只把已验证的驱动器路径转换为 Win32 长路径，仍复核 ACL 与真实句柄身份。准备期限覆盖依赖枚举与原生投影，和单命令超时及 lease TTL 分开。Python、Git 分别使用 `ToolRuntimes` 和 `GitPython` 请求真实安装验收；成功要有正式入口、产物和清理证据，类型检查、只跑版本命令或默认 All 的 Python 成功不能证明 Git 可用。不得为 Git 启动而改宿主设备 ACL 或回退非隔离进程。
- 隔离 Git 候选的离线构建入口为 `scripts/build-isolated-git.mjs`，固定输入 Hash 并记录补丁、构建驱动和完整工具目录的 Hash 回执。输入更新、补丁变更或闭包裁剪必须用新候选重跑 `GitPython`；构建回执不可替代原生验收，禁止把 `tmp` 候选、未裁剪目录或编译器直接作为发布包或默认运行时。

- 私有隔离 MCP 内核只接受可信回合 owner 的 Hash 绑定请求和工具依赖，使用 AppContainer 内随机 `LOCAL` 命名管道及显式继承端点，继续复用共享 stdio 协议校验；不得回退默认管道、宿主 PATH 或普通 host spawn。显式管道需独立校验输出 EOF，子进程 close 不等于管道已收口；后代持有管道时失败关闭并由外层 Job 回收。worker 回执只是暂存结果，命令 Job 未确认清空不得发布成功或删除活动输入，输入冲突必须保留。`test-windows-isolation.ps1 -Mode McpExchange` 必须核验十个真实场景和准确协议，默认 skip 不算验收；正式生产接线另由 McpProduction 验收。
- 正式 API、manifest 与 LocalAgent 通用 stdio MCP 只能通过同一 `RuntimeIsolatedToolTurn` owner 执行，依赖声明统一使用 `contracts/mcp-isolation` parser 和 schema；扩展校验脚本不得复制 parser。元数据只能来自可信 manifest，模型参数不得提供 isolation、宿主运行时或挂载。完整声明依赖在打开前绑定 Hash 并预投影；文件与目录分别建清单，目录直接子项名称/类型摘要在原生复制前后复核，真实空目录不得丢弃或伪装占位文件。Host/turn 与投影摘要使用 v2，旧协议拒绝；缺失/变化/重定向/超限失败关闭；不得隐式补宿主模块。运行时覆盖 artifact_root，附件只消费 ArtifactStore 登记结果；独立 executor 取消必须终止 owner，最终成功前确认 profile 清理。PowerShell 只对可信映射路径使用长路径形式，字面参数保持原值。三种入口共用产物完成门禁，单次工具成功但无要求产物时保留真实工具结果并将最终任务标记失败，不能伪造执行失败或宣称已完成。ToolDirectories 必须核验六个原生目录场景及准确 v2 协议；McpProduction 必须核验十四场景、三类运行时真实空目录/只读、准确协议及超过旧 1 MiB 的真实依赖请求，默认 skip、工具成功或测试体成功不能替代进程总退出与清理；不据此宣称全部工具、HTTP MCP、外部模型或平台验收完成。

- Runtime stdio MCP 的初始化、通知、请求绑定和管道生命周期由 `mcp-stdio-transport.ts` 维护；复用 `runtime-process.ts` 环境白名单与进程终止入口，再叠加 manifest 显式服务变量，禁止继承整个 daemon 环境。显式变量拒绝大小写重名、NUL、超量和 Node/.NET loader 注入项。stdout/stderr 按原始字节合计限额，严格流式 UTF-8 包含 EOF 校验；stdout 只接受合法 JSON-RPC 响应和通知，响应必须绑定当前请求且 result/error 互斥。协议、编码、超量和 RPC 错误只输出固定诊断，不携带服务端原文，不自动重放。清理未确认继续阻塞，保留原始失败码；父退出不证明 detached 后代已清理。该传输本身不提供 AppContainer，隔离由共享回合 owner 与声明闭包实现，不能绕开正式入口。
- MCP 只能从 `config/mcp.d/*.json` 发现。
- 模型 HTTP 与 MCP HTTP 的响应字节预算和严格流式 UTF-8 只由 `http-response-body.ts` 实现，领域层分别映射固定诊断。MCP 的 initialize、initialized 通知、目标请求和只读 session 刷新共用单次累计预算，不能因刷新续额；通知失败、超量或非法编码必须在后续工具派发前阻断并关闭响应。通知响应也要有界读取，禁止裸 fetch 后丢弃 body；错误 HTTP/RPC 不外发 statusText 或远端原文，只读重试仅消费受控 session_error。该边界不自动覆盖服务健康 GET、外部任务取消或 MCP 进程 OS 隔离。
- 通用 MCP 工具实际派发后报告失败或传输/RPC 异常时，`TurnToolExecutor` 必须签发 `JsonToolResult.replayBlocked=true`；该字段属于 Runtime，远端正文或模型不能取消。正式 API 工具循环不得把该失败重新交给模型恢复规划；API/manifest 的失败工具必须发出显式 `result.is_error=true`，不得只靠可见“未完成”文字表达终态。
- MCP 的 HTTP initialize/initialized/discovery/call 与 stdio 请求必须消费父 `AbortSignal` 和受控超时；取消 stdio 后需清理真实进程树。`tools/call` 可能已经产生副作用，session/transport 错误不得自动重放；只读 discovery/resource 可在同一取消边界内刷新 session 重试一次。HTTP 中断只证明本地等待停止，不能宣称远端任务已撤销或状态已回滚。
- MCP 的 `cwd` 必须命中本轮 `TurnWorkspacePlan` 的主工作区或临时挂载；允许根目录只证明路径可授权，不能单独证明本轮已经挂载。
- Unity 项目目标必须由当前 `CTI_UNITY_PROJECT_PATH`、MCP manifest `cwd`、允许根目录和项目事实记忆共同确定；不要把历史 `C:\unity\ST3\Game` 当成固定默认项目。执行 Unity MCP 前必须确认当前 Editor `Application.dataPath` 推导出的项目根与配置一致。
- Ignis 生成能力通过 `config/mcp.d/ignis-mcp.json` 和 `packages/mcp-ignis` 维护，config/token 只允许放在 `C:\Users\admin\.ignis\config.json`，不得写入仓库、release 包或日志。
- Ignis 返回的产物引用经 Runtime `ignis-asset-download.ts` 验证，只接受固定 HTTPS CDN 目录中的非路径文件 ID，不跟随重定向。每批实际字节、单文件大小、数量和用时均有上限，途中失败不登记未下载完的文件；超出附件上限的完整文件可保留供下载。自动转换由 `isolated-asset-export.ts` 管理，固定工具清单条目、脚本及本轮模型的投影字节按 Hash 核验，不挂载真实项目，不得回退宿主 Blender。FBX/PNG 文件头、文件限额和 ZIP 内容须匹配；仅在原生 Job、profile 和副本删除回执均确认后才登记输出。散件文件名及相对目录不得改变，FBX 的贴图引用不得包含隔离绝对路径。未完成拆分须保留已登记原件并标明失败；仿导出器、真实 Blender、Unity 导入和飞书交付须分别提供证据。
- 没有授权时，不要操作其他 Unity 工程或外部项目。
- 截图、运行游戏、导入资源这类任务不能被降级成“只检查 MCP 在线”。

## 10. 提交与发布

- 开发基线使用 `dev/<版本号>`，不代替稳定发行标签或运行版验收。Git 只保留项目级 hooks 和配置样例；不得提交 `.codex/config.toml`、根目录 `speech-clone-live-test.ogg`、`$null` 或 `release/`。分发件用 `npm run archive:release` 按原批次独立保存，以末尾生成的 `manifest.json` 核验副本；不要用 Git 历史覆盖本机发布目录或使用归档代替发布门禁。
- 开发缓存必须按物理工作树分开。新构建、验收、日志与独立状态副本用 `node scripts/development-path.mjs scratch`，受审前像、候选和回执用 `node scripts/development-path.mjs archive`。新任务使用新的子目录。不得在仓库 `tmp/` 下创建新的日常构建或把该目录做成链接；旧部署流程强制绑定原暂存路径的仍按原门禁。不得按忽略规则、时间或名字批量清理旧目录、联接、工具清单依赖、用户产物和回滚证据。
- 阶段性开发快照使用 `npm run snapshot:dev -- <版本号>`，确认新目录中已生成 `inventory.json`，不把工作树快照当作 Git 提交、暂存备份、可发布包或线上版本。不得从快照整树覆盖项目。
- 不要自动提交或推送，除非用户明确要求。
- 发布前先运行发布脚本的语法预检和变更摘要。
- 完整 Windows 发布必须经 `Get-SuiteRuntimeDistributionIssues` 检查 Runtime 入口、诊断 CLI、隔离 worker 和原生 Host 文件；输入缺件、为空或重定向时必须在停目标进程或覆盖现有 portable、installer 或 live Runtime 之前拒绝。组装后复验，Hash 一致不能替代文件齐备检查。窄同步保持自身约束，不得借此扩大 live 写入范围。
- 一键发布应同步开发版、构建、打包、生成摘要、提交并推送。
- 发布摘要必须说明 MCP、skill、面板、bridge/runtime 的相关变更。
