/**
 * Exact fail-closed live runner entrypoint and launch-configuration validator
 * for the isolated single-baseline pre-billing proxy bridge.
 *
 * Unconditionally refuses to bind a socket or dispatch any upstream call if:
 *   1. `enforcement` ({ enforcer, caseId }) is missing, null, invalid, not a
 *      genuine bound Stage0CostEnforcer with verified SQLite ledger, or already
 *      latched STOPPED (HE-STAGE0-ENFORCEMENT-REQUIRED / HE-STAGE0-STOPPED).
 *   2. Offline-mock mode is enabled anywhere in config or environment
 *      (allowOfflineLoopbackMock, mode='offline', mockUpstream, or any
 *      FORBIDDEN_LIVE_MOCK_ENV_VARS) (HE-STAGE0-LIVE-MOCK-FORBIDDEN).
 *   3. Launch configuration or adapter environment drifts from pinned baseline
 *      invariants (slot route, POST-only, loopback metering-proxy host/port,
 *      HE_THINKING_LEVEL, HE_MAX_OUTPUT_TOKENS, HE_REQUIRE_CLEAN_WORKSPACE=1,
 *      HE_TIME_BUDGET_S, zero HE_GBRAIN_*) (HE-STAGE0-LAUNCH-CONFIG-INVALID).
 *   4. STAGE0_PAID_CALLS_LOCKED === true (HE-STAGE0-LOCKED-001).
 */

import { resolve } from 'node:path';
import type { Stage0CostEnforcer } from './enforcer.ts';
import {
  FORBIDDEN_LIVE_MOCK_ENV_VARS,
  STAGE0_LIVE_AUTH_TOKEN_ENV,
  STAGE0_PAID_CALLS_LOCKED,
  Stage0IntegrityError,
  Stage0PaidCallsLockedError,
  Stage0StoppedError,
  type LiveStage0AdapterLaunchEnv,
  type LiveStage0LaunchValidationResult,
} from './types.ts';
import {
  assertValidEnforcementBinding,
  startUdsProxyBridge,
  type UdsProxyBridge,
} from './uds-bridge.ts';

export interface LiveStage0EnforcementBinding {
  enforcer: Stage0CostEnforcer;
  caseId: string;
  isPreflight?: boolean;
  /** Strictly forbidden to set true in live launches (must be false or omitted). */
  allowOfflineLoopbackMock?: false;
  /** Explicit >=16-char authorization token forwarded to enforcer.reserve() in live mode. */
  authorizationToken?: string;
  maxBodyBytes?: number;
}

export interface LiveStage0LaunchConfig {
  /** Host Unix socket path bind-mounted into the --network none container. */
  socketPath: string;
  /** Host loopback port of runner/proxy/metering-proxy.ts (1..65535). */
  upstreamPort: number;
  /** Must be strictly 127.0.0.1 (defaults to 127.0.0.1). */
  upstreamHost?: '127.0.0.1';
  /** Per-trial proxy slot id (yields exact allowed path /<slotId>/anthropic/v1/messages). */
  slotId: string;
  /** Optional explicit allowedPaths; if supplied must equal [`/${slotId}/anthropic/v1/messages`]. */
  allowedPaths?: readonly string[];
  /** Optional explicit allowedMethods; if supplied must equal ['POST']. */
  allowedMethods?: readonly string[];
  /** Optional socket file mode (defaults to 0o660). */
  socketMode?: number;
  /** Optional top-level >=16-char authorization token (falls back to enforcement.authorizationToken or HE_STAGE0_AUTHORIZATION_TOKEN). */
  authorizationToken?: string;
  /** Mandatory bound Stage0CostEnforcer + caseId (never optional, never null). */
  enforcement: LiveStage0EnforcementBinding;
  /** Optional container adapter launch environment validated against pinned lock invariants. */
  adapterEnv?: LiveStage0AdapterLaunchEnv;
}

function resolveLiveAuthorizationToken(config: LiveStage0LaunchConfig, env: NodeJS.ProcessEnv): string | undefined {
  if (config.enforcement?.authorizationToken !== undefined) {
    return config.enforcement.authorizationToken;
  }
  if (config.authorizationToken !== undefined) {
    return config.authorizationToken;
  }
  const fromEnv = env[STAGE0_LIVE_AUTH_TOKEN_ENV];
  return typeof fromEnv === 'string' && fromEnv.length > 0 ? fromEnv : undefined;
}

const VALID_SLOT_RE = /^[A-Za-z0-9._-]{1,128}$/;

