/**
 * AG-Wormhole - Main Extension Entry Point
 * High-performance zero-privilege dual-plane proxy tunnel and syscall redirection sandbox
 */

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { logger } from './shared/logger';
import { isRunningLocally, isRunningRemotely, isLinuxPlatform } from './shared/environment';
import { ProxyStatus } from './shared/types';
import {
    CONFIG_SECTION,
    CFG_ENABLE_LOCAL_FORWARDING,
    CFG_LOCAL_PROXY_PORT,
    CFG_REMOTE_PROXY_HOST,
    CFG_REMOTE_PROXY_PORT,
    CFG_SHOW_STATUS_ON_STARTUP,
    CFG_PROXY_TYPE,
    CFG_AUTO_INJECT_TERMINAL_PROXY,
    CFG_AUTO_BYPASS_TERMINAL_ON_DISCONNECTED,
    CFG_AUTO_SYNC_SHELL_PROFILE,
    CFG_SUPPRESS_UNREACHABLE_WARNING,
    DEFAULT_PROXY_PORT,
    DEFAULT_PROXY_HOST,
    DEFAULT_PROXY_TYPE,
    AUTO_REFRESH_INTERVAL_SEC,
    ALL_FALLBACK_PORT_OFFSETS,
    CMD_SETUP,
    CMD_ROLLBACK,
    CMD_ENABLE_FORWARDING,
    CMD_DISABLE_FORWARDING,
    CMD_TUNNEL_STATUS,
    CMD_CHECK_PROXY,
    CMD_SHOW_OUTPUT,
    CMD_SHOW_STATUS_PANEL,
    CMD_REFRESH_STATUS,
    CMD_DIAGNOSE,
    CMD_SHOW_TRAFFIC,
    CMD_RECLAIM_PORT,
    CMD_OPTIMIZE_SSH,
    CMD_PURGE_CACHE,
    CMD_BYPASS_TERMINAL_PROXY,
    CMD_RESTORE_TERMINAL_PROXY
} from './shared/constants';
import { SSHConfigManager } from './core/sshConfigManager';
import { TunnelManager } from './core/tunnelManager';
import { Provisioner } from './core/provisioner';
import { IngressRelay } from './core/ingressRelay';
import { TrafficCollector } from './telemetry/trafficCollector';
import { StatusBarController } from './ui/statusBar';
import { StatusPanel } from './ui/statusPanel';
import { TunnelWatchdog } from './core/watchdog';
import {
    AgyRuntimeMismatchTracker,
    DEFAULT_MISMATCH_CONFIRM_DURATION_MS,
    PersistedEffectivePortState,
    parsePersistedEffectivePortState,
    resolveEffectiveRemotePort,
    resolveInitialPreInjectPort,
    selectNewestPersistedPortState
} from './core/runtimeProxyPolicy';

const LAST_EFFECTIVE_REMOTE_PORT_KEY = 'ag-wormhole.lastEffectiveRemotePort';

let statusBar: StatusBarController;
let trafficCollector: TrafficCollector;
let autoRefreshTimer: NodeJS.Timeout | undefined;
let isManualProxyBypassed = false;
let isAutoProxyBypassed = false;
let lastAppliedProxySignature = '';
let lastLsRecoveryRestartMs = 0;
let lastRuntimeMismatchReclaimMs = 0;
let prevWatchdogState: string | undefined;
const agyMismatchTracker = new AgyRuntimeMismatchTracker(2, DEFAULT_MISMATCH_CONFIRM_DURATION_MS);
let lastObservedEffectivePort: number | undefined;
let lastPersistedPortState: PersistedEffectivePortState | undefined;

function getPersistedEffectivePortFilePath(): string {
    return path.join(os.homedir(), '.ag-wormhole', '.effective-port.json');
}

function readPersistedEffectivePortSync(context: vscode.ExtensionContext): PersistedEffectivePortState | undefined {
    const fromGlobalState = context.globalState.get<PersistedEffectivePortState>(LAST_EFFECTIVE_REMOTE_PORT_KEY);
    let fromDisk: PersistedEffectivePortState | undefined;
    if (isRunningRemotely() && isLinuxPlatform()) {
        try {
            const raw = fs.readFileSync(getPersistedEffectivePortFilePath(), 'utf-8');
            fromDisk = parsePersistedEffectivePortState(raw);
        } catch {
            // Disk cache may not exist yet on first run
        }
    }
    return selectNewestPersistedPortState(fromGlobalState, fromDisk);
}

async function persistEffectiveRemotePort(
    context: vscode.ExtensionContext,
    basePort: number,
    effectivePort: number,
    force: boolean = false
): Promise<void> {
    const now = Date.now();
    if (
        !force &&
        lastPersistedPortState &&
        lastPersistedPortState.basePort === basePort &&
        lastPersistedPortState.port === effectivePort &&
        now - lastPersistedPortState.updatedAt < 60000
    ) {
        return;
    }
    lastPersistedPortState = { basePort, port: effectivePort, updatedAt: now };
    try {
        await context.globalState.update(LAST_EFFECTIVE_REMOTE_PORT_KEY, lastPersistedPortState);
    } catch {
        // Ignore non-fatal globalState persistence failures
    }
    if (isRunningRemotely() && isLinuxPlatform()) {
        const filePath = getPersistedEffectivePortFilePath();
        const tmpPath = `${filePath}.tmp.${process.pid}`;
        try {
            await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
            await fs.promises.writeFile(tmpPath, JSON.stringify(lastPersistedPortState), 'utf-8');
            await fs.promises.rename(tmpPath, filePath);
        } catch {
            await fs.promises.unlink(tmpPath).catch(() => {});
        }
    }
}

