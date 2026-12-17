/**
 * OBS MASTER V5.0 — Bounded Circular Telemetry History & Sanitized Incident Export
 * (Checkpoints 05.15 & 05.16).
 *
 * Memory & Privacy Guarantees:
 * - Fixed-capacity ring buffers (raw 15 min @ 2s = 450 samples; aggregated 120 min @ 1 min = 120 buckets;
 *   incident log = max 1000 events) keeping total telemetry RAM strictly << 32 MiB.
 * - Explicit allowlist serialization on export — NEVER exports OBS passwords, stream keys,
 *   auth hashes, control tokens, environment variables, private paths, raw localStorage, or media.
 * - Produces self-verifiable multi-file bundle with SHA256SUMS (JSON + CSV, zero zip dependency).
 */

import type { AlertRecord } from './alertEngine.ts';
import type { UnifiedHealthReport } from './healthAggregator.ts';

export interface TelemetryHistoryPoint {
  wallMs: number;
  timeLabel: string;
  obsCpuPercent: number | null;
  obsFps: number | null;
  obsRenderTimeMs: number | null;
  derivedBitrateKbps: number | null;
  streamCongestion: number | null;
  renderLossPercent: number | null;
  encodingLossPercent: number | null;
  streamLossPercent: number | null;
  hostCpuPercent: number | null;
  hostAvailableMemoryGib: number | null;
  hostCpuTempC: number | null;
  graphicsLatencyMs: number | null;
}

export interface TelemetryMinuteBucket {
  minuteStartWallMs: number;
  sampleCount: number;
  avgObsCpuPercent: number | null;
  minObsFps: number | null;
  maxRenderTimeMs: number | null;
  avgBitrateKbps: number | null;
  maxCongestion: number | null;
}

export interface IncidentTimelineEvent {
  id: string;
  wallMs: number;
  timestamp: string;
  category: 'STATE_CHANGE' | 'ALERT' | 'RECOVERY' | 'RECONNECT' | 'GENERATION' | 'GRAPHICS_ENGINE' | 'OBS_SESSION';
  severity: 'INFO' | 'WARNING' | 'CRITICAL';
  summary: string;
}

export interface SanitizedIncidentBundle {
  files: Record<string, string>;
  sha256Sums: string;
  totalBytes: number;
  generatedAt: string;
}

export const RAW_HISTORY_LIMIT = 450;        // 15 minutes at 2s cadence
export const AGGREGATED_HISTORY_LIMIT = 120; // 120 minutes (2 hours) at 1-min buckets
export const INCIDENT_EVENT_LIMIT = 1000;

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function avgNullable(nums: Array<number | null>): number | null {
  const valid = nums.filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
  if (valid.length === 0) return null;
  return Number((valid.reduce((a, b) => a + b, 0) / valid.length).toFixed(2));
}

function minNullable(nums: Array<number | null>): number | null {
  const valid = nums.filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
  if (valid.length === 0) return null;
  return Number(Math.min(...valid).toFixed(2));
}

function maxNullable(nums: Array<number | null>): number | null {
  const valid = nums.filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
  if (valid.length === 0) return null;
  return Number(Math.max(...valid).toFixed(2));
}

export class TelemetryHistoryStore {
  private readonly rawSamples: TelemetryHistoryPoint[] = [];
  private readonly minuteBuckets: TelemetryMinuteBucket[] = [];
  private readonly currentMinuteAccumulator: { minuteStart: number; points: TelemetryHistoryPoint[] } = {
    minuteStart: 0,
    points: [],
  };
  private readonly incidents: IncidentTimelineEvent[] = [];
  private eventSeq = 0;

  private readonly rawLimit: number;
  private readonly bucketLimit: number;
  private readonly incidentLimit: number;

  constructor(
    rawLimit = RAW_HISTORY_LIMIT,
    bucketLimit = AGGREGATED_HISTORY_LIMIT,
    incidentLimit = INCIDENT_EVENT_LIMIT,
  ) {
    this.rawLimit = rawLimit;
    this.bucketLimit = bucketLimit;
    this.incidentLimit = incidentLimit;
  }