function assertNoForbiddenMockFlags(config: unknown, env: NodeJS.ProcessEnv): void {
  const cfg = config && typeof config === 'object' ? (config as Record<string, unknown>) : {};
  const enf =
    cfg.enforcement && typeof cfg.enforcement === 'object'
      ? (cfg.enforcement as Record<string, unknown>)
      : {};

  if (enf.allowOfflineLoopbackMock !== undefined && enf.allowOfflineLoopbackMock !== false) {
    throw new Stage0IntegrityError(
      'HE-STAGE0-LIVE-MOCK-FORBIDDEN',
      'Live runner launch refused: enforcement.allowOfflineLoopbackMock is forbidden in live mode (must be false or omitted).',
    );
  }
  if (cfg.allowOfflineLoopbackMock !== undefined && cfg.allowOfflineLoopbackMock !== false) {
    throw new Stage0IntegrityError(
      'HE-STAGE0-LIVE-MOCK-FORBIDDEN',
      'Live runner launch refused: allowOfflineLoopbackMock is forbidden in live mode.',
    );
  }
  if (
    cfg.mode === 'offline' ||
    cfg.offlineMock === true ||
    cfg.mockUpstream === true ||
    cfg.upstreamTarget === 'mock' ||
    cfg.bypassEnforcer === true
  ) {
    throw new Stage0IntegrityError(
      'HE-STAGE0-LIVE-MOCK-FORBIDDEN',
      'Live runner launch refused: offline/mock mode options are unconditionally forbidden on the live entrypoint.',
    );
  }

  for (const key of FORBIDDEN_LIVE_MOCK_ENV_VARS) {
    const val = env[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      throw new Stage0IntegrityError(
        'HE-STAGE0-LIVE-MOCK-FORBIDDEN',
        `Live runner launch refused: forbidden mock/bypass environment variable ${key} is set.`,
      );
    }
  }
}

function validateAdapterLaunchEnv(
  adapterEnv: LiveStage0AdapterLaunchEnv,
  slotId: string,
  enforcerStatus: ReturnType<Stage0CostEnforcer['status']>,
): void {
  // Refuse any external memory/skill injection env vars in unaided baseline launches.
  for (const [k, v] of Object.entries(adapterEnv)) {
    if (k.startsWith('HE_GBRAIN_') && typeof v === 'string' && v.trim().length > 0) {
      throw new Stage0IntegrityError(
        'HE-STAGE0-LAUNCH-CONFIG-INVALID',
        `Live launch config refused: forbidden env variable ${k} must not be set for unaided baseline.`,
      );
    }
  }

  if (adapterEnv.HE_THINKING_LEVEL !== enforcerStatus.wire_effort) {
    throw new Stage0IntegrityError(
      'HE-STAGE0-LAUNCH-CONFIG-INVALID',
      `Live launch config refused: HE_THINKING_LEVEL=${String(adapterEnv.HE_THINKING_LEVEL)} does not match locked wire_effort=${enforcerStatus.wire_effort}.`,
    );
  }

  const maxOut = Number(adapterEnv.HE_MAX_OUTPUT_TOKENS);
  if (
    !adapterEnv.HE_MAX_OUTPUT_TOKENS ||
    !/^[0-9]+$/.test(adapterEnv.HE_MAX_OUTPUT_TOKENS) ||
    !Number.isInteger(maxOut) ||
    maxOut <= 0 ||
    maxOut > enforcerStatus.max_output_tokens_per_call
  ) {
    throw new Stage0IntegrityError(
      'HE-STAGE0-LAUNCH-CONFIG-INVALID',
      `Live launch config refused: HE_MAX_OUTPUT_TOKENS=${String(adapterEnv.HE_MAX_OUTPUT_TOKENS)} must be 1..${enforcerStatus.max_output_tokens_per_call}.`,
    );
  }

  if (adapterEnv.HE_REQUIRE_CLEAN_WORKSPACE !== '1') {
    throw new Stage0IntegrityError(
      'HE-STAGE0-LAUNCH-CONFIG-INVALID',
      `Live launch config refused: HE_REQUIRE_CLEAN_WORKSPACE must be "1" (got ${String(adapterEnv.HE_REQUIRE_CLEAN_WORKSPACE)}).`,
    );
  }

  const allowedModelNames = new Set(
    enforcerStatus.allowed_models.map((m) => {
      const idx = m.indexOf(':');
      return idx >= 0 ? m.slice(idx + 1) : m;
    }),
  );
  if (!adapterEnv.HE_MODEL_NAME || !allowedModelNames.has(adapterEnv.HE_MODEL_NAME)) {
    throw new Stage0IntegrityError(
      'HE-STAGE0-LAUNCH-CONFIG-INVALID',
      `Live launch config refused: HE_MODEL_NAME=${String(adapterEnv.HE_MODEL_NAME)} is not in locked allowed_models (${enforcerStatus.allowed_models.join(', ')}).`,
    );
  }

  if (adapterEnv.HE_TIME_BUDGET_S !== undefined) {
    const budgetS = Number(adapterEnv.HE_TIME_BUDGET_S);
    if (!/^[0-9]+$/.test(adapterEnv.HE_TIME_BUDGET_S) || budgetS <= 0 || budgetS > 300) {
      throw new Stage0IntegrityError(
        'HE-STAGE0-LAUNCH-CONFIG-INVALID',
        `Live launch config refused: HE_TIME_BUDGET_S=${String(adapterEnv.HE_TIME_BUDGET_S)} must be 1..300.`,
      );
    }
  }

  if (!adapterEnv.HE_PROXY_UNIX_SOCKET || !adapterEnv.HE_PROXY_UNIX_SOCKET.trim()) {
    throw new Stage0IntegrityError(
      'HE-STAGE0-LAUNCH-CONFIG-INVALID',
      'Live launch config refused: HE_PROXY_UNIX_SOCKET must be set for --network none UDS proxy routing.',
    );
  }

  const expectedBaseUrl = `http://uds-proxy/${slotId}/anthropic`;
  if (adapterEnv.HE_MODEL_BASE_URL !== expectedBaseUrl) {
    throw new Stage0IntegrityError(
      'HE-STAGE0-LAUNCH-CONFIG-INVALID',
      `Live launch config refused: HE_MODEL_BASE_URL=${String(adapterEnv.HE_MODEL_BASE_URL)} must equal ${expectedBaseUrl}.`,
    );
  }
}