async function clearPersistedEffectiveRemotePort(context: vscode.ExtensionContext): Promise<void> {
    lastPersistedPortState = undefined;
    try {
        await context.globalState.update(LAST_EFFECTIVE_REMOTE_PORT_KEY, undefined);
    } catch {
        // Ignore non-fatal globalState clear failures
    }
    if (isRunningRemotely() && isLinuxPlatform()) {
        await fs.promises.unlink(getPersistedEffectivePortFilePath()).catch(() => {});
    }
}

const isTerminalProxyEffectivelyBypassed = (): boolean => isManualProxyBypassed || isAutoProxyBypassed;

function applyRemoteProxyEnvironment(
    context: vscode.ExtensionContext,
    host: string,
    port: number,
    proxyType: string
): void {
    const scheme = proxyType.toLowerCase() === 'socks5' ? 'socks5h' : 'http';
    const proxyUrl = `${scheme}://${host}:${port}`;
    const allProxyUrl = `${scheme}://${host}:${port}`;
    const noProxy = process.env.no_proxy || process.env.NO_PROXY || 'localhost,127.0.0.1,::1';

    process.env.http_proxy = proxyUrl;
    process.env.https_proxy = proxyUrl;
    process.env.HTTP_PROXY = proxyUrl;
    process.env.HTTPS_PROXY = proxyUrl;
    process.env.all_proxy = allProxyUrl;
    process.env.ALL_PROXY = allProxyUrl;
    process.env.no_proxy = noProxy;
    process.env.NO_PROXY = noProxy;

    if (context.environmentVariableCollection) {
        context.environmentVariableCollection.replace('http_proxy', proxyUrl);
        context.environmentVariableCollection.replace('https_proxy', proxyUrl);
        context.environmentVariableCollection.replace('HTTP_PROXY', proxyUrl);
        context.environmentVariableCollection.replace('HTTPS_PROXY', proxyUrl);
        context.environmentVariableCollection.replace('all_proxy', allProxyUrl);
        context.environmentVariableCollection.replace('ALL_PROXY', allProxyUrl);
        context.environmentVariableCollection.replace('no_proxy', noProxy);
        context.environmentVariableCollection.replace('NO_PROXY', noProxy);
    }
    lastAppliedProxySignature = `${proxyType}://${host}:${port}`;
}

function clearTerminalProxyOnly(context: vscode.ExtensionContext): void {
    if (context.environmentVariableCollection) {
        context.environmentVariableCollection.clear();
    }
    lastAppliedProxySignature = '';
}

function clearRemoteProxyEnvironment(context: vscode.ExtensionContext): void {
    clearTerminalProxyOnly(context);
    delete process.env.http_proxy;
    delete process.env.https_proxy;
    delete process.env.HTTP_PROXY;
    delete process.env.HTTPS_PROXY;
    delete process.env.all_proxy;
    delete process.env.ALL_PROXY;
}

let currentStatus: ProxyStatus = {
    runningLocation: 'local',
    sshConfigEnabled: false,
    localProxyPort: DEFAULT_PROXY_PORT,
    remoteProxyPort: DEFAULT_PROXY_PORT,
    remoteProxyHost: DEFAULT_PROXY_HOST,
    localProxyReachable: false,
    remoteProxyReachable: false,
    lastUpdated: new Date()
};

