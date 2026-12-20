/**
 * OBS Operational State Reconciliation Engine (Checkpoints 04.9 & 04.10).
 *
 * Resolves effective visibility across top-level scenes, OBS groups (GetGroupSceneItemList),
 * and nested scenes (OBS_SOURCE_TYPE_SCENE) with cycle protection and strict UNKNOWN semantics.
 * Read-only by design: NEVER mutates OBS scenes or sources during reconciliation.
 */

import type { OBSScene, OBSSceneSource } from '../types/index.ts';
import { parseVideoSettingsV5, type OBSVideoSettingsV5 } from './obsProtocol.ts';

export type OperationalVisibilityState = 'CONFIRMED_VISIBLE' | 'CONFIRMED_NOT_VISIBLE' | 'UNKNOWN';

export interface ReconciledSceneItem extends OBSSceneSource {
  sceneItemId: number;
  sourceType: string;
  isGroup: boolean;
  /** Nesting path from parent container (e.g., ['MAIN', 'GRP_OVERLAYS']) */
  containerPath: string[];
  /** Effective visibility considering all ancestor containers in this scene */
  effectiveEnabled: boolean;
}

export interface ReconciledSceneGraph {
  revision: number;
  generation: number;
  synchronized: boolean;
  graphComplete: boolean;
  transitionInProgress: boolean;
  stale: boolean;
  syncedAt: number | null;
  /** Timestamp of the most recent read-only verification of Program's direct/group/nested sources (NEVER extended by Program/Stream alone). */
  programSourcesVerifiedAt?: number | null;
  obsVersion: string | null;
  /** Read-only OBS GetVideoSettings evidence (null when unavailable/invalid/stale). */
  videoSettings?: OBSVideoSettingsV5 | null;
  videoSettingsStatus?: 'VERIFIED' | 'UNVERIFIED' | 'INVALID';
  videoSettingsReason?: string | null;
  currentProgramScene: string;
  currentPreviewScene: string;
  studioMode: boolean | null;
  streamActive: boolean | null;
  recordingActive: boolean | null;
  virtualCamActive: boolean | null;
  currentTransitionName: string | null;
  currentTransitionDurationMs?: number | null;
  sceneCollectionName?: string | null;
  availableTransitions: string[];
  /** Flat scenes list compatible with legacy OBSScene UI components (includes nested/group items). */
  scenes: OBSScene[];
  /** Optional OBS v5 sceneUuid mapping keyed by sceneName when reported by OBS Studio. */
  sceneUuids?: Record<string, string>;
  /** Detailed items per scene including ancestor container path & effective enabled state. */
  detailedByScene: Record<string, ReconciledSceneItem[]>;
  /** Group item lists keyed by group sourceName. */
  groupItems: Record<string, ReconciledSceneItem[]>;
  /** Set of scene names whose item fetch failed, forcing UNKNOWN on queries. */
  incompleteContainers: string[];
  /** Non-critical optional capabilities unavailable on host OBS (e.g., virtualCamStatus without v4l2loopback). */
  optionalWarnings?: string[];
  /** Structured RPC failure diagnostics (never contains secrets). */
  rpcErrors?: Array<{ rpc: string; target?: string; message: string }>;
}

export interface OBSGraphFetcher {
  getVersion?: () => Promise<{ obsVersion?: string; obsWebSocketVersion?: string; rpcVersion?: number }>;
  getSceneList: () => Promise<{
    currentProgramSceneName?: string;
    currentProgramSceneUuid?: string;
    currentPreviewSceneName?: string;
    currentPreviewSceneUuid?: string;
    scenes?: Array<{ sceneName: string; sceneUuid?: string }>;
  }>;
  getSceneItemList: (sceneName: string) => Promise<{ sceneItems?: any[] }>;
  getGroupSceneItemList?: (sceneName: string) => Promise<{ sceneItems?: any[] }>;
  getInputSettings?: (inputName: string) => Promise<{
    inputSettings?: { url?: string; is_local_file?: unknown; local_file?: unknown };
    inputKind?: string;
  }>;
  getSceneTransitionList?: () => Promise<{ transitions?: Array<{ transitionName: string }>; currentSceneTransitionName?: string }>;
  getCurrentSceneTransition?: () => Promise<{ transitionName?: string; transitionDuration?: number | null }>;
  getSceneCollectionList?: () => Promise<{ currentSceneCollectionName?: string }>;
  getStudioModeEnabled?: () => Promise<{ studioModeEnabled?: boolean }>;
  getStreamStatus?: () => Promise<Record<string, any>>;
  getRecordStatus?: () => Promise<{ outputActive?: boolean }>;
  getVirtualCamStatus?: () => Promise<{ outputActive?: boolean }>;
  getVideoSettings?: () => Promise<Record<string, any>>;
}

