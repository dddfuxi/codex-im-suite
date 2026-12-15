# codex-im-suite

## 3.7 一个面板管理多个机器人

在顶部点机器人名称，选中另一台就进入它的设置。也可以点 **机器人管理** 列表里的名字。切换不会重启服务；取消切换可保留未保存的设置。接入应用和配置 DeepSeek 凭据在当前窗口内完成。只有主机器人视图可管理全机接入和更新。

| 入口 | 用途 |
| --- | --- |
| 服务与执行器 → 服务 | 分开看 Bridge 进程、飞书连接、本次启动后的收件事件、计划控制、MCP、记忆和本机依赖。可选组件与旧版工具默认折叠。 |
| 服务与执行器 → 节点 | 查本机资源和状态，已去掉演示节点。未上报的项目不推断为正常。 |
| 服务与执行器 → 执行器 | 对照已保存的选择、执行器报告及近期任务。模型来源在设置里修改。 |
| 设置 → 行为准则 | 查看当前机器人的身份、行为和工具准则，点“外部打开”单独编辑。它们不会授予权限。MCode 0.8 轻量问答只接收当条原文。 |

展开服务详情，点 **检查并更新** 并确认后才会联网查新。会话内容直接在详情页查看。面板移除了 Git 发布页。源码用 Git 管理，已安装程序仍从 **更新中心** 升级或回退。自建客户端请使用 `codex-im-suite/control-panel-state/v2`，不再返回 `release`、`suite.gitDirty` 或 MCP 旧查看器的选中项与详情。

## 3.6.1 查看记忆文档

在本机面板打开 **行为与记忆 → 记忆文档**。点 **预览** 就能直接读中文原文；需要在默认编辑器查看时点 **外部打开**。如果预览正常而编辑器显示乱码，请用 UTF-8 重新打开，先别保存乱码。遇到文件损坏、路径异常或文件过大，面板会标出具体文件，其他正常文档仍可阅读。

- **机器人行为**：身份、规则和工具说明。它们影响回复方式，不能替代权限设置。
- **阅读入口**：《记忆总索引》按来源列出记忆数量，《记忆库说明》解释目录和生命周期。两份都不会整篇发给模型。新生成的用户印象等文档把机器状态放在正文末尾；旧文档中的 `cti-memory-state` 是程序读取的编码数据，请保留。
- **自维护记录**：展开查看最近实际维护时间和分类统计。分类失败和跳过不代表写入；没有统计时显示未知。

## 3.6 给一个机器人启用多个执行器

**执行器负责做事，模型是它使用的服务。** 例如，一个机器人可以让日常会话用 Codex，另一个会话用 DeepSeek Harness，两边同时处理任务。每条请求只交给一个执行器。官方模型、本地 API、外部 API 是模型设置，不出现在「默认执行后端」里。

1. 在对应机器人的本机面板打开 **设置 → 执行器与模型**，勾选所需的 Codex、DeepSeek Harness、MiniMax Code 或 Claude CLI，并保留一个默认执行器。默认已绑定时，先停止该机器人的 Bridge，再到主面板 **机器人管理 → 编辑** 更换默认；仍可单独增减其他执行器。
2. 点各行的 **模型设置**。Codex 可选官方、本地 API、外部 API 或自动切换；MiniMax Code 和 Claude CLI 跟随各自的客户端。配置完成后点 **保存并重启 Bridge**。勾选只表示允许使用，安装、登录和模型授权仍需就绪。
3. 在 **会话 → 会话详情 → 会话执行器** 为有本地绑定的会话选择执行器，点 **仅保存此会话**。改回「跟随机器人」即可清除单独设置。启用列表未变时，下次请求即可使用。已停用的会话绑定须重新选择，不会自动转发给其他执行器。
4. 只想临时切换一次，当前 Owner 可在飞书私聊的新消息开头写 `@dsh 解释这段代码`，也可用 `@codex`、`@minimax`、`@claude`，指令与任务之间留空格。优先级是**本轮指令 → 会话设置 → 机器人默认**。群聊和普通成员不能临时改派。到「运行历程」核对实际执行器、模型和工具结果。

