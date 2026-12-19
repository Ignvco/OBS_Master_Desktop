import React, { useEffect, useMemo, useState } from 'react';
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
} from 'recharts';
import type { OBSStatus } from '../../types';
import {
  Activity,
  AlertOctagon,
  AlertTriangle,
  BatteryCharging,
  Check,
  CheckCircle2,
  Cpu,
  Download,
  HardDrive,
  Info,
  Layers,
  Mic,
  MicOff,
  Radio,
  Server,
  ShieldAlert,
  Thermometer,
  Wifi,
  WifiOff,
  Zap,
} from 'lucide-react';
import {
  telemetryEngine,
  type MissionControlSnapshot,
} from '../../services/telemetry/telemetryEngine';
import type { DomainHealthStatus } from '../../services/telemetry/healthAggregator';
import type { MetricQuality } from '../../services/telemetry/telemetryContract';

interface PerformanceTabProps {
  obsStatus: OBSStatus;
  onToggleVirtualCam: () => void;
}

function statusPillClasses(status: DomainHealthStatus | string): string {
  switch (status) {
    case 'HEALTHY':
    case 'READY':
    case 'VALID':
      return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35';
    case 'ON AIR':
      return 'bg-rose-500/20 text-rose-200 border-rose-500/45';
    case 'WARNING':
    case 'WARMING_UP':
    case 'STALE':
    case 'RECONNECTING':
      return 'bg-amber-500/15 text-amber-300 border-amber-500/35';
    case 'CRITICAL':
    case 'DEGRADED':
    case 'ERROR':
      return 'bg-rose-500/20 text-rose-300 border-rose-500/45';
    case 'OFFLINE':
      return 'bg-slate-700/60 text-slate-300 border-slate-500/40';
    default:
      return 'bg-slate-800/80 text-slate-300 border-slate-600/50';
  }
}

function formatDurationMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return 'UNKNOWN';
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatQualityBadge(q: MetricQuality | string): string {
  if (q === 'VALID') return 'OK';
  return q;
}

