#!/usr/bin/env node
/**
 * ClipForge Staging Worker Launcher
 *
 * Enforces staging-only execution:
 * 1. Explicitly sets ENV_FILE to .env.staging.
 * 2. Explicitly sets NODE_ENV to staging.
 * 3. Triggers workerEnv.js production isolation guard before starting.
 * 4. Disallows any connection to production.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Explicitly lock environment to staging; support .env.staging locally or pure env injection in containers
const stagingEnvPath = path.resolve(__dirname, '../.env.staging');
if (fs.existsSync(stagingEnvPath)) {
  process.env.ENV_FILE = '.env.staging';
} else {
  delete process.env.ENV_FILE;
}
process.env.NODE_ENV = 'staging';

const workerType = process.argv[2];
const workerArgs = process.argv.slice(3);

if (workerType === 'ai') {
  process.argv = [process.argv[0], path.join(__dirname, 'aiWorker.js'), ...workerArgs];
  await import('./aiWorker.js');
} else if (workerType === 'render') {
  process.argv = [process.argv[0], path.join(__dirname, 'renderWorker.js'), ...workerArgs];
  await import('./renderWorker.js');
} else {
  console.error('[ClipForge Launcher] Error: Invalid worker target.');
  console.error('Usage: node server/runStagingWorker.js <ai|render> [--poll | <id>]');
  process.exit(1);
}
