import fs from 'node:fs';
import path from 'node:path';
import { getAgentPolicyPromptLines } from 'claude-to-im/architecture';
import type { StreamChatParams } from 'claude-to-im/host';
import { isAdmittedArtifactSource } from './artifacts/artifact-store.js';
import { assertUnredirectedPath } from './artifacts/isolation-lease.js';
import { imageExtension } from './codex-native-image-artifacts.js';

const MAX_SCREENSHOT_BYTES = 16 * 1024 ** 2;
const SCREENSHOT_OUTPUT_PREFIX = 'sdk-capture-';

export function isCodexScreenshotOutputPath(directory: string, filePath: string): boolean {
  const relative = path.relative(directory, filePath);
  const first = relative.split(path.sep)[0];
  return first.toLowerCase().startsWith(SCREENSHOT_OUTPUT_PREFIX);
}

/** One fresh output slot for an ordinary SDK shell screenshot. No Temp discovery. */
export function prepareCodexScreenshotOutput(params: StreamChatParams, sandboxMode: string) {
  const requirement = params.executionRequirement;
  if (params.sourceChannelType !== 'feishu' || !params.turnId || !params.artifactDirectory || !params.workspacePlan
    || params.interactionMode === 'classifier' || params.interactionMode === 'response_only' || params.permissionMode === 'plan'
    || sandboxMode !== 'workspace-write' || requirement?.kind !== 'artifact_required'
    || requirement.requiredToolFamilies.length !== 1 || requirement.requiredToolFamilies[0] !== 'artifact'
    || !/(?:截图|截个图|截一张|截屏|screenshot)/iu.test(params.prompt)) return undefined;

  try {
    assertUnredirectedPath(params.artifactDirectory);
    const directory = fs.mkdtempSync(path.join(params.artifactDirectory, SCREENSHOT_OUTPUT_PREFIX));
    const file = path.join(directory, 'screenshot.png');
    const literal = file.replaceAll('\\', '/');
    const key = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
    let consumed = false;
    let commandId: string | undefined;
    return {
      directory,
      prompt: [...getAgentPolicyPromptLines(['capability_router.codex_screenshot_output']), `Screenshot output path: ${literal}`].join('\n'),
      observeStarted(item: Record<string, unknown>): void {
        if (consumed || commandId || item.type !== 'command_execution' || typeof item.id !== 'string' || !item.id
          || typeof item.command !== 'string' || item.command.length > 32_768) return;
        // Match the full literal as one path, never infer an output from stdout or the final reply.
        const index = key(item.command.replaceAll('\\', '/')).indexOf(key(literal));
        if (index < 0 || !/^[\s'";|)&]|^$/u.test(item.command.slice(index + literal.length))
          || (index !== 0 && !/[\s'"=(]/u.test(item.command[index - 1]))) return;
        try {
          assertUnredirectedPath(directory);
          if (!fs.lstatSync(file, { throwIfNoEntry: false })) commandId = item.id;
          else consumed = true;
        } catch { consumed = true; }
      },
      acceptCompleted(item: Record<string, unknown>): string | undefined {
        if (consumed || !commandId || item.id !== commandId || item.type !== 'command_execution') return undefined;
        consumed = true;
        if (item.status !== 'completed' || item.exit_code !== 0) return undefined;
        if (!isAdmittedArtifactSource(file, { allowedRoots: [directory] })) return undefined;
        try {
          const fd = fs.openSync(file, 'r');
          try {
            const stat = fs.fstatSync(fd);
            const header = Buffer.alloc(24);
            if (!stat.isFile() || stat.nlink !== 1 || stat.size <= header.length || stat.size > MAX_SCREENSHOT_BYTES
              || fs.readSync(fd, header, 0, header.length, 0) !== header.length || imageExtension(header) !== '.png'
              || header.readUInt32BE(8) !== 13 || header.toString('ascii', 12, 16) !== 'IHDR'
              || !header.readUInt32BE(16) || !header.readUInt32BE(20)) return undefined;
          } finally { fs.closeSync(fd); }
          return file;
        } catch { return undefined; }
      },
    };
  } catch { return undefined; }
}
