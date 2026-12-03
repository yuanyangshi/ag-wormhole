/**
 * AG-Wormhole - Tunnel Manager
 * Handles local/remote port connectivity checks and tunnel synchronization
 */

import * as net from 'net';
import { exec, execFile, spawn, ChildProcess } from 'child_process';
import { promisify } from 'util';
import { SSHConfigManager } from './sshConfigManager';
import { logger } from '../shared/logger';
import { isRunningLocally } from '../shared/environment';
import {
    CONFIG_SECTION,
    CFG_ENABLE_LOCAL_FORWARDING,
    CFG_LOCAL_PROXY_PORT,
    CFG_REMOTE_PROXY_PORT,
    CFG_PROXY_TYPE,
    DEFAULT_PROXY_PORT,
    DEFAULT_PROXY_TYPE,
    KEEPER_PORT_OFFSET
} from '../shared/constants';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

export type L7ProbeReason = 'ok' | 'econnrefused' | 'eof' | 'timeout' | 'protocol' | 'error';

export class TunnelManager {
    private static isSyncingKeepers = false;
    private static lastKeeperSyncMs = 0;
    private static localUnreachableWarned = false;
    private static activeKeeperChildren = new Map<string, ChildProcess>();
    private static activeKeeperPids = new Map<string, number>();
    private static keeperRetryCounts = new Map<string, number>();
    private static keeperRetryTimers = new Map<string, NodeJS.Timeout>();
    private static isShuttingDownKeepers = false;
    private static activeKeeperForwardSpec = '';
    private static canonicalTargetCache = new Map<string, { target: string; expiresAt: number }>();

    /**
     * Determine whether the keeper forwarding specification (`localPort->remotePort`)
     * changed compared to the previously active spec.
     */
    public static hasKeeperForwardSpecChanged(
        previousSpec: string,
        localPort: number,
        remotePort: number
    ): { changed: boolean; nextSpec: string } {
        const nextSpec = `${localPort}->${remotePort}`;
        const changed = Boolean(previousSpec && previousSpec !== nextSpec);
        return { changed, nextSpec };
    }
    /**
     * Test TCP connectivity to specified endpoint
     */
    public static async checkPortAvailable(host: string, port: number, timeoutMs: number = 2500): Promise<boolean> {
        return new Promise((resolve) => {
            const socket = new net.Socket();
            let settled = false;
            const done = (result: boolean) => {
                if (settled) {
                    return;
                }
                settled = true;
                socket.removeAllListeners();
                socket.end();
                socket.destroy();
                resolve(result);
            };
            socket.setTimeout(timeoutMs);
            socket.on('connect', () => done(true));
            socket.on('timeout', () => done(false));
            socket.on('error', () => done(false));
            socket.connect(port, host);
        });
    }

    /**
     * Perform lightweight application-level (L7) health check without external traffic overhead.
     * Includes dual-protocol adaptive fallback (HTTP <-> SOCKS5) to prevent false alerts.
     */
    public static async checkProxyL7(
        host: string,
        port: number,
        proxyType: string = 'http',
        timeoutMs: number = 3000
    ): Promise<{ ok: boolean; message: string; reason: L7ProbeReason }> {
        const primaryResult = await TunnelManager.checkProxyL7Single(host, port, proxyType, timeoutMs);
        if (primaryResult.ok || primaryResult.reason === 'econnrefused') {
            return primaryResult;
        }

        // Adaptive protocol fallback: if primary protocol failed or misconfigured, try alternate
        const alternateType = proxyType.toLowerCase() === 'socks5' ? 'http' : 'socks5';
        const fallbackResult = await TunnelManager.checkProxyL7Single(host, port, alternateType, Math.min(timeoutMs, 1500));
        if (fallbackResult.ok) {
            return {
                ok: true,
                message: `${fallbackResult.message} (auto-adapted to ${alternateType.toUpperCase()})`,
                reason: 'ok'
            };
        }

        return primaryResult;
    }

