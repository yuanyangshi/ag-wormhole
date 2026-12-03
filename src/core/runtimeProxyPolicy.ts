/**
 * AG-Wormhole - Runtime Proxy Policy
 * Pure policy helpers for cold-start effective port pre-injection and
 * Antigravity runtime port mismatch confirmation/deduplication.
 */

import { ALL_FALLBACK_PORT_OFFSETS } from '../shared/constants';

export interface PersistedEffectivePortState {
    basePort: number;
    port: number;
    updatedAt: number;
}

export const DEFAULT_PERSISTED_PORT_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_MISMATCH_CONFIRM_DURATION_MS = 15 * 1000;

function isValidPersistedPortState(value: unknown): value is PersistedEffectivePortState {
    if (!value || typeof value !== 'object') {
        return false;
    }
    const candidate = value as Partial<PersistedEffectivePortState>;
    return (
        typeof candidate.basePort === 'number' &&
        Number.isInteger(candidate.basePort) &&
        candidate.basePort > 0 &&
        candidate.basePort <= 65535 &&
        typeof candidate.port === 'number' &&
        Number.isInteger(candidate.port) &&
        candidate.port > 0 &&
        candidate.port <= 65535 &&
        typeof candidate.updatedAt === 'number' &&
        Number.isFinite(candidate.updatedAt) &&
        candidate.updatedAt > 0
    );
}

/**
 * Parse a persisted effective port JSON payload from disk and validate its fields.
 */
export function parsePersistedEffectivePortState(raw: string): PersistedEffectivePortState | undefined {
    try {
        const parsed: unknown = JSON.parse(raw);
        return isValidPersistedPortState(parsed) ? parsed : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Select the most recent valid persisted effective port state between two sources.
 */
export function selectNewestPersistedPortState(
    a?: PersistedEffectivePortState,
    b?: PersistedEffectivePortState
): PersistedEffectivePortState | undefined {
    const validA = isValidPersistedPortState(a) ? a : undefined;
    const validB = isValidPersistedPortState(b) ? b : undefined;
    if (!validA) {
        return validB;
    }
    if (!validB) {
        return validA;
    }
    return validA.updatedAt >= validB.updatedAt ? validA : validB;
}

/**
 * Resolve the effective remote proxy port from workspace configuration and live
 * watchdog metrics. When not actively relaying via IngressRelay, an unrelayed
 * fallback activeTunnelPort takes precedence over the configured primary port.
 */
export function resolveEffectiveRemotePort(
    configuredPort: number,
    metrics?: { isRelaying?: boolean; activeTunnelPort?: number }
): number {
    if (
        metrics &&
        !metrics.isRelaying &&
        metrics.activeTunnelPort !== undefined &&
        metrics.activeTunnelPort > 0 &&
        metrics.activeTunnelPort <= 65535
    ) {
        return metrics.activeTunnelPort;
    }
    return configuredPort;
}

/**
 * Resolve the port to pre-inject at T=0 before async tunnel probing finishes.
 * Reuses a recently persisted fallback port within TTL to break reload loops
 * when the primary port is occupied, while falling back to remotePort otherwise.
 */
export function resolveInitialPreInjectPort(
    remotePort: number,
    persisted: PersistedEffectivePortState | undefined,
    nowMs: number = Date.now(),
    ttlMs: number = DEFAULT_PERSISTED_PORT_TTL_MS
): number {
    if (!persisted) {
        return remotePort;
    }
    if (persisted.basePort !== remotePort || persisted.port === remotePort) {
        return remotePort;
    }
    if (persisted.port <= 0 || persisted.port > 65535) {
        return remotePort;
    }
    if (!ALL_FALLBACK_PORT_OFFSETS.some((offset) => remotePort + offset === persisted.port)) {
        return remotePort;
    }
    const ageMs = nowMs - persisted.updatedAt;
    if (ageMs < 0 || ageMs > ttlMs) {
        return remotePort;
    }
    return persisted.port;
}

/**
 * Tracks consecutive runtime proxy mismatches and deduplicates reload prompts
 * for the same (pid, currentProxyPort, targetPort) tuple.
 */
export class AgyRuntimeMismatchTracker {
    private pendingKey?: string;
    private pendingCount = 0;
    private pendingSinceMs?: number;
    private promptedKey?: string;

    constructor(
        private readonly requiredConfirmations: number = 2,
        private readonly minDurationMs: number = DEFAULT_MISMATCH_CONFIRM_DURATION_MS
    ) {}

    public hasPendingMismatch(): boolean {
        return this.pendingKey !== undefined && this.pendingCount > 0;
    }

    public reset(): void {
        this.pendingKey = undefined;
        this.pendingCount = 0;
        this.pendingSinceMs = undefined;
        this.promptedKey = undefined;
    }

    /**
     * Record an observed mismatch. Returns true only when confirmation threshold
     * and minimum dwell duration are met and the user has not already been prompted
     * for this exact mismatch.
     */
    public recordMismatch(
        pid: number,
        currentProxyPort: number | undefined,
        targetPort: number,
        immediate: boolean = false,
        nowMs: number = Date.now()
    ): boolean {
        const key = `${pid}:${currentProxyPort ?? 'direct'}->${targetPort}`;
        if (this.promptedKey === key) {
            return false;
        }
        if (this.pendingKey !== key) {
            this.pendingKey = key;
            this.pendingCount = 1;
            this.pendingSinceMs = nowMs;
        } else {
            this.pendingCount++;
        }
        if (immediate) {
            this.promptedKey = key;
            return true;
        }
        const elapsedMs = this.pendingSinceMs !== undefined ? nowMs - this.pendingSinceMs : 0;
        const threshold = Math.max(1, this.requiredConfirmations);
        if (this.pendingCount >= threshold && elapsedMs >= Math.max(0, this.minDurationMs)) {
            this.promptedKey = key;
            return true;
        }
        return false;
    }
}