async function refreshAllStatus(): Promise<ProxyStatus> {
    const isLocal = isRunningLocally();
    const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
    const localPort = config.get<number>(CFG_LOCAL_PROXY_PORT, DEFAULT_PROXY_PORT);
    const remoteHost = config.get<string>(CFG_REMOTE_PROXY_HOST, DEFAULT_PROXY_HOST);
    const remotePort = config.get<number>(CFG_REMOTE_PROXY_PORT, DEFAULT_PROXY_PORT);

    if (isLocal) {
        const sshStatus = await SSHConfigManager.getStatus();
        const effectiveLocalPort = sshStatus.localPort ?? localPort;
        const localReachable = await TunnelManager.checkPortAvailable('127.0.0.1', effectiveLocalPort);

        currentStatus = {
            runningLocation: 'local',
            sshConfigEnabled: sshStatus.enabled,
            localProxyPort: effectiveLocalPort,
            remoteProxyPort: sshStatus.port ?? remotePort,
            remoteProxyHost: remoteHost,
            localProxyReachable: localReachable,
            remoteProxyReachable: false,
            lastUpdated: new Date()
        };
    } else {
        const proxyType = config.get<string>(CFG_PROXY_TYPE, DEFAULT_PROXY_TYPE);
        const watchdog = TunnelWatchdog.getInstance();
        let watchdogMetrics = watchdog.getMetrics();
        const isWatchdogFresh = (Date.now() - watchdogMetrics.lastChecked.getTime()) < 20000;
        if (!isWatchdogFresh) {
            watchdogMetrics = await watchdog.probe();
        }
        const effectiveCheckPort = watchdogMetrics.activeTunnelPort || remotePort;
        const isFreshAfterProbe = (Date.now() - watchdogMetrics.lastChecked.getTime()) < 20000;
        const remoteReachable = isFreshAfterProbe
            ? (watchdogMetrics.state === 'HEALTHY')
            : (await TunnelManager.checkProxyL7(remoteHost, effectiveCheckPort, proxyType, 1500)).ok;
        const lsProcess = await Provisioner.getLanguageServerProcess();
        const isMgraftcpRunning = await Provisioner.isMgraftcpRunning();
        const isAgyConfigured = await Provisioner.isAgyRuntimeConfigured();

        currentStatus = {
            runningLocation: 'remote',
            sshConfigEnabled: false,
            localProxyPort: localPort,
            remoteProxyPort: remotePort,
            remoteProxyHost: remoteHost,
            localProxyReachable: false,
            remoteProxyReachable: remoteReachable || watchdogMetrics.state === 'HEALTHY',
            languageServerConfigured: Boolean(lsProcess?.isUsingProxy || isMgraftcpRunning || isAgyConfigured),
            activeTunnelPort: effectiveCheckPort,
            isRelaying: watchdogMetrics.isRelaying,
            isTerminalProxyBypassed: isTerminalProxyEffectivelyBypassed(),
            watchdogState: watchdogMetrics.state,
            failureKind: watchdogMetrics.failureKind,
            lastUpdated: new Date()
        };
    }

    statusBar?.update(currentStatus);
    StatusPanel.updateIfVisible(currentStatus);
    return currentStatus;
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    logger.initialize(context);

    // Synchronous T=0 pre-injection BEFORE any await or command registration so concurrent
    // extensions spawning child processes (e.g. agy --hub) inherit the best-known proxy port.
    let startupPreInjectedPort: number | undefined;
    if (isRunningRemotely() && isLinuxPlatform()) {
        const startupConfig = vscode.workspace.getConfiguration(CONFIG_SECTION);
        const startupHost = startupConfig.get<string>(CFG_REMOTE_PROXY_HOST, DEFAULT_PROXY_HOST);
        const startupBasePort = startupConfig.get<number>(CFG_REMOTE_PROXY_PORT, DEFAULT_PROXY_PORT);
        const startupType = startupConfig.get<string>(CFG_PROXY_TYPE, DEFAULT_PROXY_TYPE);
        const startupAutoInject = startupConfig.get<boolean>(CFG_AUTO_INJECT_TERMINAL_PROXY, true);
        const startupPersisted = readPersistedEffectivePortSync(context);
        startupPreInjectedPort = resolveInitialPreInjectPort(startupBasePort, startupPersisted);
        if (startupAutoInject && !isTerminalProxyEffectivelyBypassed()) {
            const startupScheme = startupType.toLowerCase() === 'socks5' ? 'socks5h' : 'http';
            applyRemoteProxyEnvironment(context, startupHost, startupPreInjectedPort, startupType);
            logger.log(
                `Synchronously pre-injected proxy environment variables at T=0: ${startupScheme}://${startupHost}:${startupPreInjectedPort}`,
                false
            );
        }
    }

    logger.log(`Activating AG-Wormhole... (Local: ${isRunningLocally()})`, isRunningLocally());

    statusBar = new StatusBarController();
    context.subscriptions.push(statusBar);

    trafficCollector = new TrafficCollector();
    context.subscriptions.push(trafficCollector);

    // Register Commands
    context.subscriptions.push(
        vscode.commands.registerCommand(CMD_SHOW_OUTPUT, () => {
            logger.show();
        }),

        vscode.commands.registerCommand(CMD_SHOW_STATUS_PANEL, () => {
            StatusPanel.createOrShow(
                context,
                currentStatus,
                isRunningRemotely() ? trafficCollector : undefined,
                async () => {
                    if (isRunningLocally()) {
                        await TunnelManager.syncLocalForwarding();
                    } else {
                        const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
                        const host = config.get<string>(CFG_REMOTE_PROXY_HOST, DEFAULT_PROXY_HOST);
                        const port = config.get<number>(CFG_REMOTE_PROXY_PORT, DEFAULT_PROXY_PORT);
                        const type = config.get<string>(CFG_PROXY_TYPE, DEFAULT_PROXY_TYPE);
                        const effectivePort = resolveEffectiveRemotePort(port, TunnelWatchdog.getInstance().getMetrics());
                        await Provisioner.runSetupSilently(host, effectivePort, type, context.extensionUri.fsPath);
                    }
                    await refreshAllStatus();
                },
                context.extensionUri.fsPath
            );
        }),

        vscode.commands.registerCommand(CMD_REFRESH_STATUS, async () => {
            await refreshAllStatus();
        }),

        vscode.commands.registerCommand(CMD_DIAGNOSE, async () => {
            await vscode.commands.executeCommand(CMD_SHOW_STATUS_PANEL);
        }),

        vscode.commands.registerCommand(CMD_SHOW_TRAFFIC, () => {
            vscode.commands.executeCommand(CMD_SHOW_STATUS_PANEL);
        }),

        vscode.commands.registerCommand(CMD_RECLAIM_PORT, async () => {
            const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
            const port = config.get<number>(CFG_REMOTE_PROXY_PORT, DEFAULT_PROXY_PORT);
            const result = await Provisioner.reclaimPort(port);
            await refreshAllStatus();
            if (result.success) {
                vscode.window.showInformationMessage(`[AG-Wormhole] ${result.message}`);
            } else {
                vscode.window.showErrorMessage(`[AG-Wormhole] ${result.message}`);
            }
        }),

        vscode.commands.registerCommand(CMD_OPTIMIZE_SSH, async () => {
            const snippet = SSHConfigManager.getMultiplexingRecommendations();
            const action = await vscode.window.showInformationMessage(
                '[AG-Wormhole] Advanced SSH Keepalive & Multiplexing recommendations ready.',
                'Copy to Clipboard',
                'Open Status Dashboard'
            );
            if (action === 'Copy to Clipboard') {
                await vscode.env.clipboard.writeText(snippet);
                vscode.window.showInformationMessage('SSH multiplexing config copied to clipboard.');
            } else if (action === 'Open Status Dashboard') {
                await vscode.commands.executeCommand(CMD_SHOW_STATUS_PANEL);
            }
        }),

        vscode.commands.registerCommand(CMD_PURGE_CACHE, async () => {
            if (isRunningLocally()) {
                await TunnelManager.purgeLocalCache();
                await TunnelManager.syncLocalForwarding();
                vscode.window.showInformationMessage('[AG-Wormhole] Local tunnel cache purged and background keepers recycled.');
            } else {
                const res = await Provisioner.purgeStaleCaches();
                const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
                const host = config.get<string>(CFG_REMOTE_PROXY_HOST, DEFAULT_PROXY_HOST);
                const port = config.get<number>(CFG_REMOTE_PROXY_PORT, DEFAULT_PROXY_PORT);
                const type = config.get<string>(CFG_PROXY_TYPE, DEFAULT_PROXY_TYPE);
                const effectivePort = resolveEffectiveRemotePort(port, TunnelWatchdog.getInstance().getMetrics());
                await Provisioner.runSetupSilently(host, effectivePort, type, context.extensionUri.fsPath);
                vscode.window.showInformationMessage(`[AG-Wormhole] ${res.message} Sandbox re-synchronized.`);
            }
            await refreshAllStatus();
        }),

        vscode.commands.registerCommand(CMD_BYPASS_TERMINAL_PROXY, async () => {
            isManualProxyBypassed = true;
            clearRemoteProxyEnvironment(context);
            await refreshAllStatus();
            vscode.window.showInformationMessage('[AG-Wormhole] Switched to Direct Mode. Proxy environment variables cleared from remote terminals.');
        }),

        vscode.commands.registerCommand(CMD_RESTORE_TERMINAL_PROXY, async () => {
            isManualProxyBypassed = false;
            isAutoProxyBypassed = false;
            const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
            const host = config.get<string>(CFG_REMOTE_PROXY_HOST, DEFAULT_PROXY_HOST);
            const port = config.get<number>(CFG_REMOTE_PROXY_PORT, DEFAULT_PROXY_PORT);
            const type = config.get<string>(CFG_PROXY_TYPE, DEFAULT_PROXY_TYPE);
            const effectivePort = resolveEffectiveRemotePort(port, TunnelWatchdog.getInstance().getMetrics());
            applyRemoteProxyEnvironment(context, host, effectivePort, type);
            if (isLinuxPlatform()) {
                Provisioner.syncProxyEnvHelper(host, effectivePort, type).catch(() => {});
            }
            await refreshAllStatus();
            const scheme = type.toLowerCase() === 'socks5' ? 'socks5h' : 'http';
            vscode.window.showInformationMessage(`[AG-Wormhole] Restored terminal proxy injection (${scheme}://${host}:${effectivePort}).`);
        })
    );

    const watchdog = TunnelWatchdog.getInstance();
    context.subscriptions.push(new vscode.Disposable(() => watchdog.stop()));
    watchdog.onStateChange(async (metrics) => {
        if (isRunningRemotely() && !isManualProxyBypassed) {
            const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
            const autoBypass = config.get<boolean>(CFG_AUTO_BYPASS_TERMINAL_ON_DISCONNECTED, true);
            const autoInject = config.get<boolean>(CFG_AUTO_INJECT_TERMINAL_PROXY, true);
            const host = config.get<string>(CFG_REMOTE_PROXY_HOST, DEFAULT_PROXY_HOST);
            const port = config.get<number>(CFG_REMOTE_PROXY_PORT, DEFAULT_PROXY_PORT);
            const type = config.get<string>(CFG_PROXY_TYPE, DEFAULT_PROXY_TYPE);
            const bypassFailureThreshold = metrics.failureKind === 'tunnel-dead' ? 5 : 10;

            if (autoBypass && metrics.state === 'DISCONNECTED' && metrics.consecutiveFailures >= bypassFailureThreshold && !isAutoProxyBypassed) {
                logger.log(`Tunnel Watchdog: Auto-bypassing terminal proxy due to ${metrics.failureKind || 'tunnel'} disconnection (failures: ${metrics.consecutiveFailures}).`, false);
                isAutoProxyBypassed = true;
                clearTerminalProxyOnly(context);
            } else if (metrics.state === 'HEALTHY') {
                const effectivePort = resolveEffectiveRemotePort(port, metrics);
                const targetSig = `${type}://${host}:${effectivePort}`;
                const wasAutoBypassed = isAutoProxyBypassed;
                if (wasAutoBypassed || (autoInject && lastAppliedProxySignature !== targetSig)) {
                    if (wasAutoBypassed) {
                        logger.log('Tunnel Watchdog: Tunnel recovered; auto-restoring terminal proxy injection.', false);
                    }
                    isAutoProxyBypassed = false;
                    if (autoInject) {
                        applyRemoteProxyEnvironment(context, host, effectivePort, type);
                        if (isLinuxPlatform()) {
                            Provisioner.syncProxyEnvHelper(host, effectivePort, type).catch(() => {});
                        }
                    }
                }
                void persistEffectiveRemotePort(context, port, effectivePort);
                const effectivePortChanged =
                    lastObservedEffectivePort !== undefined && lastObservedEffectivePort !== effectivePort;
                lastObservedEffectivePort = effectivePort;
                const shouldInspectRuntime =
                    isLinuxPlatform() &&
                    (
                        prevWatchdogState === 'DISCONNECTED' ||
                        wasAutoBypassed ||
                        effectivePort !== port ||
                        effectivePortChanged ||
                        agyMismatchTracker.hasPendingMismatch()
                    );

                if (shouldInspectRuntime) {
                    const proc = await Provisioner.getLanguageServerProcess(true);
                    if (
                        proc &&
                        proc.runtimeType === 'legacy' &&
                        !proc.isUsingProxy &&
                        (prevWatchdogState === 'DISCONNECTED' || wasAutoBypassed) &&
                        Date.now() - lastLsRecoveryRestartMs > 60000
                    ) {
                        lastLsRecoveryRestartMs = Date.now();
                        logger.log('Tunnel Watchdog: Legacy Language Server is running unproxied after recovery; restarting to re-enter mgraftcp sandbox.', false);
                        await Provisioner.restartLanguageServer();
                    } else if (proc && proc.runtimeType === 'agy' && proc.ppid === process.pid) {
                        const suppressWarning = config.get<boolean>(CFG_SUPPRESS_UNREACHABLE_WARNING, false);
                        const promptAgyMismatchReload = async (currentProxyLabel: string): Promise<void> => {
                            await persistEffectiveRemotePort(context, port, effectivePort, true);
                            await Provisioner.syncProxyEnvHelper(host, effectivePort, type).catch(() => {});
                            logger.log(
                                `Tunnel Watchdog: AGY runtime (PID ${proc.pid}) is bound to ${currentProxyLabel} while active tunnel is on port ${effectivePort}.`,
                                false
                            );
                            if (suppressWarning || watchdog.isMuted()) {
                                return;
                            }
                            const choice = await vscode.window.showWarningMessage(
                                `[AG-Wormhole] Antigravity runtime is using ${currentProxyLabel}, but the active tunnel is on port ${effectivePort}. Reload window to reconnect.`,
                                'Reload Window',
                                'Mute Session',
                                "Don't Show Again"
                            );
                            if (choice === 'Reload Window') {
                                await persistEffectiveRemotePort(context, port, effectivePort, true);
                                await Provisioner.syncProxyEnvHelper(host, effectivePort, type).catch(() => {});
                                await vscode.commands.executeCommand('workbench.action.reloadWindow');
                            } else if (choice === 'Mute Session') {
                                watchdog.muteSession();
                            } else if (choice === "Don't Show Again") {
                                await config.update(CFG_SUPPRESS_UNREACHABLE_WARNING, true, vscode.ConfigurationTarget.Global);
                                watchdog.muteSession();
                            }
                        };

                        if (proc.proxyPort !== undefined && proc.proxyPort !== effectivePort) {
                            const currentPortL7 = await TunnelManager.checkProxyL7(host, proc.proxyPort, type, 1500);
                            if (currentPortL7.ok) {
                                agyMismatchTracker.reset();
                            } else if (currentPortL7.reason === 'eof') {
                                logger.log(
                                    `Tunnel Watchdog: AGY runtime port ${proc.proxyPort} returned clean EOF (SSH tunnel alive while local proxy restarts); deferring mismatch check.`,
                                    false
                                );
                            } else {
                                let resolvedInPlace = false;
                                if (proc.proxyPort === port && !IngressRelay.getInstance().isRelaying()) {
                                    if (currentPortL7.reason !== 'econnrefused' && Date.now() - lastRuntimeMismatchReclaimMs >= 15000) {
                                        lastRuntimeMismatchReclaimMs = Date.now();
                                        await Provisioner.reclaimPort(port, port);
                                    }
                                    const fallbackCluster = ALL_FALLBACK_PORT_OFFSETS.map((o) => port + o);
                                    const healed = await IngressRelay.getInstance().startRelay(port, effectivePort, fallbackCluster);
                                    if (healed) {
                                        watchdog.adoptActiveRelay(effectivePort);
                                        if (autoInject && !isTerminalProxyEffectivelyBypassed()) {
                                            applyRemoteProxyEnvironment(context, host, port, type);
                                            await Provisioner.syncProxyEnvHelper(host, port, type).catch(() => {});
                                        }
                                        await persistEffectiveRemotePort(context, port, port, true);
                                        lastObservedEffectivePort = port;
                                        agyMismatchTracker.reset();
                                        logger.log(
                                            `Tunnel Watchdog: Self-healed AGY runtime port ${port} via IngressRelay -> ${effectivePort} (no window reload required).`,
                                            false
                                        );
                                        resolvedInPlace = true;
                                    } else {
                                        const recheckL7 = await TunnelManager.checkProxyL7(host, port, type, 1500);
                                        if (recheckL7.ok) {
                                            agyMismatchTracker.reset();
                                            resolvedInPlace = true;
                                        } else if (recheckL7.reason === 'eof') {
                                            logger.log(
                                                `Tunnel Watchdog: AGY runtime port ${port} returned clean EOF after relay attempt; deferring mismatch check.`,
                                                false
                                            );
                                            resolvedInPlace = true;
                                        }
                                    }
                                }

                                if (!resolvedInPlace && agyMismatchTracker.recordMismatch(proc.pid, proc.proxyPort, effectivePort, false)) {
                                    void promptAgyMismatchReload(`port ${proc.proxyPort}`);
                                }
                            }
                        } else if ((prevWatchdogState === 'DISCONNECTED' || wasAutoBypassed) && !proc.isUsingProxy) {
                            if (agyMismatchTracker.recordMismatch(proc.pid, undefined, effectivePort, true)) {
                                void promptAgyMismatchReload('direct/unproxied');
                            }
                        } else {
                            agyMismatchTracker.reset();
                        }
                    } else if (!proc) {
                        agyMismatchTracker.reset();
                    }
                }
            }
            prevWatchdogState = metrics.state;
        }
        await refreshAllStatus();
    });

    // Lifecycle Hook: detect reinstallation or upgrade, and automatically purge stale caches
    // Run BEFORE activateLocal/activateRemote so freshly spawned keepers/relays are never killed.
    const LAST_VERSION_KEY = 'ag-wormhole.lastInstalledVersion';
    const currentVersion = context.extension?.packageJSON?.version || '1.0.0';
    const lastVersion = context.globalState.get<string>(LAST_VERSION_KEY);
    if (lastVersion !== currentVersion) {
        logger.log(`Installation/Reinstallation detected (${lastVersion || 'fresh'} -> ${currentVersion}). Auto-purging residual caches...`, isRunningLocally());
        try {
            if (isRunningLocally()) {
                await TunnelManager.purgeLocalCache();
            } else {
                await Provisioner.purgeStaleCaches();
            }
        } catch {
            // Ignore non-blocking purge failure
        }
        await context.globalState.update(LAST_VERSION_KEY, currentVersion);
    }

    if (isRunningLocally()) {
        await activateLocal(context);
    } else {
        await activateRemote(context, startupPreInjectedPort);
    }

    watchdog.start();

    // Auto-refresh interval
    if (autoRefreshTimer) {
        clearInterval(autoRefreshTimer);
    }
    autoRefreshTimer = setInterval(async () => {
        await refreshAllStatus();
    }, AUTO_REFRESH_INTERVAL_SEC * 1000);
    if (typeof autoRefreshTimer.unref === 'function') {
        autoRefreshTimer.unref();
    }
    context.subscriptions.push(new vscode.Disposable(() => {
        if (autoRefreshTimer) {
            clearInterval(autoRefreshTimer);
            autoRefreshTimer = undefined;
        }
    }));

    // Instant probe on window focus (recovers instantly after laptop sleep or SSH reconnect)
    context.subscriptions.push(
        vscode.window.onDidChangeWindowState(async (e) => {
            if (e.focused) {
                await watchdog.probe();
                await refreshAllStatus();
            }
        })
    );

    await refreshAllStatus();
}