export function createEmptyReconciledGraph(generation = 0): ReconciledSceneGraph {
  return {
    revision: 0,
    generation,
    synchronized: false,
    graphComplete: false,
    transitionInProgress: false,
    stale: true,
    syncedAt: null,
    programSourcesVerifiedAt: null,
    obsVersion: null,
    videoSettings: null,
    videoSettingsStatus: 'UNVERIFIED',
    videoSettingsReason: 'Sin reconciliación OBS vigente',
    currentProgramScene: '',
    currentPreviewScene: '',
    studioMode: null,
    streamActive: null,
    recordingActive: null,
    virtualCamActive: null,
    currentTransitionName: null,
    currentTransitionDurationMs: null,
    sceneCollectionName: null,
    availableTransitions: [],
    scenes: [],
    sceneUuids: {},
    detailedByScene: {},
    groupItems: {},
    incompleteContainers: [],
    optionalWarnings: [],
    rpcErrors: [],
  };
}

/**
 * Fetches a full read-only snapshot from OBS, recursively expanding groups and nested scenes.
 * Guards against circular nested-scene references and marks `graphComplete = false` if any container fails.
 */
function extractActiveBrowserUrl(
  inputSettings?: { url?: string; is_local_file?: unknown; local_file?: unknown },
): string | undefined {
  if (!inputSettings || typeof inputSettings !== 'object') return undefined;
  if (inputSettings.is_local_file === true) return undefined;
  if (inputSettings.is_local_file !== undefined && typeof inputSettings.is_local_file !== 'boolean') return undefined;
  if (
    inputSettings.is_local_file === undefined
    && typeof inputSettings.local_file === 'string'
    && inputSettings.local_file.trim().length > 0
  ) {
    return undefined;
  }
  return typeof inputSettings.url === 'string' && inputSettings.url ? inputSettings.url : undefined;
}

