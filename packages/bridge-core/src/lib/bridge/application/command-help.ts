import { getSlashCommandRequiredRole } from '../agent-architecture.js';

const COMMANDS: readonly [string, string][] = [
  ['/start', '查看使用说明'],
  ['/new [project_or_path]', '创建新会话；切换项目需要 Owner'],
  ['/bind <session_id>', '飞书仅可切回本人原私聊的会话'],
  ['/panel', '飞书本人私聊中控：模型、会话、扩展、设置与计划'],
  ['/models', '查看、切换模型或调整推理强度'],
  ['/skills', '查看与管理技能'],
  ['/mcp', '查看与管理 MCP 服务'],
  ['/plugins', '查看与管理插件'],
  ['/settings', '查看与调整中控设置'],
  ['/cwd <project_or_path>', '切换工作区；需要 Owner'],
  ['/mode plan|code|ask', '切换会话模式'],
  ['/status', '查看当前状态'],
  ['/whoami', '查看当前平台身份'],
  ['/feishu', '诊断飞书权限和平台能力'],
  ['/docs', '查看已生成文档'],
  ['/projects', '列出已注册工作区'],
  ['/access', '在本人飞书私聊核对项目权限和操作入口'],
  ['/pull', '在本人飞书私聊申请一次 Git 快进拉取'],
  ['/changes preview|approve|apply|status|reconcile', '在飞书私聊审阅、写回隔离变更、查看状态或核对恢复回执'],
  ['/mcp-credential delegate|revoke|repair|rotate|status <服务>', '飞书 Owner 私聊授权、撤销或维护指定服务的凭证绑定'],
  ['/sessions', '飞书 Owner 私聊查看、切换或新建本人会话'],
  ['/remind 10分钟后 内容', '创建低风险单次提醒'],
  ['/ext search|install|remove <关键词或URL>', '管理扩展；安装和移除另行检查权限'],
  ['/inspect', '飞书本人私聊只读巡检电脑'],
  ['/authstatus', '在原飞书私聊查看自己的授权续办状态'],
  ['/authcancel', '在原飞书私聊取消自己的待续任务'],
  ['/stop', '停止当前任务，并取消本私聊中自己的待续任务'],
  ['/perm allow|allow_session|deny <id>', '处理权限请求；副作用操作需要 Owner'],
  ['/help', '查看此帮助'],
];

/** Presentation consumes the role registry; it never grants command authority. */
export function buildBridgeCommandHelpLines(): string[] {
  return [
    'Codex IM Suite 使用说明',
    '',
    '发送消息即可与当前配置的 Agent 交互。',
    '',
    ...COMMANDS.map(([command, description]) => {
      const role = getSlashCommandRequiredRole(command);
      return `${command} - ${description}${role ? `（至少 ${role === 'owner' ? 'Owner' : 'Operator'}）` : ''}`;
    }),
    '1/2/3 - 当前仅有一项待审批时，可在支持的平台快捷回复；仍检查操作权限。',
  ];
}
