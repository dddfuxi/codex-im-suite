import { loadIsolationCheckConfig } from './config.js';
import { checkLocalIsolation } from './local-isolation-check.js';
import { checkIsolatedModel } from './isolated-model-check.js';

async function main() {
  const action = process.argv[2];
  if (process.argv.length !== 4 || (action !== 'check' && action !== 'check-model') || process.argv[3] !== '--json') throw new Error();
  const config = loadIsolationCheckConfig();
  const result = action === 'check-model'
    ? await checkIsolatedModel(config, AbortSignal.timeout(95_000))
    : await checkLocalIsolation(config, AbortSignal.timeout(50_000));
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

main().catch(() => {
  process.stdout.write('{"error":"local_isolation_check_failed"}\n');
  process.exitCode = 1;
});