/**
 * Validates the exact live Stage-0 runner launch configuration fail-closed.
 * Never binds a socket and never performs network I/O.
 */
export function validateLiveStage0LaunchConfig(
  config: LiveStage0LaunchConfig,
  env: NodeJS.ProcessEnv = process.env,
): LiveStage0LaunchValidationResult {
  if (!config || typeof config !== 'object') {
    throw new Stage0IntegrityError(
      'HE-STAGE0-ENFORCEMENT-REQUIRED',
      'Live runner launch refused: launch config is required.',
    );
  }

  // 1. Mandatory verified Stage0CostEnforcer + caseId binding checked FIRST.
  const bound = assertValidEnforcementBinding(config.enforcement);
  if (bound.status.stopped) {
    throw new Stage0StoppedError(
      bound.status.stop_code ?? 'HE-STAGE0-STOPPED',
      `Live runner launch refused: enforcer is permanently STOPPED (${bound.status.stop_reason ?? 'unknown'}).`,
    );
  }

  // 2. Unconditionally forbid offline-mock flags and mock/bypass env vars SECOND.
  assertNoForbiddenMockFlags(config, env);

  // 3. Validate exact live transport, slot allowlist, and optional adapter launch env THIRD.
  const socketPath = typeof config.socketPath === 'string' ? config.socketPath.trim() : '';
  if (!socketPath) {
    throw new Stage0IntegrityError(
      'HE-STAGE0-LAUNCH-CONFIG-INVALID',
      'Live runner launch refused: socketPath must be a non-empty path.',
    );
  }
  const upstreamHost = config.upstreamHost ?? '127.0.0.1';
  if (upstreamHost !== '127.0.0.1') {
    throw new Stage0IntegrityError(
      'HE-STAGE0-LAUNCH-CONFIG-INVALID',
      `Live runner launch refused: upstreamHost must be strictly 127.0.0.1 (got ${String(upstreamHost)}).`,
    );
  }
  if (!Number.isInteger(config.upstreamPort) || config.upstreamPort < 1 || config.upstreamPort > 65535) {
    throw new Stage0IntegrityError(
      'HE-STAGE0-LAUNCH-CONFIG-INVALID',
      `Live runner launch refused: upstreamPort must be 1..65535 (got ${String(config.upstreamPort)}).`,
    );
  }
  const slotId = typeof config.slotId === 'string' ? config.slotId.trim() : '';
  if (!slotId || !VALID_SLOT_RE.test(slotId)) {
    throw new Stage0IntegrityError(
      'HE-STAGE0-LAUNCH-CONFIG-INVALID',
      `Live runner launch refused: slotId must match ${VALID_SLOT_RE.source} (got ${String(config.slotId)}).`,
    );
  }

  const expectedAllowedPath = `/${slotId}/anthropic/v1/messages`;
  if (config.allowedPaths !== undefined) {
    if (config.allowedPaths.length !== 1 || config.allowedPaths[0] !== expectedAllowedPath) {
      throw new Stage0IntegrityError(
        'HE-STAGE0-LAUNCH-CONFIG-INVALID',
        `Live runner launch refused: allowedPaths must equal [${expectedAllowedPath}] (got ${JSON.stringify(config.allowedPaths)}).`,
      );
    }
  }
  if (config.allowedMethods !== undefined) {
    if (
      config.allowedMethods.length !== 1 ||
      config.allowedMethods[0]?.toUpperCase() !== 'POST'
    ) {
      throw new Stage0IntegrityError(
        'HE-STAGE0-LAUNCH-CONFIG-INVALID',
        `Live runner launch refused: allowedMethods must equal ["POST"] (got ${JSON.stringify(config.allowedMethods)}).`,
      );
    }
  }

  let adapterConfigVerified = false;
  if (config.adapterEnv !== undefined) {
    validateAdapterLaunchEnv(config.adapterEnv, slotId, bound.status);
    adapterConfigVerified = true;
  }

  const resolvedAuthToken = resolveLiveAuthorizationToken(config, env);
  const authTokenValid = typeof resolvedAuthToken === 'string' && resolvedAuthToken.trim().length >= 16;
  // Reject any explicitly supplied malformed/short (<16 chars) token immediately, and require a valid token whenever unlocked.
  if (resolvedAuthToken !== undefined && !authTokenValid) {
    throw new Stage0PaidCallsLockedError(
      'Live runner launch refused: authorizationToken must be a trimmed string of at least 16 characters.',
      'HE-STAGE0-LOCKED-001',
    );
  }
  if (!STAGE0_PAID_CALLS_LOCKED && !authTokenValid) {
    throw new Stage0PaidCallsLockedError(
      'Live runner launch refused: missing valid authorizationToken (>= 16 chars) required for live mode.',
      'HE-STAGE0-LOCKED-001',
    );
  }

  return {
    ok: true,
    launch_config_valid: true,
    enforcement_verified: true,
    offline_mock_forbidden_verified: true,
    adapter_config_verified: adapterConfigVerified,
    authorization_token_present: authTokenValid,
    paid_calls_locked: STAGE0_PAID_CALLS_LOCKED,
    can_bind_live: !STAGE0_PAID_CALLS_LOCKED && authTokenValid,
    run_id: bound.status.run_id,
    run_dir: bound.status.run_dir,
    ledger_path: bound.ledgerPath,
    case_id: bound.caseId,
    is_preflight: config.enforcement.isPreflight === true,
    slot_id: slotId,
    allowed_path: expectedAllowedPath,
    socket_path: resolve(socketPath),
    upstream_host: upstreamHost,
    upstream_port: config.upstreamPort,
  };
}