const QualityPill: React.FC<{ label: string }> = React.memo(({ label }) => (
  <span className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-mono font-bold border ${statusPillClasses(label)}`}>
    {formatQualityBadge(label)}
  </span>
));

export const PerformanceTab: React.FC<PerformanceTabProps> = React.memo(({ obsStatus: _obsStatus }) => {
  const [snapshot, setSnapshot] = useState<MissionControlSnapshot>(() => telemetryEngine.getSnapshot());
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [isExporting, setIsExporting] = useState(false);

  useEffect(() => {
    telemetryEngine.setMissionControlVisible(true);
    const unsubscribe = telemetryEngine.subscribe((next) => {
      setSnapshot(next);
    });
    return () => {
      telemetryEngine.setMissionControlVisible(false);
      unsubscribe();
    };
  }, []);

  const handleAcknowledge = (ruleId: string) => {
    telemetryEngine.acknowledgeAlert(ruleId);
  };

  const handleExportIncident = async () => {
    setIsExporting(true);
    setExportStatus(null);
    try {
      const bundle = await telemetryEngine.exportSanitizedIncident();
      const payload = JSON.stringify({
        generatedAt: bundle.generatedAt,
        files: bundle.files,
      }, null, 2);
      const blob = new Blob([payload], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `obs-master-incident-${bundle.generatedAt.replace(/[:.]/g, '-')}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setExportStatus(`Exportado (${Object.keys(bundle.files).length} archivos · ${bundle.totalBytes} bytes · SHA256SUMS · 0 secretos)`);
    } catch {
      setExportStatus('Error al generar exportación sanitizada.');
    } finally {
      setIsExporting(false);
    }
  };

  const chartData = useMemo(() => snapshot.rawHistory.slice(-30), [snapshot.rawHistory]);
  const { health, bitrate, frames, graphics, host, audio, communication } = snapshot;
  const lastSampleTime = new Date(snapshot.sampledAtWallMs).toLocaleTimeString('es-ES', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

  return (
    <div className="space-y-4 text-slate-100" data-testid="mission-control-dashboard">
      {/* Synthetic Lab Banner (ONLY shown during explicit lab verification) */}
      {snapshot.syntheticLabLabel && (
        <div className="px-4 py-2 rounded-xl bg-sky-500/15 border border-sky-400/40 flex items-center justify-between text-xs font-mono text-sky-200">
          <span className="font-bold tracking-wide">{snapshot.syntheticLabLabel}</span>
          <span className="text-[11px] opacity-80">DATOS SINTÉTICOS DE LABORATORIO · NO PRODUCCIÓN</span>
        </div>
      )}

      {/* TOP OPERATIONAL HEADER STRIP */}
      <section
        aria-label="Estado Operacional de Mission Control"
        className="p-4 rounded-2xl bg-[#111318] border border-white/10 flex flex-wrap items-center justify-between gap-4"
      >
        <div className="flex flex-wrap items-center gap-3">
          <span className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-mono font-extrabold tracking-wider border ${statusPillClasses(health.broadcastState)}`}>
            <Radio className="w-3.5 h-3.5" aria-hidden="true" />
            {health.broadcastState}
          </span>

          <span className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-mono font-bold border ${statusPillClasses(health.overallStatus)}`}>
            {health.overallStatus === 'HEALTHY' ? (
              <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
            ) : health.overallStatus === 'CRITICAL' ? (
              <AlertOctagon className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            HEALTH: {health.overallStatus}
          </span>

          <div className="text-xs font-mono text-slate-300 flex items-center gap-3 pl-2 border-l border-white/10">
            <span>STREAM UPTIME: <strong className="text-white tabular-nums">{snapshot.streamActive ? formatDurationMs(snapshot.streamDurationMs) : 'OFF AIR'}</strong></span>
            <span className="text-slate-500">|</span>
            <span>MUESTRA: <strong className="text-white tabular-nums">{lastSampleTime}</strong></span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleExportIncident}
            disabled={isExporting}
            className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-semibold bg-white/10 hover:bg-white/15 border border-white/15 text-white transition-colors focus:outline-none focus:ring-2 focus:ring-sky-400"
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{isExporting ? 'Exportando...' : 'Exportar Diagnóstico Sanitizado'}</span>
          </button>
        </div>
      </section>

      {exportStatus && (
        <div role="status" className="px-4 py-2 rounded-xl bg-emerald-500/15 border border-emerald-500/35 text-xs font-mono text-emerald-200 flex items-center justify-between">
          <span>{exportStatus}</span>
          <button type="button" onClick={() => setExportStatus(null)} className="text-emerald-300 hover:text-white underline">Ocultar</button>
        </div>
      )}

      {/* 6 CORE OPERATIONAL PANELS (2x3 Broadcast Workstation Grid) */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* PANEL 1: STREAM OUTPUT */}
        <section className="p-4 rounded-2xl bg-[#111318] border border-white/10 space-y-3" aria-label="Stream Output">
          <div className="flex items-center justify-between border-b border-white/10 pb-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-200 flex items-center gap-2">
              <Activity className="w-4 h-4 text-sky-400" aria-hidden="true" />
              <span>Stream Output (OBS Derivado)</span>
            </h3>
            <QualityPill label={health.domains.STREAM_HEALTH.status} />
          </div>

          <div className="grid grid-cols-3 gap-3">
            <div className="p-2.5 rounded-xl bg-white/[0.03] border border-white/5">
              <div className="text-[10px] uppercase text-slate-400 font-semibold">Bitrate Instantáneo</div>
              <div className="text-lg font-mono font-extrabold text-white tabular-nums mt-0.5">
                {bitrate.quality === 'VALID' && bitrate.instantKbps !== null ? `${Math.round(bitrate.instantKbps).toLocaleString()} kbps` : bitrate.quality}
              </div>
              <div className="text-[10px] font-mono text-slate-400 mt-0.5">
                5s: {bitrate.rolling5sKbps !== null ? `${Math.round(bitrate.rolling5sKbps)}` : 'N/D'} · 30s: {bitrate.rolling30sKbps !== null ? `${Math.round(bitrate.rolling30sKbps)}` : 'N/D'}
              </div>
            </div>

            <div className="p-2.5 rounded-xl bg-white/[0.03] border border-white/5">
              <div className="text-[10px] uppercase text-slate-400 font-semibold">Congestión OBS</div>
              <div className="text-lg font-mono font-extrabold text-white tabular-nums mt-0.5">
                {snapshot.streamActive && snapshot.streamCongestion !== null ? `${(snapshot.streamCongestion * 100).toFixed(0)}%` : 'UNKNOWN'}
              </div>
              <div className="text-[10px] font-mono text-slate-400 mt-0.5">
                Reconnecting: {snapshot.streamReconnecting ? 'YES' : 'NO'}
              </div>
            </div>

            <div className="p-2.5 rounded-xl bg-white/[0.03] border border-white/5">
              <div className="text-[10px] uppercase text-slate-400 font-semibold">Bytes Salida</div>
              <div className="text-lg font-mono font-extrabold text-white tabular-nums mt-0.5">
                {snapshot.streamActive && snapshot.streamBytes !== null ? `${(snapshot.streamBytes / (1024 * 1024)).toFixed(1)} MiB` : 'N/D'}
              </div>
              <div className="text-[10px] font-mono text-slate-400 mt-0.5">
                Edad: {bitrate.sampleAgeMs} ms
              </div>
            </div>
          </div>

          <p className="text-[11px] text-slate-400 flex items-center gap-1.5">
            <Info className="w-3.5 h-3.5 shrink-0 text-slate-500" aria-hidden="true" />
            <span>{health.youtubeVerificationDisclaimer}</span>
          </p>
        </section>

        {/* PANEL 2: FRAME HEALTH */}
        <section className="p-4 rounded-2xl bg-[#111318] border border-white/10 space-y-3" aria-label="Frame Health">
          <div className="flex items-center justify-between border-b border-white/10 pb-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-200 flex items-center gap-2">
              <Zap className="w-4 h-4 text-emerald-400" aria-hidden="true" />
              <span>Frame Health (3 Subsistemas Separados)</span>
            </h3>
            <QualityPill label={health.domains.OBS_HEALTH.status} />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="p-2.5 rounded-xl bg-white/[0.03] border border-white/5 flex items-center justify-between">
              <div>
                <div className="text-[10px] uppercase text-slate-400 font-semibold">FPS Medido / Objetivo OBS</div>
                <div className="text-lg font-mono font-extrabold text-white tabular-nums">
                  {frames.activeFpsQuality === 'VALID' && frames.activeFps !== null
                    ? `${frames.activeFps.toFixed(1)} / ${frames.targetFps !== null ? Number(frames.targetFps.toFixed(2)) : 'N/D'} FPS`
                    : frames.activeFpsQuality}
                </div>
              </div>
              <QualityPill label={frames.activeFpsQuality} />
            </div>

            <div className="p-2.5 rounded-xl bg-white/[0.03] border border-white/5 flex items-center justify-between">
              <div>
                <div className="text-[10px] uppercase text-slate-400 font-semibold">Render Time / Budget ({frames.frameBudgetMs !== null ? `${frames.frameBudgetMs} ms` : 'N/D'})</div>
                <div className="text-lg font-mono font-extrabold text-white tabular-nums">
                  {frames.renderTimeQuality === 'VALID' && frames.averageRenderTimeMs !== null
                    ? `${frames.averageRenderTimeMs.toFixed(1)} ms (${frames.renderBudgetUtilizationPercent !== null ? `${frames.renderBudgetUtilizationPercent}%` : 'N/D'})`
                    : frames.renderTimeQuality}
                </div>
              </div>
              <QualityPill label={frames.renderTimeQuality} />
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2 text-[11px] font-mono">
            {[
              { title: 'Rendering Lag', sub: frames.renderingLag },
              { title: 'Encoding Lag', sub: frames.encodingLag },
              { title: 'Stream Output Drops', sub: frames.streamOutputDrops },
            ].map(({ title, sub }) => (
              <div key={title} className="p-2 rounded-lg bg-white/[0.02] border border-white/5 space-y-1">
                <div className="text-[10px] text-slate-400 font-sans font-semibold">{title}</div>
                <div className="text-white font-bold tabular-nums">
                  {sub.quality === 'VALID' && sub.cumulativeLossPercent !== null
                    ? `${sub.skippedFrames} (${sub.cumulativeLossPercent.toFixed(2)}%)`
                    : sub.quality}
                </div>
                <div className="text-[10px] text-slate-500">
                  Total: {sub.totalFrames !== null ? sub.totalFrames.toLocaleString() : 'N/D'}
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* PANEL 3: GRAPHICS ENGINE */}
        <section className="p-4 rounded-2xl bg-[#111318] border border-white/10 space-y-3" aria-label="Graphics Engine Health">
          <div className="flex items-center justify-between border-b border-white/10 pb-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-200 flex items-center gap-2">
              <Layers className="w-4 h-4 text-[#FF6B00]" aria-hidden="true" />
              <span>Graphics Engine (Servicio Independiente)</span>
            </h3>
            <QualityPill label={graphics.status} />
          </div>

          <div className="grid grid-cols-3 gap-3 text-xs font-mono">
            <div className="p-2.5 rounded-xl bg-white/[0.03] border border-white/5">
              <div className="text-[10px] font-sans uppercase text-slate-400">HTTP / Latencia</div>
              <div className="text-white font-bold mt-0.5 tabular-nums">
                {graphics.reachable ? `ONLINE · ${graphics.httpLatencyMs ?? 0} ms` : 'OFFLINE'}
              </div>
              <div className="text-[10px] text-slate-400 mt-0.5">SSE Clientes: {graphics.sseClients ?? 'N/D'}</div>
            </div>

            <div className="p-2.5 rounded-xl bg-white/[0.03] border border-white/5">
              <div className="text-[10px] font-sans uppercase text-slate-400">Persistencia</div>
              <div className="text-white font-bold mt-0.5">{graphics.persistenceStatus}</div>
              <div className="text-[10px] text-slate-400 mt-0.5">Rev. Pub.: {graphics.publishedRevision ?? 'N/D'}</div>
            </div>

            <div className="p-2.5 rounded-xl bg-white/[0.03] border border-white/5">
              <div className="text-[10px] font-sans uppercase text-slate-400">Recuperación</div>
              <div className={`font-bold mt-0.5 ${graphics.recoveryBlocked ? 'text-rose-300' : 'text-emerald-300'}`}>
                {graphics.recoveryBlocked ? 'RECOVERY_LOCKED' : 'CLEAN'}
              </div>
              <div className="text-[10px] text-slate-400 mt-0.5 truncate">ID: {graphics.instanceId ? graphics.instanceId.slice(0, 8) : 'N/D'}</div>
            </div>
          </div>
        </section>

        {/* PANEL 4: SYSTEM RESOURCES */}
        <section className="p-4 rounded-2xl bg-[#111318] border border-white/10 space-y-3" aria-label="System Resources">
          <div className="flex items-center justify-between border-b border-white/10 pb-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-200 flex items-center gap-2">
              <Cpu className="w-4 h-4 text-amber-400" aria-hidden="true" />
              <span>System Resources ({host.platform}/{host.arch})</span>
            </h3>
            <QualityPill label={health.domains.HOST_HEALTH.status} />
          </div>

          <div className="grid grid-cols-4 gap-2 text-xs font-mono">
            <div className="p-2 rounded-xl bg-white/[0.03] border border-white/5">
              <div className="text-[10px] font-sans text-slate-400">CPU Host / OBS</div>
              <div className="text-white font-bold tabular-nums mt-0.5">
                {host.cpuUsagePercent !== null ? `${host.cpuUsagePercent}%` : host.cpuQuality}
              </div>
              <div className="text-[10px] text-slate-400">OBS: {snapshot.obsCpuPercent !== null ? `${snapshot.obsCpuPercent}%` : 'N/D'}</div>
            </div>

            <div className="p-2 rounded-xl bg-white/[0.03] border border-white/5">
              <div className="text-[10px] font-sans text-slate-400">RAM Disponible</div>
              <div className="text-white font-bold tabular-nums mt-0.5">
                {host.memoryAvailableGib !== null ? `${host.memoryAvailableGib} GiB` : 'UNSUPPORTED'}
              </div>
              <div className="text-[10px] text-slate-400">Electron: {host.electronRssMb !== null ? `${host.electronRssMb} MB` : 'N/D'}</div>
            </div>

            <div className="p-2 rounded-xl bg-white/[0.03] border border-white/5">
              <div className="text-[10px] font-sans text-slate-400 flex items-center gap-1">
                <Thermometer className="w-3 h-3" aria-hidden="true" /> Temp CPU
              </div>
              <div className="text-white font-bold tabular-nums mt-0.5">
                {host.cpuPackageTempC !== null ? `${host.cpuPackageTempC} °C` : host.cpuTempQuality}
              </div>
              <div className="text-[10px] text-slate-400">GPU: {host.gpuTempC !== null ? `${host.gpuTempC}°C` : 'N/D'}</div>
            </div>

            <div className="p-2 rounded-xl bg-white/[0.03] border border-white/5">
              <div className="text-[10px] font-sans text-slate-400 flex items-center gap-1">
                <BatteryCharging className="w-3 h-3" aria-hidden="true" /> Energía / Disco
              </div>
              <div className="text-white font-bold mt-0.5">
                {host.acOnline === true ? 'AC ONLINE' : host.acOnline === false ? `BAT ${host.batteryPercent ?? '?'}%` : host.acQuality}
              </div>
              <div className="text-[10px] text-slate-400 flex items-center gap-1">
                <HardDrive className="w-2.5 h-2.5" aria-hidden="true" />
                {host.diskAvailableGib !== null ? `${host.diskAvailableGib} GiB` : 'N/D'}
              </div>
            </div>
          </div>

          <div className="text-[11px] font-mono text-slate-400 flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-white/5">
            <span>
              GPU Telemetría:{' '}
              {host.gpus.length > 0
                ? host.gpus.map((g) => `${g.card} (${g.driver}: ${g.utilizationQuality})`).join(' · ')
                : 'UNSUPPORTED (sin privilegios / macOS host)'}
            </span>
            {host.networkInterfaces.length > 0 && (
              <span>
                NIC: {host.networkInterfaces[0].name} ({host.networkInterfaces[0].linkSpeedMbps ?? '?'} Mbps {host.networkInterfaces[0].duplex ?? ''} · err {host.networkInterfaces[0].txErrors + host.networkInterfaces[0].rxErrors})
              </span>
            )}
          </div>
        </section>

        {/* PANEL 5: AUDIO HEALTH */}
        <section className="p-4 rounded-2xl bg-[#111318] border border-white/10 space-y-3" aria-label="Audio Health">
          <div className="flex items-center justify-between border-b border-white/10 pb-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-200 flex items-center gap-2">
              <Mic className="w-4 h-4 text-violet-400" aria-hidden="true" />
              <span>Audio Health (OBS Read-Only)</span>
            </h3>
            <QualityPill label={health.domains.AUDIO_HEALTH.status} />
          </div>

          <div className="space-y-2">
            {audio.sources.map((src) => (
              <div key={src.sourceName} className="p-2.5 rounded-xl bg-white/[0.03] border border-white/5 flex items-center justify-between text-xs font-mono">
                <div className="flex items-center gap-2">
                  {src.muted ? (
                    <MicOff className="w-3.5 h-3.5 text-amber-400" aria-hidden="true" />
                  ) : (
                    <Mic className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
                  )}
                  <span className="font-sans font-semibold text-white">{src.sourceName}</span>
                </div>
                <div className="flex items-center gap-2 text-[11px]">
                  <span className="text-slate-400">
                    Ganancia: <strong className="text-white">{src.configuredVolumeDb !== null ? `${src.configuredVolumeDb} dB` : 'N/D'}</strong>
                  </span>
                  <span className="text-slate-400">
                    Pico: <strong className="text-white">{src.signalPeakDb !== null ? `${src.signalPeakDb} dBFS` : 'UNKNOWN'}</strong>
                  </span>
                  <QualityPill label={src.muted ? 'WARNING' : src.existsInObs === false ? 'UNKNOWN' : src.quality} />
                </div>
              </div>
            ))}
          </div>

          <div className="text-[11px] font-mono text-slate-400 flex items-center justify-between pt-1 border-t border-white/5">
            <span>SonoBus Transport API: <strong className="text-slate-200">UNSUPPORTED</strong> (sin API local documentada)</span>
          </div>
        </section>

        {/* PANEL 6: COMMUNICATION HEALTH */}
        <section className="p-4 rounded-2xl bg-[#111318] border border-white/10 space-y-3" aria-label="Communication Health">
          <div className="flex items-center justify-between border-b border-white/10 pb-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-200 flex items-center gap-2">
              {communication.authenticated ? (
                <Wifi className="w-4 h-4 text-emerald-400" aria-hidden="true" />
              ) : (
                <WifiOff className="w-4 h-4 text-rose-400" aria-hidden="true" />
              )}
              <span>Communication (OBS WebSocket v5)</span>
            </h3>
            <QualityPill label={communication.connectionState} />
          </div>

          <div className="grid grid-cols-3 gap-3 text-xs font-mono">
            <div className="p-2.5 rounded-xl bg-white/[0.03] border border-white/5">
              <div className="text-[10px] font-sans uppercase text-slate-400">Sesión / RPC</div>
              <div className="text-white font-bold mt-0.5">Gen #{communication.connectionGeneration}</div>
              <div className="text-[10px] text-slate-400">OBS {communication.obsVersion ?? 'N/D'} · RPC v{communication.protocolVersion ?? '?'}</div>
            </div>

            <div className="p-2.5 rounded-xl bg-white/[0.03] border border-white/5">
              <div className="text-[10px] font-sans uppercase text-slate-400">Latencia / Frescura</div>
              <div className="text-white font-bold mt-0.5 tabular-nums">
                {communication.requestLatencyMs !== null ? `${communication.requestLatencyMs} ms` : 'N/D'}
              </div>
              <div className="text-[10px] text-slate-400">
                Edad estado: {communication.stateFreshnessMs !== null ? `${communication.stateFreshnessMs} ms` : 'N/D'}
              </div>
            </div>

            <div className="p-2.5 rounded-xl bg-white/[0.03] border border-white/5">
              <div className="text-[10px] font-sans uppercase text-slate-400">Credenciales / Reintentos</div>
              <div className="text-white font-bold mt-0.5">{communication.credentialStorageMode}</div>
              <div className="text-[10px] text-slate-400">Reintentos: {communication.reconnectAttempts} · Pend: {communication.pendingRequests}</div>
            </div>
          </div>
        </section>
      </div>

      {/* LIGHTWEIGHT TIME-SERIES CHARTS (NO ANIMATIONS, BOUNDED BUFFER) */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="p-4 rounded-2xl bg-[#111318] border border-white/10 space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-bold text-slate-200 uppercase tracking-wider">Bitrate Derivado OBS (kbps)</span>
            <span className="font-mono text-sky-300">
              {bitrate.quality === 'VALID' && bitrate.instantKbps !== null ? `${Math.round(bitrate.instantKbps)} kbps` : bitrate.quality}
            </span>
          </div>
          <div className="h-44 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={chartData} margin={{ top: 6, right: 8, left: -12, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.06)" vertical={false} />
                <XAxis dataKey="timeLabel" stroke="rgba(255,255,255,0.35)" fontSize={10} tickLine={false} fontFamily="monospace" />
                <YAxis stroke="rgba(255,255,255,0.35)" fontSize={10} tickLine={false} fontFamily="monospace" domain={[0, 'auto']} />
                <Tooltip contentStyle={{ backgroundColor: '#111318', borderColor: 'rgba(255,255,255,0.15)', fontSize: '11px' }} />
                <Area type="monotone" dataKey="derivedBitrateKbps" name="Bitrate (kbps)" stroke="#38bdf8" fill="#38bdf8" fillOpacity={0.18} strokeWidth={2} isAnimationActive={false} connectNulls={false} />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div className="p-4 rounded-2xl bg-[#111318] border border-white/10 space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-bold text-slate-200 uppercase tracking-wider">OBS CPU (%) &amp; Render Time (ms)</span>
            <span className="font-mono text-[#FF6B00]">
              {snapshot.obsCpuPercent !== null ? `${snapshot.obsCpuPercent}%` : 'UNKNOWN'} · {frames.averageRenderTimeMs !== null ? `${frames.averageRenderTimeMs} ms` : 'UNKNOWN'}
            </span>
          </div>
          <div className="h-44 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={chartData} margin={{ top: 6, right: 8, left: -12, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.06)" vertical={false} />
                <XAxis dataKey="timeLabel" stroke="rgba(255,255,255,0.35)" fontSize={10} tickLine={false} fontFamily="monospace" />
                <YAxis stroke="rgba(255,255,255,0.35)" fontSize={10} tickLine={false} fontFamily="monospace" domain={[0, 'auto']} />
                <Tooltip contentStyle={{ backgroundColor: '#111318', borderColor: 'rgba(255,255,255,0.15)', fontSize: '11px' }} />
                <Area type="monotone" dataKey="obsCpuPercent" name="OBS CPU (%)" stroke="#FF6B00" fill="#FF6B00" fillOpacity={0.18} strokeWidth={2} isAnimationActive={false} connectNulls={false} />
                <Area type="monotone" dataKey="obsRenderTimeMs" name="Render (ms)" stroke="#34d399" fill="#34d399" fillOpacity={0.12} strokeWidth={2} isAnimationActive={false} connectNulls={false} />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>

      {/* ACTIVE ALERTS & INCIDENT TIMELINE */}
      <section className="p-4 rounded-2xl bg-[#111318] border border-white/10 space-y-3" aria-label="Active Alerts and Incident Timeline">
        <div className="flex items-center justify-between border-b border-white/10 pb-2">
          <h3 className="text-xs font-bold uppercase tracking-wider text-slate-200 flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 text-amber-400" aria-hidden="true" />
            <span>Alertas Activas &amp; Línea de Tiempo ({snapshot.activeAlerts.length} activas)</span>
          </h3>
          <span className="text-[11px] font-mono text-slate-400 flex items-center gap-2">
            <Server className="w-3.5 h-3.5" aria-hidden="true" />
            Buffer telemetría: {(snapshot.telemetryMemoryBytes / 1024).toFixed(1)} KiB / 32 MiB
          </span>
        </div>

        {snapshot.activeAlerts.length === 0 ? (
          <div className="px-3 py-2.5 rounded-xl bg-emerald-500/10 border border-emerald-500/25 text-xs text-emerald-200 flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4" aria-hidden="true" />
            <span>Sin alertas activas en este instante. Mission Control es estrictamente observacional y no modifica OBS automáticamente.</span>
          </div>
        ) : (
          <div className="space-y-2">
            {snapshot.activeAlerts.map((alert) => (
              <div
                key={alert.ruleId}
                className={`p-3 rounded-xl border flex flex-wrap items-center justify-between gap-3 ${statusPillClasses(alert.severity)}`}
              >
                <div className="space-y-0.5">
                  <div className="flex items-center gap-2 text-xs font-bold">
                    <span className="font-mono uppercase">[{alert.severity} · {alert.state}]</span>
                    <span>{alert.title}</span>
                  </div>
                  <div className="text-[11px] opacity-90 font-mono">{alert.evidence}</div>
                </div>
                {alert.state === 'ACTIVE' ? (
                  <button
                    type="button"
                    onClick={() => handleAcknowledge(alert.ruleId)}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-black/30 hover:bg-black/50 border border-white/20 text-white focus:outline-none focus:ring-2 focus:ring-white"
                  >
                    <Check className="w-3 h-3" aria-hidden="true" />
                    <span>Reconocer</span>
                  </button>
                ) : (
                  <span className="text-[10px] font-mono uppercase opacity-80">Reconocida (condición sigue activa)</span>
                )}
              </div>
            ))}
          </div>
        )}

        {snapshot.incidents.length > 0 && (
          <div className="pt-2 border-t border-white/5 space-y-1 max-h-32 overflow-y-auto">
            {snapshot.incidents.slice(0, 6).map((inc) => (
              <div key={inc.id} className="text-[11px] font-mono text-slate-400 flex items-center gap-2">
                <span className="text-slate-500 shrink-0">{new Date(inc.wallMs).toLocaleTimeString('es-ES')}</span>
                <span className="text-slate-300 font-bold shrink-0">[{inc.category}]</span>
                <span className="truncate text-slate-300">{inc.summary}</span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
});
