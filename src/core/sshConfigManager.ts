/**
 * AG-Wormhole - SSH Config Manager
 * Manages the atomic Include directive in ~/.ssh/config and ~/.ssh/config.wormhole
 */

import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs/promises';
import {
    WORMHOLE_SSH_CONFIG_FILENAME,
    WORMHOLE_SSH_INCLUDE_LINE,
    MAIN_FALLBACK_PORT_OFFSETS
} from '../shared/constants';
import { logger } from '../shared/logger';

export class SSHConfigManager {
    private static customSSHDir?: string;
    private static updateChain: Promise<void> = Promise.resolve();

    public static setCustomSSHDir(dir?: string): void {
        SSHConfigManager.customSSHDir = dir;
    }

    public static getSSHDir(): string {
        return SSHConfigManager.customSSHDir || path.join(os.homedir(), '.ssh');
    }

    public static getMainConfigPath(): string {
        return path.join(SSHConfigManager.getSSHDir(), 'config');
    }

    public static getWormholeConfigPath(): string {
        return path.join(SSHConfigManager.getSSHDir(), WORMHOLE_SSH_CONFIG_FILENAME);
    }

    private static async atomicWriteFile(targetPath: string, content: string): Promise<void> {
        const tempPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
        try {
            await fs.writeFile(tempPath, content, 'utf-8');
            for (let attempt = 0; attempt < 5; attempt++) {
                try {
                    await fs.rename(tempPath, targetPath);
                    return;
                } catch (err: unknown) {
                    const code = (err as { code?: string }).code;
                    if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 4) {
                        await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
                        continue;
                    }
                    throw err;
                }
            }
        } catch (err) {
            await fs.unlink(tempPath).catch(() => {});
            throw err;
        }
    }

    /**
     * Atomically update the SSH config files using the Include directive.
     */
    public static async updateConfigFile(remotePort: number, localPort: number, enable: boolean): Promise<void> {
        const run = SSHConfigManager.updateChain.then(() =>
            SSHConfigManager.updateConfigFileInternal(remotePort, localPort, enable)
        );
        SSHConfigManager.updateChain = run.catch(() => {});
        return run;
    }

    private static async updateConfigFileInternal(remotePort: number, localPort: number, enable: boolean): Promise<void> {
        const mainConfigPath = SSHConfigManager.getMainConfigPath();
        const wormholeConfigPath = SSHConfigManager.getWormholeConfigPath();
        const sshDir = SSHConfigManager.getSSHDir();

        try {
            await fs.mkdir(sshDir, { recursive: true });

            if (enable) {
                // 1. Write the dedicated wormhole sub-config with high-availability keepalive parameters
                // Forward primary port and fallback cluster ports to eliminate reconnection failure
                // when primary port is temporarily held by dead zombie sockets.
                const forwardLines = [
                    `    RemoteForward ${remotePort} 127.0.0.1:${localPort}`,
                    ...MAIN_FALLBACK_PORT_OFFSETS.map(offset => `    RemoteForward ${remotePort + offset} 127.0.0.1:${localPort}`),
                ];

                const content = [
                    '# AG-Wormhole High-Availability SSH Tunnel Configuration',
                    `# Generated at: ${new Date().toISOString()}`,
                    'Match all',
                    ...forwardLines,
                    '    ServerAliveInterval 15',
                    '    ServerAliveCountMax 3',
                    '    TCPKeepAlive yes',
                    '    IPQoS none',
                    '    ConnectTimeout 15',
                    '    ConnectionAttempts 3',
                    '    StreamLocalBindUnlink yes',
                    '    ExitOnForwardFailure no',
                    '    VisualHostKey no',
                    '    Compression no',
                    '    Ciphers chacha20-poly1305@openssh.com,aes128-gcm@openssh.com,aes256-gcm@openssh.com,aes128-ctr,aes256-ctr',
                    '',
                ].join('\n');

                await SSHConfigManager.atomicWriteFile(wormholeConfigPath, content);
                logger.log(`Updated sub-config: ${wormholeConfigPath}`, true);

                // 2. Ensure Include line is present in the main ssh config
                let mainContent = '';
                try {
                    mainContent = await fs.readFile(mainConfigPath, 'utf-8');
                } catch {
                    // File may not exist yet, which is fine
                }

                const includeRegex = /^.*Include\s+.*config\.wormhole.*(\r?\n)?/gim;
                if (!/Include\s+.*config\.wormhole/i.test(mainContent)) {
                    mainContent = `${WORMHOLE_SSH_INCLUDE_LINE}\n${mainContent}`;
                    await SSHConfigManager.atomicWriteFile(mainConfigPath, mainContent);
                    logger.log(`Appended Include directive to ${mainConfigPath}`, true);
                } else {
                    // Ensure Include directive is placed at top-level global scope (before any Host/Match block)
                    const includeIdx = mainContent.search(/Include\s+.*config\.wormhole/i);
                    const firstBlockIdx = mainContent.search(/^\s*(Host|Match)\s+/im);
                    if (firstBlockIdx !== -1 && includeIdx > firstBlockIdx) {
                        const cleaned = mainContent.replace(includeRegex, '');
                        mainContent = `${WORMHOLE_SSH_INCLUDE_LINE}\n${cleaned}`;
                        await SSHConfigManager.atomicWriteFile(mainConfigPath, mainContent);
                        logger.log(`Moved Include directive to top-level global scope in ${mainConfigPath}`, true);
                    }
                }
            } else {
                // 1. Remove Include line from main config
                try {
                    let mainContent = await fs.readFile(mainConfigPath, 'utf-8');
                    if (/Include\s+.*config\.wormhole/i.test(mainContent)) {
                        mainContent = mainContent.replace(/^.*Include\s+.*config\.wormhole.*(\r?\n)?/gim, '');
                        await SSHConfigManager.atomicWriteFile(mainConfigPath, mainContent);
                        logger.log(`Removed Include directive from ${mainConfigPath}`, true);
                    }
                } catch {
                    // Ignore missing main config
                }

                // 2. Delete the wormhole config file
                try {
                    await fs.unlink(wormholeConfigPath);
                    logger.log(`Removed sub-config ${wormholeConfigPath}`, true);
                } catch {
                    // Ignore if already deleted
                }
            }
        } catch (error) {
            logger.log(`Error updating SSH config: ${error}`, true);
            throw error;
        }
    }

    /**
     * Check current SSH configuration state
     */
    public static async getStatus(): Promise<{ enabled: boolean; port?: number; localPort?: number }> {
        try {
            const mainContent = await fs.readFile(SSHConfigManager.getMainConfigPath(), 'utf-8');
            if (/Include\s+.*config\.wormhole/i.test(mainContent)) {
                const subContent = await fs.readFile(SSHConfigManager.getWormholeConfigPath(), 'utf-8');
                const match = subContent.match(/RemoteForward\s+(\d+)\s+(?:localhost|127\.0\.0\.1):(\d+)/);
                if (match) {
                    return {
                        enabled: true,
                        port: parseInt(match[1], 10),
                        localPort: parseInt(match[2], 10)
                    };
                }
            }
        } catch {
            // Missing configuration files
        }
        return { enabled: false };
    }

    /**
     * Provide recommended SSH multiplexing configuration guidelines
     */
    public static getMultiplexingRecommendations(): string {
        return [
            '# Optional: Advanced SSH Multiplexing (Keeps master socket alive across window reloads)',
            'Host *',
            '    ControlMaster auto',
            '    ControlPath ~/.ssh/sockets/%r@%h-%p',
            '    ControlPersist 10m'
        ].join('\n');
    }
}

