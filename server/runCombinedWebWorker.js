#!/usr/bin/env node
/**
 * ClipForge Combined Free-Tier Web Worker Launcher
 *
 * Runs both AI and FFmpeg Render staging/production workers alongside an HTTP /health
 * endpoint bound to $PORT so zero-cost Docker Web Service hosts (e.g., Render Free tier)
 * stay under 750 free hours/month without requiring a paid Background Worker or card.
 */

import http from 'http';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const allowProd =
  process.env.NODE_ENV === 'production' &&
  process.env.CLIPFORGE_ALLOW_PRODUCTION === 'true';

const targetMode = allowProd ? 'production' : 'staging';
const launcherScript = allowProd ? 'runProductionWorker.js' : 'runStagingWorker.js';
const port = Number(process.env.PORT || process.env.WORKER_HEALTH_PORT || 10000);

const childState = {
  ai: { running: false, pid: null, restarts: 0 },
  render: { running: false, pid: null, restarts: 0 },
};

let shuttingDown = false;
const children = new Set();

function startChild(target, healthPort) {
  if (shuttingDown) return;

  const child = spawn(
    process.execPath,
    [path.join(__dirname, launcherScript), target, '--poll'],
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        NODE_ENV: targetMode,
        WORKER_HEALTH_PORT: String(healthPort),
        FFMPEG_THREADS: process.env.FFMPEG_THREADS || '2',
      },
    }
  );

  children.add(child);
  childState[target].running = true;
  childState[target].pid = child.pid || null;

  child.on('exit', (code, signal) => {
    children.delete(child);
    childState[target].running = false;
    childState[target].pid = null;

    if (!shuttingDown) {
      childState[target].restarts += 1;
      console.warn(
        `[Combined Worker] "${target}" exited (code=${code}, signal=${signal}); restarting in 5s...`
      );
      setTimeout(() => startChild(target, healthPort), 5000);
    }
  });
}

const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/health') {
    const healthy = !shuttingDown && (childState.ai.running || childState.render.running);
    res.writeHead(healthy ? 200 : 503, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        status: healthy ? 'ok' : 'starting',
        mode: targetMode,
        children: childState,
        nodeVersion: process.versions.node,
      })
    );
    return;
  }
  res.writeHead(404);
  res.end();
});

server.listen(port, '0.0.0.0', () => {
  console.log(
    `[Combined Worker] Health server listening on 0.0.0.0:${port} (mode=${targetMode})`
  );
  startChild('ai', 18081);
  startChild('render', 18082);
});

function handleShutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Combined Worker] Received ${sig}; forwarding shutdown to workers...`);
  for (const child of children) {
    try {
      child.kill(sig);
    } catch {
      // ignore
    }
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 10000).unref();
}

process.on('SIGINT', () => handleShutdown('SIGINT'));
process.on('SIGTERM', () => handleShutdown('SIGTERM'));
