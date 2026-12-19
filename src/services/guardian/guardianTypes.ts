/**
 * OBS MASTER V5.0 — Broadcast Guardian Type Contracts & Operation Classification
 * (Checkpoints 06.2, 06.4, 06.5, 06.7, 06.8, 06.17).
 */

export type OperationClass =
  | 'A_OBSERVATION'
  | 'B_EDITORIAL'
  | 'C_AUDIOVISUAL'
  | 'D_CRITICAL'
  | 'E_EMERGENCY';

export type GuardianActionId =
  | 'OBSERVE_STATUS'
  | 'EXPORT_DIAGNOSTICS'
  | 'EDIT_DRAFT'
  | 'ORGANIZE_LIBRARY'
  | 'PUBLISH_GRAPHIC'
  | 'TOGGLE_SOURCE_VISIBILITY'
  | 'SET_PREVIEW_SCENE'
  | 'SET_PROGRAM_SCENE'
  | 'TRIGGER_TRANSITION'
  | 'START_STREAM'
  | 'STOP_STREAM'
  | 'RESTORE_BACKUP'
  | 'DELETE_MEDIA_ASSET'
  | 'EMERGENCY_GRAPHICS_CLEAR';

export type GuardianDecision =
  | 'ALLOW'
  | 'REQUIRE_CONFIRMATION'
  | 'DENY'
  | 'STATE_UNKNOWN';

export type OperationalState =
  | 'OFF_AIR_CONFIRMED'
  | 'ON_AIR_CONFIRMED'
  | 'STREAM_RECONNECTING'
  | 'TRANSITION_IN_PROGRESS'
  | 'OBS_DISCONNECTED'
  | 'OBS_SYNCHRONIZING'
  | 'STATE_UNKNOWN';

export type ProductionProfile =
  | 'DIRECT_OBS_YOUTUBE'
  | 'EXTERNAL_PLATFORM_WORKFLOW';

export interface ProductionProfileConfig {
  mode: ProductionProfile;
  streamingOwner: 'OBS_STUDIO' | 'EXTERNAL_PLATFORM';
  videoEncoderOwner: 'OBS_STUDIO';
  virtualCameraRequired: boolean;
  localRecordingEnabled: boolean;
  multistreamEnabled: false;
}

export const DIRECT_OBS_YOUTUBE_PROFILE: ProductionProfileConfig = {
  mode: 'DIRECT_OBS_YOUTUBE',
  streamingOwner: 'OBS_STUDIO',
  videoEncoderOwner: 'OBS_STUDIO',
  virtualCameraRequired: false,
  localRecordingEnabled: false,
  multistreamEnabled: false,
};

export const EXTERNAL_PLATFORM_PROFILE: ProductionProfileConfig = {
  mode: 'EXTERNAL_PLATFORM_WORKFLOW',
  streamingOwner: 'EXTERNAL_PLATFORM',
  videoEncoderOwner: 'OBS_STUDIO',
  virtualCameraRequired: true,
  localRecordingEnabled: false,
  multistreamEnabled: false,
};

export type LiveGraphicProtectionState =
  | 'DRAFT'
  | 'PUBLISHED'
  | 'POTENTIALLY_VISIBLE'
  | 'CONFIRMED_NOT_VISIBLE'
  | 'UNKNOWN';

export type DispatchLifecycleState =
  | 'REQUESTED'
  | 'VALIDATING'
  | 'CONFIRMATION_REQUIRED'
  | 'AUTHORIZED'
  | 'DISPATCHED'
  | 'ACKNOWLEDGED'
  | 'RECONCILING'
  | 'CONFIRMED'
  | 'REJECTED'
  | 'CANCELLED'
  | 'OUTCOME_UNKNOWN';

export interface GuardianResult {
  decision: GuardianDecision;
  actionId: GuardianActionId;
  operationClass: OperationClass;
  reasonCode: string;
  message: string;
  operationalState: OperationalState;
  requiredStateRevision?: number;
  requiredConnectionGeneration?: number;
  confirmationTtlMs?: number;
  expiresAtMonoMs?: number;
}

export interface ConfirmationGrant {
  tokenId: string;
  actionId: GuardianActionId;
  targetKey: string;
  requiredConnectionGeneration: number;
  requiredStateRevision: number;
  requiredProgramScene: string;
  requiredCollection: string;
  requiredContentHash?: string;
  requiredStationRevision?: number;
  requiredGraphicsInstanceId?: string | null;
  requiredGraphicsDataDirHash?: string | null;
  issuedAtMonoMs: number;
  expiresAtMonoMs: number;
  used: boolean;
}

export interface OperatorAuditEntry {
  actionId: GuardianActionId;
  operationClass: OperationClass;
  requestedAt: string;
  targetType: string;
  decision: GuardianDecision;
  reasonCode: string;
  connectionGeneration: number;
  stateRevision: number;
  confirmationStatus: 'NOT_REQUIRED' | 'REQUIRED' | 'CONFIRMED' | 'EXPIRED' | 'REUSED' | 'STALE_CONTEXT' | 'DENIED';
  dispatchStatus: DispatchLifecycleState;
  result: string;
  completedAt: string;
}

export type EmergencyClearOutcome =
  | 'ALL_CLEAR'
  | 'PARTIAL'
  | 'FAILED'
  | 'OBS_DISCONNECTED';

export interface EmergencyClearExcludedSource {
  container: string;
  sourceName: string;
  sceneItemId: number;
  reason: string;
}

export interface EmergencyClearReport {
  status: EmergencyClearOutcome;
  attemptedManagedSources: number;
  hiddenSources: number;
  failures: string[];
  untouchedNonManagedSources: number;
  identityVerifiedCount?: number;
  postClearVerified?: boolean;
  alreadyHiddenManagedSources?: number;
  excludedSources?: EmergencyClearExcludedSource[];
  uncertainSources?: EmergencyClearExcludedSource[];
  htmlCleared?: boolean;
  htmlClearError?: string;
  cameraTouched: false;
  audioTouched: false;
  streamTouched: false;
  recordingTouched: false;
  publishedContentPreserved: true;
  completedAt: string;
}

export const OPERATION_CLASSIFICATION: Record<GuardianActionId, OperationClass> = {
  OBSERVE_STATUS: 'A_OBSERVATION',
  EXPORT_DIAGNOSTICS: 'A_OBSERVATION',
  EDIT_DRAFT: 'B_EDITORIAL',
  ORGANIZE_LIBRARY: 'B_EDITORIAL',
  PUBLISH_GRAPHIC: 'C_AUDIOVISUAL',
  TOGGLE_SOURCE_VISIBILITY: 'C_AUDIOVISUAL',
  SET_PREVIEW_SCENE: 'C_AUDIOVISUAL',
  SET_PROGRAM_SCENE: 'C_AUDIOVISUAL',
  TRIGGER_TRANSITION: 'C_AUDIOVISUAL',
  START_STREAM: 'D_CRITICAL',
  STOP_STREAM: 'D_CRITICAL',
  RESTORE_BACKUP: 'D_CRITICAL',
  DELETE_MEDIA_ASSET: 'D_CRITICAL',
  EMERGENCY_GRAPHICS_CLEAR: 'E_EMERGENCY',
};