    private static async checkProxyL7Single(
        host: string,
        port: number,
        proxyType: string,
        timeoutMs: number
    ): Promise<{ ok: boolean; message: string; reason: L7ProbeReason }> {
        return new Promise((resolve) => {
            const socket = new net.Socket();
            let resolved = false;
            let connected = false;
            let sawTimeout = false;
            let sawError = false;
            let sawCleanEnd = false;

            const finalize = (ok: boolean, message: string, reason: L7ProbeReason) => {
                if (resolved) {
                    return;
                }
                resolved = true;
                socket.removeAllListeners();
                socket.end();
                socket.destroy();
                resolve({ ok, message, reason });
            };

            socket.setTimeout(timeoutMs);

            socket.on('connect', () => {
                connected = true;
                try {
                    if (proxyType.toLowerCase() === 'socks5') {
                        // SOCKS5 greeting: VER=5, NMETHODS=1, METHOD=0 (No Auth)
                        socket.write(Buffer.from([0x05, 0x01, 0x00]));
                    } else {
                        // Minimal local HTTP parser probe (avoids outbound dial errors in Clash/V2Ray logs)
                        socket.write('HEAD / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
                    }
                } catch (err: unknown) {
                    sawError = true;
                    const e = err as { message?: string };
                    finalize(false, `Failed to write L7 probe frame: ${e.message}`, 'error');
                }
            });

            socket.on('data', (data) => {
                if (proxyType.toLowerCase() === 'socks5') {
                    if (data.length >= 2 && data[0] === 0x05) {
                        finalize(true, 'SOCKS5 proxy responded with valid greeting handshake', 'ok');
                    } else {
                        finalize(false, `Unexpected response byte from SOCKS5 listener (0x${data[0]?.toString(16)})`, 'protocol');
                    }
                } else {
                    const resp = data.toString('utf-8');
                    if (/^HTTP\/\d/i.test(resp)) {
                        finalize(true, 'HTTP proxy returned valid status line', 'ok');
                    } else {
                        finalize(false, 'Non-HTTP response received from proxy gateway', 'protocol');
                    }
                }
            });

            socket.on('end', () => {
                sawCleanEnd = true;
            });

            socket.on('timeout', () => {
                sawTimeout = true;
                finalize(false, `L7 proxy handshake timed out after ${timeoutMs}ms`, 'timeout');
            });

            socket.on('error', (err: NodeJS.ErrnoException) => {
                sawError = true;
                const reason: L7ProbeReason = err.code === 'ECONNREFUSED' ? 'econnrefused' : 'error';
                finalize(false, `L7 socket connection error: ${err.message}`, reason);
            });

            socket.on('close', () => {
                if (!resolved) {
                    const isCleanEof = connected && !sawTimeout && !sawError;
                    const reason: L7ProbeReason = isCleanEof ? 'eof' : 'error';
                    finalize(
                        false,
                        sawCleanEnd || isCleanEof
                            ? 'Socket closed cleanly before L7 handshake response (SSH tunnel alive, local proxy unreachable)'
                            : 'Socket closed before L7 handshake response was received',
                        reason
                    );
                }
            });

            socket.connect(port, host);
        });
    }

    /**
     * Scan candidate ports to automatically discover active local proxy listeners
     */
    public static async discoverLocalProxyPort(
        preferredPort: number,
        proxyType: string = DEFAULT_PROXY_TYPE,
        candidatePorts: number[] = [17895, 7895, 7890, 7897, 10809, 10808, 2080, 1080]
    ): Promise<number | null> {
        // 1. Try preferred port first
        if (await TunnelManager.checkPortAvailable('127.0.0.1', preferredPort, 800)) {
            const l7 = await TunnelManager.checkProxyL7('127.0.0.1', preferredPort, proxyType, 1000);
            if (l7.ok) {
                return preferredPort;
            }
        }

        // 2. Scan remaining candidate ports
        for (const port of candidatePorts) {
            if (port === preferredPort) {
                continue;
            }
            const isAvail = await TunnelManager.checkPortAvailable('127.0.0.1', port, 500);
            if (isAvail) {
                const l7 = await TunnelManager.checkProxyL7('127.0.0.1', port, proxyType, 800);
                if (l7.ok) {
                    return port;
                }
            }
        }

        return null;
    }

    /**
     * Synchronize local SSH port forwarding according to VS Code configuration
     */
    public static async syncLocalForwarding(silent: boolean = false): Promise<{ enabled: boolean; localPort: number; remotePort: number }> {
        let enabled = true;
        let localPort = DEFAULT_PROXY_PORT;
        let remotePort = DEFAULT_PROXY_PORT;
        let proxyType = DEFAULT_PROXY_TYPE;

        try {
            const vscode = require('vscode');
            const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
            enabled = config.get(CFG_ENABLE_LOCAL_FORWARDING, true);
            localPort = config.get(CFG_LOCAL_PROXY_PORT, DEFAULT_PROXY_PORT);
            remotePort = config.get(CFG_REMOTE_PROXY_PORT, DEFAULT_PROXY_PORT);
            proxyType = config.get(CFG_PROXY_TYPE, DEFAULT_PROXY_TYPE);
        } catch {
            // Standalone test context
        }

        let effectiveLocalPort = localPort;
        if (enabled) {
            // Autonomous local proxy detection: if configured local port is down, auto-discover active ports
            const discovered = await TunnelManager.discoverLocalProxyPort(localPort, proxyType);
            if (discovered && discovered !== localPort) {
                logger.log(
                    `Autonomous Local Proxy Discovery: detected active proxy on 127.0.0.1:${discovered} (configured: ${localPort}). Auto-adapting SSH tunnel target.`,
                    true
                );
                effectiveLocalPort = discovered;
            }
        }

        logger.log(`Syncing local forwarding (enabled=${enabled}, localPort=${effectiveLocalPort}, remotePort=${remotePort})`, true);
        await SSHConfigManager.updateConfigFile(remotePort, effectiveLocalPort, enabled);

        if (enabled) {
            const isLocalReachable = await TunnelManager.checkPortAvailable('127.0.0.1', effectiveLocalPort);
            if (!isLocalReachable) {
                if (!silent && !TunnelManager.localUnreachableWarned) {
                    TunnelManager.localUnreachableWarned = true;
                    try {
                        const vscode = require('vscode');
                        vscode.window.showWarningMessage(
                            `[AG-Wormhole] Local proxy listener at 127.0.0.1:${effectiveLocalPort} is unreachable. Please verify your local proxy gateway is started.`
                        );
                    } catch {
                        // Non-VS Code environment
                    }
                }
            } else {
                TunnelManager.localUnreachableWarned = false;
                if (isRunningLocally()) {
                    await TunnelManager.ensureBackgroundTunnelKeepers(effectiveLocalPort, remotePort, true, true);
                }
            }
        } else if (isRunningLocally()) {
            await TunnelManager.ensureBackgroundTunnelKeepers(effectiveLocalPort, remotePort, false, true);
        }

        return { enabled, localPort: effectiveLocalPort, remotePort };
    }

    /**
     * Parse an SSH client command line to extract the destination host and identify keeper processes
     */
    public static parseSshCommandDestination(cmdLine: string): { host: string; isKeeper: boolean } | null {
        if (!cmdLine || !cmdLine.trim()) {
            return null;
        }

        const tokens: string[] = [];
        const regex = /"([^"]*)"|'([^']*)'|(\S+)/g;
        let match: RegExpExecArray | null;
        while ((match = regex.exec(cmdLine)) !== null) {
            tokens.push(match[1] ?? match[2] ?? match[3]);
        }

