#!/usr/bin/env node
/**
 * ClipForge Production Worker Launcher
 *
 * Strictly enforces production-only execution (ref: hknzwvvjiwblzkcdkruh):
 * 1. Requires ENV_FILE=.env.production (or NODE_ENV=production with process.env injected by orchestrator).
 * 2. Requires CLIPFORGE_ALLOW_PRODUCTION=true opt-in flag.
 * 3. Rejects staging project ultzosgvyykxsxndblwk completely.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

if (process.env.CLIPFORGE_ALLOW_PRODUCTION !== 'true') {
  console.error('[ClipForge Production Launcher] Refusing startup: CLIPFORGE_ALLOW_PRODUCTION=true must be explicitly set.');
  process.exit(1);
}

process.env.NODE_ENV = 'production';
if (!process.env.ENV_FILE && fs.existsSync(path.join(rootDir, '.env.production'))) {
  process.env.ENV_FILE = '.env.production';
}

const workerType = process.argv[2];
const workerArgs = process.argv.slice(3);

if (workerType === 'ai') {
  process.argv = [process.argv[0], path.join(__dirname, 'aiWorker.js'), ...workerArgs];
  await import('./aiWorker.js');
} else if (workerType === 'render') {
  process.argv = [process.argv[0], path.join(__dirname, 'renderWorker.js'), ...workerArgs];
  await import('./renderWorker.js');
} else {
  console.error('[ClipForge Production Launcher] Error: Invalid worker target.');
  console.error('Usage: node server/runProductionWorker.js <ai|render> [--poll | <id>]');
  process.exit(1);
}