  public pushSample(point: TelemetryHistoryPoint): void {
    this.rawSamples.push({ ...point });
    if (this.rawSamples.length > this.rawLimit) {
      this.rawSamples.shift();
    }

    const minuteStart = Math.floor(point.wallMs / 60_000) * 60_000;
    if (this.currentMinuteAccumulator.minuteStart === 0) {
      this.currentMinuteAccumulator.minuteStart = minuteStart;
    }
    if (minuteStart !== this.currentMinuteAccumulator.minuteStart && this.currentMinuteAccumulator.points.length > 0) {
      this.flushCurrentMinute();
      this.currentMinuteAccumulator.minuteStart = minuteStart;
    }
    this.currentMinuteAccumulator.points.push(point);
    // Guard against unbounded growth within same minute under extreme synthetic bursts
    if (this.currentMinuteAccumulator.points.length > 120) {
      this.currentMinuteAccumulator.points.shift();
    }
  }

  private flushCurrentMinute(): void {
    const pts = this.currentMinuteAccumulator.points;
    if (pts.length === 0) return;
    this.minuteBuckets.push({
      minuteStartWallMs: this.currentMinuteAccumulator.minuteStart,
      sampleCount: pts.length,
      avgObsCpuPercent: avgNullable(pts.map((p) => p.obsCpuPercent)),
      minObsFps: minNullable(pts.map((p) => p.obsFps)),
      maxRenderTimeMs: maxNullable(pts.map((p) => p.obsRenderTimeMs)),
      avgBitrateKbps: avgNullable(pts.map((p) => p.derivedBitrateKbps)),
      maxCongestion: maxNullable(pts.map((p) => p.streamCongestion)),
    });
    if (this.minuteBuckets.length > this.bucketLimit) {
      this.minuteBuckets.shift();
    }
    this.currentMinuteAccumulator.points = [];
  }

  public recordIncident(
    category: IncidentTimelineEvent['category'],
    severity: IncidentTimelineEvent['severity'],
    summary: string,
    wallMs = Date.now(),
  ): IncidentTimelineEvent {
    const ev: IncidentTimelineEvent = {
      id: `inc-${++this.eventSeq}`,
      wallMs,
      timestamp: new Date(wallMs).toISOString(),
      category,
      severity,
      summary: summary.slice(0, 320),
    };
    this.incidents.unshift(ev);
    if (this.incidents.length > this.incidentLimit) {
      this.incidents.pop();
    }
    return ev;
  }

  public getRawSamples(): TelemetryHistoryPoint[] {
    return this.rawSamples.map((p) => ({ ...p }));
  }

  public getAggregatedBuckets(): TelemetryMinuteBucket[] {
    return this.minuteBuckets.map((b) => ({ ...b }));
  }

  public getIncidents(): IncidentTimelineEvent[] {
    return this.incidents.map((e) => ({ ...e }));
  }

  public getEstimatedMemoryBytes(): number {
    return (
      this.rawSamples.length * 220
      + this.minuteBuckets.length * 140
      + this.incidents.length * 240
    );
  }
}

/**
 * Allowlist-only sanitized incident bundle builder (Checkpoint 05.16).
 * Strictly excludes any secret, password, auth hash, control token, private path, or raw config.
 */
