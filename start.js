// Keeps proxy.js running: restarts it whenever it exits or crashes, and kills + restarts it if it
// stops answering /health. Output goes to the console and to logs/proxy-<port>.log (rotated, 3 kept).
// This is what the boot-time service in deploy/ runs.
//
//   node start.js     settings come from proxy.env / environment variables, same as proxy.js
//   Ctrl+C            stops both

import './load-env.js';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '127.0.0.1';
const CHECK_HOST = ['0.0.0.0', '::'].includes(HOST) ? '127.0.0.1' : HOST;
const HEALTH_URL = `http://${CHECK_HOST.includes(':') ? `[${CHECK_HOST}]` : CHECK_HOST}:${PORT}/health`;
const AUTH = process.env.PROXY_TOKEN ? { 'X-Proxy-Token': process.env.PROXY_TOKEN } : {};
const CHECK_EVERY_MS = Number(process.env.SUPERVISOR_CHECK_MS) || 30_000;
const STARTUP_GRACE_MS = Number(process.env.SUPERVISOR_GRACE_MS) || 120_000; // the first warmup can take a while
const MAX_MISSED_CHECKS = 3;
const CONFIG_ERROR_EXIT = 78; // proxy.js: the configuration must be fixed first, restarting won't help
const LOG_DIR = path.resolve(HERE, process.env.LOG_DIR || 'logs');
const LOG_FILE = path.join(LOG_DIR, `proxy-${PORT}.log`);
const LOG_MAX_BYTES = 10 * 1024 * 1024;
const LOG_KEEP = 3;

let child = null;
let stopping = false;
let startedAt = 0;
let quickExits = 0;
let missedChecks = 0;

// --- logging ------------------------------------------------------------------

let logStream = null;
let logBytes = 0;

function openLog() {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    logBytes = fs.existsSync(LOG_FILE) ? fs.statSync(LOG_FILE).size : 0;
    logStream = fs.createWriteStream(LOG_FILE, { flags: 'a' });
    logStream.on('error', (err) => process.stderr.write(`[supervisor] log file error: ${err.message}\n`));
}

function rotateLog() {
    logStream.end();
    try {
        for (let i = LOG_KEEP - 1; i >= 1; i--) {
            if (fs.existsSync(`${LOG_FILE}.${i}`)) fs.renameSync(`${LOG_FILE}.${i}`, `${LOG_FILE}.${i + 1}`);
        }
        fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
    } catch (err) {
        process.stderr.write(`[supervisor] log rotation failed: ${err.message}\n`);
    }
    openLog();
}

function writeLog(chunk, out = process.stdout) {
    out.write(chunk);
    logStream.write(chunk);
    logBytes += chunk.length;
    if (logBytes > LOG_MAX_BYTES) rotateLog();
}

const say = (msg) => writeLog(`${new Date().toISOString()} [supervisor] ${msg}\n`);

// --- the proxy process --------------------------------------------------------------

function killTree(pid) {
    if (process.platform === 'win32') execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
    else { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
}

function startProxy() {
    startedAt = Date.now();
    missedChecks = 0;
    child = spawn(process.execPath, [path.join(HERE, 'proxy.js')], {
        cwd: HERE,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    say(`started proxy.js (pid ${child.pid})`);
    child.stdout.on('data', (chunk) => writeLog(chunk));
    child.stderr.on('data', (chunk) => writeLog(chunk, process.stderr));
    child.on('error', (err) => say(`proxy.js process error: ${err.message}`));
    child.on('exit', (code, signal) => {
        child = null;
        if (stopping) return finish(0);
        if (code === CONFIG_ERROR_EXIT) {
            say('proxy.js refused to start because of its configuration (message above) - fix it, then start again');
            return finish(CONFIG_ERROR_EXIT);
        }
        const ranMs = Date.now() - startedAt;
        quickExits = ranMs < 60_000 ? quickExits + 1 : 0;
        const delayMs = Math.min(1000 * 2 ** quickExits, 60_000);
        say(`proxy.js exited (code ${code ?? '-'}, signal ${signal ?? '-'}) after ${Math.round(ranMs / 1000)}s - restarting in ${delayMs / 1000}s`);
        setTimeout(() => { if (!stopping) startProxy(); }, delayMs);
    });
}

let checking = false;

async function checkHealth() {
    if (checking || !child || stopping || Date.now() - startedAt < STARTUP_GRACE_MS) return;
    checking = true;
    const target = child;
    try {
        const res = await fetch(HEALTH_URL, { headers: AUTH, signal: AbortSignal.timeout(Math.min(10_000, CHECK_EVERY_MS * 2)) });
        await res.arrayBuffer();
        if (child === target) missedChecks = 0;
    } catch (err) {
        if (child !== target || stopping || target.killRequested) return; // that process is already going away
        missedChecks++;
        say(`health check failed (${missedChecks}/${MAX_MISSED_CHECKS}): ${err.cause?.code || err.message}`);
        if (missedChecks >= MAX_MISSED_CHECKS) {
            say('proxy.js stopped responding - killing it so it restarts');
            target.killRequested = true;
            killTree(target.pid);
            missedChecks = 0;
        }
    } finally {
        checking = false;
    }
}

// --- start / stop ---------------------------------------------------------------------

function stop(reason) {
    if (stopping) return;
    stopping = true;
    say(`${reason} - stopping`);
    if (!child) return finish(0);
    try { if (child.connected) child.send({ cmd: 'shutdown' }); } catch { /* channel already closed */ }
    setTimeout(() => {
        if (child) { say('proxy.js did not stop within 20s - killing it'); killTree(child.pid); }
    }, 20_000).unref();
}

function finish(code) {
    say('stopped');
    logStream.end(() => process.exit(code));
    setTimeout(() => process.exit(code), 3000);
}

process.on('SIGINT', () => stop('Ctrl+C'));
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGHUP', () => stop('console closed'));

openLog();
say(`supervising proxy.js on ${HOST}:${PORT} (log: ${LOG_FILE})`);
setInterval(checkHealth, CHECK_EVERY_MS);
startProxy();
