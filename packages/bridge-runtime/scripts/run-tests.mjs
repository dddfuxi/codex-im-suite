// Retain the Runtime entry point while sharing recursive discovery, temporary
// storage isolation and the parent watchdog with bridge-core.
import { fileURLToPath } from 'node:url';

const setup = fileURLToPath(new URL('../../bridge-core/src/__tests__/test-environment.ts', import.meta.url));
process.argv.push('--setup', setup);
await import('../../../scripts/run-package-tests.mjs');
