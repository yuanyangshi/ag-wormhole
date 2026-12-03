/**
 * AG-Wormhole - Tunnel Watchdog & Self-Healing Engine
 * Actively monitors tunnel health, mitigates dead connections, and orchestrates auto-recovery.
 */

import { logger } from '../shared/logger';
import { TunnelManager, L7ProbeReason } from './tunnelManager';
import { SSHConfigManager } from './sshConfigManager';
import { Provisioner } from './provisioner';
import { IngressRelay } from './ingressRelay';
import { isRunningRemotely, isRunningLocally } from '../shared/environment';
import { TunnelFailureKind } from '../shared/types';
import {
    CONFIG_SECTION,
    CFG_ENABLE_LOCAL_FORWARDING,
    CFG_REMOTE_PROXY_HOST,
    CFG_REMOTE_PROXY_PORT,
    CFG_LOCAL_PROXY_PORT,
    CFG_WATCHDOG_INTERVAL,
    CFG_AUTO_RECLAIM_PORT,
    CFG_PROXY_TYPE,
    CFG_SUPPRESS_UNREACHABLE_WARNING,
    DEFAULT_PROXY_HOST,
    DEFAULT_PROXY_PORT,
    DEFAULT_PROXY_TYPE,
    DEFAULT_WATCHDOG_INTERVAL_SEC,
    ALL_FALLBACK_PORT_OFFSETS,
    CMD_RECLAIM_PORT,
    CMD_SHOW_STATUS_PANEL,
    CMD_BYPASS_TERMINAL_PROXY
} from '../shared/constants';

export type TunnelHealthState = 'HEALTHY' | 'DEGRADED' | 'DISCONNECTED';

export interface WatchdogMetrics {
    state: TunnelHealthState;
    consecutiveFailures: number;
    lastChecked: Date;
    lastRecoveryAttempt?: Date;
    reconnectPromptShown: boolean;
    l7Health?: boolean;
    l7Message?: string;
    activeTunnelPort?: number;
    isRelaying?: boolean;
    isProlongedOutage?: boolean;
    failureKind?: TunnelFailureKind;
}

export interface IDisposable {
    dispose(): void;
}

export class TunnelWatchdog {
    private static instance: TunnelWatchdog;
    private timer?: NodeJS.Timeout;
    private fastConfirmTimer?: NodeJS.Timeout;
    private fastPathTimers: NodeJS.Timeout[] = [];
    private metrics: WatchdogMetrics;
    private stateChangeCallbacks: ((metrics: WatchdogMetrics) => void)[] = [];
    private isProbing = false;
    private isMutedForSession = false;
    private probeCount = 0;
    private fastConfirmRetries = 0;
    private checkIntervalMs = 10000; // default 10s non-intrusive probe
    private readonly fastRecoveryIntervalMs = 2500; // 2.5s fast-path self-healing probe
    private readonly backoffIntervalMs = 15000; // 15s smart backoff probe during prolonged outages
    private readonly proxyUnstableBackoffIntervalMs = 10000; // 10s probe during proxy instability so recovery is fast
    private readonly failureThreshold = 3; // trigger recovery after 3 consecutive tunnel-dead failures
    private readonly proxyUnstableFailureThreshold = 6; // tolerate transient local proxy restarts while SSH tunnel is alive
    private readonly prolongedFailureThreshold = 12; // ~1 minute persistent failure, enter smart backoff
    private readonly fastConfirmDelayMs = 2000; // 2s confirmation probe after initial degradation
    private readonly reclaimCooldownMs = 15000; // 15s between automatic port reclaim attempts
    private readonly transientPrimaryHealCooldownMs = 2000; // 2s short cooldown aligned with fastConfirmDelayMs on first EADDRINUSE during peer IDE teardown
    private readonly primaryHealCooldownMs = 60000; // 60s cooldown when primary port remains un-reclaimable (EADDRINUSE)
    private primaryHealCooldownUntil = 0;
    private consecutivePrimaryBindFailures = 0;

    private constructor() {
        this.metrics = {
            state: 'HEALTHY',
            consecutiveFailures: 0,
            lastChecked: new Date(),
            reconnectPromptShown: false,
            failureKind: 'none'
        };
    }