export async function reconcileOBSGraph(
  fetcher: OBSGraphFetcher,
  generation: number,
  previousRevision: number,
  isCurrentGeneration: () => boolean = () => true,
): Promise<ReconciledSceneGraph> {
  const incompleteContainers: string[] = [];
  const optionalWarnings: string[] = [];
  const rpcErrors: Array<{ rpc: string; target?: string; message: string }> = [];
  const rawSceneItems = new Map<string, any[]>();
  const rawGroupItems = new Map<string, any[]>();
  const inputUrlCache = new Map<string, Promise<string | undefined>>();

  const resolveBrowserUrl = (inputName: string): Promise<string | undefined> => {
    if (!fetcher.getInputSettings) return Promise.resolve(undefined);
    let cached = inputUrlCache.get(inputName);
    if (!cached) {
      cached = fetcher.getInputSettings(inputName)
        .then((res) => extractActiveBrowserUrl(res?.inputSettings))
        .catch(() => undefined);
      inputUrlCache.set(inputName, cached);
    }
    return cached;
  };

  let obsVersion: string | null = null;
  if (fetcher.getVersion) {
    try {
      const ver = await fetcher.getVersion();
      if (typeof ver?.obsVersion === 'string') obsVersion = ver.obsVersion;
    } catch {
      // Optional metadata; does not fail graph sync.
    }
  }
  if (!isCurrentGeneration()) return createEmptyReconciledGraph(generation);

  const sceneList = await fetcher.getSceneList();
  if (!isCurrentGeneration()) return createEmptyReconciledGraph(generation);

  const sceneNames: string[] = Array.isArray(sceneList?.scenes)
    ? sceneList.scenes.map((s) => s.sceneName).filter((n): n is string => typeof n === 'string' && n.length > 0)
    : [];
  const sceneUuids: Record<string, string> = {};
  if (Array.isArray(sceneList?.scenes)) {
    for (const s of sceneList.scenes) {
      if (typeof s?.sceneName === 'string' && s.sceneName && typeof s?.sceneUuid === 'string' && s.sceneUuid) {
        sceneUuids[s.sceneName] = s.sceneUuid;
      }
    }
  }
  if (typeof sceneList?.currentProgramSceneName === 'string' && typeof sceneList?.currentProgramSceneUuid === 'string' && sceneList.currentProgramSceneUuid) {
    sceneUuids[sceneList.currentProgramSceneName] = sceneList.currentProgramSceneUuid;
  }
  if (typeof sceneList?.currentPreviewSceneName === 'string' && typeof sceneList?.currentPreviewSceneUuid === 'string' && sceneList.currentPreviewSceneUuid) {
    sceneUuids[sceneList.currentPreviewSceneName] = sceneList.currentPreviewSceneUuid;
  }
  const sceneNameSet = new Set(sceneNames);

  // Fetch top-level items for all scenes
  for (const sceneName of sceneNames) {
    if (!isCurrentGeneration()) return createEmptyReconciledGraph(generation);
    try {
      const res = await fetcher.getSceneItemList(sceneName);
      if (Array.isArray(res?.sceneItems)) {
        rawSceneItems.set(sceneName, res.sceneItems);
      } else {
        incompleteContainers.push(sceneName);
      }
    } catch (err: any) {
      incompleteContainers.push(sceneName);
      rpcErrors.push({ rpc: 'GetSceneItemList', target: sceneName, message: String(err?.message || 'error') });
    }
  }

  // Discover and fetch all groups referenced in scenes (GetGroupSceneItemList)
  const groupQueue: string[] = [];
  const seenGroups = new Set<string>();
  for (const items of rawSceneItems.values()) {
    for (const item of items) {
      if (item?.isGroup === true && typeof item.sourceName === 'string' && !seenGroups.has(item.sourceName)) {
        seenGroups.add(item.sourceName);
        groupQueue.push(item.sourceName);
      }
    }
  }

  while (groupQueue.length > 0) {
    const groupName = groupQueue.shift()!;
    if (!isCurrentGeneration()) return createEmptyReconciledGraph(generation);
    if (!fetcher.getGroupSceneItemList) {
      incompleteContainers.push(`group:${groupName}`);
      continue;
    }
    try {
      const res = await fetcher.getGroupSceneItemList(groupName);
      if (Array.isArray(res?.sceneItems)) {
        rawGroupItems.set(groupName, res.sceneItems);
        for (const child of res.sceneItems) {
          if (child?.isGroup === true && typeof child.sourceName === 'string' && !seenGroups.has(child.sourceName)) {
            seenGroups.add(child.sourceName);
            groupQueue.push(child.sourceName);
          }
        }
      } else {
        incompleteContainers.push(`group:${groupName}`);
      }
    } catch (err: any) {
      incompleteContainers.push(`group:${groupName}`);
      rpcErrors.push({ rpc: 'GetGroupSceneItemList', target: groupName, message: String(err?.message || 'error') });
    }
  }

  // Recursive expansion helper with cycle detection
  const expandContainer = async (
    containerName: string,
    items: any[],
    parentPath: string[],
    parentEnabled: boolean,
    visitedScenes: Set<string>,
  ): Promise<ReconciledSceneItem[]> => {
    const results: ReconciledSceneItem[] = [];
    for (const item of items) {
      const itemEnabled = Boolean(item?.sceneItemEnabled);
      const effectiveEnabled = parentEnabled && itemEnabled;
      const isGroup = Boolean(item?.isGroup);
      const sourceType = String(item?.sourceType || (isGroup ? 'OBS_SOURCE_TYPE_SCENE' : 'OBS_SOURCE_TYPE_INPUT'));
      const type = String(item?.inputKind || item?.sourceType || 'source');
      const name = String(item?.sourceName || '');
      const sceneItemId = Number(item?.sceneItemId);

      let browserUrl: string | undefined;
      if (type === 'browser_source' && name) {
        browserUrl = await resolveBrowserUrl(name);
      }

      results.push({
        id: String(item?.sceneItemId ?? ''),
        sceneItemId,
        name,
        type,
        sourceType,
        isGroup,
        enabled: itemEnabled,
        locked: Boolean(item?.sceneItemLocked),
        browserUrl,
        containerPath: [...parentPath],
        effectiveEnabled,
      });

      // Expand group children
      if (isGroup && name) {
        const gItems = rawGroupItems.get(name);
        if (gItems) {
          const children = await expandContainer(name, gItems, [...parentPath, name], effectiveEnabled, visitedScenes);
          results.push(...children);
        }
      } else if (!isGroup && sourceType === 'OBS_SOURCE_TYPE_SCENE' && name && sceneNameSet.has(name)) {
        // Expand nested scene children with cycle guard
        if (!visitedScenes.has(name)) {
          const nextVisited = new Set(visitedScenes);
          nextVisited.add(name);
          const nestedItems = rawSceneItems.get(name);
          if (nestedItems) {
            const children = await expandContainer(name, nestedItems, [...parentPath, name], effectiveEnabled, nextVisited);
            results.push(...children);
          } else {
            incompleteContainers.push(`nested:${name}`);
          }
        }
      }
    }
    return results;
  };

  const detailedByScene: Record<string, ReconciledSceneItem[]> = {};
  const scenes: OBSScene[] = [];
  for (let idx = 0; idx < sceneNames.length; idx++) {
    const sceneName = sceneNames[idx];
    const items = rawSceneItems.get(sceneName) || [];
    const expanded = await expandContainer(sceneName, items, [sceneName], true, new Set([sceneName]));
    detailedByScene[sceneName] = expanded;
    scenes.push({
      id: `scene-${idx + 1}`,
      name: sceneName,
      // Top-level sources preserve direct sceneItemId semantics while nested/group browser sources
      // are also visible to live reconciliation.
      sources: expanded.map((it) => ({
        id: it.id,
        name: it.name,
        type: it.type,
        enabled: it.effectiveEnabled,
        locked: it.locked,
        ...(it.browserUrl ? { browserUrl: it.browserUrl } : {}),
      })),
    });
  }

  const groupItems: Record<string, ReconciledSceneItem[]> = {};
  for (const [groupName, gItems] of rawGroupItems.entries()) {
    groupItems[groupName] = await expandContainer(groupName, gItems, [groupName], true, new Set());
  }

  let availableTransitions: string[] = [];
  let currentTransitionName: string | null = null;
  let currentTransitionDurationMs: number | null = null;
  if (fetcher.getSceneTransitionList) {
    try {
      const tr = await fetcher.getSceneTransitionList();
      availableTransitions = [...new Set((tr?.transitions || []).map((t) => t.transitionName).filter((n): n is string => typeof n === 'string' && n.length > 0))];
      currentTransitionName = typeof tr?.currentSceneTransitionName === 'string' ? tr.currentSceneTransitionName : null;
    } catch (err: any) {
      incompleteContainers.push('transitions');
      rpcErrors.push({ rpc: 'GetSceneTransitionList', message: String(err?.message || 'error') });
    }
  }
  if (fetcher.getCurrentSceneTransition) {
    try {
      const curTr = await fetcher.getCurrentSceneTransition();
      if (typeof curTr?.transitionDuration === 'number' && Number.isFinite(curTr.transitionDuration) && curTr.transitionDuration >= 0) {
        currentTransitionDurationMs = Math.round(curTr.transitionDuration);
      }
      if (!currentTransitionName && typeof curTr?.transitionName === 'string' && curTr.transitionName) {
        currentTransitionName = curTr.transitionName;
      }
    } catch {
      /* Optional in minimal/legacy mocks; never blocks graphComplete */
    }
  }

  let sceneCollectionName: string | null = null;
  if (fetcher.getSceneCollectionList) {
    try {
      const col = await fetcher.getSceneCollectionList();
      if (typeof col?.currentSceneCollectionName === 'string' && col.currentSceneCollectionName.trim()) {
        sceneCollectionName = col.currentSceneCollectionName.trim();
      }
    } catch {
      /* Optional in minimal mocks; never blocks graphComplete */
    }
  }

  let studioMode: boolean | null = null;
  if (fetcher.getStudioModeEnabled) {
    try {
      const st = await fetcher.getStudioModeEnabled();
      if (typeof st?.studioModeEnabled === 'boolean') {
        studioMode = st.studioModeEnabled;
      } else {
        incompleteContainers.push('studioMode');
        rpcErrors.push({ rpc: 'GetStudioModeEnabled', message: 'studioModeEnabled missing or invalid' });
      }
    } catch (err: any) {
      incompleteContainers.push('studioMode');
      rpcErrors.push({ rpc: 'GetStudioModeEnabled', message: String(err?.message || 'error') });
    }
  }

  let streamActive: boolean | null = null;
  if (fetcher.getStreamStatus) {
    try {
      const s = await fetcher.getStreamStatus();
      if (typeof s?.outputActive === 'boolean') {
        streamActive = s.outputActive;
      } else {
        incompleteContainers.push('streamStatus');
        rpcErrors.push({ rpc: 'GetStreamStatus', message: 'outputActive missing or invalid' });
      }
    } catch (err: any) {
      incompleteContainers.push('streamStatus');
      rpcErrors.push({ rpc: 'GetStreamStatus', message: String(err?.message || 'error') });
    }
  }

  let recordingActive: boolean | null = null;
  if (fetcher.getRecordStatus) {
    try {
      const r = await fetcher.getRecordStatus();
      if (typeof r?.outputActive === 'boolean') recordingActive = r.outputActive;
    } catch (err: any) {
      // Optional on stations where local recording is disabled; log warning without falsely breaking graphComplete
      optionalWarnings.push('recordStatus');
      rpcErrors.push({ rpc: 'GetRecordStatus', message: String(err?.message || 'error') });
    }
  }

  let virtualCamActive: boolean | null = null;
  if (fetcher.getVirtualCamStatus) {
    try {
      const v = await fetcher.getVirtualCamStatus();
      if (typeof v?.outputActive === 'boolean') virtualCamActive = v.outputActive;
    } catch (err: any) {
      // B01-RC2-001 (09F): On Linux OBS 32.2.0 without v4l2loopback, GetVirtualCamStatus can fail
      // (e.g. ResourceNotFound / 501). Treat virtualCamStatus as optional metadata (null) rather than
      // poisoning Broadcast Guardian graphComplete into permanent STATE_UNKNOWN.
      optionalWarnings.push('virtualCamStatus');
      rpcErrors.push({ rpc: 'GetVirtualCamStatus', message: String(err?.message || 'error') });
    }
  }

  let videoSettings: OBSVideoSettingsV5 | null = null;
  let videoSettingsStatus: 'VERIFIED' | 'UNVERIFIED' | 'INVALID' = 'UNVERIFIED';
  let videoSettingsReason: string | null = 'GetVideoSettings no consultado';
  if (fetcher.getVideoSettings) {
    try {
      const rawVs = await fetcher.getVideoSettings();
      const parsedVs = parseVideoSettingsV5(rawVs);
      if (parsedVs.ok) {
        videoSettings = parsedVs.settings;
        videoSettingsStatus = 'VERIFIED';
        videoSettingsReason = null;
      } else {
        const isEmpty = !rawVs || (typeof rawVs === 'object' && Object.keys(rawVs).length === 0);
        videoSettingsStatus = isEmpty ? 'UNVERIFIED' : 'INVALID';
        videoSettingsReason = parsedVs.reason;
        optionalWarnings.push('videoSettings');
      }
    } catch (err: any) {
      videoSettingsStatus = 'UNVERIFIED';
      videoSettingsReason = `Error GetVideoSettings: ${String(err?.message || 'error')}`;
      optionalWarnings.push('videoSettings');
      rpcErrors.push({ rpc: 'GetVideoSettings', message: String(err?.message || 'error') });
    }
  }

  const currentProgramScene = typeof sceneList?.currentProgramSceneName === 'string' ? sceneList.currentProgramSceneName : '';
  const currentPreviewScene = typeof sceneList?.currentPreviewSceneName === 'string' ? sceneList.currentPreviewSceneName : '';
  if (!currentProgramScene || !sceneNameSet.has(currentProgramScene)) {
    incompleteContainers.push('programScene');
    rpcErrors.push({ rpc: 'GetSceneList', message: 'Program not in scene inventory' });
  }
  const graphComplete = incompleteContainers.length === 0;

  const syncedAt = Date.now();
  return {
    revision: previousRevision + 1,
    generation,
    synchronized: true,
    graphComplete,
    transitionInProgress: false,
    stale: false,
    syncedAt,
    programSourcesVerifiedAt: graphComplete ? syncedAt : null,
    obsVersion,
    videoSettings: graphComplete ? videoSettings : null,
    videoSettingsStatus: graphComplete ? videoSettingsStatus : 'UNVERIFIED',
    videoSettingsReason: graphComplete ? videoSettingsReason : 'Grafo OBS incompleto',
    currentProgramScene,
    currentPreviewScene,
    studioMode,
    streamActive,
    recordingActive,
    virtualCamActive,
    currentTransitionName,
    currentTransitionDurationMs,
    sceneCollectionName,
    availableTransitions,
    scenes,
    sceneUuids,
    detailedByScene,
    groupItems,
    incompleteContainers,
    optionalWarnings,
    rpcErrors,
  };
}