/**
 * Exact fail-closed live Stage-0 proxy bridge launcher.
 * Refuses BEFORE binding any socket or forwarding any bytes if:
 *   - enforcement is absent/invalid (HE-STAGE0-ENFORCEMENT-REQUIRED),
 *   - offline-mock mode or mock env is enabled (HE-STAGE0-LIVE-MOCK-FORBIDDEN),
 *   - launch configuration is invalid (HE-STAGE0-LAUNCH-CONFIG-INVALID), or
 *   - STAGE0_PAID_CALLS_LOCKED === true (HE-STAGE0-LOCKED-001).
 */
export async function launchLiveStage0Proxy(
  config: LiveStage0LaunchConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<UdsProxyBridge> {
  const validated = validateLiveStage0LaunchConfig(config, env);

  if (STAGE0_PAID_CALLS_LOCKED) {
    throw new Stage0PaidCallsLockedError(
      'Live Stage-0 proxy launch refused: STAGE0_PAID_CALLS_LOCKED=true is active (0 sockets bound, 0 upstream requests dispatched).',
      'HE-STAGE0-LOCKED-001',
    );
  }

  const resolvedAuthToken = resolveLiveAuthorizationToken(config, env);
  if (typeof resolvedAuthToken !== 'string' || resolvedAuthToken.trim().length < 16) {
    throw new Stage0PaidCallsLockedError(
      'Live Stage-0 proxy launch refused: missing valid authorizationToken (>= 16 chars; 0 sockets bound, 0 upstream requests dispatched).',
      'HE-STAGE0-LOCKED-001',
    );
  }

  return startUdsProxyBridge({
    socketPath: validated.socket_path,
    upstreamHost: '127.0.0.1',
    upstreamPort: validated.upstream_port,
    allowedPaths: [validated.allowed_path],
    allowedMethods: ['POST'],
    socketMode: config.socketMode,
    enforcement: {
      enforcer: config.enforcement.enforcer,
      caseId: validated.case_id,
      isPreflight: validated.is_preflight,
      maxBodyBytes: config.enforcement.maxBodyBytes,
      authorizationToken: resolvedAuthToken.trim(),
      // Hardcoded false — live launcher can never enable offline-mock mode.
      allowOfflineLoopbackMock: false,
    },
  });
}
