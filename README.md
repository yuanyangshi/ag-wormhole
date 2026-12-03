# AG-Wormhole

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Engine: VS Code](https://img.shields.io/badge/VS_Code-1.100.0+-informational.svg)](https://code.visualstudio.com/)
[![Architecture: Dual-Plane](https://img.shields.io/badge/Architecture-Dual--Plane-teal.svg)](#system-architecture)

**AG-Wormhole** is a zero-privilege, dual-plane proxy tunnel and syscall redirection sandbox engineered for seamless remote development in constrained network environments. It bridges isolated remote developer compute nodes with local or designated upstream proxy gateways without requiring root privileges, iptables tampering, or global system-wide environment pollution.

---

## High-Availability & Anti-Disconnect Architecture

To prevent frequent SSH tunnel disconnects, dead socket locks, and silent forwarding failures, AG-Wormhole embeds an end-to-end resilience stack:

### 1. Hardened SSH Keepalive & Timeout Defense
- **Bidirectional Heartbeats**: Injects `ServerAliveInterval 15` and `ServerAliveCountMax 3` into `~/.ssh/config.wormhole`, preventing NAT routers and stateful firewalls from terminating idle connections.
- **Deadlock Mitigation**: Sets `ConnectTimeout 15` and `ConnectionAttempts 3` to prevent infinite hangs during network blackouts and automatically retries transient handshakes.
- **Socket Unlink on Bind**: Configures `StreamLocalBindUnlink yes` and `ExitOnForwardFailure no` so that stale socket files do not trigger port binding collisions or crash the SSH session.
- **Middlebox DSCP Safety**: Configures `IPQoS none` and hardware-accelerated AEAD/CTR cipher suites (`chacha20-poly1305@openssh.com,aes128-gcm@openssh.com,aes256-gcm@openssh.com,aes128-ctr,aes256-ctr`) to prevent stateful firewalls, VPNs, and Wi-Fi routers from dropping DSCP-marked SSH packets mid-session.
- **Multiplexing Recommendations**: Supports SSH connection multiplexing (`ControlMaster auto`, `ControlPersist 10m`) to maintain persistent master sockets across window reloads.

### 2. Autonomous Watchdog & Self-Healing Engine (`TunnelWatchdog`)
- **Low-Overhead Probes**: Probes tunnel endpoints every 10 seconds (configurable via `ag-wormhole.watchdogInterval`) using a 3-state health model (`HEALTHY`, `DEGRADED`, `DISCONNECTED`) with continuous remote L7 verification to immediately detect dead or half-open `sshd` forwarders.
- **Zero-Refusal Ingress Shield & Out-of-Band L7-Verified Replay Buffering**: `IngressRelay` activates at `T = 0ms` (`"*"` activation priority), pre-emptively binds the primary port (`7890`), buffers initial client handshake payloads (`clientPreBuffer`, up to 64KB), and commits the upstream pipe once the candidate port returns its first response byte or passes an out-of-band L7 `HEAD / HTTP/1.1` probe (`verifyUpstreamCandidateL7`). Immediate-EOF zombies, WAN-RTT delayed-close zombies, and silent half-open TCP blackhole `sshd` listeners are transparently bypassed and replayed across the fallback cluster (`7891`, `7892`, `7893`), while slow outbound HTTPS `CONNECT` dials (> 400ms) through healthy proxy tunnels are preserved without premature cutoff.
- **Fast-Path Probe Burst & Dynamic Scheduling**: Executes immediate probe bursts (at 250ms, 750ms, and 1600ms) during startup to lock onto live tunnels instantly, dynamically shifting to a 2.5-second self-healing cycle when degraded.
- **Unproxied Process Auto-Recycle & Wrapper L7 Pre-Flight Failover**: Automatically detects and restarts any legacy or `agy` runtime process launched before proxy environment synchronization, while the sandbox wrapper performs true L7 proxy probes (`HEAD / HTTP/1.1` / SOCKS5 greeting) across `7890..7893` for up to 4.0s to reject zombie `sshd` listeners before executing binaries.
- **Multi-Window Local + Remote Coexistence (Isolated Background Tunnel Keeper)**: Maintains a dedicated background SSH reverse tunnel keeper on `remotePort + 3` (`7893`) using an isolated keeper config (`config.wormhole.keeper`, sanitized of both `Include config.wormhole` and any user-hardcoded `RemoteForward`/`ExitOnForwardFailure` directives) with `ExitOnForwardFailure=yes`, ensuring the keeper never collides with primary or interactive fallback ports (`7890..7892`) and automatically recycles if its remote port was temporarily locked. On Windows/macOS local machines, keeper processes are spawned with `windowsHide: true` (`CREATE_NO_WINDOW`) and throttled to a 120-second inspection cycle so `Match ... exec` SSH rules never flash console windows on the desktop.
- **Strict Local vs. Remote Platform Isolation & Silent Background Operation**: `isRunningLocally()` and `isRunningRemotely()` enforce OS platform checks (`win32`/`darwin` vs. Linux remote target) so local Extension Hosts attached to `ssh-remote` windows never misidentify themselves as remote nodes or execute remote shell commands locally. Startup and background recovery notifications default to silent logging (`ag-wormhole.showStatusOnStartup: false`) to prevent intrusive notification toasts.
- **Zero-Fork `/proc` Caching, On-Demand Telemetry & Automatic Orphan Reaper**: Periodic status refreshes verify cached Language Server / AGY PIDs directly via `/proc/<pid>` (`fs.access`) with zero shell or `ps`/`grep` subprocess forks; `TrafficCollector` (`ss -tin`) runs strictly on-demand while the Dashboard panel is open (`retainContextWhenHidden: false`); `IngressRelay` enforces 5-minute idle socket timeouts and immediate pre-buffer release; and `Provisioner.reapOrphanProcesses` automatically reaps orphaned `PPid=1` `agy --hub`, `mgraftcp-fakedns`, and `notify-send` processes to prevent memory leaks or zombie accumulation.
- **Continuous Non-Dropping Ingress Relay & Multi-Extension-Host Coexistence**: Keeps the primary ingress port continuously bound while relaying without periodic stop-and-probe gaps, eliminating transient `ECONNREFUSED` windows during health checks. When multiple remote IDE windows (Extension Hosts) share the same host, secondary windows seamlessly validate the shared primary or fallback tunnel at L7 without triggering `EADDRINUSE` storms or false `DISCONNECTED` states.
- **L7-Guarded Port Reclamation & Active Session Protection**: Before attempting port reclamation across `7890..7893`, `Provisioner.reclaimPort` performs a fast L7 handshake check (`Provisioner.isPortHealthyL7` for HTTP/SOCKS5) and immediately skips healthy ports. `Provisioner.getProtectedPids` anchors keeper liveness protection strictly to `basePort + 3` (`7893`), and `isSafeZombieCandidate` strictly protects all `sshd` sessions that have live child processes (`sh`, `bash -s`), preventing cross-window `sshd` termination loops while cleanly reclaiming orphaned childless `sshd` tunnel workers.
- **External Session Environment Helper**: Automatically exports `~/.ag-wormhole/proxy.env` on the remote host so non-IDE sessions (`tmux`, `screen`, `nohup`, and external terminals) can adopt the tunnel via `source ~/.ag-wormhole/proxy.env`.
- **Local Gateway Auto-Reconnection**: Automatically detects when local proxy software (Clash, V2Ray, Mihomo) goes online, immediately triggering SSH reverse tunnel synchronization.
- **Session-Safe Zombie Port Auto-Reclaim**: When connection loss is detected and `ag-wormhole.autoReclaimPort` is enabled, the watchdog inspects strictly `LISTEN`-state sockets, protects the active `sshd` ancestor tree and live child sessions, and selectively terminates only orphaned zombie processes locking the remote proxy port.
- **Antigravity AGY & Legacy Language Server Dual Compatibility**: Supports both legacy `language_server_linux_*` syscall redirection (`mgraftcp-fakedns`) and modern Antigravity IDE 2.6+ `agy` (`~/.gemini/bin/agy`) hub runtime environments.

### 3. Linux Kernel TCP KeepAlive Diagnostics
- Audits remote Linux system `/proc/sys/net/ipv4/tcp_keepalive_time` to prevent the default 7200-second (2-hour) TCP dead socket persistence during client network drops.
- Provides proactive recommendations and commands (e.g., `sudo sysctl -w net.ipv4.tcp_keepalive_time=60`) to release dead connections within 1 minute.

---

## System Architecture

```mermaid
flowchart LR
    subgraph Local_Machine ["Local Host (Control Plane)"]
        direction TB
        L_VSCode["VS Code / Antigravity IDE"]
        L_Ext["AG-Wormhole (Local Extension)"]
        L_Proxy["Local Proxy Gateway\n(e.g., 127.0.0.1:7890)"]
        L_SSH["SSH Client (~/.ssh/config.wormhole)"]
        
        L_Ext -->|Sync Config & Keepalive| L_SSH
        L_SSH -->|RemoteForward 7890| L_Proxy
    end

    subgraph Remote_Server ["Remote Compute Server (Data Plane)"]
        direction TB
        R_SSHD["SSHD Reverse Tunnel\n(127.0.0.1:7890)"]
        R_Ext["AG-Wormhole (Remote Extension)"]
        R_Watchdog["Tunnel Watchdog Engine"]
        R_Wrapper["Sandbox Interceptor Wrapper"]
        R_Engine["mgraftcp-fakedns & libdnsredir"]
        R_LS["Language Server / AI Worker"]

        R_LS -->|Network Calls / DNS| R_Engine
        R_Engine -->|FakeDNS / Syscall Redirect| R_Wrapper
        R_Wrapper -->|Tunnel Traffic| R_SSHD
        R_Ext -.->|Atomic Injection| R_Wrapper
        R_Watchdog -.->|Health Probe & Port Reclaim| R_SSHD
    end

    L_SSH <-->|"Encrypted SSH Wormhole (Hardened KeepAlive)"| R_SSHD
    L_Proxy ==>|"Uplink Requests"| Internet(("Global Internet / AI Services"))
```

---

## Quick Start

### Step 1: Local Setup
1. Ensure your local proxy application (Clash, V2Ray, Mihomo, etc.) is running and listening on the designated port (default: `17895`).
2. Open a local VS Code / Antigravity window.
3. Open the **AG-Wormhole Dashboard** from the bottom status bar or via command `AG-Wormhole: Show Status Dashboard`.
4. Ensure **Enable SSH Port Reverse Forwarding** (`enableLocalForwarding`) is toggled ON, and the **Local Proxy Port** matches your proxy software.

### Step 2: Remote Connection
1. Connect to your remote server via Remote-SSH (`File > Remote > Connect to Host...`).
2. AG-Wormhole automatically detects the remote Linux environment, deploys the syscall redirection sandbox wrapper to language server binaries, and activates the auto-healing watchdog.
3. If prompted by the status notification, reload the remote window once to activate the sandbox.

---

## Extension Commands

| Command Identifier | Action Title | Scope |
| :--- | :--- | :--- |
| `ag-wormhole.showStatusPanel` | **Show Status Dashboard** | Local & Remote |
| `ag-wormhole.refreshStatus` | **Refresh Status** | Local & Remote |
| `ag-wormhole.diagnose` | **Run Link Diagnostics** | Local & Remote |
| `ag-wormhole.reclaimPort` | **Reclaim Remote Proxy Port (Kill Zombie Sockets)** | Remote |
| `ag-wormhole.optimizeSSH` | **Optimize SSH Keepalive & Connection Multiplexing** | Local & Remote |
| `ag-wormhole.showTrafficPanel` | **Show Traffic Telemetry** | Remote |
| `ag-wormhole.enableForwarding` | **Enable Port Forwarding** | Local |
| `ag-wormhole.disableForwarding` | **Disable Port Forwarding** | Local |
| `ag-wormhole.tunnelStatus` | **Show Tunnel Status** | Local |
| `ag-wormhole.setup` | **Setup Remote Environment** | Remote |
| `ag-wormhole.rollback` | **Rollback Remote Environment** | Remote |
| `ag-wormhole.checkProxy` | **Check Proxy Health** | Remote |
| `ag-wormhole.showOutput` | **Show Output Logs** | Local & Remote |

---

## Configuration Settings

All configurations are scoped under the `ag-wormhole` namespace:

| Setting Key | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `ag-wormhole.enableLocalForwarding` | `boolean` | `true` | Automatically manage `~/.ssh/config.wormhole` to reverse forward proxy traffic. |
| `ag-wormhole.localProxyPort` | `number` | `17895` | Local proxy listening port on your host machine. |
| `ag-wormhole.remoteProxyHost` | `string` | `127.0.0.1` | Remote host address where the reverse tunnel binds. |
| `ag-wormhole.remoteProxyPort` | `number` | `17895` | Remote ingress port mapped to the local proxy listener. |
| `ag-wormhole.proxyType` | `string` | `"http"` | Gateway protocol (`http` or `socks5`). |
| `ag-wormhole.watchdogInterval` | `number` | `10` | Watchdog health probe interval in seconds (3 to 60s). |
| `ag-wormhole.autoReclaimPort` | `boolean` | `true` | Automatically terminate zombie processes occupying remote port on failure. |
| `ag-wormhole.autoInjectTerminalProxy` | `boolean` | `true` | Automatically inject proxy environment variables (http_proxy, https_proxy, all_proxy) into remote integrated terminals. |
| `ag-wormhole.autoSyncShellProfile` | `boolean` | `true` | Automatically append a managed block to existing remote shell profiles (`~/.bashrc`, `~/.profile`, `~/.bash_profile`, `~/.zshrc`) to source `~/.ag-wormhole/proxy.env`. |
| `ag-wormhole.showStatusOnStartup` | `boolean` | `true` | Show status notification upon connecting to a remote server. |

---

## Diagnostics & Troubleshooting

Run `AG-Wormhole: Run Link Diagnostics` anytime to execute a 5-point automated verification:
1. **Local Proxy Gateway**: Probes TCP loopback connectivity on port `17895`.
2. **SSH Include Configuration**: Validates `Include config.wormhole` in `~/.ssh/config` and inspects `RemoteForward` syntax.
3. **Remote Ingress & Zombie Inspection**: Tests endpoint reachability and inspects PID occupancy if port binding fails.
4. **Linux Kernel TCP KeepAlive Policy**: Audits `/proc/sys/net/ipv4/tcp_keepalive_time` for the 2-hour zombie port hazard.
5. **Redirection Engine & Binary Integrity**: Verifies execution permissions for `mgraftcp-fakedns` and `libdnsredir.so`.
6. **External Uplink Connectivity**: Issues live curl handshakes across HTTP and SOCKS5 endpoints.

To restore native unproxied binary execution at any time, execute `AG-Wormhole: Rollback Remote Environment`.

---

## License

This project is licensed under the [MIT License](LICENSE).