/**
 * Bounded read-only verification of ONLY the active Program scene subtree:
 * top-level items, OBS groups (GetGroupSceneItemList, including nested groups),
 * and nested scenes (GetSceneItemList with cycle protection).
 *
 * Intentionally does NOT refresh full-collection `graph.syncedAt`; updates only
 * Program-subtree visibility evidence (`programSourcesVerifiedAt`) so linked graphics
 * remain genuinely verified between full 60 s inventory reconciliations without
 * faking full-inventory freshness or widening the 10 s Guardian TTL.
 */
export interface ProgramSceneTreeVerification {
  complete: boolean;
  sceneName: string;
  items: ReconciledSceneItem[];
  flatSources: OBSSceneSource[];
  groupItems: Record<string, ReconciledSceneItem[]>;
  incompleteContainers: string[];
  rpcErrors: Array<{ rpc: string; target?: string; message: string }>;
  verifiedAt: number;
}

export async function reconcileProgramSceneTree(
  fetcher: Pick<OBSGraphFetcher, 'getSceneItemList' | 'getGroupSceneItemList' | 'getInputSettings'>,
  programSceneName: string,
  knownSceneNames: ReadonlySet<string>,
  isCurrentGeneration: () => boolean = () => true,
): Promise<ProgramSceneTreeVerification> {
  const incompleteContainers: string[] = [];
  const rpcErrors: Array<{ rpc: string; target?: string; message: string }> = [];
  const rawSceneItems = new Map<string, any[]>();
  const rawGroupItems = new Map<string, any[]>();
  const inputUrlCache = new Map<string, Promise<string | undefined>>();

  if (!programSceneName || !knownSceneNames.has(programSceneName)) {
    return {
      complete: false,
      sceneName: programSceneName,
      items: [],
      flatSources: [],
      groupItems: {},
      incompleteContainers: ['programScene'],
      rpcErrors: [{ rpc: 'GetSceneItemList', target: programSceneName, message: 'Program not in scene inventory' }],
      verifiedAt: Date.now(),
    };
  }

  const resolveBrowserUrl = (inputName: string): Promise<string | undefined> => {
    if (!fetcher.getInputSettings) return Promise.resolve(undefined);
    let cached = inputUrlCache.get(inputName);
    if (!cached) {
      cached = fetcher.getInputSettings(inputName)
        .then((res) => extractActiveBrowserUrl(res?.inputSettings))
        .catch(() => undefined);
      inputUrlCache.set(inputName, cached);
    }
    return cached;
  };

  const sceneQueue: string[] = [programSceneName];
  const seenScenes = new Set<string>([programSceneName]);
  const groupQueue: string[] = [];
  const seenGroups = new Set<string>();

  const discoverNested = (items: any[]) => {
    for (const item of items) {
      const name = typeof item?.sourceName === 'string' ? item.sourceName : '';
      if (!name) continue;
      if (item?.isGroup === true) {
        if (!seenGroups.has(name)) {
          seenGroups.add(name);
          groupQueue.push(name);
        }
      } else if (item?.sourceType === 'OBS_SOURCE_TYPE_SCENE' && knownSceneNames.has(name)) {
        if (!seenScenes.has(name)) {
          seenScenes.add(name);
          sceneQueue.push(name);
        }
      }
    }
  };

  while (sceneQueue.length > 0 || groupQueue.length > 0) {
    if (!isCurrentGeneration()) {
      return {
        complete: false,
        sceneName: programSceneName,
        items: [],
        flatSources: [],
        groupItems: {},
        incompleteContainers: ['generation_changed'],
        rpcErrors,
        verifiedAt: Date.now(),
      };
    }

    if (sceneQueue.length > 0) {
      const targetScene = sceneQueue.shift()!;
      try {
        const res = await fetcher.getSceneItemList(targetScene);
        if (Array.isArray(res?.sceneItems)) {
          rawSceneItems.set(targetScene, res.sceneItems);
          discoverNested(res.sceneItems);
        } else {
          incompleteContainers.push(targetScene);
          rpcErrors.push({ rpc: 'GetSceneItemList', target: targetScene, message: 'sceneItems missing or invalid' });
        }
      } catch (err: any) {
        incompleteContainers.push(targetScene);
        rpcErrors.push({ rpc: 'GetSceneItemList', target: targetScene, message: String(err?.message || 'error') });
      }
      continue;
    }

    const groupName = groupQueue.shift()!;
    if (!fetcher.getGroupSceneItemList) {
      incompleteContainers.push(`group:${groupName}`);
      rpcErrors.push({ rpc: 'GetGroupSceneItemList', target: groupName, message: 'fetcher unavailable' });
      continue;
    }
    try {
      const res = await fetcher.getGroupSceneItemList(groupName);
      if (Array.isArray(res?.sceneItems)) {
        rawGroupItems.set(groupName, res.sceneItems);
        discoverNested(res.sceneItems);
      } else {
        incompleteContainers.push(`group:${groupName}`);
        rpcErrors.push({ rpc: 'GetGroupSceneItemList', target: groupName, message: 'sceneItems missing or invalid' });
      }
    } catch (err: any) {
      incompleteContainers.push(`group:${groupName}`);
      rpcErrors.push({ rpc: 'GetGroupSceneItemList', target: groupName, message: String(err?.message || 'error') });
    }
  }

  const expandContainer = async (
    items: any[],
    parentPath: string[],
    parentEnabled: boolean,
    visitedScenes: Set<string>,
  ): Promise<ReconciledSceneItem[]> => {
    const results: ReconciledSceneItem[] = [];
    for (const item of items) {
      const itemEnabled = Boolean(item?.sceneItemEnabled);
      const effectiveEnabled = parentEnabled && itemEnabled;
      const isGroup = Boolean(item?.isGroup);
      const sourceType = String(item?.sourceType || (isGroup ? 'OBS_SOURCE_TYPE_SCENE' : 'OBS_SOURCE_TYPE_INPUT'));
      const type = String(item?.inputKind || item?.sourceType || 'source');
      const name = String(item?.sourceName || '');
      const sceneItemId = Number(item?.sceneItemId);

      let browserUrl: string | undefined;
      if (type === 'browser_source' && name) {
        browserUrl = await resolveBrowserUrl(name);
      }

      results.push({
        id: String(item?.sceneItemId ?? ''),
        sceneItemId,
        name,
        type,
        sourceType,
        isGroup,
        enabled: itemEnabled,
        locked: Boolean(item?.sceneItemLocked),
        browserUrl,
        containerPath: [...parentPath],
        effectiveEnabled,
      });

      if (isGroup && name) {
        const gItems = rawGroupItems.get(name);
        if (gItems) {
          const children = await expandContainer(gItems, [...parentPath, name], effectiveEnabled, visitedScenes);
          results.push(...children);
        }
      } else if (!isGroup && sourceType === 'OBS_SOURCE_TYPE_SCENE' && name && knownSceneNames.has(name)) {
        if (!visitedScenes.has(name)) {
          const nextVisited = new Set(visitedScenes);
          nextVisited.add(name);
          const nestedItems = rawSceneItems.get(name);
          if (nestedItems) {
            const children = await expandContainer(nestedItems, [...parentPath, name], effectiveEnabled, nextVisited);
            results.push(...children);
          } else {
            incompleteContainers.push(`nested:${name}`);
          }
        }
      }
    }
    return results;
  };

  const rootItems = rawSceneItems.get(programSceneName) || [];
  const expanded = await expandContainer(rootItems, [programSceneName], true, new Set([programSceneName]));
  const groupItems: Record<string, ReconciledSceneItem[]> = {};
  for (const [groupName, gItems] of rawGroupItems.entries()) {
    groupItems[groupName] = await expandContainer(gItems, [groupName], true, new Set());
  }

  return {
    complete: incompleteContainers.length === 0,
    sceneName: programSceneName,
    items: expanded,
    flatSources: expanded.map((it) => ({
      id: it.id,
      name: it.name,
      type: it.type,
      enabled: it.effectiveEnabled,
      locked: it.locked,
      ...(it.browserUrl ? { browserUrl: it.browserUrl } : {}),
    })),
    groupItems,
    incompleteContainers,
    rpcErrors,
    verifiedAt: Date.now(),
  };
}