**使用 DeepSeek Harness**：先安装带命令行入口的 Windows 桌面版并绑定飞书应用。在 **设置 → 执行器与模型 → DeepSeek Harness → 模型设置** 选择 Flash（默认）或 V4 Pro。首次点 **配置模型接入**，在本机窗口填写一次 [DeepSeek 模型密钥](https://platform.deepseek.com/api_keys)。同一 Windows 用户、机器人和飞书应用以后自动复用，无需再填或发给机器人。更换或清除时才需打开 **管理本机凭证**。

看到 **未加载凭证 · 待重启**，先核对面板中尚未保存的修改，再点 **保存并重启 Bridge**。只想应用已保存的配置，可在该机器人的「服务」页单独重启 Bridge。**本机凭证可读取** 只说明本机解密和格式检查通过，云端调用以实际任务为准。飞书显示已连接也不等于已收到群消息。

套件调用桌面版自带的无窗口命令行，独立使用该机器人的模型授权，不借用桌面登录、历史或工具。模型会收到本轮问题和所需上下文，按官方服务用量计费。项目操作由套件按本轮权限执行；暂不接收输入附件。「仅本地」模式、缺少安装或无法核验授权时会说明原因，不会自动改用其他执行器。

**从 3.5 升级**：未改动启用列表的旧配置沿用原路由。原来直接调用 DeepSeek API 的机器人可继续使用原配置；若要改用 Harness，先停止 Bridge，在主面板编辑并切换到受支持的执行器，再按上面的步骤单独授权。旧密钥、会话历史和原有绑定文件保留，不把旧密钥或旧的执行器偏好自动转入新配置。

### 在一台电脑上使用多个飞书机器人

本机中控打开 **机器人管理 → 添加机器人**，填写名称，选择默认执行器。原来的 Bridge 显示为「主机器人」，无需迁移。最多管理 16 个，含主机器人。

1. 在新机器人旁点 **配置接入**。在当前面板填写该飞书自建应用的 **App ID** 和 **App Secret**，点 **自动识别**。核对飞书应用所有者的姓名和 Open ID，确认是要授予最高管理权限的人，再点 **确认并保存**。查询本身不会授予权限。每个机器人使用不同的应用，绑定后不能改绑；同一应用已保存的密钥可留空保留。不要把密钥发到聊天中。
2. 在飞书开放平台启用机器人、所需权限和长连接，配置消息事件及卡片回调并发布。选择 MiniMax Code 时，面板会查找 [官方 MCode CLI](https://github.com/MiniMax-AI/minimax-code/blob/main/README_ZH.md) 0.8.x 的 `mcode.cmd`，也可手动选择官方包的 `cli.js` 或兼容的 Mavis。仅安装桌面应用或 mcode-tools 不能代替命令行入口。可以先保存飞书接入，稍后本人安装、登录再补选。
3. 点 **机器人名称 → 服务与执行器 → 服务**，启动 Bridge 后查看飞书连接。配置保存、进程运行和飞书连接是三件事。切换机器人后可管理各自的权限、项目、会话和计划；关掉窗口不等于停止服务。新机器人只登记一个新建的空白可写工作区，不自动接入主机器人的项目。

**识别不到或显示的不是你？** 飞书应用所有者不一定是当前登录人。提示缺权限时请核对[获取应用信息](https://open.feishu.cn/document/server-docs/application-v6/application/get)的「管理应用自身资源」权限；也可以点 **手动指定 → 如何获取？**，在[飞书 API 调试台](https://open.feishu.cn/document/faq/trouble-shooting/how-to-obtain-openid)选中本应用，复制本人的 Open ID。同一个人在不同应用里的 ID 不同。已有管理员请在该机器人的「权限」页管理。

运行中可以改名。MCode CLI 0.8.x 使用轻量模式处理纯文字问答，不开放工具。旧版 Mavis 用于 Owner 在单个可写工作区的开发任务。多个机器人可以使用同一种执行器；第三方客户端自身的登录账号可能共用。

套件更新或回退前，先停止其他机器人并关闭中控面板。若已启用新执行器，回退前请先选用目标版本支持的默认执行器，并核对旧版的路由与权限；旧版不识别多选列表及新的会话偏好。

## 3.2 飞书本人中控

在中控「权限」查看已授权用户，或在飞书 Owner 私聊发「成员角色」。优先显示手填姓名，否则从本机已有飞书历史按本人 ID 补名；重名用短编号区分。缺少可靠记录或姓名有冲突时保留编号。面板可按姓名或完整 ID 搜索，点击短编号可查看、复制原 ID。

用已登记的 Owner 账号私聊机器人，发 **/panel** 或 **打开中控**。选择项目后会先显示影响范围；点确认才修改，五分钟内有效。使用最新一张卡，点取消或发 /stop 可撤销待确认操作。不要在聊天里发密钥。

| 想做什么 | 入口 | 生效范围 |
| --- | --- | --- |
| 看会话、切回、新建 | **会话列表** 或 **/sessions**，新建发 **/new** | 仅当前本人私聊的 Bridge 会话。列表和切换按钮显示主题，同名时看项目、时间和短编号。新建沿用项目和模式，旧消息保留。 |
| 换模型或推理强度 | **/models** → 切换当前私聊模型 / 私聊推理强度 | 手动 SDK 来源下仅当前会话，下次调用使用新线程，重启后恢复默认。全局默认、来源和强度另行确认，重启生效。 |
| 管理工具 | **/skills**、**/mcp**、**/plugins**，如 /skills search unity | 选择具体条目启用或禁用 Bridge 加载；个人全局配置与原始包保留。目录有记录不代表已安装、已加载或握手成功。 |
| 调整回复、限时、工具步数、路由或记忆整理 | **/settings** | 保存全局设置后，在「管理与服务」确认重启 Bridge。 |
| 暂停、恢复、立即运行、取消和看记录 | **/panel tasks** | 沿用计划原目标，可能发到群；运行受理、执行结果和投递分别显示。 |
| 调整成员与群限制 | **/panel admin** → 成员角色 / 群权限 | 已有非 Owner 成员可在查看者与操作员间调整；群和个人限制叠加。解除限制不会授予原角色没有的能力。 |

会话主题取自本地保留的第一条适合展示的本人提问，旧会话也适用，不调用模型。比如按钮会显示“切换到 1 · 如何创建文本文件”。没有合适内容时显示“暂无主题”，可按时间辨认；项目未登记的旧会话只能查看列表，不能切入。

自动切换模型来源前，在 **/settings → 路由** 先保存已配置来源的顺序，再单独确认开启。确认时请核对哪些服务可能收到私聊与群聊的任务内容。记忆整理和判断的来源偏好仅表示已保存，不代表已经调用服务。

切换工作区仍发 **切换工作区**。凭据、服务地址、项目目录和访问边界、Owner 归属、版本更新及需要安装或强停的服务在电脑中控操作；不需要手改配置文件。

## 3.1 飞书私聊开发

1. 本人用 Owner 账号私聊发送 **切换工作区**，选择可用的读写项目。切换会新建会话，旧会话保留。发送 **/access**，或直接问“项目能不能改读写权限”“为啥还是只读呢”。机器人直接核对当前项目和会话，不调用模型、不改变权限。若当前是问答或计划模式，发送 **/mode code** 后再核对。
2. 看到“开发模式 · 已登记读写”就可以直接说“先看一下项目结构，再修复登录问题，不要提交”。查权限、看状态时的只读只对那一轮有效；“不要提交”仍然允许按要求修改代码。正常项目内编辑、构建和测试使用原有项目写权限。教程和咨询不会因此取得写权限。项目失效时不会换到默认目录执行。
3. 联网拉取请单独发 **/pull**，也可发“pull 到最新”。核对项目后，工作区干净时点 **仅允许本次拉取**；有 Git 尚未跟踪的新文件时，点 **保留未跟踪文件并拉取**。第二项只允许保留与上游变更无冲突的新文件。两个选项都会在有已跟踪改动、暂存、路径冲突或分叉时停止。卡片五分钟有效，点任一选项或 **取消** 后整张卡失效。只快进当前分支，不推送、重置或递归更新子模块。私有远端需要本机已有可用的认证方式，不要把凭据发到聊天里。
4. 目录搬家或登记为只读时，在本机中控停止 Bridge，进入 **设置 → 路径 → 管理项目目录与权限**。选择原项目，重新选择项目根、确认访问方式并保存，启动 Bridge 后再切换。旧的“项目注册根”若仍包含过期目录，先移除该项并保存。Unity 项目保留原来的相对工程目录。

## 3.0 工作台

第一次打开从 **工作台** 开始。先看“需要处理”里的断线、授权和交付问题，再按“进行中 / 待处理 / 计划”筛选最近任务。可搜索任务、会话或任务编号。点开任务能看原因、执行记录、工具和产物、投递回执与用量。**已复核输入** 只说明资料已补齐；**送达待确认** 要先查看原会话，避免重复发送。

- **日常** 显示工作台、机器人管理、会话、计划任务、服务与执行器、行为与记忆、能力、权限和设置。能力页可切换 Skills、MCP 和模型与插件。点顶部连接状态检查服务；Bridge 在线和飞书已连接分开显示。
- **专业** 在侧栏底部切换，增加系统蓝图、机器人架构、提示词注入和日志等入口。手动选择的模式会在本机记住。
- **任务详情** 根据当前记录提供取消、仅补交或重新执行。补交不会重新调用模型；重新执行可能产生新用量。请求受理后查看状态和分项回执。可定位时，点“原会话”回看消息；本机桌面版还可从有对应私聊派送回执的任务打开“Codex 会话”。

## 飞书群聊权限

在 **权限 → 群聊** 选择飞书群，再选“全群默认”或指定成员。用“仅问答”关闭文档、工具、附件和补交；“只读协作”保留应用可读的文档，关闭工具、附件和补交；“标准协作”沿用原有权限。也可逐项限制问答、文档读取、工具执行、文件与图片交付、取消和补交。点 **保存本群设置** 后，同版本 Bridge 在下次权限检查时读取新规则。

成员只能进一步收紧。关闭文档读取也会关闭能绕过该限制的通用工具；只保留读取时不能创建文档。“恢复继承”清除当前成员的额外限制，“恢复默认”清除群级限制，均须保存。群设置不会提升原有角色、扩大工作区或替用户完成飞书授权。若保存冲突，请重新读取后再编辑。 群限制需要面板和 Bridge 都支持此功能；如果回退到不支持群限制的旧版，保留设置文件也不代表旧版会执行这些限制。

## 运行版更新中心

Windows 默认安装版：在本机中控面板顶部点 **更新中心**。窗口显示受管运行版、Bridge 和面板指纹、SDK 与执行用 CLI、服务状态和更新说明。可选 **立即更新**、**空闲时更新**、**取消排队** 或 **回退版本**。包含面板时，请先关闭主面板，保留独立更新窗口。回退仅换回程序，保留最新的会话、绑定和任务记录，自动更新随之暂停。

**预览版 / 稳定版** 都从这台电脑的已批准发布目录读取。开启自动更新后，发布本通道的新包会触发空闲检查；重开已安装面板可以唤回尚未执行的队列。切换通道不自动降级。没有已批准的新包时不会跟随工作树或下载第三方代码。旧的全局 npm 更新入口仅管理全局 CLI。运行版版本号与源代码包版本、历史全量同步时间分开记录。

维护入口（PowerShell 7.2+）：`./scripts/sync-live-skill.ps1 -SuiteUpdateOnly -SuiteUpdateAction Open`。无界面核查使用 `Status`。从审核过的独立候选用 `scripts/new-suite-update.ps1` 制包，显式选择三段版本号、通道和更新说明。检查清单、独立安装测试和回滚验证后，通过同一同步入口执行 `Publish -SuiteUpdatePackage <包的绝对路径> -ExpectedSuiteManifestHash <审核摘要>`。手动 `Check / Apply / Verify / Rollback` 均传相应受信清单摘要。发布已获准的包可能触发自动更新；不要将未完成的开发工作树当作候选。

常规发行可用 `scripts/package-main-release.ps1 -NoForceUpdate -IncludeUpdateSymbols` 保留本轮面板调试符号，再用 `scripts/new-suite-update-from-release.ps1` 指定发行批次、原 daemon 与面板闭包摘要。它交叉核对便携包和安装载荷，产出**未批准**的 Bridge 与面板候选。CLI 变更需与执行器配对单独验证。只升级面板时无需断开飞书。顶部显示本机受管运行版或更新进度；没有更新中心的环境显示面板构建版本。“面板 3.0.0”和系统蓝图中的开发包版本都不能证明常驻 Bridge 已升级。

## 飞书私聊与 Codex 会话

本机启用自动派送后，Owner 在飞书私聊中发普通文字、`/access` 或 `/inspect`，可在 Codex 的 **飞书私聊 · 自动派送** 查看任务阶段、工具成功与失败次数、耗时和飞书送达情况。快任务可能直接显示结果。点击 **查看本工作区最新进度** 可打开本机自动刷新页；它显示该工作区最近一次任务，旧消息中的链接也指向最新状态。结果正文、授权卡和附件仍在原私聊。

同一个工作区复用一个桌面入口，后台空闲换会话不再另开收件记录。首次升级时优先沿用原记录；若旧版固定回执会话被持续占用，最多新建一次。此后桌面占用时只更新进度页，释放后下一条新任务再续接。已有历史保留。用户已接手、排队或派送结果未知时不会自动重发。引用已关联的联调通知只向原 Codex 会话请求核对回执。群聊、补捞、附件和敏感指令不派送。

问简单教程时，可直接发“只讲怎么创建一个文本文件，不要实际创建。”私聊和群聊中的简短问题，若很快得到普通文字回答，会直接收到一条消息，末尾显示耗时、模型和用量。复杂排版或需要等待的请求仍可用卡片；教程标题优先用「如何创建文本文件」，步骤留在正文。卡片的“模型与用量”默认收起，未上报的数据标为“未知”。只有符合独立教程条件的新鲜私聊才精简模型上下文，引用、附件、记忆或实际操作仍走完整流程。

处理卡出现 **取消本次任务** 时，原发起人可在原会话请求停止；已执行的操作不会撤回。附件投递未完成且有可核验的发送计划时，可用 **仅补交未确认项**。若上次送达结果未知，先检查会话，再在两分钟内点 **确认补交（可能重复）**。按钮已过期、Bridge 已重启或任务发生变化时，请到工作台核对。部分产物补交成功，原执行仍可能未完成。

直接询问运行机器的网络地址时，机器人不会代为执行查询。发送普通文字、进度和卡片时会过滤本机网卡地址；附件内容不在这项过滤范围内。

派送需要本机专用 CLI、匹配的已配置 Responses 提供方和本人私聊绑定。停用时将当前 `CTI_HOME/feishu-desktop-dispatch.json` 的 `enabled` 改为 `false`，后续消息立即停止派送。已有桌面记录保留。

## 模型切换与任务回执

选择“仅本地”后，分类和普通问答也只使用配置的本地来源。若本地路由或附件输入未启用，会直接说明原因。混合模式下，要求联网搜索仍走已配置的执行链。

自动切换只用于可以安全重试的请求。带附件、已开始执行、已经输出内容或上一个执行器未确认清理时，不自动改派。看到“结果未确认”时，先在运行历程或原外部会话核对是否已经执行，避免重复写入。表格超出读取范围时，机器人会标出节选；可缩小范围或分批提供资料。

## 飞书任务被权限卡住时

把多篇飞书文档、表格或多维表格放在同一条消息里，说明你想得到的结果。机器人会逐项读取，标出缺项和原因。比如三篇只读到两篇，会先给出可读部分的草稿；依赖全部输入的最终写入要等资料齐全。群聊只使用应用能读到的内容。个人授权请在本人私聊完成，按卡片说明操作，回调链接只发回原私聊。

- `/authstatus`：在原私聊查看最近的授权续办记录。已交回会话表示任务已重新进入处理流程，最终结果以原任务回复为准。
- `/authcancel`：在原私聊取消你尚未领取的待续任务；撤回原消息只取消对应项。Operator 及以上可用 `/stop` 同时停止当前任务。涉及附件、临时工作区、过期或权限变化时，按提示重新发起。
- `/inspect` 或“只读电脑巡检”：Owner 本人在飞书私聊单独发送。读取 CPU、内存、系统盘、显存、进程及近期服务状态，不调用模型。无法确认的指标会显示未知；不会清理文件、结束进程或创建计划。

若附件已生成而投递未确认，在中控的运行历程查看该条记录，使用可用的补交入口。补交只发送未确认的部分；平台回执丢失时可能重复收到。已发起且结果不明的写操作需要先核对结果。

维护分叉的安装版时，PowerShell 7 的 `scripts/sync-live-skill.ps1 -ExecutionRecoveryOnly` 只接受审核过的 daemon 前后哈希。指定 `-ExecutionRecoveryStage` 和 `-ExecutionRecoveryAction Prepare` 后保留计划和备份；后续 `Check / Apply / Verify / Rollback` 必须传同一 `-ExpectedExecutionRecoveryPlanHash`。应用或回滚前先确认无活动任务，再用安装版生命周期脚本停机；复验后单独启动并检查心跳和飞书连接。回滚仅还原 daemon，不恢复旧用户状态。

兼容 API 的本地文件与 Shell 工具默认使用 Windows AppContainer 回合副本（`CTI_TOOL_ISOLATION_MODE=windows_appcontainer`），需要 .NET 9 与构建后的原生 Host；`npm run check` 和 Runtime build 会构建该 Host。纯文件回合只装配 Node；允许 Shell 的回合预装 Node、CMD、Windows PowerShell 与可信工具包，Shell 请使用相对路径。LocalAgent 的读写、搜索和 PowerShell 共用回合副本。正常关闭可写工具回合时，普通文件字节与目录的增删改记录在本地 `scratch/<session>/<turn>/isolation/<requestId>/workspace-review.md`，候选文件按 Hash 留存；开发版支持 Owner 私聊选中写回。显式附件走独立产物链。受保护的凭据文件名在复制前排除。正式 API、manifest 与 LocalAgent 通用 stdio MCP 可通过可信依赖声明共用回合副本，未声明时拒绝宿主启动；HTTP MCP 使用独立远端授权。详情见 [架构](docs/PROJECT-ARCHITECTURE.md)。

在同一隔离设置下手动选择 Ollama 或 LM Studio 的 Codex CLI OSS 时，CLI 只负责推理；本地工具由 Runtime 在回合副本中执行。填写的服务地址须支持 Codex OSS 使用的 Responses 接口。需要 API Key 鉴权时，请选择自定义兼容 API，可填写 Chat Completions 地址或以 `/responses` 结尾的完整推理地址。按配置启用的图片和文本会随回合进入推理，使用 PDF 仍需选择支持它的兼容 HTTP API。

隔离工具目录（含空目录）由清单显式声明，原生 Host 复核目录直接子项摘要，目录路径纳入投影 Hash；私有 Host/turn 协议已升级为 `cti-windows-isolation-host/v2` / `cti-windows-isolation-turn/v2`，旧协议失败关闭。专项入口：`powershell -ExecutionPolicy Bypass -File scripts/test-windows-isolation.ps1 -Mode ToolDirectories`；开发版与旧 live Host 不可混搭。

开发版重启时，可回收满足原生凭证的隔离副本，包括复制途中已确认停止、尚未派发命令的回合。已派发或缺少可信回执的副本保留供检查；恢复过程不会重跑命令。

需要额外工具时，将 `CTI_TOOL_RUNTIME_MANIFEST` 指向可信的本地 UTF-8 JSON 文件。使用完整、独立的安装目录，运行时只把声明的副本目录放进 PATH。下面的目录是示例，请换成实际安装位置：

```json
{
  "schema": "cti-isolated-tool-runtimes/v1",
  "preparationTimeoutMs": 180000,
  "runtimes": [
    { "id": "python", "kind": "python", "sourceDirectory": "C:/tools/python", "entryPoint": "python.exe", "pathDirectories": ["."] },
    { "id": "blender", "kind": "executable", "sourceDirectory": "C:/tools/blender-4.5.15-windows-x64", "entryPoint": "blender.exe", "pathDirectories": ["."] }
  ]
}
```

Python 原生验收使用 `scripts/test-windows-isolation.ps1 -Mode ToolRuntimes`，完整入口 `-Mode All` 包含该项。可用 `-PythonRuntimeRoot` 指定完整安装；省略时只查找本机 Codex 打包依赖目录。原版 MinGit 在容器中访问 `/dev/null` 被拒。开发版可按 [隔离 Git 构建说明](scripts/isolated-git/README.md) 从固定输入重建兼容候选，再使用 `-Mode GitPython -GitRuntimeRoot <path>` 严格验收。运行时不会回退宿主 Git。

Ignis 生成的原始文件可登记为本轮产物。开发版 Windows 隔离模式用受信清单中的 `blender` 条目转换 FBX/PNG。需要在 Unity 导入时，建议要求 ZIP，其中保留 `unity/Model` 和 `unity/Textures` 的目录关系。转换未配置或失败会保留原件，不会启动宿主 Blender。使用 `scripts/test-windows-isolation.ps1 -Mode BlenderExport -BlenderRuntimeRoot <path>` 验收官方便携包；再以 `scripts/test-isolated-blender-unity.ps1 -BlenderReceipt <receipt.json> -UnityExecutable <Unity.exe>` 在临时项目验证网格和贴图。真实飞书交付需另行验收。

Bridge 的 MCP 和动作清单跟随正在运行的版本。已安装 Bridge 读取安装目录的清单；如果外部工具的启动脚本和依赖保存在单独的套件目录，可在 Bridge 的 `config.env` 中显式设置 `CODEX_IM_SUITE_ROOT` 为该套件的绝对路径。这个设置定位工具资源，清单仍来自安装目录。

开发版面板在「MCP → MCP 详情」自动显示所需凭证的名称、是否可用和来源。可在独立状态根中试用本机录入：从套件目录执行 `node .\packages\bridge-runtime\dist\mcp-credential-set-cli.mjs tapdMCP TAPD_TOKEN`，在隐藏提示中输入测试值。不要把令牌写到命令参数或发到飞书聊天。凭证只绑定当前 Windows 账号、状态根和服务；符合原有准入的 MCP 调用会重新读取。现有 TAPD stdio 启动器没有默认隔离回合需要的受信依赖声明，不能用凭证就绪代替 TAPD 联通验收。

飞书 Owner 可直接在机器人私聊里说「授权 TAPD 凭证维护」，然后说「修复 TAPD 凭证加载」「查询 TAPD 凭证状态」或「撤销 TAPD 凭证维护授权」。已签发的替换值用本机 CLI 的 `--stage tapdMCP TAPD_TOKEN` 隐藏暂存，再在私聊说「轮换 TAPD 凭证」。撤销维护会退出委托的清单选择，保留原覆盖和已保存的加密凭证。本机也保留 `--delegate` / `--revoke` 管理入口。只更新面板不会开放飞书维护；平台签发和 TAPD 实际查询须另行核验。

桌面面板的「服务 → Unity AIBridge → 检查编辑器连接」会为项目注册表中的 Unity 工程显示实际 CLI 回包。Unity MCP 默认暂停，可在「MCP → Unity MCP」显式恢复；依赖 Editor MCP 的预览仍需单独恢复并验证编辑器。AIBridge 面板检查与飞书 Agent 的工具路由独立。

stdio MCP 隔离配置在 `config/mcp.d` 的服务 manifest 增加可选 `isolation`，示例如下；目录须包含服务入口和全部依赖：

```json
"isolation": {
  "schema": "cti-mcp-isolation/v1",
  "runtime": "node",
  "entryPoint": "server/server.cjs",
  "toolRuntimeIds": [],
  "roots": [{ "sourceDirectory": "${SUITE_ROOT}/extensions/example-mcp", "targetDirectory": "server" }],
  "arguments": ["literal argument", { "bundlePath": "server/config.json" }, { "workspacePath": "input/data.txt" }]
}
```

`runtime` 支持 `node / powershell / executable`；`executable` 的入口必须是依赖包内的二进制。字符串参数保持字面值，路径参数仅使用上述两种结构。`toolRuntimeIds` 列出该服务需要的额外可信工具 ID（如 `["python"]`）；`[]` 表示无额外依赖，省略则保留旧的完整 PATH 装配。模型不能提供或覆盖此声明，`artifact_root` 由 Runtime 强制指定并登记真实产物。依赖缺失、受保护文件、链接或超限会明确失败，不能回退宿主 PATH。先构建 Contracts，再运行 `npm run validate:extensions`；原生生产场景使用 `powershell -File scripts/test-windows-isolation.ps1 -Mode McpProduction`，包含在 `All` 中。该验收不覆盖外部模型、真实飞书交付或全部第三方工具。

如果 stdio MCP 安装在项目外，在可信 `isolation` 中设置 `"cwdMode": "turn_primary"`。服务从 `roots` 声明的依赖副本启动，在本轮主项目副本的根目录解析相对工作区路径。该模式只能在 AppContainer 回合内发现和执行，缺少主项目时拒绝运行。省略该字段时仍使用 manifest 的 `cwd`。

开发版内置「Unity Prefab 离线盘点」。在 Unity 项目会话里，可以对自定义 API Agent 说「查询 `Assets/Prefabs` 下的预制体路径和 GUID」或「导出该目录的预制体盘点 JSON」。查询支持只读回合；导出需要可写隔离回合，附件单独登记，原项目不写回。这项工具读磁盘文件，不需要打开 Editor。

需要单个缩略图时，可以说「用 Unity 生成 `Assets/Prefabs/Room.prefab` 的缩略图」。该功能需要可写回合和已连接当前项目的本机 Unity Editor MCP，原始 PNG 由 Runtime 登记为附件。Editor 未返回图片时任务会明确失败。批量预览与层级仍由独立的 Editor 服务负责。

## 项目内 Git 会话存档

本仓库支持项目内 Git 会话存档，用于把 Codex/AI 维护过程和 Git commit 关联留痕。Git 配置仅作用于当前仓库。新工作树可参考 [配置样例](./.codex/config.example.toml) 启用 hooks；已有 `.codex/config.toml` 请保留个人设置，按样例核对 `[features]`，安装脚本不会用模板覆盖它。

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-git-session-archive.ps1
```

该脚本会把 `entireio/cli` 固定版本构建到 `.codex-tools\bin\entire.exe`，并设置 `core.hooksPath=.githooks`。`.codex-tools` 是本仓库本地工具缓存，不提交、不全局安装；其他项目需要同样能力时，应在对应项目内单独安装。默认策略是 `manual-commit`，只做会话和 Git checkpoint 留痕；不自动提交、不自动合并到 `codex/dev`，也不自动 push。

`codex-im-suite` 是飞书桥接、Codex 执行层、本地模型来源、MCP、Skill、控制面板和 Windows 打包流程的统一开发与发布目录。

当前目标很明确：

- 开发入口收口到本仓库，不再依赖散落在外部目录的历史副本。
- 运行版 live skill 可以从本仓库同步生成。
- 本机备份发布先构建、同步、打包和检查，再把分发文件存到本机独立目录，GitHub 保存源码和发布摘要。只有当前提交仍含 LFS 文件时才针对当前分支预同步。
- `main` 主干发布先做协议校验、架构检查和可复现打包，不把本机 live skill 当作主干事实来源。

## 本次大更新

这次更新把仓库从“本机插件拼接版”推进到了“可复现发布的通用套件”：

- 版本治理收口：`main` 定位为稳定主干，`codex/dev` 用于日常集成；主干发布预检、独立打 tag、扩展协议校验和架构检查都已经脚本化。
- 扩展协议通用化：`config/mcp.d`、`config/skills.d`、`config/plugins.d` 统一升级到 `extension-manifest/v1`，MCP / Skill / Plugin 不再靠硬编码名称驱动。
- 运行单元协议落地：新增 `config/runtime.d` 和 `runtime-manifest/v1`，把内建服务收口成声明式运行单元；服务页和非 Skill 扩展继续复用通用 `update` 协议与白名单执行模板。
- Registry 驱动 Skill 治理：`bridge-runtime` 统一维护 Skill Registry、官方创建/校验/安装适配、审批、审计和回滚；飞书与控制面板共用同一 lifecycle，面板不再维护第二套 Skill 安装逻辑。
- 控制面板：`WinForms + WebView2 + React/Vite`，日常模式以任务和会话为入口，专业模式保留运行、机器人、能力、治理分组。
- Ignis / MCP 能力并入套件：新增 `packages/mcp-ignis`、Ignis manifest、生成结果回传和 GLB 资产后处理链路，MCP 注册和状态发现也统一收口。
- Workflow / Executor 平台落地：运行时开始记录请求阶段、执行器路由和会话默认 executor，面板可查看 workflow run、executor 状态和单次请求运行历程。
- 多节点控制面打底：新增共享契约包和控制面板“节点”页，当前先暴露本机 node 与 fake remote node 的 heartbeat、能力清单和可管理状态，为后续多 runtime 管理预留协议边界。
- Ollama 本地后端落地：旧 `llama.cpp` / GGUF / `127.0.0.1:8080` 默认链路废弃，统一使用 `CTI_OLLAMA_*` 配置，默认 `http://127.0.0.1:11434` 和 `qwen2.5-coder:7b`。
- 自定义兼容模型：在「设置 → 执行器与模型」启用 Codex，点该行的「模型设置」，把「Codex 模型策略」设为「本地 API」，服务选择「自定义」、OpenAI-compatible 或 vLLM，然后填写地址、模型和密钥。图片附件、UTF-8 文本附件、PDF 和流式回复可以分别勾选，保存并重启 Bridge 后生效。其他执行器不使用这些 Codex 设置。更改服务、地址或模型后需重新勾选附件；附件会发往配置的端点。默认只发送聊天文本；确认端点支持图片后可用 `CTI_LOCAL_AI_IMAGE_INPUT=true` 开启当前回合的 PNG、JPEG、WebP，最多 4 张、单张 5 MiB。模型还要执行文件、MCP 或产物任务时，独立核验实际执行结果。真实外部服务仍需用你的端点验收。
- 需要分析已收到的 UTF-8 文本附件时，可单独设置 `CTI_LOCAL_AI_TEXT_FILE_INPUT=true`。支持明确声明为纯文本、Markdown、CSV、TSV、JSON 的附件，最多 4 个，单个 32 KiB、合计 64 KiB；只把正文发给所选兼容 API，不发送附件原名和本地路径。飞书返回的 JSON 还须明确标记为文件附件；只返回通用二进制类型的文本文件不会按扩展名推断。
- PDF 仅在手动选择兼容 API 且启用「允许发送 PDF 附件」（`CTI_LOCAL_AI_PDF_INPUT=true`）时可用。端点与模型都需支持所选协议的 PDF 文件输入；最多 2 份，单份 5 MiB、PDF 合计 8 MiB，图片加 PDF 合计 12 MiB。仅发送本轮收到的 PDF 字节，使用临时名称。Office、音频、视频或未识别格式暂不能走这条输入路径。
- 兼容 API 流式响应默认关闭。在同一配置文件设置 `CTI_LOCAL_AI_STREAM=true` 后，下次启动 Bridge 时生效。Chat Completions SSE 必须先返回 `finish_reason: stop`，再发送 `[DONE]`；Responses SSE 必须返回同一响应的 `response.completed`。Responses 的 `commentary` 不进入回复或工具规划；网关可返回一条旧式无阶段消息，或明确的唯一 `final_answer`。工具规划只采用完整结果；普通回答可以先显示有限预览。网关若忽略流式参数，仍可读取同一次请求返回的完整 JSON。
- 面板的「测试本机隔离」使用面板找到的 Runtime 启动真实 Windows AppContainer，检查临时副本可写、只读挂载拒绝写入、源文件未改和副本回收。自检不访问模型、飞书或真实项目。它与「测试模型工具格式」分开，也不代表正在运行的 Bridge 或任意 MCP 已通过验收。
- 隔离检查、查看隔离变更和运行历程的重试或补交按当前面板窗口选 Runtime：安装版使用自身安装目录，便携版使用自身包目录，开发版使用所在工作树或显式指定的开发根。缺少对应 CLI 时在当前窗口提示构建或更新，不借用其他版本。
- 已启用 Codex 并保存手动选择的兼容本地 API 后，可点击「联调已保存的 API 与隔离」。它向该端点发送最多两条测试消息：模型先请求读取临时文件；正式工具执行器使用已保存的工具运行时清单从临时隔离副本读取并确认回收；模型再复述随机测试值。测试不发送项目路径、聊天、附件或真实文件，也不检查飞书投递。
- 手动选择兼容 API 后，关闭流式或附件选项也会使用同一个模型。服务拒绝请求时会报告失败；只有选择自动切换并配置备用来源，才可能换用其他模型来源。
- 兼容 API 即使返回 HTTP 200，明确因长度截断、内容过滤、拒答或原生工具调用结束的文本也不会作为成功回复、附件分析凭据或本地工具计划。
- 兼容 API 回复中的同名 JSON 字段会导致协议失败。升级到使用新校验规则的版本后，旧的模型工具测试结果会显示为未测试；在面板重新运行「测试模型工具格式」即可验证当前端点。
- 修改项目里的小文本文件时，可以说「读取 `README.md`，把旧标题替换成新标题」。兼容 API 在本轮可写的 Windows 隔离副本中执行，并把结果放进「运行历程 → 查看隔离变更」。同一段旧文本必须唯一匹配；原项目要经单独的 Owner 确认才会写回。若编辑后 API 中断，任务仍显示未完成；已登记且核验通过的改动会提示从运行历程查看。需要可发出的文件时，请明确要求生成附件。
- 多文件任务可以在「设置 → 高级设置」调整兼容 API 的「隔离工具每轮最多执行」，默认 4 步，可设为 4–12 步（`CTI_LOCAL_AI_TOOL_STEP_LIMIT`），保存后重启 Bridge 生效。该设置适用于兼容 API 的 Windows AppContainer 回合，不延长回合超时时间。达到上限后，只读和文本编辑任务可以核对已有结果，不能再派发工具。
- 长任务可以在同一处调整「整轮任务限时（秒）」。它适用于 Codex 和兼容 API 工具回合；「单次本地 API 请求限时（毫秒）」另行设置。清空整轮限时会恢复运行时的默认或兼容配置，保存后重启 Bridge 生效。
- 兼容 API 的模型需要能给出一个明确的 JSON 工具计划。例如模型把动作写进示例正文，或在同一个动作里填两次文件路径。普通回合两次规划仍不合格时，飞书会明确提示未派发工具，运行历程保留失败原因，不自动启动新一轮。
- Shell、本地 Agent 和可写的隔离 MCP 也会在回复中提示已核验的副本变更。若同一任务同时生成附件，待审阅的副本变更和可补交的附件会分别显示。
- 开发版在重启后也能找回崩溃前已由隔离进程完整保存的变更审阅。原任务仍显示未完成；在「运行历程 → 查看隔离变更」核对后，仍须单独确认才会写回项目。
- 在开发版的「仅本地模型 API」路由中，当前模型通过工具探测后，可以在允许写隔离副本的会话里明确要求 PowerShell 生成多份附件。此入口用于没有输入附件的纯 Shell 任务。后续步骤失败时，如果运行历程显示「补交产物」，可以补交已经登记的文件，原任务仍显示未完成。
- 兼容 API 的服务根默认走 Chat Completions。使用 Responses 时，填写完整 URL，例如 `https://api.example.com/gateway/v1/responses`。路径前缀和查询参数都会保留；运行状态只显示 URL 的协议、主机和端口。更换服务、完整地址、模型或密钥后，需要重新测试工具调用。
- 「测试工具调用」需要先填写模型名。通过表示该模型返回了完整、唯一的探测调用；实际操作仍由 Runtime 单独执行与验收。
- Windows 隔离回合在提交清理凭证后崩溃，下次 Bridge 启动会核验并继续回收该回合的临时副本。凭证不全或目录被替换时保留现场，源项目和已登记产物不受影响。
- 开发版官方和外部 Codex SDK 回合默认最多运行 300 秒，可通过 `CTI_BRIDGE_PROCESSING_TIMEOUT_MS` 配置，上限 30 分钟。达到时限后，飞书会显示具体原因，已执行的步骤不会自动重跑。开启本机隔离的 OSS 回合也会报告失败阶段；如果已经登记了本轮文件，可从运行历程手动补交，原任务仍显示未完成。
- 如果失败时有本轮工具成功生成并登记的受管文件，且「运行历程」显示「补交产物」，可在那里手动补交。面板区分已排队、正在补交和已补交。文件只发往原飞书会话，原任务保持未完成；项目目录中的普通文件和旧回合不会自动补交。
- Windows 中控的「重启」走同一条 Bridge 重启命令。运行账本仍有活跃任务或无法读取时，命令会推迟，不会先停止 Bridge；请先查看「运行历程」和命令日志。
- 隔离变更审批和写回（开发版）：本机桌面面板打开「会话详情 → 运行历程 → 查看隔离变更」。在原飞书私聊的记录中勾选最多 12 项，选择已启用的可写项目，复制预检命令。由在权限面板明确配置为 Owner 的本人，在同一绑定私聊发送该命令。也可手工发送 `/changes preview <原消息ID> <审阅请求ID> <审阅SHA-256> <项目ID> <序号列表>`，序号从 1 开始，用英文逗号分隔。核对飞书返回的预览后，按提示在五分钟内批准；批准只登记选择。确认要修改项目时，在批准后的五分钟内发出提示中的 `/changes apply <原消息ID> <审阅请求ID> <确认码>`。
- 同一审阅的「查询写回与恢复」可以复制「查询写回状态」和「检查恢复现场」命令，仍需到原飞书私聊发送。无需重新勾选文件或选择项目。写回结果未知时先查状态；只有待核对的恢复或撤销才适合检查现场。
- 已有目录可以删除或替换成文件，必须一并勾选所有会被移除的子项。若子树中出现未审阅的内容，写回会停止并尽可能恢复原件。项目和运行目录不在同一 Windows 卷时，需要保留的对象留在项目根目录下本事务的 `.cti-writeback-retained-…` 保留目录。请保留该目录供恢复核验，提交项目代码时不要把它提交到 Git。
- 写回结果未知时，先用 `/changes status <原消息ID> <审阅请求ID>` 对账，不要重发写回命令。若写回确已中断，同一会话的 Owner 可发 `/changes recovery <原消息ID> <审阅请求ID>`，核对审阅后在五分钟内发出提示中的 `/changes recover <原消息ID> <审阅请求ID> <新确认码>`。只有证据完整且无冲突的未结束事务才能回滚。
- 撤销已提交的写回（开发版）：原私聊的当前 Owner 发送 `/changes reversal <原消息ID> <审阅请求ID>`，在五分钟内发送提示中的 `/changes revert <原消息ID> <审阅请求ID> <新确认码>`。撤销整批处理；发现选中对象有事后修改或身份变化时，预检会拒绝写入。原提交回执和撤销回执分别保留；真实飞书仍待验收。
- 恢复或撤销进程中断后先查 `/changes status`。临时终态和前序回执齐全且匹配时，状态会给出 `/changes reconcile` 命令。对账复核原件和保留文件后只发布已有回执，不改项目。若缺少可核验的临时回执，请保留现场，不要重发命令。
- 部分恢复或撤销仍待核对时，原私聊的当前 Owner 可以发 `/changes inspect <原消息ID> <审阅请求ID>`。报告逐项显示当前文件与写回前后是否一致，以及哪些项无法核验。目录只核对本项身份。报告是一份只读观察，不发布回执、不继续撤销；保留目录和原件请先别动。
- 已手工恢复原对象后，原私聊的当前 Owner 可发 `/changes close-restored <原消息ID> <审阅请求ID>`。系统核对所选项的原身份、文件默认数据流及涉及移除的目录子项，只另记人工结案。它不会替你恢复文件、补发自动回滚回执或清理保留目录。
- 跨卷写回已确认回滚、撤销或人工结案后，原私聊的当前 Owner 可另发 `/changes archive-retention <原消息ID> <审阅请求ID>`。系统核对保留目录及其中的文件，在同一卷给目录加上 `-archived` 后缀，并保留原回执和全部文件。尚可撤销的提交或待核对的事务不能归档；若中断，请用一条新的原私聊命令核对归档。
- Runtime stdio MCP 不再继承整个宿主环境；扩展所需服务变量须在 manifest `env` 明确声明。传输默认限制 stdout/stderr 合计 4 MiB，并严格检查 UTF-8 和 JSON-RPC 请求绑定；异常不自动重放工具。MCP 的完整 OS 隔离仍待接入，详见架构文档。
- HTTP MCP 的初始化、通知和工具响应共用默认 4 MiB 累计预算，严格检查 UTF-8；通知失败会阻断工具派发。模型 API 与 MCP 复用同一个有界响应底座，已派发的 MCP 失败会阻止上层规划自动重放，并返回显式失败终态。
- 工作区、记忆与自维护分层：每轮只挂载当前工作区，项目注册根只作为权限上界；本轮明确引用的其他项目才进入临时挂载。`E:\cli-md` 使用可见的 Agent Home、memory v3 分区、工作档案、每日反思和纠错档案，`.cti-index` 只保存机器索引。
- 记忆数据治理：整理草稿、勾选应用、撤销、定期整理和归档恢复/删除统一放在“治理 → 设置”；提醒检查、完成和测试发送放在“运行 → 会话”，旧命令协议保持兼容。
- 统一计划任务：`notify / agent_turn / controlled_tool` 共用 Scheduler、原子 Store、slot 幂等和运行账本；`cti-reminder` 与 `/remind` 兼容转换为单次 `notify`，周期任务使用 `cti-scheduled-task`。执行成功但飞书投递失败时只重试投递，不重跑 Agent；运行态固定写入 `CTI_HOME\data\scheduled-tasks`，不进入工作区或记忆库。
- 飞书云文档读取 v1：飞书消息里的 Docx、Sheets、Base 链接会先用应用 `tenant_access_token` 读取，仅原私聊可对未读项再按发起人 OAuth 用户身份读取，群聊不使用个人授权；缺少用户授权时发送登录卡片，登录后仍无权限则明确提示需要文档所有者分享或导出。
- 会话详情升级：飞书图片和文件会下载到本机缓存并在面板里直接预览；详情页同时展示关联 workflow 事件，方便回溯一次请求从接收、路由、执行到交付的完整链路。
- 能力和 CLI 运维补齐：能力区拆为 Skills、MCP、模型与插件；MCP 状态按健康检查、Codex 注册和托管进程综合判断，Skill 安装只走 lifecycle，其他扩展保留 manifest 和白名单更新模板。
- 控制面板提供本机桌面和普通浏览器两种入口。桌面 WebView2 固定加载打包页面并走原生通道；普通浏览器走同一后端的 HTTP/SSE。远程监听默认关闭，必须显式配置 token。
- 独立运行实例可在启动面板和 Bridge 前为两者设置同一个完整绝对 `CTI_HOME`；未设置时仍使用用户目录下的 `.claude-to-im`。确认面板显示的配置路径后再保存模型或重启该实例。
- 面板的 Bridge 启停使用当前面板对应版本的 Runtime。要独立试用便携包，请使用独立状态目录；已有进程占用同一个状态目录时，先用它所属版本的入口正常停止。
- Workflow 契约适配：`workflow-runs.json` 继续作为本地事实来源，runtime 额外提供共享 `WorkflowRunContract` 映射，统一 checkpoint、trace event、recovery 和 delivery 字段。
- 控制面板共享协议：`PanelState`、`RuntimeUnit`、Control Command/Result、面板消费的完整 Workflow Run、群聊限制和项目注册表快照统一由 `packages/contracts` 提供；React 只从浏览器安全的 `@codex-im-suite/contracts/control-api|workflow|project-registry|group-permissions` 子路径导入。`control-api.schema.json`、`project-registry.schema.json` 与 `group-permissions.schema.json` 是 C# 薄 DTO 的跨语言字段约束，.NET 测试会逐字段检查 schema 对齐；控制面板只读展示项目注册表，不维护第二份项目事实。
- **服务 → 执行器** 查看上次运行报告和最近选择，点「执行器与模型设置」进入配置。请分别核对执行器、实际模型、用量和投递；模型请求成功不代表项目操作已完成。
- Codex 模型设置真实生效：官方 Codex 的模型可以留空（跟随 Codex 默认）或填写显式模型，普通任务推理强度支持 `minimal / low / medium / high / xhigh`。“保存并重启 Bridge”后后续任务使用新配置；会话页 Workflow 展示本轮已提交给 Codex 的模型、推理强度、受限覆盖和 thread 切换原因。classifier / response-only 固定使用 `low`，并明确标注，不会冒充全局设置失效。
- 打包链路补齐：portable / installer / live skill 同步都按 suite 目录生成，控制面板 Web 前端和 `wwwroot` 资源会一并进入发布产物。
- 模型用量记录保持 Provider 无关：`packages/contracts` 提供 `cti-model-usage/v1` 协议，Runtime 的 `UsageMeter` 以原子方式保存 Token、缓存 Token、延迟、费率和费用字段；Provider 未提供费用时才使用本地价格表，未知费率保持未知。该账本目前只作为通用基础设施，不启用 Jev 或改变现有路由。

## 快速入口

- 交付日志兼容：普通聊天与云操作回执使用 `workflow-delivery/v2`，失败回合的受管产物补交使用 v3。支持 Codex SDK 超时、未收到完成事件或输出后中断，以及兼容 API 工具规划或需原始输入的终答整理遇到超时、断线、HTTP 错误或无效响应。新运行时兼容旧 v1/v2；回退运行版本前需核对未完成投递，不能改写日志版本绕过校验。
- Windows AppContainer 中，开发版兼容 API、配置动作和 LocalAgent 可运行受信任 stdio MCP 在 `isolation.readOnlyTools` 中按工具名显式声明的查询。回合内所有工作区必须是只读挂载；查询只返回结果，不登记产物。该设置不授权宿主 MCP、HTTP MCP 或 Unity Editor 调用。

- 开发检查：在开发版仓库根执行 `npm run check`，按依赖顺序运行 Contracts/Core/Runtime/Web 类型检查、测试与构建，以及 runner、依赖边界、人类文档和 manifest 门禁；任一失败立即停止。该命令不部署 live，Windows 原生面板与真实平台/隔离验收仍单独执行。
- Windows 隔离候选验收：开发环境安装 .NET 9 SDK、Node 和仓库依赖后，执行 `./scripts/test-windows-isolation.ps1 -Mode All`。十三模式覆盖真实启动及强杀、工作区与工具目录投影、同回合多命令、取消与磁盘回收、私有 MCP 交换、正式 API/manifest/LocalAgent MCP 路由、纯文件和完整 Python 工具包等；各模式和限制见[架构](docs/PROJECT-ARCHITECTURE.md)。缺失场景或错误回执会阻断验收，未收口的旧准备回调保持 `cleanup_required`。只授权临时副本，不修改真实源 ACL；回执留在仓库外的 `scratch/windows-appcontainer-proof-*/summary.json`。Git 兼容性、完整项目变更集提升、资产脚本、外部网络及全部发布装配不由该结果覆盖。
- 开发版 Codex 执行默认使用 `CTI_CODEX_SANDBOX_MODE=workspace-write`，网络默认关闭（`CTI_CODEX_NETWORK_ACCESS_ENABLED=false`）；可配置 `read-only / workspace-write / danger-full-access`，非法值会拒绝启动。classifier / response-only 固定只读、禁工具、禁网络。此设置尚不代表所有本地执行器都已完成操作系统隔离验收。
- 飞书普通 SDK 聊天不要求预先配置 `lark-cli`；未配置时使用发起人独立空配置，需要 CLI 的操作仍需单独配置和授权。缺少真实发起人或隔离配置不可信时拒绝执行，不能回退共享身份。
- `/start` 与 `/help` 共用中文命令说明，展示当前 Agent 和最低权限；`/docs` 通过 Runtime 文档索引 Host 读取。索引损坏时保留源文件并报告不可用；已生成云文档但索引失败时保留真实文档链接。
- 模型用量快照：开发版 Runtime 构建后执行 `node packages/bridge-runtime/dist/usage-control.mjs snapshot --json`，读取当前 `CTI_HOME`。`cti-model-usage-snapshot/v1` 由共享 `usage.schema.json` 定义；列表最多 200 条，统计覆盖完整保留窗口，损坏账本显示不可用并保留原文件。
- Workflow 手动重试：面板区分“重试执行”“重试投递”和“补交产物”。执行结果未知时显示“不可重跑”；如果有可补交的已登记产物，仍可从独立入口补交。任务或投递状态在点击前已经变化时，刷新运行历程后再操作。开发版 CLI 使用当前 `CTI_HOME`，执行用 `node packages/bridge-runtime/dist/workflow-control-cli.mjs retry_execution <runId> --json`；投递类用动作 `retry_delivery` 或 `deliver_partial`，在 runId 后传当前结果 Hash 和投递状态，再加 `--json`。面板和 Bridge 需使用支持同一协议的版本。输入缺失、已发生或未知副作用、恢复附件不可用时拒绝重放。投递只补发未确认部分；结果未知的部分可能重复。普通聊天在最终卡片/正文及附件确认后才标记成功。云文档已创建但最终计划未落盘时，只有创建前已保存恢复模板、平台回执已确认且附件 Hash 匹配，才恢复真实文档链接并说明索引尚未核验。Bridge 离线时返回不可用，CLI 和面板不直接修改账本。
- Agent 维护规则：[AGENTS.md](./AGENTS.md)
- 架构说明：[docs/PROJECT-ARCHITECTURE.md](./docs/PROJECT-ARCHITECTURE.md)
- 开发记录：[docs/DEVELOPMENT-LOG.md](./docs/DEVELOPMENT-LOG.md)
- 目标目录检查：`scripts/doctor-suite-targets.ps1`
- PowerShell 5.1 UTF-8 Profile 管理：`scripts/windows-powershell-utf8-profile.ps1 -Mode Apply|Check|Remove`
- 架构文档检查：`scripts/update-architecture-docs.ps1`
- 扩展协议校验：`scripts/validate-extension-manifests.ps1`
- 旧记忆规则 dry-run 归档：`scripts/memory/archive-legacy-rules.ps1`
- 记忆布局迁移：`scripts/memory/migrate-memory-layout.ps1`
- 工作区污染清理（dry-run / 隔离备份 / 恢复）：`scripts/cleanup-workspace-pollution.ps1`
- 计划任务 CLI：`packages/bridge-runtime/dist/scheduled-task-cli.mjs`
- 主干发布预检：`scripts/prepare-main-release.ps1`
- 主干发行标签：`scripts/create-main-release-tag.ps1`
- 控制面板前端源码：`apps/control-panel/web`
- Control API 启动脚本：`scripts/start-control-api.ps1`
- 安全档位：控制面板“设置 → 自适应安全策略”，默认“智能平衡”；只放宽强平台 evidence 支撑的同群低风险动作，不关闭 Owner、平台授权、身份冲突或高风险确认。
- 最近发布摘要：[publish-summary.md](./publish-summary.md)
- 发布历史：[release-notes.md](./release-notes.md)
- 套件清单：[suite.manifest.json](./suite.manifest.json)

## 工作区与记忆入口

- 当前工作区：每轮唯一默认挂载，对应 `CTI_DEFAULT_WORKDIR` 或会话绑定目录。
- 项目注册表：默认读取 `CTI_HOME\project-registry.json`，也可用 `CTI_PROJECT_REGISTRY_PATH` 指定其他 JSON 文件。结构化记录是项目 ID、类型、工作区根、Unity 工程根、访问模式和 MCP Profile 的唯一协议来源；`CTI_ALLOWED_WORKSPACE_ROOTS` 只兼容导入为 `generic` 项目并继续充当权限上界，不自动进入 Prompt、Provider 或附加目录。
- 聊天切换工作区：Owner 在飞书中发送“工作区”“列出当前可用工作区”或“我想切换工作区”时，会收到带项目按钮的选择卡片；点击按钮即可切换，也可发送“切换工作区到 `<编号 / 项目 ID / 名称>`”。卡片只展示启用的结构化注册项目并标记当前项和读写模式；按钮回调会重新核验点击者 Owner 身份、注册表和目录状态。成功切换会创建新的项目会话，避免旧项目上下文、SDK session 或工具状态串入。非 Owner 不能通过文字或伪造卡片回调持久修改会话绑定。
- 项目禁止根：`CTI_PROJECT_DENIED_ROOTS` 可追加明确禁止注册和挂载的目录；Agent Home、`CTI_HOME`、上传缓存和记忆库仍由运行时自动加入禁止集合。禁止根会同时约束普通会话和计划任务。
- 临时挂载：只由本轮消息中的明确绝对路径等强证据生成，随当前回合结束失效。
- Agent Home / 记忆库：默认 `E:\cli-md`，集中放置 `机器人身份.md`、`行为与安全规则.md`、`工具与环境.md`、`记忆总索引.md`、`记忆库说明.md`。
- Agent Home 注入：身份、行为安全和工具环境三份文档每轮按独立 Prompt section 重新读取；当前工作区的 `work/<workspaceId>/工作档案.md` 另以“只读事实证据”限长回读，超预算时保留头部与最新尾部，其他项目档案、每日反思和纠错日志不注入。Git 项目优先使用规范化 origin remote 生成稳定 workspaceId，项目移动、改名或从子目录进入仍共用档案；旧路径 ID 档案会提升到稳定 ID，提升失败时临时回读真实旧来源。
- 受控自主维护：独立、禁工具、无工作目录的 Self-Maintenance classifier 只在候选纠错或任务结果阶段运行。核心三文档只有在确认是 Agent 自身错误，并逐字绑定真实 assistant 错误片段与当前 human/失败 runtime 纠正片段时才能通过稳定 key、`baseHash` 和受控 patch 更新专用规则块；不允许整篇替换用户主体。工作档案使用稳定 key upsert，只保存当前有效状态；默认核心模板已升级到 `cti-agent-home-template:v4`，未改 v1/v3 自动升级，用户手改模板不覆盖。
- 自维护档案：`work/<workspaceId>/工作档案.md`、`daily-reflection/每日反思-YYYY-MM-DD.md`、`corrections/纠错记录-YYYY-MM-DD.md`；写入使用 `.cti-self-history/write.lock` 排他锁和持久化事务 before-image，崩溃后会恢复未完成事务。受控规则记录 `trial / confirmed / regressed` 成熟度和真实 runtime 效果，`regressed` 只标记回归并保留回滚入口，不自动覆盖用户内容。版本、审计和日期档案超过活跃窗口后移动到 `archive/self-maintenance`，不直接删除；控制面板展示 classifier 调用/跳过、平均耗时、规则状态和锁/哈希冲突。
- 人类可读投影：机器状态发生受控 mutation 时，面向人审核的既有 Markdown 入口必须在同一写锁事务中更新；任一投影失败则回滚机器状态。机器状态始终是唯一事实源，Markdown 只展示索引、状态、范围和可操作入口，受控区块之外的用户手写内容原样保留。`记忆总索引.md` 和 `记忆库说明.md` 由记忆生命周期、表情包语义和 Agent Home 自维护分别维护独立受控区块，禁止某个领域整篇覆盖其他投影；核心文档回滚也同步刷新这两个入口。回合 Upload/Artifact/Scratch 清单同样遵守此规则。
- 跨包公共出口：`claude-to-im` 根只暴露 Bridge Application Facade；Runtime 按需使用 `/host`、`/evidence`、`/policy`、`/channel`、`/workspace`、`/runtime-audit`，Web 只使用浏览器安全的 `/architecture`。`npm run check:boundaries` 会拒绝 `*/src/*` 深层导入、Web 跨包源码相对路径、Node-only policy 进入浏览器和 `bridge-core -> runtime` 反向依赖。
- 人类文档同步：共享协议、schema ID、顶层状态字段、项目注册表可见字段或跨包公共出口发生变化时，必须在同一阶段同步 README、`docs/PROJECT-ARCHITECTURE.md`、`docs/DEVELOPMENT-LOG.md`、路线图勾选和必要的 AGENTS 维护规则；文档说明协议职责与入口，不复制运行时动态状态形成第二事实源。
- 回合输入与产物：入站附件进入 `CTI_HOME\runtime\uploads\<sessionId>\<turnId>`，生成物进入 `CTI_HOME\runtime\artifacts\<sessionId>\<turnId>`，会话临时工作目录进入 `CTI_HOME\runtime\workspaces\<sessionId>\<turnId>`。每个目录同步维护机器 JSON 与中文 Markdown 投影，包括 `输入附件清单`、`回合元数据`、`产物清单` 和 `提升记录`。
- 产物提升：工具结果里的真实文件会登记为稳定 `artifactId + SHA-256`；只有 Owner 在当前消息中明确要求写入项目时，Agent 才能输出 `cti-artifact-promote`。动作只接受 `artifactId / targetProjectId / targetRelativePath / expectedSha256`，目标项目必须来自结构化 Registry 且为可写，默认禁止覆盖、越界、符号链接和 Hash 不一致。
- 未归类根文档：记忆库根目录中不属于五个固定入口的 Markdown 会在控制面板显示警告和打开入口，但不会被自动移动、删除或注入知识索引。
- 分区记忆：用户写入 `memory/users/<channel>/<userId>/用户印象.md`，群聊写入 `memory/groups/<channel>/<chatId>/群聊记忆.md`，公共长期事实写入 `memory/long-term/公共长期记忆.md`。
- 旧 `CTI_CODEX_ADDITIONAL_DIRECTORIES` 只保留为诊断值，不再自动挂载，也不再由控制面板修改。

结构化项目注册表示例：

```json
{
  "schema": "codex-im-suite/project-registry/v1",
  "projects": [
    {
      "id": "st4",
      "displayName": "ST4",
      "type": "unity",
      "workspaceRoot": "F:\\unity\\ST4",
      "unityProjectRoot": "F:\\unity\\ST4\\Game",
      "accessMode": "read_write",
      "mcpProfileIds": ["unity-main"],
      "enabled": true
    },
    {
      "id": "codex-im-suite",
      "displayName": "codex-im-suite",
      "type": "node",
      "workspaceRoot": "C:\\Users\\admin\\Documents\\New project\\codex-im-suite",
      "accessMode": "read_write",
      "enabled": true
    }
  ]
}
```

Unity 项目无论命中 `unityProjectRoot` 还是其内部 `Assets`，实际工作区都回到 `workspaceRoot`；读取回合统一按只读挂载，只有写入回合且项目声明 `read_write` 时才允许写。

迁移旧 `data/memory/v2` 前先停止 Bridge，并先预览：

```powershell
npm --workspace packages/bridge-runtime run build
powershell -ExecutionPolicy Bypass -File .\scripts\memory\migrate-memory-layout.ps1 -MemoryRoot E:\cli-md -ReportPath E:\cli-md\reports\记忆迁移预览.json
```

确认报告后再显式应用：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\memory\migrate-memory-layout.ps1 -MemoryRoot E:\cli-md -Apply -ReportPath E:\cli-md\reports\记忆迁移结果.json
```

### 开发缓存和本地版本快照

在开发仓库根目录执行以下命令。前两条显示或创建当前工作树专用的外部目录，第三条用你指定的版本号标记本次未提交改动：

```powershell
node scripts/development-path.mjs scratch
node scripts/development-path.mjs archive
npm run snapshot:dev -- 3.5.0
```

Windows 路径为 `%LOCALAPPDATA%\CodexImSuite\development\<工作树标识>\`。临时构建、验收副本和调试日志放 `scratch`，需保留的前像、候选与回执放 `archive`。历史记录的 `tmp/suite…` 优先按外部 `archive/suite…` 同名查找。旧专用部署仍要求真实仓库内的固定暂存目录；不要把整个 `tmp` 做成链接或整批删除。目录被 Git 忽略不表示可以清除。

快照在 `archive/source-snapshots/<版本号>-<时间>/`。先看 `inventory.md`，按需要取出 `source/` 里的文件，与原项目对比后再恢复；只有生成 `inventory.json` 才算完成。快照只记录 Git 可见的开发改动和未跟踪开发文件；待判断项和删除项仅记状态。它不保存暂存区的独立副本，也不会提交、推送或切换运行版。

开发基线用 `dev/<版本号>` 标签定位，稳定发行保留 `v<版本号>`。本机 Codex 配置、根目录语音联调样本和 `$null` 文件不随源码提交。切换到仍跟踪这些路径或 `release/` 的旧版本时，请用独立工作树，避免旧文件覆盖本地副本。

### 旧上传缓存与测试夹具

清理工作区旧上传缓存或测试夹具时，先生成中文清单和 Hash：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\cleanup-workspace-pollution.ps1 -Target <候选目录>
```

核对清单后使用同一 JSON manifest 执行隔离移动；不会永久删除：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\cleanup-workspace-pollution.ps1 -ApplyManifest <工作区污染清理清单.json>
```

需要撤销时先停止 Bridge，再恢复：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\cleanup-workspace-pollution.ps1 -RestoreManifest <工作区污染清理清单.json>
```

自动 Apply 只接受旧上传缓存、runtime 上传缓存和测试夹具；Unity `Assets`、源码、未知目录和显式用户产物必须保留并单独确认。

## 我该改哪里

默认只改开发版主仓库：

- `C:\Users\admin\Documents\New project\codex-im-suite`

不要把下面目录当成日常源码入口：

- `C:\Users\admin\.codex\skills\claude-to-im`：运行副本，由开发版同步生成。
- `C:\Users\admin\.codex\skills\claude-to-im-core`：运行副本，由开发版同步生成。
- `release/portable`、`release/installer`：发布产物，由打包脚本生成。

面板源码唯一入口是 `apps/control-panel`。旧的 `packages/bridge-runtime/tools/ControlPanel` 和 `packages/bridge-runtime/tools/Installer` 已移除，拿不准时先运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\doctor-suite-targets.ps1
```

Windows PowerShell 5.1 向 Node/Python 等原生程序管道传递中文前，建议先安装并检查当前用户 UTF-8 Profile：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\windows-powershell-utf8-profile.ps1 -Mode Apply
powershell -ExecutionPolicy Bypass -File .\scripts\windows-powershell-utf8-profile.ps1 -Mode Check
```

`-NoProfile` 不会加载该配置；这类命令仍需在命令体内显式设置 UTF-8 编码，或改用 `apply_patch`、UTF-8 文件、Unicode 环境变量或 base64。

开发版面板入口是 `release\artifacts\control-panel\CodexImSuiteControlPanel.exe`，live 面板入口是 `C:\Users\admin\.codex\skills\claude-to-im\dist\control-panel\CodexImSuiteControlPanel.exe`。旧 `ClaudeToImControlPanel.exe` 已退出发布入口。日常模式从工作台进入；专业模式下的“运行”包含工作台、会话、计划任务、服务和系统蓝图。旧 `#extensions` 会进入 Skills，旧节点/执行器地址会进入服务页对应 tab。会话页保留提醒操作，设置页保留记忆整理和归档治理，Memory 只做索引；Skills 页只调用 runtime lifecycle，Prompt 页只展示脱敏只读 Snapshot。

窗口标题显示当前面板来自开发目录、安装目录、便携包还是独立副本。开发版还显示二进制所在的目录名，方便区分同时打开的预览。受管安装版请到更新中心复核版本，开发目标差异用 `scripts/doctor-suite-targets.ps1` 核查。

Control API 默认只监听本机：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\start-control-api.ps1
```

远程服务器查看必须显式提供 token：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\start-control-api.ps1 -HostName 0.0.0.0 -AllowRemote -AuthToken "replace-with-a-long-random-token"
```

然后通过 `http://server:8788/?token=...` 打开同一套面板。远程 token 默认只有 `viewer` 权限；需要运维动作时配置 `CTI_CONTROL_API_AUTH_ROLE=operator`，需要高危动作时配置 `owner`。远程高危命令默认关闭，只有设置 `CTI_CONTROL_API_ALLOW_REMOTE_DANGEROUS=true` 后才允许 Owner 类命令继续进入门禁。

## 目录结构

- `packages/bridge-core`：IM 桥接核心库，包含 Feishu 适配器、消息路由、权限、审计、发送收口。
- `packages/bridge-runtime`：运行时壳层，包含配置、daemon、provider、Codex、本地模型、本地执行器、MCP 桥接。
- `packages/contracts`：Control API、完整/精简 workflow、项目注册表、node agent 和 extension capability 的共享 TypeScript 契约与稳定 JSON schema；浏览器按 `control-api`、`workflow`、`project-registry` 子路径消费，避免把 Node-only 解析实现打入 Web bundle。
- `packages/mcp-picture`：图片能力 MCP。
- `packages/mcp-unity-prefab`：Unity Prefab MCP。
- `packages/mcp-ignis`：Ignis CLI MCP，负责原画、图片、视频、3D 模型生成和结果查询。
- `apps/control-panel`：Windows 中控面板。
- `apps/installer`：Windows 安装器。
- `config/mcp.d`：MCP manifest，面板和注册脚本都从这里发现 MCP。
- Runtime 的 MCP 启停会等待受限控制脚本结果，错误不回显脚本输出；健康检查说明 HTTP 可达、协议资源验证或注册待握手。启动后检查失败会返回失败；停止脚本完成仍需核验服务状态。这些服务控制保护不代表 MCP 已运行在 AppContainer 中。
- `config/skills.d`：随项目备份的 skill manifest。
- `config/plugins.d`：随项目备份的 plugin manifest。
- `config/runtime.d`：内建服务的 runtime manifest，声明服务显示信息、来源路径和 update 策略。
- `config/action-manifests.d`：通用工具动作 manifest，声明 MCP / Unity MCP / shell artifact 等可验证动作；旧 `config/local-agent-tools.d` 只作为兼容 overlay。
- `config/extension-catalog.json`：在线扩展目录的静态种子；控制面板还会叠加动态排行榜源和 `CTI_EXTENSION_CATALOG_URLS` 自定义 URL。
- `extensions/skills`：自定义 skill 的项目内副本。
- `scripts`：启动、注册、构建、打包、发布、同步脚本。
- `release`：portable、installer、zip 等发布产物。

控制面板下载安装到本机的数据不进入仓库，默认落在 `C:\Users\admin\.claude-to-im\extensions`；其中用户 manifest overlay 位于 `extensions\manifests\mcp.d`、`extensions\manifests\skills.d`、`extensions\manifests\plugins.d` 和 `extensions\manifests\action-manifests.d`，会和 `config/*.d` 一起被面板、MCP 注册脚本和 skill 同步脚本读取。

## 当前运行模型

设置页的「测试模型目录」「测试文本推理」「测试工具调用」分别验证三种能力。兼容 API 即使不提供模型目录，也可手动填写模型名并测试推理。文本测试只发送固定短消息；开启流式时会区分收到完整事件流与服务回退普通 JSON。工具测试只有与结束时重新读取的已保存配置一致时才更新能力记录，文本推理不改配置或能力记录。兼容 API 探测与隔离联调都使用当前面板所对应的 Runtime；提示缺少组件时要更新该版本的 Runtime。「检查 Codex API 配置」只做配置校验。共享协议为 `cti-model-api-probe/v2`，边界见 [项目架构](docs/PROJECT-ARCHITECTURE.md)；实际任务仍须有真实工具与产物证据。

已有 API 密钥时，更换服务或编辑保存的地址前，请在密钥下拉框选「设置新值」或「清除」；只切换同一服务里的模型可沿用原密钥。「清除」用于本次无密钥测试，只有点保存才清除原配置。

设置页「本地 AI 整理」只把主动填写的风格要求发送给已保存的本地模型 API。返回的草稿可以编辑，点「保存整理结果」后才写入配置。

执行器和模型分层配置：

- 本机「设置 → 执行器与模型」维护当前机器人的启用列表 `CTI_ENABLED_EXECUTOR_IDS` 和默认值 `CTI_DEFAULT_EXECUTOR_ID`。多选使用 `codex`、`deepseek-harness`、`mavis-agent`、`claude-cli`。未设置列表时保留旧版行为。多个执行器之间不做自动切换。
- Codex 的模型来源由 `CTI_CODEX_MODEL_SOURCE` 控制，本地 API 使用 `CTI_LOCAL_AI_*`，外部 API 使用 `CTI_CODEX_BASE_URL`、`CTI_CODEX_API_KEY`、`CTI_CODEX_MODEL`、`CTI_CODEX_PASS_MODEL`。以下选项只作用于 Codex。
- 本地 API 通过同一 provider registry 接入：`ollama / lmstudio` 使用 Codex OSS CLI，`vllm / openai-compatible / custom` 使用 Chat Completions 或显式配置的 Responses，复用 Runtime JSON 工具循环及产物交付。旧本地兜底键不会把手动选择改成官方 Codex。外部 Codex SDK 来源使用独立配置。
- 本地 API 的目录/文件读取、明确工具类任务和产物类任务支持 JSON 工具协议：runtime 会先对可安全推断的只读目标、用户原文明示命令、`config/action-manifests.d` 注册的 MCP / Unity MCP 动作或 `shell_artifact` 产物工具生成确定性工具计划；旧 `config/local-agent-tools.d` 只作为兼容 overlay 读取。模糊请求会把可用 MCP 工具 schema 与工具目录注入给本地模型，让模型自己输出 `tool_request`，并在真实 `tool_result` 后继续规划下一步，最多执行多步工具循环。随后统一按 `requiredToolFamilies` 校验允许工具目录和路径 / cwd / MCP manifest / 产物路径，执行 `list_dir/read_file/search_files/shell/shell_artifact/mcp_call/unity_mcp_execute_code`；MCP、Unity MCP 和 artifact 任务不能绕到普通 shell 假完成。处理期间 bridge-core 会按回复表面选择 Feishu CardKit streaming card：工具链展示当前一步用户可见处理动作，轻量聊天和表情包优先使用轻量 reply surface / prompt profile，必要时只短暂显示“正在回复…”。这些等待态内容只用于卡片，不写入最终回复或会话历史。工具完成后，同一张 streaming card 会关闭流式模式并替换为结果正文优先、底部附状态 / 来源 / 工具轨迹 / 耗时 / 当前模型 / 输入输出 token 的结果卡；最终回复会读取设置页保存的回复风格 `CTI_REPLY_STYLE_HINT`，按该语气生成结果优先的 Markdown/`cti-final`，不再强制固定“处理思路 / 执行结果”模板，也不暴露隐藏推理链、协议 JSON 或原始 MCP 返回。工具结果里出现真实存在的本地图片或文件路径时，会自动封装为 `cti-final.images/files` 交给 Feishu 附件链路发送，而不是只回复路径文本。Workflow 会显示 `JSON 工具协议已满足`、工具计数、具体工具名、shell exitCode 和耗时。
- 自动切换由 `CTI_CODEX_ROUTING_MODE=auto_failover` 和 `CTI_CODEX_API_FALLBACK_CHAIN` 控制，默认推荐 `local_api,external_api`；官方 Codex 只有显式加入自动链或手动选择官方时才会被调用，避免意外消耗付费流量。
- 附件收集只接收成功产物工具的实际输出；目录、搜索和文件读取返回的源路径不会自动发送，失败工具也不会贡献附件。
- 对 `git status`、当前分支、最近提交、暂存区内容、读取文件和搜索文本这类只读固定动作，Codex 模型来源失败后允许走 runtime 自己的受控工具补执行；这不是本地模型直答，也不会用于写入或 Unity/Blender/MCP 多步任务。
- bridge 的 Codex 会话默认使用独立 `CTI_CODEX_HOME`，只同步认证和受控共享资源，不继承桌面全局 `mcp_servers.*`；个人 skills 会保留正常项，但默认过滤会绕过 memory v3 的旧 `github-memory-protocol`，可用 `CTI_CODEX_BLOCKED_SKILLS` 追加禁用 skill。明确记忆请求由受控 memory v3 预检处理，旧短超时会提升到 30 秒，分类超时会进入无工具 `response_only` 回合并明确说明未保存，不会写入 `C:\Users\admin\.codex\memory`。bridge 会保留健康的 Codex 状态数据库，只有诊断确认不兼容时才使用 `CTI_CODEX_RESET_STATE=true` 显式重置，避免每轮回填历史造成分类器锁死。如确实要继承全局 MCP，可显式设置 `CTI_CODEX_INHERIT_GLOBAL_MCP=true`。
- live 同步会校验运行副本里的 `@openai/codex-sdk` 版本，避免 package 已更新但 live `node_modules` 仍停在旧 Codex CLI，导致新旧 `CODEX_HOME` 状态库迁移不兼容。
- 每轮回复都会记录执行证据；如果模型声称已生成图片、创建文件、执行命令或完成 Unity/MCP 当前状态检查，但没有成功工具记录，或 `cti-final` 声明的本地文件路径不存在，bridge 会在发送前改成“未完成”并提示已拦截可能的假完成。若 provider 没有返回任何可展示最终文本，Feishu 最终卡片也会显示“未完成：模型没有返回可展示结果。”，不会只留下空白完成状态。
- `hybrid` 模式下 MCP 状态、工具和可用性询问默认先走 Codex；只有 `local_only` 或 Codex 不可用后才使用本地 MCP 动态状态兜底，不再返回硬编码入口列表。
- 原画、生成图、视频、模型等 Ignis 生成请求可走 Ignis MCP 快路径；`local_only` 模式下也允许提交和查询 Ignis 任务。
- Ignis 模型请求如果明确要求拆成 FBX/贴图，会在下载 GLB 后调用 Blender 导出脚本，并通过 `cti-final.files` 回传可上传文件。
- 本地模型只作为 Codex agent 的可选模型来源、轻量 prompt profile、模型能力检测和少数内部测试/整理入口使用；普通飞书消息不再绕过 agent 生成独立最终回复。本地轻量路由的当前 decision 名称为 `use_local_profile`，旧 `answer_local` 只作为历史 payload 兼容输入。
- 记忆关键词不再触发快捷最终回复；明确回忆/搜索类请求和符合记忆键形态的短问题会先做通用记忆规划与结构化检索。`quality=high` 的高置信结构化命中会作为 `high_confidence_evidence` 注入 agent system prompt，由 agent 按当前问题整理最终回复；关系图候选和其他低确定性结果只注入主执行链。
- 自然语言计划任务不走 provider 前关键词快路：Agent 必须区分固定通知、动态 Agent turn 和受控工具。周期任务输出 `cti-scheduled-task`；单次低风险提醒可输出 `cti-reminder` 或使用 `/remind`，随后由统一 Scheduled Task Host 创建。没有 Host success 时不能声称已创建，Codex 也不能自行写 Windows 计划任务或直接调用飞书 API 伪装完成。
- 权限主数据是 `C:\Users\admin\.claude-to-im\data\permissions.json`；面板会继续兼容并同步 `CTI_*_ALLOWED_USERS` 和 `CTI_*_OWNER_USERS`。

## 关键命令

校验扩展 manifest 和 runtime manifest：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\validate-extension-manifests.ps1
```

该校验会拦截缺少 `cwd` 的 MCP manifest；MCP 启动、健康检查、列工具和调用工具也会使用同一工作区边界，不允许通过省略 `cwd` 绕过路径门禁。

`runtime-manifest/v1` 当前用于 `service.bridge`、`service.codex`、`service.feishuCli`、`service.localLlm` 和 `tool.larkCli`。其中 `service.codex` 通过 `npm_global_package` 更新 npm 全局 `@openai/codex`；`tool.larkCli` 通过同一通用模板维护官方 `@larksuite/cli`，控制面板用它执行群列表、消息/成员查看、资源下载、测试发送和受控撤回等人工平台操作。`service.feishuCli` 保留兼容 id，但显示为 Bridge Skill 更新单元，只按安装来源自动判定走 Git 仓库拉取、复制版重装或开发版 `suite -> live skill` 同步。官方 CLI 不接管 FeishuAdapter 的 WS、OAuth、@ 判断、自动回复或 Agent 主链，也不得启动 `event consume` 与 live Bridge 竞争。复制安装会写入 `.cti-install.json` 保存来源元数据；来源未知时面板会禁用自动更新并说明原因。

控制面板能力区支持三层在线目录、HTTPS URL 预览和本机状态展示。Skills 页按 Registry 展示已安装、草稿、能力目录和审批队列，并遵守官方精选需用户确认、白名单低风险可自动处理、未知/高风险需 Owner 的规则；MCP、模型和 Plugin 分别保留原有动作。飞书 Owner 仍可用 `/ext search <关键词>`、`/ext install <关键词或id>`、`/ext remove <id>` 进入统一受控链路。精选目录写入：

模型与插件页的本地工具模型候选包括 `qwen3-coder-next:latest`、`qwen3-coder-next:q4_K_M`、`qwen3-coder:30b`、`qwen3-coder:30b-a3b-q4_K_M`、`qwen3-coder:30b-a3b-q8_0`、`qwen3:14b`、`qwen3:30b`、`qwen3:32b`、`qwen2.5:32b`；安装后可在设置页“本地 API -> 已安装模型”下拉中选择并“应用并重启”，也仍可手动输入任意 Ollama 模型名。页面会把 Ollama `/api/tags` 中已安装但不在目录里的模型补成“本机已安装”条目，支持直接使用或 `ollama rm` 卸载。默认 `qwen2.5-coder:7b` 只作为文本 / 总结能力基线，不宣称稳定工具执行能力。

```powershell
CTI_EXTENSION_CATALOG_URLS=https://example.com/codex-im-suite/catalog.json
CTI_EXTENSION_CATALOG_DYNAMIC_PROVIDERS=npm,pypi,github,huggingface,ollama,mcp_registry
CTI_EXTENSION_CATALOG_DYNAMIC_TOP_N=5
CTI_EXTENSION_CATALOG_DYNAMIC_REFRESH_HOURS=24
```

构建全部 package 和面板：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\build-packages.ps1
```

控制面板采用 WinForms 宿主 + WebView2 + React/Vite 前端。`build-packages.ps1` 会先构建 `apps/control-panel/web`，再发布桌面壳；如果本机缺少 WebView2 Runtime，面板启动时会显示安装提示。当前主界面支持日常与专业模式、工作台、可操作系统蓝图、机器人架构、Prompt Snapshot、Memory/Skill 索引、统一运行单元动作、计划任务状态与历史、会话详情抽屉、面板自重启，以及随窗口宽度自动重排导航、列表、详情区和设置表单。支持计划任务暂停、恢复和删除；Bridge 在线并提供计划任务控制时，还可立即运行已启用的任务或取消正在执行的实例。立即运行不改下次计划时间；进入投递后不能撤回。面板确认的是请求已受理，结果请看运行历史。“仅重试投递”仍保持禁用。

打包 portable 和 installer：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\package-release.ps1
```

`release/` 是本机生成目录。要在下次打包前保留这一批文件，运行 `npm run archive:release`。命令只复制便携 ZIP、便携版指纹和完整安装目录（含载荷），在 `archive/release-artifacts/<批次>/<时间和随机后缀>/` 保存独立副本。核对 `manifest.json` 中的相对路径、大小和 SHA-256；没有清单的副本不完整。此操作不构建、不上传、不更新运行版。历史提交中的 ZIP 仍可能需要 Git LFS。

完整 Windows 发布要求 Runtime 带齐 daemon、两个模型与隔离诊断入口、隔离 MCP worker 和原生 Host 的发布文件。portable、installer 和完整 live 同步都会在覆盖已有目标前检查输入；缺件请重建 Runtime 后再打包。仅同步面板不会更新 Runtime。

手动选择兼容 HTTP API 时，便携包的 Runtime 不需要安装 Claude 或 Codex SDK；使用各自 SDK 的模式仍需对应依赖。Windows AppContainer 仍需要随包发布的隔离 Host 和本机 .NET。

独立检查开发版、live skill、portable 和 installer payload 是否分叉：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\test-release-fork-health.ps1 -Mode BackupPublish -FailOnFork
```

本机备份发布到当前分支：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\publish-backup.ps1
```

该入口会构建开发版、同步 live skill、组装 release、生成摘要、提交并推送当前分支。它用于个人运行副本备份，不作为 `main` 主干门禁。

发布链路会在打包后执行分叉体检，比较关键文件 hash、manifest、构建时间、来源 commit 和 `.suite-release.json` 指纹；发现开发版、live skill、portable 或 installer payload 漂移时会中止，不会继续提交或推送。覆盖发布产物、portable、installer 或 live skill 前，脚本默认会自动结束目标目录内正在运行的进程后继续更新；如果需要保留旧的阻断行为，可传 `-NoForceUpdate` 或设置 `CTI_RELEASE_FORCE_UPDATE=false`。

主干发布预检：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\prepare-main-release.ps1
```

该入口会校验扩展协议、检查架构文档、构建、打包、执行 portable / installer payload 分叉体检并生成发布摘要；不会同步 live skill，也不会自动 `git commit`、`git push` 或打 tag。确认 release notes 后再手动提交，并用 `v0.2.0` 这类 tag 标记稳定发行。

主干发行打标签：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\create-main-release-tag.ps1
```

该入口只允许在干净工作区打当前 suite 版本 tag，默认要求位于 `main`；如需在 release 分支试跑，必须显式加 `-AllowNonMain`。

同步项目内 skills 到本机 Codex：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-suite-skills.ps1
```

注册 MCP 到 Codex：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\register-external-mcps.ps1
```

检查 Ollama：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\local-llm\healthcheck-local-llm.ps1
```

首次使用默认模型：

```powershell
ollama pull qwen2.5-coder:7b
```

旧记忆规则归档 dry-run：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\memory\archive-legacy-rules.ps1
```

记忆候选与归档中心：

```powershell
# 查看三层数量；list-confirmed / list-candidates / list-archives 可分别列出
node .\packages\bridge-runtime\dist\memory-item-cli.mjs status --memory-root E:\cli-md

# 旧 tentative 只生成审核清单，不写文件
node .\packages\bridge-runtime\dist\memory-item-cli.mjs migrate preview --memory-root E:\cli-md --output "$env:TEMP\codex-im-suite-memory-candidate-migration.json"

# 审核清单后，必须先停止 Bridge 和记忆 watcher，再应用同一 manifest
node .\packages\bridge-runtime\dist\memory-item-cli.mjs migrate apply --memory-root E:\cli-md --manifest "$env:TEMP\codex-im-suite-memory-candidate-migration.json"
```

Memory 页直接提供“已确认 / 候选收件箱 / 已归档”三个入口。候选不进入主索引和默认 Prompt；确认、归档、还原、永久删除统一通过 runtime CLI，控制面板不直接改 JSON/Markdown。机器 state、源 Markdown、`记忆总索引.md`、`记忆库说明.md` 受控区块和 `记忆归档索引.md` 同事务更新，任一人类文档写入失败会整体回滚。

表情包语义进化与回滚：

```powershell
# 查看 revision 状态和人类档案同步状态
node .\packages\bridge-runtime\dist\sticker-semantic-cli.mjs status --memory-root E:\cli-md

# 默认只生成迁移清单，不修改旧 stickers.json
node .\packages\bridge-runtime\dist\sticker-semantic-cli.mjs migrate preview --memory-root E:\cli-md --output "$env:TEMP\codex-im-suite-sticker-semantic-migration.json"

# 审核清单后，先停止 Bridge 和记忆 watcher，再应用同一 manifest
node .\packages\bridge-runtime\dist\sticker-semantic-cli.mjs migrate apply --memory-root E:\cli-md --manifest "$env:TEMP\codex-im-suite-sticker-semantic-migration.json"
```

迁移只把 `vision/manual` 可信语义生成 confirmed baseline；旧自由文本 `avoidWhen` 转为 trial 结构化规则，`userAnnotation` 仍不进入可发送主语义。真实发送成功后才记录 delivery evidence，原生 reply/reaction 只绑定同 chat 的已记录 outbound message。机器 revision、版本、feedback ledger、`表情包语义档案.md`、`记忆总索引.md` 和 `记忆库说明.md` 同事务更新；控制面板通过 runtime CLI 接受、拒绝、回滚、人工编辑、归档、还原和永久删除，不再直接写 `stickers.json`。

历史乱码扫描和修复入口：

```powershell
# 只扫描 CTI_HOME 和记忆仓库里的典型 mojibake
powershell -ExecutionPolicy Bypass -File .\scripts\repair-history-mojibake.ps1

# 应用修复，自动写入回滚 manifest，并重建 knowledge/reminders 索引
powershell -ExecutionPolicy Bypass -File .\scripts\repair-history-mojibake.ps1 -Apply

# 按 manifest 回滚
powershell -ExecutionPolicy Bypass -File .\scripts\repair-history-mojibake.ps1 -Restore C:\Users\admin\.claude-to-im\backups\mojibake-repair\<stamp>\manifest.json
```

修复器会扫描 `data\messages`、`data\message-archives`、`data\feishu-history`、Feishu/记忆相关索引、记忆 Markdown，以及记忆仓库 `data\im` / `data\projects` 下的长期 JSON 资产，识别典型 UTF-8 被 GBK、Latin-1 或替换字符错读后的文本。运行时的 Feishu 历史检索、Markdown 知识索引和待办提醒派生也会先修复或跳过仍无法确认的坏文本，避免继续把乱码喂给 Codex 记忆上下文、表情包语义或提醒推送。

待办主动提醒默认关闭。启用前，记忆 Markdown 里的待办需要带来源会话和提醒时间，例如：

```markdown
---
channelType: feishu
chatId: oc_xxx
displayName: 项目群
---

待办: 整理方案 @2026-04-29 18:30 状态: 未完成
```

配置入口：

```powershell
CTI_TODO_PUSH_ENABLED=true
CTI_TODO_PUSH_CHANNELS=feishu
CTI_TODO_PUSH_POLL_MS=60000
CTI_TODO_PUSH_WINDOW_MS=300000
```

运行时会从 `.cti-index\knowledge.json` 派生 `.cti-index\reminders.json`，并用 `.cti-index\reminder-state.json` 记录已发送、失败、跳过和完成状态，避免重复推送。来源会话无法确认、状态不是未完成或缺少提醒时间的待办不会发送，只会在面板“记忆”页标注原因。飞书提醒优先发互动卡片，用户点击“完成”后会走 `card.action.trigger` 回调更新本地 Markdown 和状态文件；面板也提供同一套完成入口。managed memory 条目统一进入三层生命周期：confirmed 可归档，candidate 可确认或归档，archive 可还原或永久删除；归档内容不会进入知识索引，整理草稿应用前仍会检查索引时间戳，防止旧草稿批量改动新索引。

## 统一计划任务

打开中控 **计划任务**，找到对应计划，点一次 **恢复**。显示“已启用”后看下次运行时间即可。若其他窗口已改过任务，面板会重新读取状态；提示未核实时请先刷新。“上次失败”是历史结果，不表示当前仍暂停。恢复不会立即运行，过期的时段按原计划规则跳过。

已有的飞书群 **互动打卡** 可以恢复。到点后，在原群的卡片上点击打卡按钮才会记入本轮，同一人重复点击只记一次。名称相近的 **固定通知** 是另一条计划；如果只需要打卡卡片，请保持普通通知暂停。这项兼容不开放通过聊天新建互动打卡。

飞书自然语言示例：

```text
定个任务，每个工作日早上十点半给我发一下每日的单子。
每天 18:00 提醒我提交日报。
```

第一条会创建 `cron 30 10 * * 1-5 + Asia/Shanghai` 的动态 `agent_turn`；第二条属于固定 `notify`。单次低风险提醒继续兼容：

```text
/remind 10分钟后 看电脑
/remind 2026-04-29 19:42 看电脑
```

运行态和配置：

```powershell
CTI_SCHEDULED_TASKS_ENABLED=true
CTI_SCHEDULED_TASKS_POLL_MS=15000
CTI_SCHEDULED_TASKS_MAX_CONCURRENT_RUNS=4
CTI_SCHEDULED_TASKS_FAILURE_ALERT_AFTER=3
CTI_SCHEDULED_TASKS_FAILURE_ALERT_COOLDOWN_MS=3600000
```

任务定义、状态、运行记录、隔离区和迁移清单统一位于 `CTI_HOME\data\scheduled-tasks`。当前调度 tick 仍按安全串行方式执行；`MAX_CONCURRENT_RUNS` 和连续失败告警配置已经保留，但并发与主动告警尚未开放为完成能力，面板和文档不把它们伪装为已生效。

CLI 示例：

```powershell
node .\packages\bridge-runtime\dist\scheduled-task-cli.mjs status --json
node .\packages\bridge-runtime\dist\scheduled-task-cli.mjs list --json
node .\packages\bridge-runtime\dist\scheduled-task-cli.mjs history <taskId> --json
```

旧 `data\todos\direct-reminders\*.md` 只读兼容。迁移默认 dry-run，不写 Store：

```powershell
node .\packages\bridge-runtime\dist\scheduled-task-cli.mjs migrate-direct-reminders --memory-root E:\cli-md --json
```

审核 `create / skip / blocked` 后先停止 Bridge 和记忆 watcher，再显式加 `--apply`。Apply 会重新校验 source hash、备份旧文件、冲突不覆盖，并记录迁移清单；新提醒不再写入记忆 Markdown。

飞书云文档读取默认支持 Docx、Sheets 和 Base/多维表格。bridge 会先用应用 `tenant_access_token` 读取；只有在原私聊中，应用身份无法访问且当前任务确实需要读取发起人的私有资源时，才给该发起人发送飞书 OAuth 登录卡片，使用该用户自己的文档权限读取内容。普通消息、原生 @、reply、reaction、sticker 和机器人卡片继续走 bot 长连接，不向普通用户索权。不使用 owner 代读，也不自动替用户加权限。应用 token 首试不需要公网回调；用户 OAuth fallback 支持公网回调模式，也支持无公网的手动 code/state 回传模式。飞书开放平台需要给应用申请只读权限：

```powershell
CTI_FEISHU_GRANTED_SCOPES=im:message,im:message:receive_v1,im:resource,im:message.group_msg,im:message.reactions:write_only,im:message.reactions:read,cardkit:card:write,cardkit:card:read,im:message:update,docx:document,docx:document:readonly,drive:drive,drive:drive:readonly,offline_access,sheets:spreadsheet:readonly,sheets:spreadsheet:read,bitable:app:readonly,base:table:read,base:field:read,base:record:retrieve
CTI_FEISHU_OAUTH_MODE=manual
CTI_FEISHU_OAUTH_PUBLIC_BASE_URL=https://bot.example.com
CTI_FEISHU_OAUTH_MANUAL_REDIRECT_URI=http://127.0.0.1:17321/feishu/oauth/callback
CTI_FEISHU_OAUTH_CALLBACK_PATH=/feishu/oauth/callback
CTI_FEISHU_OAUTH_CALLBACK_PORT=17321
CTI_FEISHU_OAUTH_SCOPES=offline_access,docx:document:readonly,sheets:spreadsheet:readonly,bitable:app:readonly
CTI_FEISHU_CLOUD_MAX_CHARS=80000
CTI_FEISHU_CLOUD_MAX_ROWS=500
CTI_FEISHU_CLOUD_MAX_RECORDS=500
CTI_FEISHU_CLOUD_MAX_SHEETS=5
```

`CTI_FEISHU_GRANTED_SCOPES` 是本地记录“已经在飞书开放平台开通并发布过的权限”的诊断清单，不是密钥，也不会替应用自动开通权限；Owner 可以在飞书里发 `/feishu` 查看当前能力矩阵、应用 token 直读能力、OAuth fallback 请求 scope 和声明的权限缺口。后台新增权限、事件或回调后，必须创建版本、管理员审核发布，并重启 bridge；`admin:app.*` 应用管理员权限只能用于管理员身份诊断，不能替代云文档、消息、卡片、成员或资源 API scope。OAuth 使用飞书官方授权页 `https://accounts.feishu.cn/open-apis/authen/v1/authorize`、PKCE 和当前 Token 端点 `https://accounts.feishu.cn/oauth/v3/token`；授权页、Token 换取和刷新都只携带当前任务需要的规范化 scope。自定义治理层按飞书 sender 身份隔离加密 token 和 state；同一用户、同一组 scope 的并发或重复任务只发送一张授权卡，后续任务合并到同一授权请求，成功后按原消息逐个恢复并记录审计。`CTI_FEISHU_OAUTH_MODE=manual` 时不需要公网入口，bridge 会启动本机 `127.0.0.1:${CTI_FEISHU_OAUTH_CALLBACK_PORT}` 回调监听；如果用户在运行 bridge 的同一台 Windows 机器浏览器里完成授权，会自动回调、保存 user token、回复“已收到，正在处理中。”并续跑等待任务。如果用户在手机或另一台电脑打开授权页，`127.0.0.1` 指向用户自己的设备，无法自动连到 bridge，此时需要把浏览器地址栏里的完整 `code/state` 回调 URL 复制回飞书，bridge 会走同一套校验和续跑逻辑。callback 模式才需要 `CTI_FEISHU_OAUTH_PUBLIC_BASE_URL + CTI_FEISHU_OAUTH_CALLBACK_PATH`，且必须和飞书应用后台登记的 OAuth redirect URI 一致。用户 token 保存在 `C:\Users\admin\.claude-to-im\data\feishu-oauth-tokens.json`，Windows 下使用 DPAPI 加密。

本轮权限映射按飞书开放平台服务端 API 文档整理：Docx 读取走 `docx/v1/documents/:document_id/raw_content`，Sheets 先 `sheets/query` 再读范围，Base 读取 tables / fields / records。遇到 401/403 或飞书权限错误码时，bridge 会同时提示“用户没有文档访问权限”和对应 API 所需 scope，避免只给 404/空总结。若已有 user token 因新开通 Sheets/Drive scope 而过期失配，bridge 会重新发送授权卡片刷新 token；刷新后仍失败才按文档权限或开放平台权限阻断处理。

Token 存储按“用户 + scope grant”选择最小覆盖项；同一用户的 Docx、Sheets、Base 授权可以并存，不会因后一次授权覆盖前一份 Token。旧版以 userId 为唯一键的 Token 文件仍可读取，下一次成功授权后会迁移到 grant 格式。

启动 Ignis MCP：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\launch-ignis-mcp.ps1
```

Ignis CLI 配置只放在本机 `C:\Users\admin\.ignis\config.json`，不进入仓库、release 包或日志。项目内只保存 skill 和 MCP wrapper。

大文件下载链路：

```powershell
# 超过飞书 30MB 限制时，优先创建飞书云文档并把文件作为附件挂进去，再回文档链接
CTI_ARTIFACT_UPLOAD_MODE=feishu_docx
CTI_FEISHU_DOCX_LINK_SHARE_ENTITY=tenant_readable
CTI_FEISHU_DOCX_EXTERNAL_ACCESS_ENTITY=closed

# 备用方案：复制到公网目录并回下载链接
# CTI_ARTIFACT_UPLOAD_MODE=local_http
# CTI_ARTIFACT_PUBLIC_BASE_URL=https://files.example.com
# CTI_ARTIFACT_PUBLIC_DIR=C:\artifact-publisher\public
# CTI_ARTIFACT_PUBLIC_SUBDIR=bridge-artifacts
```

手动拆分 GLB 为 FBX 和贴图：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\export-glb-asset-package.ps1 -SourceGlb "C:\path\to\model.glb"
```

检查架构文档是否需要同步：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\update-architecture-docs.ps1
```

## 运行版同步

当前 live skill 仍位于：

- `C:\Users\admin\.codex\skills\claude-to-im`
- `C:\Users\admin\.codex\skills\claude-to-im-core`

仓库里的源码是主版本。需要更新 live 版本时，使用：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\sync-live-skill.ps1
```

该脚本方向固定为“开发版 suite -> live skill”。如确实需要从 live 救回改动，使用 `scripts/import-live-to-suite.ps1 -Apply`，不要把它接入发布流程。

同步脚本会先构建 `packages/bridge-core` 和 `packages/bridge-runtime`，再复制源码和 `dist` 到 live，避免 live bridge 继续运行旧 bundle。

仅修复控制面板且需要保留当前 Bridge/runtime 时，可使用窄同步模式：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\sync-live-skill.ps1 -ControlPanelOnly
```

`-ControlPanelOnly` 只构建控制面板 Web 与桌面发布目录；构建成功后才更新 live 面板，保留 Bridge、core、runtime 和 WebView2 用户数据。部署会在系统临时目录保留旧面板回退副本，并写入 `control-panel-deployment-receipt.json` 的独立内容哈希回执，不更新全量 live `.suite-release.json` 指纹。默认不带该参数的同步流程保持完整 suite -> live 行为。

经哈希复核的预制面板可加装固定的只读凭证状态 CLI，用于「MCP → MCP 详情」自动显示凭证状态。这种窄同步不安装凭证录入 CLI，也不会启用 TAPD 或更新常驻 Bridge。

开发版与 live 已分叉时，互动打卡查询纯策略可用 `scripts/sync-live-skill.ps1 -ScheduledTaskReadPolicyOnly` 先构建并生成备份/候选 plan；通过 live `scripts/daemon.ps1 stop` 停止 Bridge 后，再运行同一同步入口并加 `-PreparedReadPolicy <plan.json>` 应用，最后单独 `start` 并验收。该模式只替换指定策略、runtime 中的同模块和已验证 Manager 的打卡最终输出接线，验证基线 hash、失败回滚，保留其他 live 功能与全量发布指纹；详情见[统一计划任务架构](docs/PROJECT-ARCHITECTURE.md#24-统一计划任务)。

Codex 原生图片漏发的已审核五文件计划使用 `scripts/sync-live-skill.ps1 -NativeImageArtifactsOnly -PreparedNativeImages <plan.json>`；停止 Bridge/supervisor 后应用，成功后单独启动并检查飞书连接。该模式保留其他 live 功能和全量发布指纹，以 `native-image-deployment-receipt.json` 记录本次范围。

飞书发送格式与 CLI 最小权限提示的分叉修复使用 `scripts/sync-live-skill.ps1 -FeishuPresentationOnly` 生成固定范围的审核计划，再通过同一入口加 `-PreparedFeishuPresentation <plan.json>` 应用；Apply 前停止 Bridge/supervisor，成功后单独启动。克隆机器人需复用同版卡片渲染代码和发送入口，仅复制提示词不能保证同样布局。专用交互卡保留各自用途，没有真实运行摘要的消息不补造执行页脚。

记忆分类误接管普通任务的分叉修复使用 `scripts/sync-live-skill.ps1 -MemoryIntentRoutingOnly` 准备固定五文件计划，停止 Bridge/supervisor 后加 `-PreparedMemoryIntentRouting <plan.json>` 应用，再单独启动验收。计划校验、备份及回执见[架构说明](docs/PROJECT-ARCHITECTURE.md)。

设置页提供“自动识别可用模型”和手动刷新，可按已保存的模型来源选择真实候选，也保留手动输入。受管运行版以更新中心的组件核验为准。

发布脚本会先构建开发版，再同步 live、组装 portable 和 installer，并用 `test-release-fork-health.ps1` 阻断“开发版”“运行版”和“打包版”漂移。

## GitHub

仓库地址：[dddfuxi/codex-im-suite](https://github.com/dddfuxi/codex-im-suite)

分支定位：

- `main`：稳定产品主干，只保留可复现源码、通用扩展协议、默认示例和文档。
- `codex/dev`：日常集成分支。
- `codex/<topic>`：功能分支前缀。

合入 `main` 前应完成构建、测试、扩展 manifest 校验、架构文档检查、发布摘要和疑似密钥扫描。个人 live skill 更新可以更频繁，但只从已验证的开发版同步，不反向覆盖主干。
