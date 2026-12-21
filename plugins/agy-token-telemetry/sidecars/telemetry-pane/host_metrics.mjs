/**
 * @fileoverview Non-blocking host system telemetry collector and background
 * sampler for CPU usage, load averages, physical memory, and disk capacity.
 */

import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statfsSync } from 'node:fs';
import { cpus, freemem, homedir, loadavg, platform, totalmem } from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const METRICS_CACHE_TTL_MS = 2500;
const CLIENT_ACTIVITY_IDLE_MS = 15_000;
const VM_STAT_TIMEOUT_MS = 800;

let prevCpuSnapshot = captureCpuTotals();
let lastCpuSample = { cpuUsagePct: 0, cpuCores: prevCpuSnapshot.cores };
let cachedFullMetrics = null;
let cachedFullMetricsAtMs = 0;
let cachedHomeDirPath = '';
let lastClientActivityMs = 0;
let inFlightSamplePromise = null;

function captureCpuTotals() {
  const coreList = cpus() || [];
  let idle = 0;
  let total = 0;
  for (const core of coreList) {
    const t = core.times || {};
    const coreIdle = Number(t.idle || 0);
    idle += coreIdle;
    total += Number(t.user || 0) + Number(t.nice || 0) + Number(t.sys || 0) + Number(t.irq || 0) + coreIdle;
  }
  return { cores: Math.max(1, coreList.length), idle, total };
}

function sampleCpuUsagePct() {
  const current = captureCpuTotals();
  const deltaTotal = current.total - prevCpuSnapshot.total;
  if (deltaTotal <= 0) return lastCpuSample;
  const deltaIdle = current.idle - prevCpuSnapshot.idle;
  prevCpuSnapshot = current;
  const usedRatio = Math.min(1, Math.max(0, 1 - deltaIdle / deltaTotal));
  lastCpuSample = { cpuUsagePct: Number((usedRatio * 100).toFixed(1)), cpuCores: current.cores };
  return lastCpuSample;
}

async function readDarwinMemoryUsedBytesAsync(totalBytes) {
  try {
    const { stdout } = await execFileAsync('/usr/bin/vm_stat', [], {
      encoding: 'utf-8', timeout: VM_STAT_TIMEOUT_MS, maxBuffer: 256 * 1024,
    });
    const out = String(stdout || '');
    const pageMatch = out.match(/page size of\s+(\d+)\s+bytes/i);
    const pageSize = pageMatch ? Number(pageMatch[1]) : 16384;
    const pages = (re) => { const m = out.match(re); return m ? Number(m[1]) : 0; };
    const appPages = Math.max(0, pages(/Anonymous pages:\s+(\d+)/i) - pages(/Pages purgeable:\s+(\d+)/i));
    const used = (appPages + pages(/Pages wired down:\s+(\d+)/i) + pages(/Pages occupied by compressor:\s+(\d+)/i)) * pageSize;
    if (used > 0) return Math.min(totalBytes, used);
  } catch { /* fallback below */ }
  return Math.max(0, totalBytes - freemem());
}

function readLinuxMemoryUsedBytes(totalBytes) {
  try {
    if (existsSync('/proc/meminfo')) {
      const m = readFileSync('/proc/meminfo', 'utf-8').match(/^MemAvailable:\s+(\d+)\s+kB/m);
      if (m) return Math.min(totalBytes, Math.max(0, totalBytes - Number(m[1]) * 1024));
    }
  } catch { /* fallback below */ }
  return Math.max(0, totalBytes - freemem());
}

async function samplePhysicalMemoryAsync() {
  const totalBytes = totalmem();
  const osPlatform = platform();
  if (osPlatform === 'darwin') return { usedBytes: await readDarwinMemoryUsedBytesAsync(totalBytes), totalBytes };
  if (osPlatform === 'linux') return { usedBytes: readLinuxMemoryUsedBytes(totalBytes), totalBytes };
  return { usedBytes: Math.max(0, totalBytes - freemem()), totalBytes };
}

function sampleDiskCapacity(targetPath) {
  try {
    const st = statfsSync(targetPath);
    const blockSize = Number(st.bsize || st.frsize || 4096);
    const diskTotalBytes = Math.max(0, Number(st.blocks || 0) * blockSize);
    const diskAvailBytes = Math.max(0, Number(st.bavail ?? st.bfree ?? 0) * blockSize);
    const diskUsedBytes = Math.max(0, diskTotalBytes - diskAvailBytes);
    const diskUsagePct = diskTotalBytes > 0
      ? Math.min(100, Number(((diskUsedBytes / diskTotalBytes) * 100).toFixed(1))) : 0;
    return { diskUsedBytes, diskAvailBytes, diskTotalBytes, diskUsagePct };
  } catch {
    return { diskUsedBytes: 0, diskAvailBytes: 0, diskTotalBytes: 0, diskUsagePct: 0 };
  }
}

async function runSampleAsync(homeDirPath) {
  if (inFlightSamplePromise) return inFlightSamplePromise;
  const task = (async () => {
    try {
      const { cpuUsagePct, cpuCores } = sampleCpuUsagePct();
      const [rawLoad1, rawLoad5, rawLoad15] = loadavg();
      const loadAvg1m = Number((rawLoad1 || 0).toFixed(2));
      const mem = await samplePhysicalMemoryAsync();
      const disk = sampleDiskCapacity(existsSync(homeDirPath) ? homeDirPath : homedir());
      cachedFullMetrics = {
        cpuUsagePct,
        cpuCores,
        loadAvg1m,
        loadAvg5m: Number((rawLoad5 || 0).toFixed(2)),
        loadAvg15m: Number((rawLoad15 || 0).toFixed(2)),
        loadSaturationPct: Math.min(100, Number(((loadAvg1m / Math.max(1, cpuCores)) * 100).toFixed(1))),
        memUsedBytes: mem.usedBytes,
        memTotalBytes: mem.totalBytes,
        memUsagePct: mem.totalBytes > 0
          ? Math.min(100, Number(((mem.usedBytes / mem.totalBytes) * 100).toFixed(1))) : 0,
        ...disk,
      };
      cachedFullMetricsAtMs = Date.now();
      cachedHomeDirPath = homeDirPath;
      return cachedFullMetrics;
    } finally {
      inFlightSamplePromise = null;
    }
  })();
  inFlightSamplePromise = task;
  return task;
}

export function markHostMetricsClientActive() {
  lastClientActivityMs = Date.now();
}

export function startHostMetricsSampler({ homeDirPath = homedir(), intervalMs = 2000 } = {}) {
  const safeInterval = Math.max(1000, Number(intervalMs) || 2000);
  markHostMetricsClientActive();
  runSampleAsync(homeDirPath).catch(() => {});
  const timer = setInterval(() => {
    if (Date.now() - lastClientActivityMs < CLIENT_ACTIVITY_IDLE_MS) runSampleAsync(homeDirPath).catch(() => {});
  }, safeInterval);
  if (typeof timer.unref === 'function') timer.unref();
  return { stop() { clearInterval(timer); } };
}

export async function collectHostSystemMetrics({ homeDirPath = homedir() } = {}) {
  markHostMetricsClientActive();
  if (cachedFullMetrics && cachedHomeDirPath === homeDirPath && Date.now() - cachedFullMetricsAtMs < METRICS_CACHE_TTL_MS) {
    return cachedFullMetrics;
  }
  return runSampleAsync(homeDirPath);
}