/**
 * Evaluates confirmed effective operational visibility of a named source in the current Program scene.
 *
 * Guarantees:
 * - Returns `UNKNOWN` if disconnected, unsynchronized, stale, mid-transition, or graph incomplete.
 * - Returns `CONFIRMED_VISIBLE` if at least one fully-enabled path (direct, group, or nested scene)
 *   reaches `sourceName` inside `currentProgramScene`.
 * - Returns `CONFIRMED_NOT_VISIBLE` ONLY when the Program graph is complete and no enabled path reaches it.
 * - Never treats disabled status in a non-Program scene as proof that the source is hidden in Program.
 */
export function evaluateSourceVisibilityInProgram(
  graph: ReconciledSceneGraph,
  sourceName: string,
  options?: { maxFreshnessMs?: number; nowMs?: number },
): OperationalVisibilityState {
  if (!graph.synchronized || graph.stale || !graph.graphComplete || graph.transitionInProgress || !graph.currentProgramScene) {
    return 'UNKNOWN';
  }
  if (options?.maxFreshnessMs !== undefined) {
    const hasWallTimestamp = typeof graph.programSourcesVerifiedAt === 'number' || typeof graph.syncedAt === 'number';
    if (hasWallTimestamp) {
      const verifiedAt = graph.programSourcesVerifiedAt !== undefined ? graph.programSourcesVerifiedAt : graph.syncedAt;
      if (verifiedAt === null) {
        return 'UNKNOWN';
      }
      const now = options.nowMs ?? Date.now();
      if (now - verifiedAt > options.maxFreshnessMs) {
        return 'UNKNOWN';
      }
    }
  }
  const programItems = graph.detailedByScene[graph.currentProgramScene];
  if (!Array.isArray(programItems)) {
    return 'UNKNOWN';
  }
  const target = sourceName.trim().toLocaleLowerCase();
  const matching = programItems.filter((item) => item.name.trim().toLocaleLowerCase() === target);
  if (matching.some((item) => item.effectiveEnabled)) {
    return 'CONFIRMED_VISIBLE';
  }
  return 'CONFIRMED_NOT_VISIBLE';
}
