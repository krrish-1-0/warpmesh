#!/usr/bin/env node
import { spawn } from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const SIGNALING_PORT = process.env.PORT || '8787';
const CLIENT_PORT = process.env.CLIENT_PORT || '5173';
const IS_WIN = process.platform === 'win32';
const NPM_BIN = IS_WIN ? 'npm.cmd' : 'npm';
const HEALTH_POLL_INTERVAL_MS = 200;
const HEALTH_TIMEOUT_MS = 15_000;

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  magenta: '\x1b[35m',
  red: '\x1b[31m',
};

function getLanIpv4Addresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal) {
        addresses.push({ name, address: entry.address });
      }
    }
  }
  return addresses;
}

function checkHealthOnce(port) {
  return new Promise((resolve) => {
    const req = http.get(
      {
        hostname: '127.0.0.1',
        port: Number(port),
        path: '/health',
        timeout: 1000,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitForSignalingHealth(port, isAborted) {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (isAborted()) return false;
    const ok = await checkHealthOnce(port);
    if (ok) return true;
    await new Promise((r) => setTimeout(r, HEALTH_POLL_INTERVAL_MS));
  }
  return false;
}

function printReadyBanner(signalingReady) {
  const lanIps = getLanIpv4Addresses();
  console.log('');
  console.log(`${ANSI.bold}${ANSI.cyan}╔══════════════════════════════════════════════════════════════╗${ANSI.reset}`);
  console.log(`${ANSI.bold}${ANSI.cyan}║                  ⚡ WarpMesh Dev Launcher                    ║${ANSI.reset}`);
  console.log(`${ANSI.bold}${ANSI.cyan}╚══════════════════════════════════════════════════════════════╝${ANSI.reset}`);
  console.log('');
  if (signalingReady) {
    console.log(`  ${ANSI.green}${ANSI.bold}✓ Signaling server is healthy and ready${ANSI.reset} ${ANSI.dim}(http://127.0.0.1:${SIGNALING_PORT}/health)${ANSI.reset}`);
  } else {
    console.log(`  ${ANSI.yellow}${ANSI.bold}! Signaling server health check timed out; starting client anyway${ANSI.reset}`);
  }
  console.log('');
  console.log(`${ANSI.bold}  Local Access:${ANSI.reset}`);
  console.log(`    Web App:          ${ANSI.green}http://localhost:${CLIENT_PORT}${ANSI.reset}`);
  console.log(`    Signaling Proxy:  ${ANSI.magenta}ws://localhost:${CLIENT_PORT}/ws${ANSI.reset} ${ANSI.dim}→ 127.0.0.1:${SIGNALING_PORT}${ANSI.reset}`);
  console.log('');

  if (lanIps.length > 0) {
    console.log(`${ANSI.bold}  LAN / Wi-Fi Access (open on other devices on your network):${ANSI.reset}`);
    for (const { name, address } of lanIps) {
      console.log(
        `    ${ANSI.dim}[${name}]${ANSI.reset} Web App: ${ANSI.cyan}http://${address}:${CLIENT_PORT}${ANSI.reset}  ${ANSI.dim}(WS: ws://${address}:${CLIENT_PORT}/ws)${ANSI.reset}`,
      );
    }
  } else {
    console.log(`  ${ANSI.yellow}No external LAN IPv4 interfaces detected (loopback only).${ANSI.reset}`);
  }

  console.log('');
  console.log(`  ${ANSI.dim}Press Ctrl+C to stop both services cleanly.${ANSI.reset}`);
  console.log('');
}

function attachPrefixedOutput(stream, prefix, isError = false) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (line.length === 0) continue;
      const target = isError ? process.stderr : process.stdout;
      target.write(`${prefix} ${line}\n`);
    }
  });
  stream.on('end', () => {
    if (buffer.length > 0) {
      const target = isError ? process.stderr : process.stdout;
      target.write(`${prefix} ${buffer}\n`);
      buffer = '';
    }
  });
}

