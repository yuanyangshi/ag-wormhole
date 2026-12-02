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

export const DEFAULT_PERSISTED_PORT_TTL_MS = 5 * 60 * 1000;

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
    private promptedKey?: string;

    constructor(private readonly requiredConfirmations: number = 2) {}

    public hasPendingMismatch(): boolean {
        return this.pendingKey !== undefined && this.pendingCount > 0;
    }

    public reset(): void {
        this.pendingKey = undefined;
        this.pendingCount = 0;
        this.promptedKey = undefined;
    }

    /**
     * Record an observed mismatch. Returns true only when confirmation threshold
     * is met and the user has not already been prompted for this exact mismatch.
     */
    public recordMismatch(
        pid: number,
        currentProxyPort: number | undefined,
        targetPort: number,
        immediate: boolean = false
    ): boolean {
        const key = `${pid}:${currentProxyPort ?? 'direct'}->${targetPort}`;
        if (this.promptedKey === key) {
            return false;
        }
        if (this.pendingKey !== key) {
            this.pendingKey = key;
            this.pendingCount = 1;
        } else {
            this.pendingCount++;
        }
        const threshold = immediate ? 1 : Math.max(1, this.requiredConfirmations);
        if (this.pendingCount >= threshold) {
            this.promptedKey = key;
            return true;
        }
        return false;
    }
}