export async function buildSanitizedIncidentBundle(input: {
  appVersion: string;
  health: UnifiedHealthReport;
  rawSamples: TelemetryHistoryPoint[];
  aggregatedBuckets: TelemetryMinuteBucket[];
  alerts: AlertRecord[];
  incidents: IncidentTimelineEvent[];
  communicationDiagnostics: Record<string, unknown>;
  graphicsHealth: Record<string, unknown> | null;
  systemHealth: Record<string, unknown> | null;
  operatorAuditTrail?: Array<Record<string, unknown>>;
}): Promise<SanitizedIncidentBundle> {
  const generatedAt = new Date().toISOString();

  // Explicit allowlist projection for communication diagnostics
  const safeComm = {
    connectionState: input.communicationDiagnostics.connectionState ?? 'UNKNOWN',
    connectionGeneration: input.communicationDiagnostics.connectionGeneration ?? 0,
    protocolVersion: input.communicationDiagnostics.protocolVersion ?? null,
    obsVersion: input.communicationDiagnostics.obsVersion ?? null,
    obsWebSocketVersion: input.communicationDiagnostics.obsWebSocketVersion ?? null,
    transportConnected: Boolean(input.communicationDiagnostics.transportConnected),
    authenticated: Boolean(input.communicationDiagnostics.authenticated),
    synchronized: Boolean(input.communicationDiagnostics.synchronized),
    operationallyReady: Boolean(input.communicationDiagnostics.operationallyReady),
    pendingRequests: Number(input.communicationDiagnostics.pendingRequests ?? 0),
    requestLatencyMs: input.communicationDiagnostics.requestLatencyMs ?? null,
    reconnectAttempts: Number(input.communicationDiagnostics.reconnectAttempts ?? 0),
    stateFreshnessMs: input.communicationDiagnostics.stateFreshnessMs ?? null,
    lastErrorCode: input.communicationDiagnostics.lastErrorCode ?? null,
    credentialStorageMode: input.communicationDiagnostics.credentialStorageMode ?? 'none',
    credentialBackend: input.communicationDiagnostics.credentialBackend ?? 'unknown',
  };

  // Explicit allowlist projection for Graphics Engine health (zero tokens, zero paths)
  const safeGraphics = input.graphicsHealth
    ? {
        service: input.graphicsHealth.service ?? 'graphics-engine',
        version: input.graphicsHealth.version ?? null,
        protocolVersion: input.graphicsHealth.protocolVersion ?? null,
        instanceId: input.graphicsHealth.instanceId ?? null,
        status: input.graphicsHealth.status ?? 'UNKNOWN',
        uptime: input.graphicsHealth.uptime ?? null,
        persistenceStatus: input.graphicsHealth.persistenceStatus ?? 'UNKNOWN',
        recoveryStatus: input.graphicsHealth.recoveryStatus ?? null,
        publishedRevision: input.graphicsHealth.publishedRevision ?? null,
        sseClients: input.graphicsHealth.sseClients ?? null,
        activeClients: input.graphicsHealth.activeClients ?? null,
        pendingWrites: input.graphicsHealth.pendingWrites ?? null,
      }
    : { status: 'OFFLINE' };

  // Explicit allowlist projection for host system health (zero private paths or env)
  const safeSystem = input.systemHealth
    ? {
        platform: input.systemHealth.platform ?? 'unknown',
        arch: input.systemHealth.arch ?? 'unknown',
        cpu: input.systemHealth.cpu ?? null,
        memory: input.systemHealth.memory ?? null,
        disk: input.systemHealth.disk ?? null,
        uptimeSeconds: input.systemHealth.uptimeSeconds ?? null,
        sensors: input.systemHealth.sensors ?? null,
        power: input.systemHealth.power ?? null,
        gpus: input.systemHealth.gpus ?? [],
        networkInterfaces: input.systemHealth.networkInterfaces ?? [],
      }
    : { status: 'UNSUPPORTED' };

  const safeAlerts = input.alerts.map((a) => ({
    ruleId: a.ruleId,
    domain: a.domain,
    severity: a.severity,
    state: a.state,
    title: a.title,
    evidence: a.evidence,
    firstTriggeredAtWallMs: a.firstTriggeredAtWallMs,
    activatedAtWallMs: a.activatedAtWallMs,
    acknowledgedAtWallMs: a.acknowledgedAtWallMs,
    recoveredAtWallMs: a.recoveredAtWallMs,
    occurrences: a.occurrences,
  }));

  const csvHeader = 'timestamp,obs_cpu_pct,obs_fps,obs_render_ms,derived_bitrate_kbps,congestion,render_loss_pct,encoding_loss_pct,stream_loss_pct,host_cpu_pct,host_avail_ram_gib,host_cpu_temp_c,gfx_latency_ms';
  const csvRows = input.rawSamples.map((s) => [
    new Date(s.wallMs).toISOString(),
    s.obsCpuPercent ?? '',
    s.obsFps ?? '',
    s.obsRenderTimeMs ?? '',
    s.derivedBitrateKbps ?? '',
    s.streamCongestion ?? '',
    s.renderLossPercent ?? '',
    s.encodingLossPercent ?? '',
    s.streamLossPercent ?? '',
    s.hostCpuPercent ?? '',
    s.hostAvailableMemoryGib ?? '',
    s.hostCpuTempC ?? '',
    s.graphicsLatencyMs ?? '',
  ].join(','));

  const files: Record<string, string> = {
    'session-summary.json': JSON.stringify({
      generatedAt,
      appVersion: input.appVersion,
      overallStatus: input.health.overallStatus,
      broadcastState: input.health.broadcastState,
      domains: input.health.domains,
      youtubeVerificationDisclaimer: input.health.youtubeVerificationDisclaimer,
      rawSampleCount: input.rawSamples.length,
      aggregatedBucketCount: input.aggregatedBuckets.length,
      incidentCount: input.incidents.length,
    }, null, 2) + '\n',
    'telemetry.json': JSON.stringify({
      rawSamples: input.rawSamples,
      aggregatedBuckets: input.aggregatedBuckets,
    }, null, 2) + '\n',
    'telemetry.csv': [csvHeader, ...csvRows].join('\n') + '\n',
    'alerts.json': JSON.stringify({
      alerts: safeAlerts,
      incidents: input.incidents,
    }, null, 2) + '\n',
    'communication-health.json': JSON.stringify(safeComm, null, 2) + '\n',
    'graphics-health.json': JSON.stringify(safeGraphics, null, 2) + '\n',
    'system-health.json': JSON.stringify(safeSystem, null, 2) + '\n',
  };

  if (Array.isArray(input.operatorAuditTrail)) {
    // Explicit allowlist projection for Broadcast Guardian operator audit trail (Checkpoint 06.18 / F06-38).
    // Strictly excludes any passwords, stream keys, tokens, auth hashes, or private filesystem paths.
    const safeAuditEntries = input.operatorAuditTrail.map((entry) => ({
      id: typeof entry.id === 'string' ? entry.id : null,
      actionId: typeof entry.actionId === 'string' ? entry.actionId : 'UNKNOWN',
      operationClass: typeof entry.operationClass === 'string' ? entry.operationClass : 'A',
      requestedAt: typeof entry.requestedAt === 'string' ? entry.requestedAt : null,
      targetType: typeof entry.targetType === 'string' ? entry.targetType : 'none',
      targetId: typeof entry.targetId === 'string' ? entry.targetId.slice(0, 120) : null,
      decision: typeof entry.decision === 'string' ? entry.decision : 'DENY',
      reasonCode: typeof entry.reasonCode === 'string' ? entry.reasonCode : 'UNKNOWN',
      connectionGeneration: typeof entry.connectionGeneration === 'number' ? entry.connectionGeneration : 0,
      stateRevision: typeof entry.stateRevision === 'number' ? entry.stateRevision : 0,
      confirmationStatus: typeof entry.confirmationStatus === 'string' ? entry.confirmationStatus : 'NOT_REQUIRED',
      dispatchStatus: typeof entry.dispatchStatus === 'string' ? entry.dispatchStatus : 'NOT_DISPATCHED',
      result: typeof entry.result === 'string' ? entry.result.slice(0, 220) : '',
      completedAt: typeof entry.completedAt === 'string' ? entry.completedAt : null,
    }));
    files['operator-audit-trail.json'] = JSON.stringify({
      schemaVersion: 1,
      entryCount: safeAuditEntries.length,
      entries: safeAuditEntries,
    }, null, 2) + '\n';
  }

  files['manifest.json'] = JSON.stringify({
    schemaVersion: 1,
    format: 'obs-master-sanitized-incident-bundle',
    generatedAt,
    appVersion: input.appVersion,
    sanitizationPolicy: 'explicit-allowlist-zero-secrets',
    files: Object.keys(files).sort(),
  }, null, 2) + '\n';

  const sumLines: string[] = [];
  let totalBytes = 0;
  for (const name of Object.keys(files).sort()) {
    const content = files[name];
    totalBytes += new TextEncoder().encode(content).length;
    sumLines.push(`${await sha256Hex(content)}  ${name}`);
  }
  const sha256Sums = sumLines.join('\n') + '\n';
  files['SHA256SUMS'] = sha256Sums;
  totalBytes += new TextEncoder().encode(sha256Sums).length;

  return {
    files,
    sha256Sums,
    totalBytes,
    generatedAt,
  };
}