function terminateChildTree(proc, signal = 'SIGTERM') {
  if (!proc || proc.exitCode !== null || proc.killed) return;
  try {
    if (IS_WIN && proc.pid) {
      spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], {
        stdio: 'ignore',
      });
      return;
    }
    if (!IS_WIN && proc.pid) {
      try {
        // Kill the detached process group so child servers (vite/tsx) do not linger
        process.kill(-proc.pid, signal);
        return;
      } catch {
        // Fallback to direct child signal
      }
    }
    proc.kill(signal);
  } catch {
    // Ignore if already exited
  }
}

function spawnService(label, color, args, extraEnv = {}) {
  const child = spawn(NPM_BIN, args, {
    cwd: ROOT_DIR,
    env: { ...process.env, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: IS_WIN,
    detached: !IS_WIN,
  });

  const prefix = `${color}${ANSI.bold}[${label}]${ANSI.reset}`;
  if (child.stdout) attachPrefixedOutput(child.stdout, prefix, false);
  if (child.stderr) attachPrefixedOutput(child.stderr, prefix, true);

  return child;
}

const children = [];
let shuttingDown = false;

function registerChild(name, proc) {
  children.push({ name, proc });

  proc.on('error', (err) => {
    if (!shuttingDown) {
      console.error(`${ANSI.red}[LAUNCHER] Failed to start ${name}: ${err.message}${ANSI.reset}`);
      shutdown(`${name} spawn error`, 1);
    }
  });

  proc.on('exit', (code, signal) => {
    if (!shuttingDown) {
      const reason = signal ? `signal ${signal}` : `exit code ${code ?? 0}`;
      console.error(`${ANSI.red}[LAUNCHER] ${name} exited unexpectedly (${reason}).${ANSI.reset}`);
      shutdown(`${name} exited`, code && code !== 0 ? code : 1);
    }
  });
}

function shutdown(signalName, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;

  console.log(`\n${ANSI.yellow}Shutting down WarpMesh (${signalName})...${ANSI.reset}`);

  for (const { proc } of children) {
    terminateChildTree(proc, 'SIGTERM');
  }

  const forceTimer = setTimeout(() => {
    for (const { proc } of children) {
      terminateChildTree(proc, 'SIGKILL');
    }
    process.exit(exitCode);
  }, 3000);
  forceTimer.unref();

  let remaining = children.filter(({ proc }) => proc.exitCode === null).length;
  if (remaining === 0) {
    process.exit(exitCode);
    return;
  }

  for (const { proc } of children) {
    if (proc.exitCode === null) {
      proc.once('exit', () => {
        remaining -= 1;
        if (remaining <= 0) {
          process.exit(exitCode);
        }
      });
    }
  }
}

process.on('SIGINT', () => shutdown('SIGINT', 0));
process.on('SIGTERM', () => shutdown('SIGTERM', 0));

async function main() {
  console.log(`${ANSI.dim}[LAUNCHER] Starting signaling server on port ${SIGNALING_PORT}...${ANSI.reset}`);

  const serverProc = spawnService(
    'SIGNAL',
    ANSI.magenta,
    ['--prefix', 'signaling-server', 'run', 'dev'],
    { HOST: process.env.HOST || '0.0.0.0', PORT: SIGNALING_PORT },
  );
  registerChild('signaling-server', serverProc);

  const signalingReady = await waitForSignalingHealth(
    SIGNALING_PORT,
    () => shuttingDown || serverProc.exitCode !== null,
  );
  if (shuttingDown) return;

  const clientProc = spawnService(
    'CLIENT',
    ANSI.cyan,
    ['--prefix', 'client', 'run', 'dev', '--', '--host', '0.0.0.0', '--port', CLIENT_PORT],
    {
      VITE_SIGNALING_PROXY_TARGET: `ws://127.0.0.1:${SIGNALING_PORT}`,
      VITE_SIGNALING_HTTP_TARGET: `http://127.0.0.1:${SIGNALING_PORT}`,
    },
  );
  registerChild('client', clientProc);

  printReadyBanner(signalingReady);
}

void main();