        if (tokens.length < 2) {
            return null;
        }

        const exe = tokens[0].toLowerCase().replace(/\\/g, '/');
        if (exe !== 'ssh' && exe !== 'ssh.exe' && !exe.endsWith('/ssh') && !exe.endsWith('/ssh.exe')) {
            return null;
        }

        if (tokens.includes('-W') || tokens.some((t) => t.startsWith('-W') && t.length > 2)) {
            return null;
        }

        const isKeeper =
            cmdLine.includes('AG_WORMHOLE_KEEPER') ||
            cmdLine.includes('config.wormhole.keeper') ||
            (cmdLine.includes('ClearAllForwardings=yes') && tokens.includes('-N'));

        const argFlags = new Set([
            '-B', '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J',
            '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w'
        ]);

        for (let i = 1; i < tokens.length; i++) {
            const token = tokens[i];
            if (argFlags.has(token)) {
                i++; // Skip option argument
                continue;
            }
            if (token.startsWith('-')) {
                continue;
            }
            const normalizedToken = token.startsWith('ssh://')
                ? token.slice('ssh://'.length).split('/')[0].split(':')[0]
                : token;
            if (/^[a-zA-Z0-9._@:-]+$/.test(normalizedToken) && normalizedToken !== 'localhost' && normalizedToken !== '127.0.0.1') {
                const lowerHost = normalizedToken.toLowerCase();
                // Ignore Git SSH operations (e.g. git@github.com, git-upload-pack) and file transfer utilities
                if (
                    lowerHost.startsWith('git@') ||
                    /(^|\.)(github\.com|gitlab\.com|bitbucket\.org|gitee\.com|ssh\.dev\.azure\.com)$/.test(lowerHost)
                ) {
                    return null;
                }
                const trailingCmd = tokens.slice(i + 1).join(' ').toLowerCase();
                if (/\b(git-upload-pack|git-receive-pack|git-lfs-authenticate|scp|sftp)\b/.test(trailingCmd)) {
                    return null;
                }
                return { host: normalizedToken, isKeeper };
            }
            break;
        }