async function activateLocal(context: vscode.ExtensionContext): Promise<void> {
    logger.log('Initializing local control plane...', true);

    context.subscriptions.push(
        vscode.commands.registerCommand(CMD_ENABLE_FORWARDING, async () => {
            const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
            const lp = config.get<number>(CFG_LOCAL_PROXY_PORT, DEFAULT_PROXY_PORT);
            const rp = config.get<number>(CFG_REMOTE_PROXY_PORT, DEFAULT_PROXY_PORT);
            await SSHConfigManager.updateConfigFile(rp, lp, true);
            await refreshAllStatus();
            vscode.window.showInformationMessage(`[AG-Wormhole] SSH port forwarding enabled (Remote ${rp} -> Local ${lp}).`);
        }),

        vscode.commands.registerCommand(CMD_DISABLE_FORWARDING, async () => {
            await SSHConfigManager.updateConfigFile(0, 0, false);
            await refreshAllStatus();
            vscode.window.showInformationMessage('[AG-Wormhole] SSH port forwarding disabled.');
        }),

        vscode.commands.registerCommand(CMD_TUNNEL_STATUS, async () => {
            const status = await SSHConfigManager.getStatus();
            vscode.window.showInformationMessage(
                status.enabled
                    ? `[AG-Wormhole] Forwarding active on remote port ${status.port}`
                    : '[AG-Wormhole] SSH port forwarding is currently disabled.'
            );
        })
    );

    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration(async (e) => {
            if (e.affectsConfiguration(CONFIG_SECTION)) {
                await TunnelManager.syncLocalForwarding();
                await refreshAllStatus();
            }
        })
    );

    await TunnelManager.syncLocalForwarding();
}

