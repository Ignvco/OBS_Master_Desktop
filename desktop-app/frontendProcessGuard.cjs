// OBS MASTER V5.0 — Generation-Aware Frontend Process Lifecycle Guard (Fase 09D / B01-ENG-004).
// Safely reaps orphaned Electron frontend helper processes (GPU, Utility, Renderer, Zygote)
// left behind when a previous Electron main process terminated unexpectedly (e.g. SIGKILL),
// while NEVER touching:
//   - The independent Graphics Engine (graphicsEngine.js / ELECTRON_RUN_AS_NODE)
//   - Active frontend processes of a living main generation
//   - Processes owned by other UIDs, other executables, or other userData profiles
//   - Reused PIDs (verified via /proc/<pid>/stat starttime ticks)
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SESSION_FILE = 'frontend-session.json';
const ALLOWED_HELPER_TYPES = new Set(['gpu-process', 'utility', 'renderer', 'zygote']);

function parseProcStat(raw) {
  if (typeof raw !== 'string') return null;
  const closeIdx = raw.lastIndexOf(')');
  if (closeIdx === -1) return null;
  const rest = raw.slice(closeIdx + 2).trim().split(/\s+/);
  // After comm (field 2): rest[0]=state(3), rest[1]=ppid(4), ..., rest[19]=starttime(22)
  if (rest.length < 20) return null;
  const state = rest[0];
  const ppid = Number(rest[1]);
  const startTimeTicks = Number(rest[19]);
  if (!Number.isInteger(ppid) || !Number.isFinite(startTimeTicks)) return null;
  return { state, ppid, startTimeTicks };
}

function readLinuxProcStat(procRoot, pid) {
  try {
    const raw = fs.readFileSync(path.join(procRoot, String(pid), 'stat'), 'utf8');
    return parseProcStat(raw);
  } catch {
    return null;
  }
}

function readLinuxProcCmdline(procRoot, pid) {
  try {
    const raw = fs.readFileSync(path.join(procRoot, String(pid), 'cmdline'), 'utf8');
    return raw.split('\0').filter(Boolean);
  } catch {
    return [];
  }
}