        return null;
    }

    /**
     * Parse the `-R <remotePort>:127.0.0.1:<localPort>` reverse forwarding specification
     * from a background keeper SSH command line.
     */
    public static parseKeeperForwardSpec(cmdLine: string): { remotePort: number; localPort: number } | null {
        if (!cmdLine || !cmdLine.trim()) {
            return null;
        }
        const tokens: string[] = [];
        const regex = /"([^"]*)"|'([^']*)'|(\S+)/g;
        let match: RegExpExecArray | null;
        while ((match = regex.exec(cmdLine)) !== null) {
            tokens.push(match[1] ?? match[2] ?? match[3]);
        }

        for (let i = 1; i < tokens.length; i++) {
            const token = tokens[i];
            let spec: string | undefined;
            if (token === '-R') {
                spec = tokens[i + 1];
                i++;
            } else if (token.startsWith('-R') && token.length > 2) {
                spec = token.slice(2);
            }
            if (!spec) {
                continue;
            }
            const specMatch = /^(?:(?:127\.0\.0\.1|localhost|\*|\[::1\]):)?(\d+):(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)$/i.exec(spec);
            if (!specMatch) {
                continue;
            }
            const remotePort = parseInt(specMatch[1], 10);
            const localPort = parseInt(specMatch[2], 10);
            if (remotePort >= 1 && remotePort <= 65535 && localPort >= 1 && localPort <= 65535) {
                return { remotePort, localPort };
            }
        }
        return null;
    }

    /**
     * Verify whether a keeper's `-R` port specification matches the expected local proxy port
     * and dedicated keeper remote port (`expectedRemotePort + KEEPER_PORT_OFFSET`).
     */
    public static isKeeperSpecMatching(
        spec: { remotePort: number; localPort: number } | undefined,
        expectedLocalPort: number,
        expectedRemotePort: number
    ): boolean {
        return Boolean(
            spec &&
            spec.remotePort === expectedRemotePort + KEEPER_PORT_OFFSET &&
            spec.localPort === expectedLocalPort
        );
    }

    /**
     * Discover active interactive SSH sessions and background keeper processes on the local machine
     */
    public static async discoverActiveSshSessions(): Promise<{
        interactiveHosts: string[];
        keeperPidsByHost: Map<string, number[]>;
        keeperSpecsByPid: Map<number, { remotePort: number; localPort: number }>;
        scanSucceeded: boolean;
    }> {
        const interactiveHosts = new Set<string>();
        const keeperPidsByHost = new Map<string, number[]>();
        const keeperSpecsByPid = new Map<number, { remotePort: number; localPort: number }>();
        let scanSucceeded = false;

        try {
            let stdout = '';
            if (process.platform === 'win32') {
                const psCmd = 'powershell -NoProfile -NonInteractive -Command "Get-CimInstance Win32_Process -Filter \\"Name = \'ssh.exe\'\\" | ForEach-Object { \\"$($_.ProcessId)`t$($_.CommandLine)\\" }"';
                const res = await execAsync(psCmd, { timeout: 6000, windowsHide: true });
                stdout = res.stdout;
            } else {
                const res = await execAsync('ps -eo pid=,args= | grep -E "[s]sh " || true', { timeout: 3000 });
                stdout = res.stdout;
            }
            scanSucceeded = true;

            const lines = stdout.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
            for (const line of lines) {
                const firstSpaceIdx = line.search(/\s/);
                if (firstSpaceIdx === -1) {
                    continue;
                }
                const pid = parseInt(line.slice(0, firstSpaceIdx).trim(), 10);
                const cmdLine = line.slice(firstSpaceIdx + 1).trim();
                if (isNaN(pid) || pid <= 0) {
                    continue;
                }

                const parsed = TunnelManager.parseSshCommandDestination(cmdLine);
                if (!parsed) {
                    continue;
                }

                if (parsed.isKeeper) {
                    const list = keeperPidsByHost.get(parsed.host) || [];
                    list.push(pid);
                    keeperPidsByHost.set(parsed.host, list);
                    const spec = TunnelManager.parseKeeperForwardSpec(cmdLine);
                    if (spec) {
                        keeperSpecsByPid.set(pid, spec);
                    }
                } else {
                    interactiveHosts.add(parsed.host);
                }
            }
        } catch {
            // Ignore process listing errors
        }

        return {
            interactiveHosts: Array.from(interactiveHosts),
            keeperPidsByHost,
            keeperSpecsByPid,
            scanSucceeded
        };
    }

    private static isPidAlive(pid: number): boolean {
        if (!pid || pid <= 0) {
            return false;
        }
        try {
            process.kill(pid, 0);
            return true;
        } catch {
            return false;
        }
    }

    /**
     * Parse `ssh -G <alias>` output into a canonical `user@hostname:port` key
     * so multiple SSH aliases pointing to the same physical host share one keeper.
     */
    public static parseSshConfigGOutput(stdout: string, fallbackAlias: string): string {
        let hostname = '';
        let port = '22';
        let user = '';
        for (const rawLine of stdout.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line) {
                continue;
            }
            const spaceIdx = line.search(/\s+/);
            if (spaceIdx === -1) {
                continue;
            }
            const key = line.slice(0, spaceIdx).toLowerCase();
            const val = line.slice(spaceIdx).trim();
            if (key === 'hostname' && val) {
                hostname = val.toLowerCase();
            } else if (key === 'port' && val) {
                port = val;
            } else if (key === 'user' && val) {
                user = val.toLowerCase();
            }
        }
        if (!hostname) {
            return fallbackAlias.toLowerCase();
        }
        return user ? `${user}@${hostname}:${port}` : `${hostname}:${port}`;
    }

    /**
     * Resolve an SSH alias or destination to its canonical physical target via `ssh -G`.
     */
    public static async resolveCanonicalSshTarget(alias: string): Promise<string> {
        const now = Date.now();
        const cached = TunnelManager.canonicalTargetCache.get(alias);
        if (cached && cached.expiresAt > now) {
            return cached.target;
        }
        const sshExe = process.platform === 'win32' ? 'ssh.exe' : 'ssh';
        let target = alias.toLowerCase();
        try {
            const { stdout } = await execFileAsync(sshExe, ['-G', alias], { timeout: 2500, windowsHide: true });
            target = TunnelManager.parseSshConfigGOutput(stdout, alias);
        } catch {
            // Fall back to alias string if `ssh -G` fails or times out
        }
        TunnelManager.canonicalTargetCache.set(alias, { target, expiresAt: now + 30000 });
        return target;
    }

    /**
     * Quote a single Windows command-line argument for CreateProcess / Win32_Process.Create
     */
    public static quoteWindowsCommandArg(arg: string): string {
        if (!arg) {
            return '""';
        }
        if (!/[\s"&|<>^()]/.test(arg)) {
            return arg;
        }
        return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
    }

    /**
     * Spawn a truly detached, windowless background SSH keeper on Windows via WMI Win32_Process.Create
     * (with ShowWindow = 0) so it runs outside the IDE's process tree and Job Object and survives
     * when the spawning IDE window closes, without allocating a visible console window.
     */
    private static async spawnDetachedKeeperWindows(sshExe: string, args: string[]): Promise<number | null> {
        const commandLine = [sshExe, ...args].map(TunnelManager.quoteWindowsCommandArg).join(' ');
        const escapedForPsSingleQuote = commandLine.replace(/'/g, "''");
        const psScript = [
            "$ErrorActionPreference = 'Stop'",
            "$s = ([wmiclass]'Win32_ProcessStartup').CreateInstance()",
            '$s.ShowWindow = 0',
            `$r = ([wmiclass]'Win32_Process').Create('${escapedForPsSingleQuote}', $null, $s)`,
            'if ($r.ReturnValue -eq 0 -and $r.ProcessId -gt 0) { Write-Output $r.ProcessId } else { exit 1 }'
        ].join('; ');
        const encoded = Buffer.from(psScript, 'utf16le').toString('base64');

        try {
            const { stdout } = await execFileAsync(
                'powershell.exe',
                ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
                { timeout: 5000, windowsHide: true }
            );
            const pid = parseInt(stdout.trim(), 10);
            if (!isNaN(pid) && pid > 0) {
                return pid;
            }
        } catch {
            // Fall through to Start-Process fallback
        }

        try {
            const psArgsLiteral = args.map(a => `'${a.replace(/'/g, "''")}'`).join(', ');
            const fallbackScript = [
                "$ErrorActionPreference = 'Stop'",
                `$p = Start-Process -FilePath '${sshExe.replace(/'/g, "''")}' -ArgumentList @(${psArgsLiteral}) -WindowStyle Hidden -PassThru`,
                'Write-Output $p.Id'
            ].join('; ');
            const fallbackEncoded = Buffer.from(fallbackScript, 'utf16le').toString('base64');
            const { stdout } = await execFileAsync(
                'powershell.exe',
                ['-NoProfile', '-NonInteractive', '-EncodedCommand', fallbackEncoded],
                { timeout: 5000, windowsHide: true }
            );
            const pid = parseInt(stdout.trim(), 10);
            if (!isNaN(pid) && pid > 0) {
                return pid;
            }
        } catch {
            // Fall through to standard spawn fallback
        }

        return null;
    }

    private static async terminateKeeperProcess(pid: number): Promise<void> {
        try {
            if (process.platform === 'win32') {
                await execAsync(`taskkill /F /PID ${pid} 2>nul || exit 0`, { windowsHide: true }).catch(() => {});
            } else {
                process.kill(pid);
            }
        } catch {
            // Ignore termination errors
        }
    }

    /**
     * Strip wormhole includes and conflicting forwarding/multiplexing directives from a raw SSH config
     * so the dedicated background keeper process only binds its assigned keeper port (remotePort + 3)
     * in an isolated connection.
     */
    public static sanitizeKeeperSshConfig(rawConfig: string): string {
        return rawConfig
            .split(/\r?\n/)
            .filter((line: string) => {
                const trimmed = line.trim();
                if (!trimmed || trimmed.startsWith('#')) {
                    return true;
                }
                if (line.includes('config.wormhole')) {
                    return false;
                }
                if (/^(RemoteForward|LocalForward|DynamicForward|ClearAllForwardings|ExitOnForwardFailure|ControlMaster|ControlPath|ControlPersist)\b/i.test(trimmed)) {
                    return false;
                }
                return true;
            })
            .join('\n');
    }

    /**
     * Atomically synchronize `config.wormhole.keeper` from the main SSH config,
     * skipping unnecessary rewrites when content is unchanged to avoid multi-IDE file contention.
     */
    public static writeKeeperSshConfig(mainConfigPath: string, sshDir: string): string | null {
        const fs = require('fs');
        const path = require('path');
        const keeperCfgPath = path.join(sshDir, 'config.wormhole.keeper');
        try {
            if (!fs.existsSync(mainConfigPath)) {
                return null;
            }
            const rawMain = fs.readFileSync(mainConfigPath, 'utf-8') as string;
            const keeperCfgContent = TunnelManager.sanitizeKeeperSshConfig(rawMain);
            try {
                if (fs.existsSync(keeperCfgPath) && fs.readFileSync(keeperCfgPath, 'utf-8') === keeperCfgContent) {
                    return keeperCfgPath;
                }
            } catch {
                // Continue with atomic write
            }
            const keeperCfgTmpPath = `${keeperCfgPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
            fs.writeFileSync(keeperCfgTmpPath, keeperCfgContent, 'utf-8');
            let renamed = false;
            for (let attempt = 0; attempt < 3; attempt++) {
                try {
                    fs.renameSync(keeperCfgTmpPath, keeperCfgPath);
                    renamed = true;
                    break;
                } catch (err: unknown) {
                    const code = (err as { code?: string }).code;
                    if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 2) {
                        const waitUntil = Date.now() + 20 * (attempt + 1);
                        while (Date.now() < waitUntil) {
                            // Brief synchronous backoff for concurrent Windows rename contention
                        }
                        continue;
                    }
                    break;
                }
            }
            if (!renamed) {
                try {
                    fs.unlinkSync(keeperCfgTmpPath);
                } catch {
                    // Ignore cleanup error
                }
                return fs.existsSync(keeperCfgPath) ? keeperCfgPath : null;
            }
            return keeperCfgPath;
        } catch {
            return fs.existsSync(keeperCfgPath) ? keeperCfgPath : null;
        }
    }

    /**
     * Maintain detached background SSH reverse tunnel keepers for active remote hosts.
     * Prevents tunnel starvation when multiple Remote-SSH windows are open and the primary window closes
     * or switches to a local workspace.
     */
    public static async ensureBackgroundTunnelKeepers(
        localPort: number,
        remotePort: number,
        enabled: boolean = true,
        force: boolean = false
    ): Promise<void> {
        if (TunnelManager.isSyncingKeepers) {
            return;
        }
        const now = Date.now();
        let hadDeadTrackedPid = false;
        for (const [h, pid] of TunnelManager.activeKeeperPids.entries()) {
            if (!TunnelManager.isPidAlive(pid)) {
                TunnelManager.activeKeeperPids.delete(h);
                hadDeadTrackedPid = true;
            }
        }
        // Fast-path: if we already have live in-memory tracked keeper child process(es),
        // avoid spawning PowerShell/ps too frequently while still discovering newly opened hosts promptly.
        const hasLiveTrackedChildren =
            TunnelManager.activeKeeperChildren.size > 0 &&
            Array.from(TunnelManager.activeKeeperChildren.values()).every(
                (c) => c.exitCode === null && !c.killed
            );
        const hasLiveTrackedPids =
            TunnelManager.activeKeeperPids.size > 0 &&
            Array.from(TunnelManager.activeKeeperPids.values()).every(
                (pid) => TunnelManager.isPidAlive(pid)
            );
        const hasLiveTrackedKeepers = hasLiveTrackedChildren || hasLiveTrackedPids;
        const { changed: specChanged, nextSpec } = TunnelManager.hasKeeperForwardSpecChanged(
            TunnelManager.activeKeeperForwardSpec,
            localPort,
            remotePort
        );
        const expectedKeeperPort = remotePort + KEEPER_PORT_OFFSET;
        const minIntervalMs =
            hadDeadTrackedPid || !TunnelManager.activeKeeperForwardSpec
                ? 0
                : hasLiveTrackedKeepers
                    ? 30000
                    : 10000;
        if (!force && !specChanged && !hadDeadTrackedPid && enabled && now - TunnelManager.lastKeeperSyncMs < minIntervalMs) {
            return;
        }
        TunnelManager.isSyncingKeepers = true;
        TunnelManager.lastKeeperSyncMs = now;

        try {
            const { interactiveHosts, keeperPidsByHost, keeperSpecsByPid, scanSucceeded } =
                await TunnelManager.discoverActiveSshSessions();

            if (!enabled) {
                await TunnelManager.stopAllKeepers();
                for (const pids of keeperPidsByHost.values()) {
                    for (const pid of pids) {
                        await TunnelManager.terminateKeeperProcess(pid);
                    }
                }
                return;
            }

            if (!scanSucceeded) {
                logger.log('Skipping keeper reconciliation: SSH process scan timed out or failed.', true);
                return;
            }

            if (specChanged) {
                logger.log(
                    `Keeper forwarding spec changed (${TunnelManager.activeKeeperForwardSpec} -> ${nextSpec}); recycling existing keepers.`,
                    true
                );
                await TunnelManager.stopAllKeepers();
                for (const pids of keeperPidsByHost.values()) {
                    for (const pid of pids) {
                        await TunnelManager.terminateKeeperProcess(pid);
                    }
                }
                keeperPidsByHost.clear();
                TunnelManager.isShuttingDownKeepers = false;
            }

            // Resolve canonical physical targets (user@hostname:port) so multiple SSH aliases
            // pointing to the same physical machine share a single background keeper.
            const allHosts = new Set<string>([...interactiveHosts, ...keeperPidsByHost.keys()]);
            const canonicalByHost = new Map<string, string>();
            await Promise.all(
                Array.from(allHosts).map(async (h) => {
                    canonicalByHost.set(h, await TunnelManager.resolveCanonicalSshTarget(h));
                })
            );

            const activeCanonicalTargets = new Set<string>();
            const primaryAliasByCanonical = new Map<string, string>();
            for (const host of interactiveHosts) {
                const canonical = canonicalByHost.get(host) || host.toLowerCase();
                activeCanonicalTargets.add(canonical);
                if (!primaryAliasByCanonical.has(canonical)) {
                    primaryAliasByCanonical.set(canonical, host);
                }
            }

            // Terminate keeper processes for physical hosts that no longer have any active interactive Remote-SSH session,
            // and deduplicate redundant keepers targeting the same physical host (even across different SSH aliases).
            const keptCanonicalKeeper = new Set<string>();
            for (const [host, pids] of keeperPidsByHost.entries()) {
                const canonical = canonicalByHost.get(host) || host.toLowerCase();
                if (!activeCanonicalTargets.has(canonical)) {
                    const tracked = TunnelManager.activeKeeperChildren.get(host);
                    if (tracked) {
                        try {
                            tracked.kill();
                        } catch {
                            // Ignore
                        }
                        TunnelManager.activeKeeperChildren.delete(host);
                    }
                    const trackedPid = TunnelManager.activeKeeperPids.get(host);
                    if (trackedPid) {
                        TunnelManager.activeKeeperPids.delete(host);
                        await TunnelManager.terminateKeeperProcess(trackedPid);
                    }
                    for (const pid of pids) {
                        await TunnelManager.terminateKeeperProcess(pid);
                        logger.log(`Terminated idle background tunnel keeper (PID ${pid}) for disconnected host '${host}'`, true);
                    }
                } else {
                    const matchingPids: number[] = [];
                    const mismatchedPids: number[] = [];
                    for (const pid of pids) {
                        if (TunnelManager.isKeeperSpecMatching(keeperSpecsByPid.get(pid), localPort, remotePort)) {
                            matchingPids.push(pid);
                        } else {
                            mismatchedPids.push(pid);
                        }
                    }

                    for (const badPid of mismatchedPids) {
                        const trackedChild = TunnelManager.activeKeeperChildren.get(host);
                        if (trackedChild && trackedChild.pid === badPid) {
                            try {
                                trackedChild.kill();
                            } catch {
                                // Ignore
                            }
                            TunnelManager.activeKeeperChildren.delete(host);
                        }
                        if (TunnelManager.activeKeeperPids.get(host) === badPid) {
                            TunnelManager.activeKeeperPids.delete(host);
                        }
                        await TunnelManager.terminateKeeperProcess(badPid);
                        logger.log(
                            `Terminated mismatched background tunnel keeper (PID ${badPid}) for host '${host}' (expected ${expectedKeeperPort}->${localPort})`,
                            true
                        );
                    }

                    if (!keptCanonicalKeeper.has(canonical) && matchingPids.length > 0) {
                        const keepPid = matchingPids[0];
                        keptCanonicalKeeper.add(canonical);
                        // Prefer keeping the alias that already owns a live matching keeper
                        primaryAliasByCanonical.set(canonical, host);
                        const trackedChild = TunnelManager.activeKeeperChildren.get(host);
                        if (!trackedChild || trackedChild.exitCode !== null || trackedChild.killed) {
                            TunnelManager.activeKeeperPids.set(host, keepPid);
                        }
                        for (const extraPid of matchingPids.slice(1)) {
                            await TunnelManager.terminateKeeperProcess(extraPid);
                            logger.log(`Terminated duplicate background tunnel keeper (PID ${extraPid}) for host '${host}' (canonical: ${canonical})`, true);
                        }
                    } else {
                        for (const extraPid of matchingPids) {
                            await TunnelManager.terminateKeeperProcess(extraPid);
                            logger.log(`Terminated duplicate background tunnel keeper (PID ${extraPid}) for host '${host}' (canonical: ${canonical})`, true);
                        }
                    }
                }
            }

            if (interactiveHosts.length === 0) {
                return;
            }

            const localReachable = await TunnelManager.checkPortAvailable('127.0.0.1', localPort, 1000);
            if (!localReachable) {
                return;
            }

            TunnelManager.activeKeeperForwardSpec = nextSpec;

            for (const [canonical, host] of primaryAliasByCanonical.entries()) {
                if (keptCanonicalKeeper.has(canonical)) {
                    continue;
                }
                const trackedChild = TunnelManager.activeKeeperChildren.get(host);
                const trackedPid = TunnelManager.activeKeeperPids.get(host);
                if (
                    (trackedChild && trackedChild.exitCode === null && !trackedChild.killed) ||
                    (trackedPid && TunnelManager.isPidAlive(trackedPid))
                ) {
                    continue;
                }
                if (trackedPid) {
                    TunnelManager.activeKeeperPids.delete(host);
                }

                try {
                    const mainConfig = SSHConfigManager.getMainConfigPath();
                    const sshDir = SSHConfigManager.getSSHDir();
                    const keeperCfgPath = TunnelManager.writeKeeperSshConfig(mainConfig, sshDir);
                    const configParam: string[] = keeperCfgPath ? ['-F', keeperCfgPath] : [];

                    const args = [
                        ...configParam,
                        '-N',
                        '-T',
                        '-o', 'BatchMode=yes',
                        '-o', 'ControlMaster=no',
                        '-o', 'ControlPath=none',
                        '-o', 'ControlPersist=no',
                        '-o', 'ExitOnForwardFailure=yes',
                        '-o', 'ServerAliveInterval=15',
                        '-o', 'ServerAliveCountMax=3',
                        '-o', 'TCPKeepAlive=yes',
                        '-o', 'ConnectTimeout=10',
                        '-o', 'ConnectionAttempts=2',
                        '-o', 'StreamLocalBindUnlink=yes',
                        '-o', 'SendEnv=AG_WORMHOLE_KEEPER',
                        '-R', `${expectedKeeperPort}:127.0.0.1:${localPort}`,
                        host
                    ];

                    const sshExe = process.platform === 'win32' ? 'ssh.exe' : 'ssh';
                    TunnelManager.isShuttingDownKeepers = false;

                    if (process.platform === 'win32') {
                        const detachedPid = await TunnelManager.spawnDetachedKeeperWindows(sshExe, args);
                        if (detachedPid !== null) {
                            TunnelManager.activeKeeperPids.set(host, detachedPid);
                            TunnelManager.keeperRetryCounts.set(host, 0);
                            logger.log(
                                `Spawned detached HA tunnel keeper (PID ${detachedPid}) for remote host '${host}' (port ${expectedKeeperPort} -> 127.0.0.1:${localPort})`,
                                true
                            );
                            continue;
                        }
                    }

                    // Non-Windows (or Windows fallback if WMI/Start-Process unavailable)
                    const child = spawn(sshExe, args, {
                        detached: process.platform !== 'win32',
                        stdio: 'ignore',
                        windowsHide: true
                    });
                    TunnelManager.activeKeeperChildren.set(host, child);
                    const spawnedAt = Date.now();
                    const cleanupChild = () => {
                        if (TunnelManager.activeKeeperChildren.get(host) === child) {
                            TunnelManager.activeKeeperChildren.delete(host);
                        }
                        child.removeAllListeners();
                        if (!TunnelManager.isShuttingDownKeepers) {
                            // Reset retry backoff if keeper stayed alive for at least 30 seconds
                            if (Date.now() - spawnedAt >= 30000) {
                                TunnelManager.keeperRetryCounts.set(host, 0);
                            }
                            TunnelManager.lastKeeperSyncMs = 0;
                            TunnelManager.scheduleKeeperReconnect(host, localPort, remotePort);
                        }
                    };
                    child.once('exit', cleanupChild);
                    child.once('error', cleanupChild);
                    child.unref();

                    logger.log(
                        `Spawned autonomous HA tunnel keeper for remote host '${host}' (port ${expectedKeeperPort} -> 127.0.0.1:${localPort})`,
                        true
                    );
                } catch (err) {
                    logger.log(`Failed to spawn tunnel keeper for host '${host}': ${err}`, true);
                }
            }
        } finally {
            TunnelManager.isSyncingKeepers = false;
        }
    }

    /**
     * Schedule an exponential-backoff reconnect for an unexpectedly exited keeper process
     */
    private static scheduleKeeperReconnect(host: string, localPort: number, remotePort: number): void {
        const existingTimer = TunnelManager.keeperRetryTimers.get(host);
        if (existingTimer) {
            clearTimeout(existingTimer);
        }
        const attempts = TunnelManager.keeperRetryCounts.get(host) ?? 0;
        const baseDelayMs = Math.min(30000, 1000 * Math.pow(2, Math.min(attempts, 5)));
        const jitterMs = Math.floor(Math.random() * 500);
        TunnelManager.keeperRetryCounts.set(host, attempts + 1);

        const timer = setTimeout(() => {
            TunnelManager.keeperRetryTimers.delete(host);
            if (!TunnelManager.isShuttingDownKeepers) {
                TunnelManager.ensureBackgroundTunnelKeepers(localPort, remotePort, true, true).catch(() => {});
            }
        }, baseDelayMs + jitterMs);
        if (typeof timer.unref === 'function') {
            timer.unref();
        }
        TunnelManager.keeperRetryTimers.set(host, timer);
    }

    /**
     * Cleanly terminate all in-memory tracked keeper child processes on shutdown
     */
    public static async stopAllKeepers(): Promise<void> {
        TunnelManager.isShuttingDownKeepers = true;
        TunnelManager.activeKeeperForwardSpec = '';
        for (const [host, timer] of TunnelManager.keeperRetryTimers.entries()) {
            clearTimeout(timer);
            TunnelManager.keeperRetryTimers.delete(host);
        }
        TunnelManager.keeperRetryCounts.clear();
        for (const [host, child] of TunnelManager.activeKeeperChildren.entries()) {
            try {
                child.removeAllListeners();
                if (child.pid && child.exitCode === null && !child.killed) {
                    child.kill();
                }
            } catch {
                // Ignore termination error
            }
            TunnelManager.activeKeeperChildren.delete(host);
        }
        for (const [host, pid] of TunnelManager.activeKeeperPids.entries()) {
            TunnelManager.activeKeeperPids.delete(host);
            await TunnelManager.terminateKeeperProcess(pid);
        }
    }

    /**
     * On window deactivation, preserve background keepers if other interactive Remote-SSH windows
     * are still active; otherwise terminate all keepers cleanly.
     */
    public static async stopKeepersIfIdle(): Promise<void> {
        for (const [host, timer] of TunnelManager.keeperRetryTimers.entries()) {
            clearTimeout(timer);
            TunnelManager.keeperRetryTimers.delete(host);
        }
        try {
            const { interactiveHosts, keeperPidsByHost, keeperSpecsByPid, scanSucceeded } =
                await TunnelManager.discoverActiveSshSessions();
            if (!scanSucceeded) {
                const hasTracked =
                    TunnelManager.activeKeeperChildren.size > 0 ||
                    Array.from(TunnelManager.activeKeeperPids.values()).some((pid) => TunnelManager.isPidAlive(pid));
                if (hasTracked) {
                    logger.log('SSH session discovery failed; preserving existing background tunnel keeper(s).', true);
                }
                return;
            }
            if (interactiveHosts.length > 0) {
                logger.log(`Preserving background tunnel keeper(s) for ${interactiveHosts.length} active SSH session(s).`, true);
                try {
                    const sshStatus = await SSHConfigManager.getStatus();
                    if (sshStatus.enabled && sshStatus.localPort && sshStatus.port) {
                        const allHosts = new Set<string>([...interactiveHosts, ...keeperPidsByHost.keys()]);
                        const canonicalByHost = new Map<string, string>();
                        await Promise.all(
                            Array.from(allHosts).map(async (h) => {
                                canonicalByHost.set(h, await TunnelManager.resolveCanonicalSshTarget(h));
                            })
                        );
                        const activeCanonicals = new Set<string>(
                            interactiveHosts.map((h) => canonicalByHost.get(h) || h.toLowerCase())
                        );
                        const coveredCanonicals = new Set<string>();
                        let hasMismatchedKeeper = false;
                        for (const [h, pids] of keeperPidsByHost.entries()) {
                            const canonical = canonicalByHost.get(h) || h.toLowerCase();
                            for (const pid of pids) {
                                if (TunnelManager.isKeeperSpecMatching(keeperSpecsByPid.get(pid), sshStatus.localPort, sshStatus.port)) {
                                    coveredCanonicals.add(canonical);
                                } else {
                                    hasMismatchedKeeper = true;
                                }
                            }
                        }
                        const missingKeeper = Array.from(activeCanonicals).some((c) => !coveredCanonicals.has(c));
                        if (missingKeeper || hasMismatchedKeeper) {
                            await TunnelManager.ensureBackgroundTunnelKeepers(sshStatus.localPort, sshStatus.port, true, true);
                        }
                    }
                } catch {
                    // Ignore keeper reconciliation errors during deactivation
                }
                return;
            }
        } catch {
            return;
        }
        await TunnelManager.stopAllKeepers();
    }

    /**
     * Purge local temporary SSH config artifacts and recycle stale background keeper processes
     */
    public static async purgeLocalCache(): Promise<void> {
        try {
            const sshDir = SSHConfigManager.getSSHDir();
            const fs = require('fs/promises');
            const path = require('path');
            const tmpFile = path.join(sshDir, 'config.wormhole.tmp');
            try {
                await fs.unlink(tmpFile);
            } catch {
                // Ignore missing file
            }

            try {
                const entries: string[] = await fs.readdir(sshDir);
                for (const entry of entries) {
                    if (/^config\.wormhole(\.keeper)?\..*tmp$/.test(entry)) {
                        await fs.unlink(path.join(sshDir, entry)).catch(() => {});
                    }
                }
            } catch {
                // Ignore missing sshDir
            }

            await TunnelManager.stopAllKeepers();

            // Recycle existing keeper processes
            const { keeperPidsByHost } = await TunnelManager.discoverActiveSshSessions();
            for (const pids of keeperPidsByHost.values()) {
                for (const pid of pids) {
                    await TunnelManager.terminateKeeperProcess(pid);
                }
            }
            TunnelManager.isShuttingDownKeepers = false;
            TunnelManager.lastKeeperSyncMs = 0;
            TunnelManager.canonicalTargetCache.clear();
            logger.log('Purged local temporary SSH artifacts and recycled background keepers.', true);
        } catch (err) {
            logger.log(`Notice during local cache purge: ${err}`, true);
        }
    }
}
