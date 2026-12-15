import { parseModelApiProbeRequest, runModelApiProbe } from './model-api-control.js';
import { loadConfig } from './config.js';
import { isModelApiProbeAction } from '@codex-im-suite/contracts/model-api';
import { draftModelApiReplyStyle, parseModelApiReplyStyleRequest } from './model-api-reply-style.js';

// The private payload is passed through a Unicode process environment value,
// never argv or a temporary credentials file. This CLI launches no tools.
async function main(): Promise<void> {
  const [action, format, ...extra] = process.argv.slice(2);
  const payload = action === 'reply-style' ? process.env.CTI_MODEL_API_REPLY_STYLE_REQUEST || '' : process.env.CTI_MODEL_API_PROBE_REQUEST || '';
  delete process.env.CTI_MODEL_API_PROBE_REQUEST;
  delete process.env.CTI_MODEL_API_REPLY_STYLE_REQUEST;
  if (format !== '--json' || extra.length || Buffer.byteLength(payload, 'utf8') > 64 * 1024) {
    throw new Error('invalid_request');
  }
  if (action === 'reply-style') {
    const input = parseModelApiReplyStyleRequest(JSON.parse(payload));
    const result = await draftModelApiReplyStyle(input, loadConfig({ requireExisting: true }));
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  if (!isModelApiProbeAction(action)) throw new Error('invalid_request');
  const input = parseModelApiProbeRequest(JSON.parse(payload));
  const result = await runModelApiProbe(action, input, undefined, () => {
    try { return loadConfig({ requireExisting: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return undefined;
    }
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

main().catch(() => {
  // Fixed boundary diagnostics: JSON parser/network errors may contain secrets.
  process.stdout.write('{"error":"model_api_probe_failed"}\n');
  process.exitCode = 1;
});