    public static getInstance(): TunnelWatchdog {
        if (!TunnelWatchdog.instance) {
            TunnelWatchdog.instance = new TunnelWatchdog();
        }
        return TunnelWatchdog.instance;
    }

    public start(): void {
        this.stop();
        let intervalSec = DEFAULT_WATCHDOG_INTERVAL_SEC;
        try {
            const vscode = require('vscode');
            const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
            intervalSec = Math.max(3, Math.min(60, config.get(CFG_WATCHDOG_INTERVAL, DEFAULT_WATCHDOG_INTERVAL_SEC)));
        } catch {
            // Standalone test context
        }

        this.checkIntervalMs = intervalSec * 1000;
        logger.log(`Starting High-Availability Tunnel Watchdog (interval: ${intervalSec}s, adaptive fast-recovery: 2.5s)`, isRunningLocally());
        
        // Immediate initial check
        this.probe();

        // Fast-path startup burst: probe at 250ms, 750ms, and 1600ms to immediately lock on live reverse tunnels
        const fastDelays = [250, 750, 1600];
        for (const delay of fastDelays) {
            const t = setTimeout(() => {
                this.probe();
            }, delay);
            this.fastPathTimers.push(t);
        }

        this.scheduleNextProbe();
    }

    private scheduleNextProbe(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = undefined;
        }

        const isUnhealthy = this.metrics.state === 'DEGRADED' || this.metrics.state === 'DISCONNECTED';
        const isProlonged = (this.metrics.consecutiveFailures || 0) >= this.prolongedFailureThreshold;
        let delayMs = this.checkIntervalMs;
        if (isProlonged) {
            delayMs = this.metrics.failureKind === 'proxy-unstable'
                ? this.proxyUnstableBackoffIntervalMs
                : this.backoffIntervalMs;
        } else if (isUnhealthy) {
            delayMs = this.fastRecoveryIntervalMs;
        }