async function activateRemote(context: vscode.ExtensionContext, preInjectedPort?: number): Promise<void> {
    logger.log('Initializing remote data plane...', false);

    if (!isLinuxPlatform()) {
        logger.log(`Skipping remote sandbox injection: unsupported OS '${process.platform}' (Linux required)`, false);
        return;
    }

    const extensionPath = context.extensionUri.fsPath;
    const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
    const remoteHost = config.get<string>(CFG_REMOTE_PROXY_HOST, DEFAULT_PROXY_HOST);
    const remotePort = config.get<number>(CFG_REMOTE_PROXY_PORT, DEFAULT_PROXY_PORT);
    const proxyType = config.get<string>(CFG_PROXY_TYPE, DEFAULT_PROXY_TYPE);
    const autoInjectTerminal = config.get<boolean>(CFG_AUTO_INJECT_TERMINAL_PROXY, true);
    const proxyScheme = proxyType.toLowerCase() === 'socks5' ? 'socks5h' : 'http';

    // 0. T=0 Optimistic Pre-injection (fallback if activate() did not already pre-inject):
    const initialPreInjectPort = preInjectedPort ?? resolveInitialPreInjectPort(remotePort, readPersistedEffectivePortSync(context));
    if (preInjectedPort === undefined && autoInjectTerminal && !isTerminalProxyEffectivelyBypassed()) {
        applyRemoteProxyEnvironment(context, remoteHost, initialPreInjectPort, proxyType);
        logger.log(`Optimistically pre-injected proxy environment variables at cold start: ${proxyScheme}://${remoteHost}:${initialPreInjectPort}`, false);
    }

    // 1. Non-disruptive Readiness Probe:
    // Allow an initial readiness window for native SSH reverse port forwarding to bind,
    // avoiding eager IngressRelay port collisions with incoming Remote-SSH sessions.
    let nativeHealthy = false;
    let liveFallbackPort: number | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
        const primaryTcpOk = await TunnelManager.checkPortAvailable(remoteHost, remotePort, 250);
        if (primaryTcpOk) {
            const l7Check = await TunnelManager.checkProxyL7(remoteHost, remotePort, proxyType, 800);
            if (l7Check.ok) {
                nativeHealthy = true;
                logger.log(`Native SSH reverse tunnel is healthy on ${remoteHost}:${remotePort}`, false);
                break;
            }
        }
        if (attempt < 2) {
            await new Promise((r) => setTimeout(r, 250));
        }
    }

    if (!nativeHealthy) {
        const primaryState = await Provisioner.probeSshTunnelPort(remotePort, 800);
        if (primaryState === 'healthy') {
            nativeHealthy = true;
            logger.log(`Native SSH reverse tunnel verified healthy on ${remoteHost}:${remotePort}`, false);
        } else if (primaryState === 'ssh-alive-proxy-down') {
            logger.log(`SSH reverse tunnel is active on ${remoteHost}:${remotePort} while local proxy stabilizes; skipping reclamation and preserving proxy environment.`, false);
        } else {
            // If native port is occupied by a dead zombie listener, reclaim it
            const primaryTcpOk = await TunnelManager.checkPortAvailable(remoteHost, remotePort, 150);
            if (primaryTcpOk) {
                logger.log(`Pre-emptive Ingress Guard: Primary port ${remotePort} failed SSH/L7 probe, reclaiming zombie listener...`, false);
                await Provisioner.reclaimPort(remotePort, remotePort);
            }

            // Probe fallback ports in parallel to minimize cold-start latency
            const fallbackPorts = ALL_FALLBACK_PORT_OFFSETS.map(o => remotePort + o);
            const fallbackResults = await Promise.all(
                fallbackPorts.map(async (fp) => {
                    const fpAvail = await TunnelManager.checkPortAvailable(remoteHost, fp, 200);
                    if (!fpAvail) {
                        return undefined;
                    }
                    const fpL7 = await TunnelManager.checkProxyL7(remoteHost, fp, proxyType, 350);
                    return fpL7.ok ? fp : undefined;
                })
            );
            liveFallbackPort = fallbackResults.find((fp): fp is number => fp !== undefined);

            if (liveFallbackPort) {
                logger.log(`Activating IngressRelay: bridging port ${remotePort} -> live fallback port ${liveFallbackPort}`, false);
                const relayed = await IngressRelay.getInstance().startRelay(remotePort, liveFallbackPort, fallbackPorts);
                if (!relayed) {
                    logger.log(`IngressRelay could not bind primary port ${remotePort}; routing directly via verified fallback port ${liveFallbackPort}.`, false);
                }
            } else {
                logger.log(`No active fallback tunnels detected; keeping port ${remotePort} unblocked for incoming SSH forwards.`, false);
            }
        }
    }

    const effectiveRemotePort = (!nativeHealthy && !IngressRelay.getInstance().isRelaying() && liveFallbackPort)
        ? liveFallbackPort
        : remotePort;

    if (nativeHealthy || IngressRelay.getInstance().isRelaying() || liveFallbackPort !== undefined) {
        await persistEffectiveRemotePort(context, remotePort, effectiveRemotePort, true);
        lastObservedEffectivePort = effectiveRemotePort;
    }

    // 2. Update proxy environment if effective port shifted from the T=0 pre-injected port
    if (autoInjectTerminal && !isTerminalProxyEffectivelyBypassed() && effectiveRemotePort !== initialPreInjectPort) {
        applyRemoteProxyEnvironment(context, remoteHost, effectiveRemotePort, proxyType);
        logger.log(`Updated proxy environment variables to verified active port: ${proxyScheme}://${remoteHost}:${effectiveRemotePort}`, false);
    }

    await Provisioner.ensureExecutablePermissions(extensionPath);

    context.subscriptions.push(
        vscode.commands.registerCommand(CMD_SETUP, async () => {
            const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
            const host = cfg.get<string>(CFG_REMOTE_PROXY_HOST, DEFAULT_PROXY_HOST);
            const port = cfg.get<number>(CFG_REMOTE_PROXY_PORT, DEFAULT_PROXY_PORT);
            const type = cfg.get<string>(CFG_PROXY_TYPE, DEFAULT_PROXY_TYPE);
            const effectivePort = resolveEffectiveRemotePort(port, TunnelWatchdog.getInstance().getMetrics());
            const terminal = vscode.window.createTerminal('AG-Wormhole Setup');
            terminal.show();
            const script = await Provisioner.generateSetupScriptContent(host, effectivePort, type, extensionPath);
            terminal.sendText(`cat > /tmp/ag_wormhole_setup.sh << 'EOF'\n${script}\nEOF`);
            terminal.sendText('bash /tmp/ag_wormhole_setup.sh');
        }),

        vscode.commands.registerCommand(CMD_ROLLBACK, () => {
            const terminal = vscode.window.createTerminal('AG-Wormhole Rollback');
            terminal.show();
            terminal.sendText(Provisioner.generateRollbackScript());
            setTimeout(() => refreshAllStatus(), 2000);
        }),

        vscode.commands.registerCommand(CMD_CHECK_PROXY, async () => {
            const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
            const host = cfg.get<string>(CFG_REMOTE_PROXY_HOST, DEFAULT_PROXY_HOST);
            const port = cfg.get<number>(CFG_REMOTE_PROXY_PORT, DEFAULT_PROXY_PORT);
            const type = cfg.get<string>(CFG_PROXY_TYPE, DEFAULT_PROXY_TYPE);
            const effectivePort = resolveEffectiveRemotePort(port, TunnelWatchdog.getInstance().getMetrics());
            const l7 = await TunnelManager.checkProxyL7(host, effectivePort, type, 2000);
            await refreshAllStatus();
            vscode.window.showInformationMessage(
                l7.ok
                    ? `[AG-Wormhole] Ingress endpoint ${host}:${effectivePort} is reachable (${l7.message}).`
                    : `[AG-Wormhole] Ingress endpoint ${host}:${effectivePort} is UNREACHABLE (${l7.message}).`
            );
        })
    );

    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration(async (e) => {
            if (e.affectsConfiguration(CONFIG_SECTION)) {
                const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
                const h = cfg.get<string>(CFG_REMOTE_PROXY_HOST, DEFAULT_PROXY_HOST);
                const p = cfg.get<number>(CFG_REMOTE_PROXY_PORT, DEFAULT_PROXY_PORT);
                const t = cfg.get<string>(CFG_PROXY_TYPE, DEFAULT_PROXY_TYPE);
                const inject = cfg.get<boolean>(CFG_AUTO_INJECT_TERMINAL_PROXY, true);
                const syncShell = cfg.get<boolean>(CFG_AUTO_SYNC_SHELL_PROFILE, true);
                const relay = IngressRelay.getInstance();
                if (relay.isRelaying() && relay.getRelayInfo().listeningPort !== p) {
                    await relay.stopRelay();
                }
                agyMismatchTracker.reset();
                lastObservedEffectivePort = undefined;
                lastRuntimeMismatchReclaimMs = 0;
                await clearPersistedEffectiveRemotePort(context);
                if (!inject) {
                    clearRemoteProxyEnvironment(context);
                } else if (!isTerminalProxyEffectivelyBypassed()) {
                    applyRemoteProxyEnvironment(context, h, p, t);
                    if (isLinuxPlatform()) {
                        await Provisioner.syncProxyEnvHelper(h, p, t).catch(() => {});
                    }
                }
                await Provisioner.runSetupSilently(h, p, t, extensionPath);
                if (isLinuxPlatform()) {
                    await Provisioner.syncShellProfiles(syncShell).catch((err) => {
                        logger.log(`Notice: Failed to sync shell profiles: ${err}`, false);
                    });
                }
                await TunnelWatchdog.getInstance().probe();
                await refreshAllStatus();
            }
        })
    );

    // Auto-setup silently (trafficCollector starts on-demand only when Dashboard panel is opened)
    await Provisioner.runSetupSilently(remoteHost, effectiveRemotePort, proxyType, extensionPath);
    const autoSyncShellProfile = config.get<boolean>(CFG_AUTO_SYNC_SHELL_PROFILE, true);
    await Provisioner.syncProxyEnvHelper(remoteHost, effectiveRemotePort, proxyType).catch(() => {});
    await Provisioner.syncShellProfiles(autoSyncShellProfile).catch((err) => {
        logger.log(`Notice: Failed to sync shell profiles: ${err}`, false);
    });

    // Check startup status (after watchdog probe has had a chance to bridge fallback ports if needed)
    const showStartupNotification = config.get<boolean>(CFG_SHOW_STATUS_ON_STARTUP, false);
    if (showStartupNotification) {
        setTimeout(async () => {
            const metrics = await TunnelWatchdog.getInstance().probe();
            await refreshAllStatus();
            const effectivePort = resolveEffectiveRemotePort(remotePort, metrics);
            const reachable = metrics.state === 'HEALTHY' || (await TunnelManager.checkProxyL7(remoteHost, effectivePort, proxyType, 1500)).ok;
            if (reachable) {
                vscode.window.showInformationMessage(`[AG-Wormhole] Data plane active at ${remoteHost}:${effectivePort} (${proxyType.toUpperCase()})`);
            } else {
                const action = await vscode.window.showWarningMessage(
                    `[AG-Wormhole] Ingress endpoint ${remoteHost}:${effectivePort} is unreachable. Ensure your local window is open and the reverse tunnel is established.`,
                    'Open Dashboard',
                    'Dismiss'
                );
                if (action === 'Open Dashboard') {
                    vscode.commands.executeCommand(CMD_SHOW_STATUS_PANEL);
                }
            }
        }, 2000);
    }
}

export async function deactivate(): Promise<void> {
    if (autoRefreshTimer) {
        clearInterval(autoRefreshTimer);
    }
    agyMismatchTracker.reset();
    lastObservedEffectivePort = undefined;
    lastRuntimeMismatchReclaimMs = 0;
    lastPersistedPortState = undefined;
    TunnelWatchdog.getInstance().stop();
    if (isRunningLocally()) {
        await TunnelManager.stopKeepersIfIdle();
    }
    await IngressRelay.getInstance().stopRelay();
    trafficCollector?.stop();
    logger.log('AG-Wormhole deactivated.', isRunningLocally());
}

