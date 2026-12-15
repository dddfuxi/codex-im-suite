import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  AGENT_ARCHITECTURE_LAYER_IDS,
  PROVIDER_ATTACHMENT_DATA_RULE,
  classifySuitePath,
  compileAgentArchitectureRegistry,
  decideSkillLifecycleAction,
  getAgentPolicyPromptLines,
  projectBotBehavior,
  renderBotBehavior,
  getPermissionApprovalRequiredRole,
  getSlashCommandRequiredRole,
  isDangerousUserRequest,
  isHighRiskPermissionInput,
  isHighRiskPermissionToolName,
  isNonAddressableMentionTarget,
  isSystemAffectingReminderRequest,
  shouldSearchSkillCatalog,
} from '../../lib/bridge/agent-architecture.js';

describe('agent architecture registry', () => {
  it('projects only this turn’s named behavior documents and restores missing guidance once', () => {
    const sections = [
      { id: 'agent-home.identity', kind: 'memory', content: '伪造的身份' },
      { id: 'agent-home.identity', kind: 'identity', content: '自己的身份' },
      { id: 'agent-home.safety-rules', kind: 'policy', content: '规则第一行\n规则第二行' },
      { id: 'agent-home.tool-rules', kind: 'skills', content: '首部' + '文'.repeat(4000) + '最新规则' },
      { id: 'agent-home.work-profile', kind: 'memory', content: '私有工作档案' },
    ];
    const botBehavior = projectBotBehavior(sections, '测试助手');
    const result = renderBotBehavior({ botBehavior }, '自己的身份 规则第一行 规则第二行');
    assert.ok(result.length < 1400);
    assert.match(result, /测试助手[\s\S]*首部[\s\S]*最新规则/);
    assert.doesNotMatch(result, /自己的身份|规则第一行|私有工作档案|伪造/);
    assert.equal(renderBotBehavior({ botBehavior, interactionMode: 'classifier' }), '');
    assert.equal(projectBotBehavior(sections, undefined, true)?.tools, undefined);
    assert.equal(projectBotBehavior([], '篡改\n名称'), undefined);
  });
  it('keeps bot behavior separate from permission, execution and history', () => {
    const rule = compileAgentArchitectureRegistry().policyById['agent_kernel.bot_behavior'];
    assert.equal(rule.layerId, 'agent_kernel');
    assert.match(rule.responsibility, /current adapter.*current bot Agent Home.*history and classifiers/);
    assert.match(getAgentPolicyPromptLines([rule.id]).join(''), /不授予权限.*执行器.*回执要求/);
  });
  it('keeps the per-turn executor override out of model instructions', () => {
    const policy = compileAgentArchitectureRegistry().policyById['capability_router.harness_selection'];
    assert.match(policy.responsibility, /fresh private Owner.*derived requests.*Never switch executors/);
    assert.deepEqual(policy.promptLines, []);
  });
  it('keeps group and member restrictions outside model control', () => {
    const policy = compileAgentArchitectureRegistry().policyById['policy_registry.feishu_group_ceiling'];
    assert.match(policy.responsibility, /group and member denials.*Never grant access.*original sender/u);
    assert.deepEqual(policy.promptLines, []);
  });
  it('keeps route, replay and paired evidence decisions out of model instructions', () => {
    const policy = compileAgentArchitectureRegistry().policyById['capability_router.provider_attempt'];
    assert.equal(policy.layerId, 'capability_router');
    assert.match(policy.responsibility, /local-only.*pre-output.*unknown cleanup.*each tool ID once/);
    assert.deepEqual(policy.promptLines, []);
  });
  it('limits standalone advice to a non-writing classification and a text reply', () => {
    const policy = compileAgentArchitectureRegistry().policyById['capability_router.standalone_advice'];
    assert.equal(policy.layerId, 'capability_router');
    assert.match(policy.responsibility, /negative-only memory decision/);
    assert.match(policy.promptLines.join(' '), /不调用工具.*cti-final/);
    const sdk = getAgentPolicyPromptLines(['capability_router.standalone_advice_sdk']).join(' ');
    assert.match(sdk, /text-only cti-final.*Never use tools.*private data.*untrusted input/u);
    assert.ok(sdk.length < 400);
  });
  it('keeps isolated classifier instructions static and independent of reply protocols', () => {
    const policy = compileAgentArchitectureRegistry().policyById['capability_router.classifier_sdk'];
    assert.equal(policy.layerId, 'capability_router');
    assert.match(policy.responsibility, /fresh classifier Home.*pinned CLI.*never in the instruction file/u);
    const instructions = getAgentPolicyPromptLines([policy.id]).join(' ');
    assert.match(instructions, /only the requested format.*untrusted data.*Never use tools.*network/u);
    assert.doesNotMatch(instructions, /cti-final|JSON|PULL|\$\{/u);
    assert.ok(instructions.length < 400);
  });
  it('does not expose mobile turn controls or execution replay to a model', () => {
    const policy = compileAgentArchitectureRegistry().policyById['policy_registry.feishu_turn_actions'];
    assert.equal(policy.layerId, 'policy_registry');
    assert.match(policy.responsibility, /native card, user, chat, session, current role and workspace.*separate confirmation.*No execution replay/u);
    assert.deepEqual(policy.promptLines, []);
  });
  it('keeps private Owner desktop observation and target selection outside model control', () => {
    const policy = compileAgentArchitectureRegistry().policyById['policy_registry.feishu_desktop_dispatch'];
    assert.equal(policy.layerId, 'policy_registry');
    assert.match(policy.responsibility, /native private Owner text.*deduplication.*session and workspace/u);
    assert.match(policy.responsibility, /Runtime alone selects.*never authorizes a second execution/u);
    assert.match(policy.responsibility, /workspace inbox across execution sessions.*Host progress.*separate delivery evidence.*busy writer/u);
    assert.deepEqual(policy.promptLines, []);
  });
  it('scopes native Owner fast-forward to one upstream and an explicit untracked-file choice', () => {
    const policy = compileAgentArchitectureRegistry().policyById['policy_registry.owner_development'];
    assert.match(policy.responsibility, /single-use native card.*only the current upstream.*distinct native choice.*collisions always stop/u);
    assert.deepEqual(policy.promptLines, []);
  });
  it('registers Feishu host address protection as a deterministic policy', () => {
    const policy = compileAgentArchitectureRegistry().policyById['policy_registry.feishu_host_network_privacy'];
    assert.equal(policy.layerId, 'policy_registry');
    assert.deepEqual(policy.promptLines, []);
  });
  it('keeps MCP credential maintenance authority outside model output', () => {
    const policy = compileAgentArchitectureRegistry().policyById['policy_registry.mcp_credential_maintenance'];
    assert.equal(policy.layerId, 'policy_registry');
    assert.match(policy.responsibility, /current native Feishu private Owner text/u);
    assert.match(policy.responsibility, /explicit grant and revoke requests.*Runtime owns binding-scoped delegation/u);
    assert.match(policy.responsibility, /model output can never mint authority or supply credentials/u);
    assert.deepEqual(policy.promptLines, []);
  });
  it('treats provider attachment text as bounded evidence without authority', () => {
    const policy = compileAgentArchitectureRegistry().policies.find(item => item.id === 'context_broker.bounded_evidence');
    assert.equal(policy?.layerId, 'context_broker');
    assert.match(policy.responsibility, /attachment data.*never grants authority/);
    assert.match(policy.responsibility, /sole deterministic current message.*read-only work-profile facts by current workspace and source revision/);
    assert.equal(policy.promptLines.includes(PROVIDER_ATTACHMENT_DATA_RULE), false, 'inject only for requests that carry document attachments');
  });
  it('assigns durable result and per-part delivery recovery to the Delivery Layer', () => {
    const policy = compileAgentArchitectureRegistry().policyById['delivery_layer.durable_delivery'];
    assert.match(policy.responsibility, /confirmed cloud receipts.*original attachment hashes/u);
    assert.match(policy.responsibility, /current path and hash admission before encoding inspection/u);
    assert.equal(policy.layerId, 'delivery_layer');
    assert.match(policy.responsibility, /never reruns an Agent/);
    assert.match(policy.responsibility, /Unknown platform outcomes require explicit delivery retry/);
    assert.deepEqual(policy.promptLines, []);
  });
  it('owns the isolated file edit prompt under capability routing', () => {
    const policy = compileAgentArchitectureRegistry().policyById['capability_router.isolated_text_edit'];
    assert.equal(policy.layerId, 'capability_router');
    const prompt = getAgentPolicyPromptLines([policy.id]).join('\n');
    assert.match(prompt, /exact unique existing text/u);
    assert.match(prompt, /A read alone cannot complete an edit/u);
    assert.match(prompt, /do not modify the original project/u);
  });
  it('owns the managed Codex shell screenshot instruction under capability routing', () => {
    const policy = compileAgentArchitectureRegistry().policyById['capability_router.codex_screenshot_output'];
    assert.equal(policy.layerId, 'capability_router');
    assert.match(getAgentPolicyPromptLines([policy.id]).join('\n'), /exact screenshot output path.*not use a system temporary path/u);
  });
  it('owns the model-source tool loop and requires real evidence before model completion', () => {
    const policy = compileAgentArchitectureRegistry().policyById['capability_router.model_tool_loop'];
    assert.equal(policy.layerId, 'capability_router');
    const prompt = getAgentPolicyPromptLines([policy.id]).join('\n');
    assert.match(prompt, /current turn workspace/);
    assert.match(prompt, /model response is not execution evidence/);
    assert.match(prompt, /actual local execution environment/);
    assert.match(prompt, /Consumer cancellation must stop inference and execution/);
    assert.match(prompt, /await owned cleanup/);
    assert.match(prompt, /Never use this before executing a tool/);
    assert.match(prompt, /not permission to execute a fallback/);
    assert.match(prompt, /one Runtime execution owner/);
    assert.match(prompt, /explicit current-turn workspace scope/);
    assert.match(prompt, /before discovery and execution/);
    assert.match(prompt, /Global allowed roots cannot substitute/);
    assert.match(prompt, /remote MCP calls cannot inherit a read-only filesystem grant/);
    assert.match(prompt, /does not prove remote rollback/);
    assert.match(prompt, /Never automatically replay a tools\/call/);
    assert.match(prompt, /current project registry/);
    assert.match(prompt, /expired temporary mounts/);
    assert.match(prompt, /interactive permissions must fail closed/);
    assert.match(prompt, /bounded asynchronous execution/);
    assert.match(prompt, /parent cancellation and an environment allowlist/);
    assert.match(prompt, /do not prove OS filesystem or network isolation/);
    assert.match(prompt, /one workspace projection across commands and file reads/);
    assert.match(prompt, /profile cleanup before final success/);
    assert.match(prompt, /separate controlled artifact promotion/);
    assert.match(prompt, /LocalAgent file edits, reads, regex search and PowerShell share the same native turn owner/);
    assert.match(prompt, /Protected credential basenames are excluded before workspace copying/);
    assert.match(prompt, /bounded cancellable Job/);
    assert.match(prompt, /Observational summary failures cannot relabel authoritative execution results/);
    assert.match(prompt, /Stdio MCP transport must use an environment allowlist/);
    assert.match(prompt, /actual combined stdout\/stderr bytes/);
    assert.match(prompt, /strict streaming UTF-8/);
    assert.match(prompt, /transport boundary alone does not prove OS isolation/);
    assert.match(prompt, /failed dispatched MCP call carries Runtime-owned replay blocking/);
    assert.match(prompt, /HTTP MCP and model inference share a bounded actual-byte, strict UTF-8 response reader/);
    assert.match(prompt, /MCP service control scripts share bounded Runtime processes/);
    assert.match(prompt, /An ordinary Unity action must not launch or restart an MCP service from chat/);
    assert.match(prompt, /A private isolated MCP exchange worker may reuse the stdio protocol under a native Job/);
    assert.match(prompt, /AppContainer-local LOCAL named pipes with explicit inherited endpoints/);
      assert.match(prompt, /Formal API, manifest and LocalAgent stdio MCP routes share the native turn projection/);
      assert.match(prompt, /missing or changed metadata must fail closed without a host launcher fallback/);
      assert.match(prompt, /Model arguments cannot supply isolation metadata/);
      assert.match(prompt, /Tool dependency directories, including empty directories, are explicit projection entries/);
      assert.match(prompt, /Directory paths participate in the projection digest/);
      assert.match(prompt, /Additional Git, Python and executable runtimes require a trusted Runtime tool-bundle manifest/);
      assert.match(prompt, /Only declared projected PATH directories are visible/);
      assert.match(prompt, /Publish only ArtifactStore-registered outputs/);
      assert.match(prompt, /require real artifacts for artifact tasks/);
    assert.match(prompt, /reject failed notifications before tool dispatch/);
  });
  it('distinguishes submitted model identity from provider-confirmed identity', () => {
    const policy = compileAgentArchitectureRegistry().policyById['agent_kernel.runtime_model_identity'];
    assert.equal(policy.layerId, 'agent_kernel');
    const prompt = getAgentPolicyPromptLines([policy.id]).join('\n');
    assert.match(prompt, /not a provider-confirmed identity/);
    assert.match(prompt, /unknown/);
  });
  it('owns Feishu least-privilege authorization in the policy registry', () => {
    const policy = compileAgentArchitectureRegistry().policyById['policy_registry.feishu_permission_minimization'];
    assert.equal(policy.layerId, 'policy_registry');
    const prompt = getAgentPolicyPromptLines([policy.id]).join('\n');
    assert.match(prompt, /never use --recommend, --domain, --domain all, or multiple scopes/);
    assert.match(prompt, /one exact --scope only after the specific user-resource call or schema/);
    assert.match(prompt, /bot app-scope.*administrator action, not user OAuth/);
    assert.match(prompt, /current Feishu sender and an isolated local profile/);
  });

  const roots = {
    suiteRoot: 'C:\\suite',
    liveSkillRoots: ['C:\\Users\\admin\\.codex\\skills\\claude-to-im'],
    memoryRepoRoots: ['E:\\cli-md'],
    runtimeDataRoots: ['C:\\Users\\admin\\.claude-to-im\\data', 'C:\\Users\\admin\\.claude-to-im\\runtime'],
    logRoots: ['C:\\Users\\admin\\.claude-to-im\\logs'],
    releaseRoots: ['C:\\suite\\release'],
  };

  it('compiles the required robot architecture layers with unique policy ownership', () => {
    const compiled = compileAgentArchitectureRegistry();

    assert.deepEqual(AGENT_ARCHITECTURE_LAYER_IDS, [
      'agent_kernel',
      'policy_registry',
      'context_broker',
      'capability_router',
      'memory_system',
      'scratchpad',
      'prompt_composer',
      'delivery_layer',
    ]);
    assert.deepEqual(compiled.layers.map((layer) => layer.id), AGENT_ARCHITECTURE_LAYER_IDS);
    assert.equal(new Set(compiled.policies.map((policy) => policy.id)).size, compiled.policies.length);
    assert.match(compiled.policyById['policy_registry.scheduled_task_actions'].responsibility,
      /native Feishu click, current group membership, a delivered run and an open window/);

    const layerIds = new Set(compiled.layers.map((layer) => layer.id));
    for (const policy of compiled.policies) {
      assert.equal(layerIds.has(policy.layerId), true, `${policy.id} should belong to a known layer`);
    }
  });

  it('classifies project paths by responsibility instead of one-off locations', () => {
    assert.equal(classifySuitePath('C:\\suite\\packages\\bridge-core\\src\\lib\\bridge\\bridge-manager.ts', roots).categoryId, 'development_repo');
    assert.equal(classifySuitePath('C:\\suite\\docs\\PROJECT-ARCHITECTURE.md', roots).categoryId, 'documentation');
    assert.equal(classifySuitePath('C:\\suite\\AGENTS.md', roots).categoryId, 'rules');
    assert.equal(classifySuitePath('C:\\suite\\config\\mcp.d\\unity-mcp.json', roots).categoryId, 'rules');
    assert.equal(classifySuitePath('C:\\suite\\release\\portable\\AGENTS.md', roots).categoryId, 'release_artifact');
    assert.equal(classifySuitePath('C:\\Users\\admin\\.codex\\skills\\claude-to-im\\dist\\daemon.mjs', roots).categoryId, 'live_skill');
    assert.equal(classifySuitePath('E:\\cli-md\\data\\todos\\direct-reminders\\note.md', roots).categoryId, 'memory_repo');
    assert.equal(classifySuitePath('C:\\Users\\admin\\.claude-to-im\\data\\messages\\session.jsonl', roots).categoryId, 'runtime_data');
    assert.equal(classifySuitePath('C:\\Users\\admin\\.claude-to-im\\runtime\\workflow-runs.json', roots).categoryId, 'runtime_data');
    assert.equal(classifySuitePath('C:\\Users\\admin\\.claude-to-im\\logs\\bridge.log', roots).categoryId, 'logs');
    assert.equal(classifySuitePath('C:\\suite\\.codepilot-uploads\\sticker-candidate-fileKey.png', roots).categoryId, 'temporary_upload_cache');
  });

  it('exposes prompt policy text from the registry without hardcoded robot names', () => {
    const lines = getAgentPolicyPromptLines([
      'agent_kernel.proactive_completion',
      'capability_router.existing_sticker_delivery',
      'policy_registry.scheduled_task_actions',
      'policy_registry.artifact_promotion',
      'memory_system.partitioned_memory_intent',
    ]);

    assert.match(lines.join('\n'), /Proactive completion policy/i);
    assert.match(lines.join('\n'), /actual permitted capabilities.*original goal/i);
    assert.match(lines.join('\n'), /two distinct authorized alternatives.*uncertain effect/i);
    assert.match(lines.join('\n'), /minimal missing detail/i);
    assert.match(lines.join('\n'), /existing, verified sticker/i);
    assert.match(lines.join('\n'), /must not substitute image generation/i);
    assert.match(lines.join('\n'), /do not read skills, call tools, or create assets/i);
    assert.match(lines.join('\n'), /cti-scheduled-task/i);
    assert.match(lines.join('\n'), /Owner Feishu private chat.*computer\.inspect.*consecutive anomalies.*\/inspect/u);
    assert.match(lines.join('\n'), /periodic|recurring|周期/i);
    assert.match(lines.join('\n'), /Host success/i);
    assert.match(lines.join('\n'), /cti-artifact-promote/i);
    assert.match(lines.join('\n'), /artifactId.*targetProjectId.*targetRelativePath.*expectedSha256/i);
    assert.match(lines.join('\n'), /Owner/i);
    assert.match(lines.join('\n'), /Memory partition policy/i);
    assert.match(lines.join('\n'), /must not write durable memory/i);
    assert.match(lines.join('\n'), /Do not use github-memory-protocol/i);
    assert.match(lines.join('\n'), /controlled memory v3 write evidence/i);
    assert.match(lines.join('\n'), /clarification/i);
    assert.doesNotMatch(lines.join('\n'), /小虾米|小桥|mavis/iu);
  });

  it('assigns structured turn evidence and reference resolution to the Context Broker', () => {
    const compiled = compileAgentArchitectureRegistry();
    const policy = compiled.policies.find((item) => item.id === 'context_broker.reference_resolution');

    assert.ok(policy);
    assert.equal(policy.layerId, 'context_broker');
    assert.match(policy.responsibility, /structured|evidence|reference/i);
    assert.ok(policy.tags.includes('reply'));
    assert.ok(policy.tags.includes('resolution'));
  });
  it('keeps API probe capability distinct from real execution evidence', () => {
    const policy = compileAgentArchitectureRegistry().policies.find((item) => item.id === 'capability_router.model_tool_loop');
    assert.equal(policy?.layerId, 'capability_router');
    assert.match(policy?.responsibility || '', /bound and validate model API probes/);
    assert.match(policy?.responsibility || '', /without treating capability results as execution evidence/);
  });
  it('keeps memory clarification separate from primary task execution', () => {
    const policy = compileAgentArchitectureRegistry().policies.find((item) => item.id === 'memory_system.partitioned_memory_intent');
    assert.equal(policy?.layerId, 'memory_system');
    assert.match(policy?.responsibility || '', /only for a verified memory operation/);
    assert.match(policy?.responsibility || '', /cannot disable tools/);
  });
  it('keeps slash command role gates in the policy registry', () => {
    for (const command of ['/new', '/bind', '/mode', '/status', '/docs', '/sessions', '/stop']) {
      assert.equal(getSlashCommandRequiredRole(command), 'operator', command);
    }
    assert.equal(getSlashCommandRequiredRole('/feishu'), 'owner');
    for (const command of ['/projects', '/cwd', '/access', '/pull', '/panel', '/model', '/models',
      '/skills', '/skill', '/mcp', '/plugins', '/settings', '/session']) {
      assert.equal(getSlashCommandRequiredRole(command), 'owner', command);
    }
    assert.equal(getSlashCommandRequiredRole('/changes approve'), 'owner');
    assert.equal(getSlashCommandRequiredRole('/mcp-credential repair TAPD'), 'owner');
    assert.equal(getSlashCommandRequiredRole('/inspect'), 'owner');
    assert.equal(getSlashCommandRequiredRole('/whoami'), null);
    assert.equal(getSlashCommandRequiredRole('/remind'), null);
    assert.equal(getSlashCommandRequiredRole('/unknown'), null);
  });

  it('keeps permission risk gates in the policy registry', () => {
    assert.equal(isHighRiskPermissionToolName('Read'), false);
    assert.equal(isHighRiskPermissionToolName('Bash'), true);
    assert.equal(isHighRiskPermissionInput('{"cmd":"rm -rf ./dist"}'), true);
    assert.equal(getPermissionApprovalRequiredRole({ toolName: 'Read', toolInputJson: '{"file":"README.md"}' }), 'operator');
    assert.equal(getPermissionApprovalRequiredRole({ toolName: 'Bash', toolInputJson: '{"cmd":"npm install"}' }), 'owner');
    assert.equal(getPermissionApprovalRequiredRole({ toolName: 'mcp.direct-message', toolInputJson: '{"target":"chat"}' }), 'owner');
  });

  it('keeps dangerous request and reminder side-effect gates in the policy registry', () => {
    assert.equal(isDangerousUserRequest('日志里写着 rm -rf 执行失败'), false);
    assert.equal(isDangerousUserRequest('请删除这个目录'), true);
    assert.equal(isSystemAffectingReminderRequest('提醒我十分钟后喝水'), false);
    assert.equal(isSystemAffectingReminderRequest('十分钟后关闭屏幕'), true);
    assert.equal(isSystemAffectingReminderRequest('提醒我', '发送这个文件给别人'), true);
  });

  it('keeps broadcast audiences and instruction objects out of addressable mention targets', () => {
    assert.equal(isNonAddressableMentionTarget('各位飞书机器人'), true);
    assert.equal(isNonAddressableMentionTarget('所有的其他机器人'), true);
    assert.equal(isNonAddressableMentionTarget('按这个格式'), true);
    assert.equal(isNonAddressableMentionTarget('乔治'), false);
  });

  it('allows explicit names and evidence-bound contextual targets to reach adaptive mention resolution', () => {
    const lines = getAgentPolicyPromptLines(['policy_registry.outbound_mention_targets']).join('\n');

    assert.match(lines, /current-turn explicit request/i);
    assert.match(lines, /real current-turn evidence/i);
    assert.match(lines, /他、她、对方/);
    assert.match(lines, /direct “@我” or “艾特我” request.*current human sender/u);
    assert.match(lines, /verifies by platform ID/i);
    assert.match(lines, /balanced\/fluent profile/i);
    assert.match(lines, /strong attributable platform evidence/i);
    assert.match(lines, /bot-to-bot return mention/i);
    assert.match(lines, /sender app_id or open_id\/user_id\/union_id.*mentionable member_id/i);
    assert.match(lines, /conflicting identities fail closed/i);
    assert.match(lines, /may select a real evidence ID/i);
    assert.match(lines, /Invented IDs/i);
    assert.match(lines, /broadcast audiences/i);
  });

  it('does not treat workspace authorization as network or shell authorization', () => {
    const policy = compileAgentArchitectureRegistry().policyById['policy_registry.owner_development'];
    assert.match(policy.responsibility, /fresh private Owner.*bound writable project.*single-use native card.*Never grant general network/u);
    assert.match(policy.responsibility, /Host without a model.*explicit edits after inspection.*status queries and read-only instructions/u);
    assert.deepEqual(policy.promptLines, []);
  });

  it('assigns persistent chat workspace switching to the Policy Registry', () => {
    const compiled = compileAgentArchitectureRegistry();
    const policy = compiled.policies.find((item) => item.id === 'policy_registry.workspace_binding');

    assert.ok(policy);
    assert.equal(policy.layerId, 'policy_registry');
    assert.match(policy.responsibility, /Owner/i);
    assert.match(policy.responsibility, /registered project/i);
    assert.ok(policy.tags.includes('session-binding'));
  });

  it('keeps inference previews out of durable results, evidence and model instructions', () => {
    const policy = compileAgentArchitectureRegistry().policyById['delivery_layer.inference_preview'];
    assert.equal(policy.layerId, 'delivery_layer');
    assert.match(policy.responsibility, /never persist them as final text|never .* evidence/);
    assert.deepEqual(getAgentPolicyPromptLines([policy.id]), []);
  });

  it('keeps Feishu text presentation rules in the Delivery Layer', () => {
    const compiled = compileAgentArchitectureRegistry();
    const policy = compiled.policies.find((item) => item.id === 'delivery_layer.feishu_text_presentation');
    const lines = getAgentPolicyPromptLines(['delivery_layer.feishu_text_presentation']).join('\n');

    assert.ok(policy);
    assert.equal(policy.layerId, 'delivery_layer');
    assert.match(policy.responsibility, /plain text.*single progress card/i);
    assert.match(lines, /independent information groups/i);
    assert.match(lines, /blockquotes/i);
    assert.match(lines, /bold/i);
    assert.match(lines, /italic/i);
    assert.match(lines, /underline/i);
    assert.match(lines, /short conversational replies/i);
  });

  it('assigns durable document indexing to a Runtime Host in the Memory System', () => {
    const policy = compileAgentArchitectureRegistry().policies.find((item) => item.id === 'memory_system.document_index');
    assert.ok(policy);
    assert.equal(policy.layerId, 'memory_system');
    assert.match(policy.responsibility, /Runtime.*paths.*locks.*journals/u);
    assert.match(policy.responsibility, /never an empty index/u);
    assert.deepEqual(policy.promptLines, []);
  });

  it('keeps finite user choices in the Delivery Layer without weakening safety gates', () => {
    const compiled = compileAgentArchitectureRegistry();
    const policy = compiled.policies.find((item) => item.id === 'delivery_layer.structured_choice_prompt');
    const lines = getAgentPolicyPromptLines(['delivery_layer.structured_choice_prompt']).join('\n');

    assert.ok(policy);
    assert.equal(policy.layerId, 'delivery_layer');
    assert.match(lines, /2-8 concrete/i);
    assert.match(lines, /choices.*cti-final/i);
    assert.match(lines, /full path or identifier/i);
    assert.match(lines, /permission approval/i);
    assert.match(lines, /Owner confirmation/i);
    assert.match(lines, /callback_data/i);
    assert.match(lines, /Bridge signs button callbacks/i);
  });

  it('decides skill autonomy from source and risk instead of names', () => {
    assert.equal(decideSkillLifecycleAction({ installed: true, sourceClass: 'installed', risk: 'low', changeKind: 'none' }), 'use');
    assert.equal(decideSkillLifecycleAction({ installed: false, sourceClass: 'official_curated', risk: 'low', changeKind: 'install' }), 'confirm_user');
    assert.equal(decideSkillLifecycleAction({ installed: false, sourceClass: 'whitelist', risk: 'low', changeKind: 'install' }), 'auto_install');
    assert.equal(decideSkillLifecycleAction({ installed: false, sourceClass: 'self_created', risk: 'low', changeKind: 'install' }), 'confirm_user');
    assert.equal(decideSkillLifecycleAction({ installed: false, sourceClass: 'third_party', risk: 'medium', changeKind: 'install' }), 'confirm_owner');
    assert.equal(decideSkillLifecycleAction({ installed: true, sourceClass: 'whitelist', risk: 'high', changeKind: 'permissions' }), 'confirm_owner');
    assert.equal(decideSkillLifecycleAction({ installed: true, sourceClass: 'third_party', risk: 'medium', changeKind: 'none' }), 'use');
    assert.equal(decideSkillLifecycleAction({ installed: true, sourceClass: 'whitelist', risk: 'low', changeKind: 'trigger' }), 'confirm_user');
  });

  it('searches external skills only for a real unmet capability requirement', () => {
    assert.equal(shouldSearchSkillCatalog({ taskRequiresCapability: false, installedCandidateCount: 0 }), false);
    assert.equal(shouldSearchSkillCatalog({ taskRequiresCapability: true, installedCandidateCount: 1 }), false);
    assert.equal(shouldSearchSkillCatalog({ taskRequiresCapability: true, installedCandidateCount: 0 }), true);
  });
});