        this.timer = setInterval(() => {
            this.probe();
        }, delayMs);
    }

    public stop(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = undefined;
        }
        if (this.fastConfirmTimer) {
            clearTimeout(this.fastConfirmTimer);
            this.fastConfirmTimer = undefined;
        }
        for (const ft of this.fastPathTimers) {
            clearTimeout(ft);
        }
        this.fastPathTimers = [];
        this.fastConfirmRetries = 0;
    }

    public resetState(): void {
        this.stop();
        this.isProbing = false;
        this.isMutedForSession = false;
        this.probeCount = 0;
        this.primaryHealCooldownUntil = 0;
        this.consecutivePrimaryBindFailures = 0;
        this.metrics = {
            state: 'HEALTHY',
            consecutiveFailures: 0,
            lastChecked: new Date(),
            reconnectPromptShown: false,
            failureKind: 'none'
        };
    }

    private scheduleFastConfirm(): void {
        if (this.fastConfirmTimer) {
            clearTimeout(this.fastConfirmTimer);
        }
        this.fastConfirmTimer = setTimeout(() => {
            this.fastConfirmTimer = undefined;
            this.probe();
        }, this.fastConfirmDelayMs);
        if (typeof this.fastConfirmTimer.unref === 'function') {
            this.fastConfirmTimer.unref();
        }
    }

    public muteSession(): void {
        this.isMutedForSession = true;
    }

    public unmuteSession(): void {
        this.isMutedForSession = false;
    }

    public isMuted(): boolean {
        return this.isMutedForSession;
    }

    public onStateChange(callback: (metrics: WatchdogMetrics) => void): IDisposable {
        this.stateChangeCallbacks.push(callback);
        return {
            dispose: () => {
                const index = this.stateChangeCallbacks.indexOf(callback);
                if (index >= 0) {
                    this.stateChangeCallbacks.splice(index, 1);
                }
            }
        };
    }

    public getMetrics(): WatchdogMetrics {
        return { ...this.metrics };
    }

    /**
     * Synchronize watchdog metrics when an external caller (e.g., runtime mismatch recovery)
     * successfully starts IngressRelay on the primary port toward a live fallback port.
     */
    public adoptActiveRelay(targetPort: number): void {
        this.metrics.isRelaying = true;
        this.metrics.activeTunnelPort = targetPort;
        this.metrics.state = 'HEALTHY';
        this.metrics.failureKind = 'none';
        this.metrics.consecutiveFailures = 0;
        this.metrics.isProlongedOutage = false;
        this.primaryHealCooldownUntil = 0;
        this.consecutivePrimaryBindFailures = 0;
        this.fastConfirmRetries = 0;
    }

    /**
     * Actively probe tunnel endpoints and handle degradation
     */
    public async probe(overrides?: {
        localPort?: number;
        remotePort?: number;
        remoteHost?: string;
        proxyType?: string;
    }): Promise<WatchdogMetrics> {
        if (this.isProbing) {
            return this.getMetrics();
        }
        this.isProbing = true;
        this.probeCount++;
        this.metrics.lastChecked = new Date();

        try {
            let remoteHost = DEFAULT_PROXY_HOST;
            let remotePort = DEFAULT_PROXY_PORT;
            let localPort = DEFAULT_PROXY_PORT;
            let proxyType = DEFAULT_PROXY_TYPE;
            let enableLocalForwarding = true;

            try {
                const vscode = require('vscode');
                const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
                remoteHost = config.get(CFG_REMOTE_PROXY_HOST, DEFAULT_PROXY_HOST);
                remotePort = config.get(CFG_REMOTE_PROXY_PORT, DEFAULT_PROXY_PORT);
                localPort = config.get(CFG_LOCAL_PROXY_PORT, DEFAULT_PROXY_PORT);
                proxyType = config.get(CFG_PROXY_TYPE, DEFAULT_PROXY_TYPE);
                enableLocalForwarding = config.get(CFG_ENABLE_LOCAL_FORWARDING, true);
            } catch {
                // Fallback for non-vscode standalone execution
            }

            if (overrides?.remoteHost !== undefined) {
                remoteHost = overrides.remoteHost;
            }
            if (overrides?.remotePort !== undefined) {
                remotePort = overrides.remotePort;
            }
            if (overrides?.localPort !== undefined) {
                localPort = overrides.localPort;
            }
            if (overrides?.proxyType !== undefined) {
                proxyType = overrides.proxyType;
            }

            if (isRunningLocally() && !enableLocalForwarding) {
                this.metrics.state = 'HEALTHY';
                this.metrics.consecutiveFailures = 0;
                this.metrics.failureKind = 'none';
                this.metrics.isProlongedOutage = false;
                this.metrics.l7Health = undefined;
                this.metrics.l7Message = 'Local SSH port forwarding is disabled';
                for (const cb of this.stateChangeCallbacks) {
                    cb(this.getMetrics());
                }
                return this.getMetrics();
            }

            if (isRunningLocally()) {
                try {
                    const sshStatus = await SSHConfigManager.getStatus();
                    if (sshStatus.enabled && sshStatus.localPort) {
                        localPort = sshStatus.localPort;
                    }
                } catch {
                    // Use configured localPort
                }
            }

            let relayInfo = IngressRelay.getInstance().getRelayInfo();
            if (
                isRunningRemotely() &&
                relayInfo.isRelaying &&
                relayInfo.listeningPort !== undefined &&
                relayInfo.listeningPort !== remotePort
            ) {
                logger.log(
                    `Tunnel Watchdog: Remote proxy port changed (${relayInfo.listeningPort} -> ${remotePort}); stopping stale IngressRelay.`,
                    false
                );
                await IngressRelay.getInstance().stopRelay();
                this.metrics.isRelaying = false;
                this.metrics.activeTunnelPort = undefined;
                this.primaryHealCooldownUntil = 0;
                this.consecutivePrimaryBindFailures = 0;
                relayInfo = IngressRelay.getInstance().getRelayInfo();
            }
            let probePort: number;
            if (isRunningRemotely()) {
                const cooldownExpired =
                    this.primaryHealCooldownUntil > 0 && Date.now() >= this.primaryHealCooldownUntil;
                if (relayInfo.isRelaying && relayInfo.targetPort) {
                    probePort = relayInfo.targetPort;
                } else if (
                    this.metrics.state === 'HEALTHY' &&
                    this.metrics.activeTunnelPort &&
                    this.metrics.activeTunnelPort !== remotePort &&
                    !cooldownExpired &&
                    (this.probeCount % 6 !== 0 || Date.now() < this.primaryHealCooldownUntil)
                ) {
                    probePort = this.metrics.activeTunnelPort;
                } else {
                    probePort = remotePort;
                }
            } else {
                probePort = localPort;
            }
            const targetHost = isRunningRemotely() ? remoteHost : '127.0.0.1';

            const isReachable = await TunnelManager.checkPortAvailable(targetHost, probePort, 2500);

            let l7Result: { ok: boolean; message: string; reason?: L7ProbeReason } | undefined;
            let verifiedDirectPort: number | undefined;
            let sshTunnelAliveWithUnstableProxy = false;

            if (isReachable) {
                // Always run fast L7 verification on remote hosts because a dead/zombie sshd
                // still completes local TCP 3-way handshakes even when the SSH tunnel is dead.
                const shouldRunL7 =
                    isRunningRemotely() ||
                    this.metrics.state !== 'HEALTHY' ||
                    this.metrics.l7Health === undefined ||
                    this.probeCount % 6 === 1;

                if (shouldRunL7) {
                    l7Result = await TunnelManager.checkProxyL7(targetHost, probePort, proxyType, 2200);
                } else {
                    l7Result = {
                        ok: true,
                        message: this.metrics.l7Message || 'Proxy tunnel active',
                        reason: 'ok'
                    };
                }
            }

            if (isReachable && l7Result?.ok) {
                this.fastConfirmRetries = 0;
                if (probePort === remotePort) {
                    this.primaryHealCooldownUntil = 0;
                    this.consecutivePrimaryBindFailures = 0;
                }
                if (isRunningRemotely() && !relayInfo.isRelaying && probePort !== remotePort) {
                    verifiedDirectPort = probePort;
                }
            } else if (l7Result && !l7Result.ok && l7Result.reason === 'eof') {
                sshTunnelAliveWithUnstableProxy = true;
            }

            // Autonomous Reconnect Recovery:
            // If primary remote port is unavailable (or held by a dead zombie sshd from a previous session
            // while a new sshd bound to one of the fallback ports), bridge traffic via IngressRelay.
            if (isRunningRemotely() && (!isReachable || !l7Result?.ok)) {
                const wasRelaying = IngressRelay.getInstance().isRelaying();
                const primaryPids = (!wasRelaying && isReachable) ? await Provisioner.getListeningPids(remotePort) : [];
                const fallbackPorts = ALL_FALLBACK_PORT_OFFSETS.map(o => remotePort + o);
                let recoveredViaFallback = false;

                const fp = await this.findFirstHealthyFallbackPort(
                    remoteHost,
                    fallbackPorts,
                    probePort,
                    isReachable,
                    primaryPids,
                    proxyType
                );

                if (fp !== null) {
                    // On unprivileged Linux hosts, getListeningPids() returns [] for sshd workers so
                    // sharesSameOwner cannot detect when primaryPort and fallbackPort share the same
                    // sshd process. Quickly re-verify primaryPort before failing over.
                    if (!wasRelaying && primaryPids.length === 0) {
                        const primaryNow = await TunnelManager.checkProxyL7(remoteHost, remotePort, proxyType, 1000);
                        if (primaryNow.ok) {
                            l7Result = primaryNow;
                            verifiedDirectPort = remotePort;
                            this.primaryHealCooldownUntil = 0;
                            this.consecutivePrimaryBindFailures = 0;
                            this.fastConfirmRetries = 0;
                            recoveredViaFallback = true;
                        }
                    }
                    if (!recoveredViaFallback && !wasRelaying && Date.now() < this.primaryHealCooldownUntil) {
                        l7Result = { ok: true, message: `Active tunnel verified on fallback port ${fp}`, reason: 'ok' };
                        verifiedDirectPort = fp;
                        this.metrics.activeTunnelPort = fp;
                        this.metrics.isRelaying = false;
                        this.fastConfirmRetries = 0;
                        recoveredViaFallback = true;
                    }
                    if (!recoveredViaFallback) {
                        logger.log(`Tunnel Watchdog: Detected active fallback SSH tunnel on port ${fp}. Auto-healing primary port ${remotePort}...`, false);
                        if (wasRelaying) {
                            IngressRelay.getInstance().updateTargetPort(fp);
                            l7Result = { ok: true, message: `Relayed via active tunnel port ${fp}`, reason: 'ok' };
                            this.metrics.activeTunnelPort = fp;
                            this.metrics.isRelaying = true;
                            this.primaryHealCooldownUntil = 0;
                            this.consecutivePrimaryBindFailures = 0;
                            this.fastConfirmRetries = 0;
                            recoveredViaFallback = true;
                        } else {
                            await Provisioner.reclaimPort(remotePort, remotePort);
                            const relaySuccess = await IngressRelay.getInstance().startRelay(remotePort, fp, fallbackPorts);
                            if (relaySuccess) {
                                l7Result = { ok: true, message: `Relayed via active tunnel port ${fp}`, reason: 'ok' };
                                this.metrics.activeTunnelPort = fp;
                                this.metrics.isRelaying = true;
                                this.primaryHealCooldownUntil = 0;
                                this.consecutivePrimaryBindFailures = 0;
                                this.fastConfirmRetries = 0;
                                recoveredViaFallback = true;
                            } else {
                                // Another Extension Host's IngressRelay or a newly bound sshd already holds remotePort.
                                // Re-verify primary port L7 or treat the verified fallback tunnel as healthy without EADDRINUSE loops.
                                const primaryRecheck = await TunnelManager.checkProxyL7(remoteHost, remotePort, proxyType, 1800);
                                if (primaryRecheck.ok) {
                                    l7Result = primaryRecheck;
                                    verifiedDirectPort = remotePort;
                                    this.metrics.activeTunnelPort = remotePort;
                                    this.primaryHealCooldownUntil = 0;
                                    this.consecutivePrimaryBindFailures = 0;
                                    this.fastConfirmRetries = 0;
                                } else {
                                    this.consecutivePrimaryBindFailures++;
                                    const cooldownMs =
                                        this.consecutivePrimaryBindFailures === 1
                                            ? this.transientPrimaryHealCooldownMs
                                            : this.primaryHealCooldownMs;
                                    this.primaryHealCooldownUntil = Date.now() + cooldownMs;
                                    logger.log(
                                        `Tunnel Watchdog: Primary port ${remotePort} remains occupied (EADDRINUSE); locking onto fallback port ${fp} with ${Math.round(cooldownMs / 1000)}s heal cooldown.`,
                                        false
                                    );
                                    l7Result = { ok: true, message: `Active tunnel verified on fallback port ${fp}`, reason: 'ok' };
                                    verifiedDirectPort = fp;
                                    this.metrics.activeTunnelPort = fp;
                                    this.fastConfirmRetries++;
                                    if (this.fastConfirmRetries <= 3) {
                                        this.scheduleFastConfirm();
                                    }
                                }
                                this.metrics.isRelaying = false;
                                recoveredViaFallback = true;
                            }
                        }
                    }
                }

                // If no fallback port is healthy, never blindly seize remotePort into a dead loop.
                // However, keep an already-running IngressRelay alive across brief local proxy stutters
                // (or when sshd returns clean EOF), only releasing it once tunnel-dead failureThreshold is met.
                if (!recoveredViaFallback) {
                    this.fastConfirmRetries = 0;
                    if (!sshTunnelAliveWithUnstableProxy && isReachable) {
                        const probeState = await Provisioner.probeSshTunnelPort(probePort, 500);
                        if (probeState === 'ssh-alive-proxy-down') {
                            sshTunnelAliveWithUnstableProxy = true;
                        }
                    }
                    if (wasRelaying) {
                        const shouldReleaseRelay =
                            !sshTunnelAliveWithUnstableProxy &&
                            this.metrics.consecutiveFailures + 1 >= this.failureThreshold;
                        if (shouldReleaseRelay) {
                            logger.log(`Tunnel Watchdog: All fallback ports offline. Releasing IngressRelay on port ${remotePort}...`, false);
                            await IngressRelay.getInstance().stopRelay();
                            this.metrics.isRelaying = false;
                        } else {
                            logger.log(
                                `Tunnel Watchdog: Keeping IngressRelay active on port ${remotePort} during ${
                                    sshTunnelAliveWithUnstableProxy ? 'local proxy instability (SSH tunnel alive)' : 'transient probe failure'
                                }.`,
                                false
                            );
                        }
                    }
                }
            }

            const effectiveReachable = isReachable || Boolean(l7Result?.ok);

            const prevState = this.metrics.state;
            if (effectiveReachable && l7Result?.ok) {
                this.metrics.failureKind = 'none';
                this.metrics.l7Health = true;
                this.metrics.l7Message = l7Result.message;
                this.metrics.activeTunnelPort = IngressRelay.getInstance().isRelaying()
                    ? IngressRelay.getInstance().getRelayInfo().targetPort
                    : (isRunningRemotely() ? (verifiedDirectPort ?? remotePort) : localPort);
                this.metrics.isRelaying = IngressRelay.getInstance().isRelaying();

                const wasDisconnected = prevState === 'DISCONNECTED';
                if (prevState !== 'HEALTHY') {
                    logger.log(`Tunnel Watchdog: Connection verified HEALTHY (Port ${this.metrics.activeTunnelPort}${this.metrics.isRelaying ? ' via bridge' : ''})`, isRunningLocally());
                }
                this.metrics.consecutiveFailures = 0;
                this.metrics.state = 'HEALTHY';
                this.metrics.reconnectPromptShown = false;
                this.metrics.isProlongedOutage = false;

                if (prevState !== 'HEALTHY') {
                    this.scheduleNextProbe();
                }
                if (this.fastConfirmTimer) {
                    clearTimeout(this.fastConfirmTimer);
                    this.fastConfirmTimer = undefined;
                }

                if (isRunningLocally()) {
                    try {
                        await TunnelManager.ensureBackgroundTunnelKeepers(localPort, remotePort, true);
                    } catch {
                        // Ignore keeper check error in standalone test context
                    }
                } else if (this.probeCount % 30 === 15) {
                    // Periodically reap any orphaned PPid=1 runtime processes (e.g. agy --hub from closed windows)
                    Provisioner.reapOrphanProcesses().catch(() => {});
                }

                if (wasDisconnected && isRunningLocally()) {
                    // Auto-sync silently when local gateway is brought back online (no intrusive popup)
                    try {
                        await TunnelManager.syncLocalForwarding(true);
                        logger.log(`Local proxy listener at 127.0.0.1:${localPort} recovered; tunnel synchronized.`, true);
                    } catch {
                        // Non-extension environment
                    }
                }
            } else if (effectiveReachable && !l7Result?.ok) {
                this.metrics.l7Health = false;
                this.metrics.l7Message = l7Result?.message || 'L7 handshake failed';
                this.metrics.failureKind = sshTunnelAliveWithUnstableProxy ? 'proxy-unstable' : 'tunnel-dead';
                this.metrics.consecutiveFailures++;
                const effectiveThreshold = sshTunnelAliveWithUnstableProxy
                    ? this.proxyUnstableFailureThreshold
                    : this.failureThreshold;
                const isFirstProlonged = this.metrics.consecutiveFailures === this.prolongedFailureThreshold;
                if (this.metrics.consecutiveFailures >= this.prolongedFailureThreshold) {
                    this.metrics.isProlongedOutage = true;
                }
                if (isRunningRemotely() && this.metrics.consecutiveFailures >= effectiveThreshold) {
                    this.metrics.state = 'DISCONNECTED';
                    await this.handleTunnelDisconnection(remotePort);
                } else {
                    this.metrics.state = 'DEGRADED';
                }
                if (prevState === 'HEALTHY' || isFirstProlonged) {
                    this.scheduleNextProbe();
                }
                if (prevState === 'HEALTHY' && this.metrics.state === 'DEGRADED') {
                    this.scheduleFastConfirm();
                }
                logger.log(
                    sshTunnelAliveWithUnstableProxy
                        ? `Tunnel Watchdog: SSH tunnel is alive, but local proxy is temporarily unstable (${this.metrics.l7Message})`
                        : `Tunnel Watchdog: Port open but L7 proxy probe degraded: ${this.metrics.l7Message}`,
                    isRunningLocally()
                );
            } else {
                this.metrics.l7Health = false;
                this.metrics.l7Message = 'All ingress tunnel ports unreachable';
                this.metrics.failureKind = sshTunnelAliveWithUnstableProxy ? 'proxy-unstable' : 'tunnel-dead';
                this.metrics.consecutiveFailures++;
                const effectiveThreshold = sshTunnelAliveWithUnstableProxy
                    ? this.proxyUnstableFailureThreshold
                    : this.failureThreshold;
                const isFirstProlonged = this.metrics.consecutiveFailures === this.prolongedFailureThreshold;
                if (this.metrics.consecutiveFailures >= this.prolongedFailureThreshold) {
                    this.metrics.isProlongedOutage = true;
                }
                if (this.metrics.consecutiveFailures >= effectiveThreshold) {
                    this.metrics.state = 'DISCONNECTED';
                    await this.handleTunnelDisconnection(remotePort);
                } else {
                    this.metrics.state = 'DEGRADED';
                }
                if (prevState === 'HEALTHY' || isFirstProlonged) {
                    this.scheduleNextProbe();
                }
                if (prevState === 'HEALTHY' && this.metrics.state === 'DEGRADED') {
                    this.scheduleFastConfirm();
                }
                logger.log(
                    `Tunnel Watchdog probe failed (consecutive failures: ${this.metrics.consecutiveFailures}, kind: ${this.metrics.failureKind})`,
                    isRunningLocally()
                );
            }

            for (const cb of this.stateChangeCallbacks) {
                cb(this.getMetrics());
            }

            return this.getMetrics();
        } finally {
            this.isProbing = false;
        }
    }

    /**
     * Self-healing logic when tunnel disconnection is detected
     */
    private async handleTunnelDisconnection(remotePort: number): Promise<void> {
        if (isRunningRemotely()) {
            let autoReclaim = true;
            let proxyType = DEFAULT_PROXY_TYPE;
            let remoteHost = DEFAULT_PROXY_HOST;
            try {
                const vscode = require('vscode');
                const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
                autoReclaim = config.get(CFG_AUTO_RECLAIM_PORT, true);
                proxyType = config.get(CFG_PROXY_TYPE, DEFAULT_PROXY_TYPE);
                remoteHost = config.get(CFG_REMOTE_PROXY_HOST, DEFAULT_PROXY_HOST);
            } catch {
                // Default true
            }

            const now = Date.now();
            const lastAttemptMs = this.metrics.lastRecoveryAttempt?.getTime() ?? 0;
            const cooldownElapsed = now - lastAttemptMs >= this.reclaimCooldownMs;
            const isProlonged = (this.metrics.consecutiveFailures || 0) >= this.prolongedFailureThreshold;
            const isProxyUnstable = this.metrics.failureKind === 'proxy-unstable';

            // Attempt autonomous zombie port reclamation on remote failure (respecting cooldown)
            // Skip reclamation when SSH tunnel is alive and only the local proxy is unstable.
            if (autoReclaim && cooldownElapsed && !isProlonged && !isProxyUnstable) {
                this.metrics.lastRecoveryAttempt = new Date();
                const clusterRange = ALL_FALLBACK_PORT_OFFSETS.length + 1;
                logger.log(`Tunnel Watchdog: Autonomous self-healing triggered for remote ports ${remotePort}-${remotePort + clusterRange - 1}`, false);
                const result = await Provisioner.reclaimPortRange(remotePort, clusterRange);
                if (result.success && result.pidsKilled.length > 0) {
                    logger.log(`Tunnel Watchdog: Terminated ${result.pidsKilled.length} zombie process(es): ${result.pidsKilled.join(', ')}`, false);
                }
                // Verify if any fallback port is alive in parallel before starting relay
                const fallbackPorts = ALL_FALLBACK_PORT_OFFSETS.map(o => remotePort + o);
                const fallbackResults = await Promise.all(
                    fallbackPorts.map(async (fp) => {
                        if (await TunnelManager.checkPortAvailable(remoteHost, fp, 200)) {
                            const fpL7 = await TunnelManager.checkProxyL7(remoteHost, fp, proxyType, 300);
                            return fpL7.ok ? fp : undefined;
                        }
                        return undefined;
                    })
                );
                const liveFp = fallbackResults.find((fp): fp is number => fp !== undefined);

                if (liveFp) {
                    if (!IngressRelay.getInstance().isRelaying()) {
                        await IngressRelay.getInstance().startRelay(remotePort, liveFp, fallbackPorts);
                    }
                } else if (IngressRelay.getInstance().isRelaying()) {
                    await IngressRelay.getInstance().stopRelay();
                }
            }

            let suppressWarning = false;
            try {
                const vscode = require('vscode');
                const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
                suppressWarning = config.get(CFG_SUPPRESS_UNREACHABLE_WARNING, false);
            } catch {
                // Default false
            }

            // Show non-intrusive notification only after prolonged outage (>= 8 probes)
            // If muted for this session or explicitly suppressed by user, skip notification
            if (this.metrics.consecutiveFailures >= 8 && !this.metrics.reconnectPromptShown && !this.isMutedForSession && !suppressWarning) {
                this.metrics.reconnectPromptShown = true;
                const warningMsg = isProxyUnstable
                    ? '[AG-Wormhole] SSH tunnel is connected, but your local proxy (Clash/v2ray) is unreachable or unstable.'
                    : '[AG-Wormhole] Proxy tunnel unreachable. Ensure local proxy (Clash/v2ray) is running and local IDE/SSH reverse tunnel is active.';
                try {
                    const vscode = require('vscode');
                    vscode.window.showWarningMessage(
                        warningMsg,
                        'Switch to Direct Mode',
                        'Mute Session',
                        'Open Dashboard'
                    ).then((action: string | undefined) => {
                        if (action === 'Switch to Direct Mode') {
                            vscode.commands.executeCommand(CMD_BYPASS_TERMINAL_PROXY);
                        } else if (action === 'Mute Session') {
                            this.muteSession();
                            vscode.window.showInformationMessage('[AG-Wormhole] Unreachable warnings muted for this session. Link status is tracked in the status bar.');
                        } else if (action === 'Open Dashboard') {
                            vscode.commands.executeCommand(CMD_SHOW_STATUS_PANEL);
                        }
                    });
                } catch {
                    // Non-extension environment
                }
            }
        } else {
            // In local environment, attempt silent auto-sync of SSH config (respecting cooldown)
            const now = Date.now();
            const lastAttemptMs = this.metrics.lastRecoveryAttempt?.getTime() ?? 0;
            if (now - lastAttemptMs >= this.reclaimCooldownMs) {
                this.metrics.lastRecoveryAttempt = new Date();
                try {
                    await TunnelManager.syncLocalForwarding(true);
                } catch (err) {
                    logger.log(`Tunnel Watchdog auto-sync failed: ${err}`, true);
                }
            }
        }
    }

    /**
     * Probe candidate fallback ports concurrently and return the first healthy L7 port.
     */
    private async findFirstHealthyFallbackPort(
        remoteHost: string,
        fallbackPorts: number[],
        probePort: number,
        isReachable: boolean,
        primaryPids: number[],
        proxyType: string
    ): Promise<number | null> {
        const candidates = fallbackPorts.filter((fp) => !(fp === probePort && !isReachable));
        if (candidates.length === 0) {
            return null;
        }
        return new Promise((resolve) => {
            let pending = candidates.length;
            let settled = false;
            const finish = (port: number | null) => {
                if (settled) {
                    return;
                }
                if (port !== null) {
                    settled = true;
                    resolve(port);
                    return;
                }
                pending--;
                if (pending === 0) {
                    settled = true;
                    resolve(null);
                }
            };

            for (const fp of candidates) {
                (async () => {
                    const fpReachable = await TunnelManager.checkPortAvailable(remoteHost, fp, 1500);
                    if (!fpReachable || settled) {
                        return null;
                    }
                    if (primaryPids.length > 0) {
                        const fpPids = await Provisioner.getListeningPids(fp);
                        if (settled) {
                            return null;
                        }
                        const sharesSameOwner =
                            fpPids.length > 0 && primaryPids.some((pid) => fpPids.includes(pid));
                        if (sharesSameOwner) {
                            return null;
                        }
                    }
                    const fpL7 = await TunnelManager.checkProxyL7(remoteHost, fp, proxyType, 2000);
                    return fpL7.ok ? fp : null;
                })()
                    .then((res) => finish(res))
                    .catch(() => finish(null));
            }
        });
    }

    /**
     * Trigger manual zombie port reclamation
     */
    public async reclaimRemotePort(port?: number): Promise<{ success: boolean; message: string }> {
        const targetPort = port ?? DEFAULT_PROXY_PORT;
        return Provisioner.reclaimPort(targetPort);
    }
}