function readLinuxProcUid(procRoot, pid) {
  try {
    const raw = fs.readFileSync(path.join(procRoot, String(pid), 'status'), 'utf8');
    const match = raw.match(/^Uid:\s+(\d+)/m);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

function extractHelperType(cmdline) {
  for (const arg of cmdline) {
    if (arg.startsWith('--type=')) {
      return arg.slice('--type='.length);
    }
  }
  return null;
}

function extractUserDataDirArg(cmdline) {
  for (const arg of cmdline) {
    if (arg.startsWith('--user-data-dir=')) {
      return path.resolve(arg.slice('--user-data-dir='.length));
    }
  }
  return null;
}

function isGraphicsEngineProcess(cmdline) {
  return cmdline.some((arg) =>
    arg.includes('graphicsEngine')
    || arg.includes('ELECTRON_RUN_AS_NODE')
    || arg === '--run-as-node',
  );
}

function readPreviousFrontendSession(userDataDir) {
  try {
    const filePath = path.join(path.resolve(userDataDir), SESSION_FILE);
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !Number.isInteger(parsed.mainPid)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeFrontendSession({ userDataDir, mainPid = process.pid, execPath = process.execPath, procRoot = '/proc' }) {
  const absUserData = path.resolve(userDataDir);
  const stat = readLinuxProcStat(procRoot, mainPid);
  const record = {
    generationId: crypto.randomUUID(),
    mainPid,
    mainStartTimeTicks: stat ? stat.startTimeTicks : null,
    execPath: path.resolve(execPath),
    userDataDir: absUserData,
    createdAt: new Date().toISOString(),
  };
  try {
    fs.mkdirSync(absUserData, { recursive: true });
    fs.writeFileSync(path.join(absUserData, SESSION_FILE), JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
  } catch {
    /* Non-fatal diagnostics file */
  }
  return record;
}

function clearFrontendSession(userDataDir, expectedMainPid = process.pid) {
  try {
    const filePath = path.join(path.resolve(userDataDir), SESSION_FILE);
    const current = readPreviousFrontendSession(userDataDir);
    if (current && current.mainPid === expectedMainPid) {
      fs.rmSync(filePath, { force: true });
    }
  } catch {
    /* Ignore */
  }
}

function isPreviousMainStillAlive({ procRoot = '/proc', previousSession, execPath }) {
  if (!previousSession || !Number.isInteger(previousSession.mainPid)) return false;
  const stat = readLinuxProcStat(procRoot, previousSession.mainPid);
  if (!stat || stat.state === 'Z') return false;
  // PID reuse guard: if recorded startTimeTicks differs, that PID now belongs to an unrelated process.
  if (
    previousSession.mainStartTimeTicks !== null
    && previousSession.mainStartTimeTicks !== undefined
    && stat.startTimeTicks !== previousSession.mainStartTimeTicks
  ) {
    return false;
  }
  const cmdline = readLinuxProcCmdline(procRoot, previousSession.mainPid);
  if (cmdline.length === 0) return false;
  return path.resolve(cmdline[0]) === path.resolve(execPath);
}

/**
 * Pure scanner returning strictly verified orphaned Electron helper processes from a dead
 * previous frontend generation belonging to the exact same UID, executable, and userDataDir.
 */
function findOrphanedFrontendHelpers({
  procRoot = '/proc',
  previousSession,
  currentMainPid = process.pid,
  currentMainStartTimeTicks = null,
  currentUid = typeof process.getuid === 'function' ? process.getuid() : null,
  execPath = process.execPath,
  userDataDir,
}) {
  if (!previousSession) return [];
  const absExec = path.resolve(execPath);
  const absUserData = path.resolve(userDataDir);

  if (isPreviousMainStillAlive({ procRoot, previousSession, execPath: absExec })) {
    return [];
  }

  let entries;
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    return [];
  }

  const candidates = [];
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === currentMainPid) continue;

    if (currentUid !== null) {
      const uid = readLinuxProcUid(procRoot, pid);
      if (uid !== currentUid) continue;
    }

    const cmdline = readLinuxProcCmdline(procRoot, pid);
    if (cmdline.length === 0) continue;
    if (path.resolve(cmdline[0]) !== absExec) continue;
    if (isGraphicsEngineProcess(cmdline)) continue;

    const helperType = extractHelperType(cmdline);
    if (!helperType || !ALLOWED_HELPER_TYPES.has(helperType)) continue;

    const procUserData = extractUserDataDirArg(cmdline);
    if (procUserData && procUserData !== absUserData) continue;

    const stat = readLinuxProcStat(procRoot, pid);
    if (!stat || stat.state === 'Z') continue;

    // Must be reparented to init/subreaper (ppid === 1) or still referencing the dead previous main PID.
    const isOrphanedFromDeadGen = stat.ppid === 1 || stat.ppid === previousSession.mainPid;
    if (!isOrphanedFromDeadGen) continue;

    // Generation monotonicity guard: never target any process started AFTER the current main process.
    if (
      currentMainStartTimeTicks !== null
      && currentMainStartTimeTicks !== undefined
      && stat.startTimeTicks > currentMainStartTimeTicks
    ) {
      continue;
    }

    // If previous main start time is recorded, ignore unrelated older helpers started BEFORE previous main.
    if (
      previousSession.mainStartTimeTicks !== null
      && previousSession.mainStartTimeTicks !== undefined
      && stat.startTimeTicks < previousSession.mainStartTimeTicks
    ) {
      continue;
    }

    candidates.push({
      pid,
      ppid: stat.ppid,
      helperType,
      startTimeTicks: stat.startTimeTicks,
    });
  }

  return candidates;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function reapOrphanedFrontendHelpers({
  platform = process.platform,
  procRoot = '/proc',
  userDataDir,
  currentMainPid = process.pid,
  currentUid = typeof process.getuid === 'function' ? process.getuid() : null,
  execPath = process.execPath,
  graceMs = 250,
  killFn = (pid, sig) => process.kill(pid, sig),
}) {
  if (platform !== 'linux') {
    return {
      skippedReason: `non_linux_platform:${platform}`,
      previousSessionFound: false,
      previousMainAlive: false,
      candidates: [],
      terminated: [],
      escalated: [],
      errors: [],
    };
  }

  const previousSession = readPreviousFrontendSession(userDataDir);
  if (!previousSession) {
    return {
      skippedReason: 'no_previous_session',
      previousSessionFound: false,
      previousMainAlive: false,
      candidates: [],
      terminated: [],
      escalated: [],
      errors: [],
    };
  }

  const previousMainAlive = isPreviousMainStillAlive({ procRoot, previousSession, execPath });
  if (previousMainAlive) {
    return {
      skippedReason: 'previous_main_alive',
      previousSessionFound: true,
      previousMainAlive: true,
      candidates: [],
      terminated: [],
      escalated: [],
      errors: [],
    };
  }

  const curStat = readLinuxProcStat(procRoot, currentMainPid);
  const candidates = findOrphanedFrontendHelpers({
    procRoot,
    previousSession,
    currentMainPid,
    currentMainStartTimeTicks: curStat ? curStat.startTimeTicks : null,
    currentUid,
    execPath,
    userDataDir,
  });

  const terminated = [];
  const escalated = [];
  const errors = [];

  for (const c of candidates) {
    try {
      // Re-verify pid + startTimeTicks immediately before signaling to prevent PID reuse race.
      const check = readLinuxProcStat(procRoot, c.pid);
      if (!check || check.startTimeTicks !== c.startTimeTicks) continue;
      killFn(c.pid, 'SIGTERM');
      terminated.push(c.pid);
    } catch (err) {
      if (err && err.code !== 'ESRCH') {
        errors.push({ pid: c.pid, signal: 'SIGTERM', error: String(err.message || err) });
      }
    }
  }

  if (terminated.length > 0 && graceMs > 0) {
    await sleep(graceMs);
    for (const c of candidates) {
      if (!terminated.includes(c.pid)) continue;
      const stillThere = readLinuxProcStat(procRoot, c.pid);
      if (!stillThere || stillThere.state === 'Z' || stillThere.startTimeTicks !== c.startTimeTicks) continue;
      try {
        killFn(c.pid, 'SIGKILL');
        escalated.push(c.pid);
      } catch (err) {
        if (err && err.code !== 'ESRCH') {
          errors.push({ pid: c.pid, signal: 'SIGKILL', error: String(err.message || err) });
        }
      }
    }
  }

  return {
    previousSessionFound: true,
    previousMainAlive: false,
    candidates,
    terminated,
    escalated,
    errors,
  };
}

module.exports = {
  SESSION_FILE,
  ALLOWED_HELPER_TYPES,
  parseProcStat,
  readLinuxProcStat,
  readLinuxProcCmdline,
  readLinuxProcUid,
  isGraphicsEngineProcess,
  readPreviousFrontendSession,
  writeFrontendSession,
  clearFrontendSession,
  isPreviousMainStillAlive,
  findOrphanedFrontendHelpers,
  reapOrphanedFrontendHelpers,
};
