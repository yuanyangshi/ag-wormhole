#!/bin/bash
set -e

# ============================================================================
# AG-Wormhole - Dual-Plane Tunnel Provisioning Script
# ============================================================================
# This script injects the zero-privilege syscall redirection wrapper into
# the target language server binaries to route traffic through the Wormhole
# data plane using mgraftcp-fakedns.
#
# Environment Variables:
#   PROXY_HOST        - Ingress host (default: __PROXY_HOST__)
#   PROXY_PORT        - Ingress port (default: __PROXY_PORT__)
#   PROXY_TYPE        - Tunnel mode: http or socks5 (default: __PROXY_TYPE__)
#   EXTENSION_PATH    - Absolute path to active extension package
#   EXTENSION_VERSION - Provisioning version for state synchronization
#   DEBUG             - Set to 1 for verbose diagnostics
# ============================================================================

PROXY_HOST="${PROXY_HOST:-127.0.0.1}"
[ "$PROXY_HOST" = "__PROXY_HOST__" ] && PROXY_HOST="127.0.0.1"
PROXY_PORT="${PROXY_PORT:-17895}"
[ "$PROXY_PORT" = "__PROXY_PORT__" ] && PROXY_PORT="17895"
PROXY_TYPE="${PROXY_TYPE:-http}"
[ "$PROXY_TYPE" = "__PROXY_TYPE__" ] && PROXY_TYPE="http"
EXTENSION_PATH="${EXTENSION_PATH:-}"
EXTENSION_VERSION="${EXTENSION_VERSION:-1.0.0}"
WRAPPER_SCHEMA="4"
TARGET_WRAPPER_VERSION="${EXTENSION_VERSION}-r${WRAPPER_SCHEMA}"
PROXY_ADDR="${PROXY_HOST}:${PROXY_PORT}"

DEBUG="${DEBUG:-0}"

debug_log() {
    if [ "$DEBUG" = "1" ]; then
        echo "[AG-Wormhole][DEBUG] $*"
    fi
}

info_log() {
    echo "[AG-Wormhole][INFO] $*"
}

warn_log() {
    echo "[AG-Wormhole][WARN] $*"
}

error_log() {
    echo "[AG-Wormhole][ERROR] $*"
}

echo "================================================================="
echo " AG-Wormhole: Autonomous Provisioning Engine"
echo "================================================================="
echo ""

ARCH=$(uname -m)
info_log "Host Architecture: $ARCH"
info_log "Tunnel Endpoint: $PROXY_ADDR ($PROXY_TYPE)"
info_log "Provisioning Version: $EXTENSION_VERSION"
if [ -n "$EXTENSION_PATH" ]; then
    info_log "Extension Mount: $EXTENSION_PATH"
fi

# Kernel TCP Keepalive check (warn if 7200s default is active)
if [ -f "/proc/sys/net/ipv4/tcp_keepalive_time" ]; then
    CURRENT_KEEPALIVE=$(cat /proc/sys/net/ipv4/tcp_keepalive_time 2>/dev/null || echo "0")
    if [ "$CURRENT_KEEPALIVE" -gt 300 ] 2>/dev/null; then
        warn_log "System TCP keepalive is currently ${CURRENT_KEEPALIVE}s (standard Linux 2h default)."
        warn_log "Dead connections may occupy port $PROXY_PORT after network drops."
        info_log "Recommendation: Run 'sudo sysctl -w net.ipv4.tcp_keepalive_time=60' on this host."
    else
        debug_log "System TCP keepalive optimized (${CURRENT_KEEPALIVE}s)"
    fi
fi
echo ""

case "$ARCH" in
    x86_64|amd64) 
        EXPECTED_BINARY="mgraftcp-fakedns-linux-amd64"
        EXPECTED_LIB="libdnsredir-linux-amd64.so"
        ;;
    aarch64|arm64) 
        EXPECTED_BINARY="mgraftcp-fakedns-linux-arm64"
        EXPECTED_LIB="libdnsredir-linux-arm64.so"
        ;;
    *) 
        EXPECTED_BINARY="mgraftcp-fakedns-linux-$ARCH"
        EXPECTED_LIB="libdnsredir-linux-$ARCH.so"
        ;;
esac

debug_log "Expected Engine Binary: $EXPECTED_BINARY"
debug_log "Expected FakeDNS Library: $EXPECTED_LIB"

# ============================================================================
# Server Workspace Discovery
# ============================================================================
POSSIBLE_SERVER_DIRS=(
    "$HOME/.ag-wormhole"
    "$HOME/.antigravity-ide-server"
    "$HOME/.antigravity-server"
    "$HOME/.vscode-server"
)

SERVER_DIRS=()
if [ -n "$EXTENSION_PATH" ]; then
    for dir in "${POSSIBLE_SERVER_DIRS[@]}"; do
        case "$EXTENSION_PATH" in
            "$dir"/*)
                if [ -d "$dir/bin" ] || [ -d "$dir/cli/servers" ] || [ -d "$dir/extensions" ]; then
                    SERVER_DIRS+=("$dir")
                fi
                ;;
        esac
    done
fi

for dir in "${POSSIBLE_SERVER_DIRS[@]}"; do
    if [ -d "$dir/bin" ] || [ -d "$dir/cli/servers" ] || [ -d "$dir/extensions" ]; then
        already_added=0
        for existing in "${SERVER_DIRS[@]}"; do
            if [ "$existing" = "$dir" ]; then
                already_added=1
                break
            fi
        done
        if [ "$already_added" -eq 0 ]; then
            SERVER_DIRS+=("$dir")
        fi
    fi
done

if [ ${#SERVER_DIRS[@]} -eq 0 ]; then
    error_log "No Antigravity server workspace discovered."
    error_log "Scanned candidates: ${POSSIBLE_SERVER_DIRS[*]}"
    exit 1
fi

SERVER_DIR="${SERVER_DIRS[0]}"
info_log "Discovered Workspace(s): ${SERVER_DIRS[*]}"

# ============================================================================
# Helper Functions
# ============================================================================

purge_stale_cache() {
    info_log "Purging stale wormhole caches and temporary files..."
    rm -rf /tmp/ag_wormhole_* /tmp/*wormhole*.sh /tmp/wormhole_* 2>/dev/null || true
    for d in "${POSSIBLE_SERVER_DIRS[@]}"; do
        if [ -d "$d" ]; then
            find "$d" -maxdepth 3 -name "*.tmp.*" -type f -mmin +2 -delete 2>/dev/null || true
            find "$d" -maxdepth 2 -name ".wormhole-state.json.tmp.*" -type f -mmin +2 -delete 2>/dev/null || true
        fi
    done
    info_log "Stale caches purged successfully."
}

export_proxy_env_helper() {
    local env_dir="$HOME/.ag-wormhole"
    mkdir -p "$env_dir"
    local env_file="$env_dir/proxy.env"
    local env_tmp="${env_file}.tmp.$$"
    local proxy_scheme="http"
    if [ "$PROXY_TYPE" = "socks5" ]; then
        proxy_scheme="socks5h"
    fi
    cat > "$env_tmp" << EOF
# AG-Wormhole Environment Variables
# Source this file in tmux, screen, nohup, or external terminal sessions:
#   source ~/.ag-wormhole/proxy.env
export http_proxy="${proxy_scheme}://${PROXY_ADDR}"
export https_proxy="${proxy_scheme}://${PROXY_ADDR}"
export HTTP_PROXY="${proxy_scheme}://${PROXY_ADDR}"
export HTTPS_PROXY="${proxy_scheme}://${PROXY_ADDR}"
export all_proxy="${proxy_scheme}://${PROXY_ADDR}"
export ALL_PROXY="${proxy_scheme}://${PROXY_ADDR}"
export no_proxy="localhost,127.0.0.1,::1"
export NO_PROXY="localhost,127.0.0.1,::1"
EOF
    mv -f "$env_tmp" "$env_file"
    chmod 644 "$env_file" 2>/dev/null || true
    info_log "Synchronized external session environment helper: $env_file"
}

get_wrapper_version() {
    local wrapper="$1"
    grep -oP 'WRAPPER_VERSION="\K[^"]+' "$wrapper" 2>/dev/null || echo "none"
}

get_wrapper_proxy_addr() {
    local wrapper="$1"
    grep -oP 'PROXY_ADDR="\K[^"]+' "$wrapper" 2>/dev/null || echo "none"
}

get_wrapper_proxy_type() {
    local wrapper="$1"
    grep -oP 'PROXY_TYPE="\K[^"]+' "$wrapper" 2>/dev/null || echo "none"
}

is_wrapper_script() {
    local target="$1"
    head -1 "$target" 2>/dev/null | grep -q "^#!/bin/bash"
}

check_needs_update() {
    local target="$1"
    
    if ! is_wrapper_script "$target"; then
        echo "new_install"
        return 0
    fi
    
    local wrapper_version=$(get_wrapper_version "$target")
    if [ "$TARGET_WRAPPER_VERSION" != "$wrapper_version" ]; then
        echo "version:$wrapper_version->$TARGET_WRAPPER_VERSION"
        return 0
    fi
    
    local wrapper_proxy_addr=$(get_wrapper_proxy_addr "$target")
    if [ "$PROXY_ADDR" != "$wrapper_proxy_addr" ]; then
        echo "proxy_addr:$wrapper_proxy_addr->$PROXY_ADDR"
        return 0
    fi
    
    local wrapper_proxy_type=$(get_wrapper_proxy_type "$target")
    if [ "$PROXY_TYPE" != "$wrapper_proxy_type" ]; then
        echo "proxy_type:$wrapper_proxy_type->$PROXY_TYPE"
        return 0
    fi
    
    return 1
}

# ============================================================================
# Discover Target Language Servers
# ============================================================================
purge_stale_cache
info_log "Scanning for language server binaries..."
TARGETS=$(
    for sdir in "${SERVER_DIRS[@]}"; do
        find "$sdir" -maxdepth 6 -path "*/extensions/antigravity/bin/language_server_linux_*" -type f 2>/dev/null | grep -v ".bak$" || true
    done | sort -u
)

if [ -z "$TARGETS" ]; then
    AGY_EXT_DIRS=$(
        for sdir in "${SERVER_DIRS[@]}"; do
            find "$sdir" -maxdepth 6 \( -path "*/extensions/agy" -o -path "*/extensions/google.google-antigravity*" \) -type d 2>/dev/null || true
        done
    )
    if [ -n "$AGY_EXT_DIRS" ] || [ -f "$HOME/.gemini/bin/agy" ]; then
        info_log "Detected modern Antigravity AGY Runtime environment."
        SYNCED_STATE_COUNT=0
        for sdir in "${SERVER_DIRS[@]}"; do
            STATE_FILE="$sdir/.wormhole-state.json"
            STATE_TMP="${STATE_FILE}.tmp.$$"
            cat > "$STATE_TMP" << STATE_EOF
{
  "version": "$EXTENSION_VERSION",
  "proxyAddr": "$PROXY_ADDR",
  "proxyType": "$PROXY_TYPE",
  "runtime": "agy",
  "updatedAt": "$(date -Iseconds)"
}
STATE_EOF
            mv -f "$STATE_TMP" "$STATE_FILE"
            info_log "Synchronized AGY runtime proxy state: $STATE_FILE"
            SYNCED_STATE_COUNT=$((SYNCED_STATE_COUNT + 1))
        done
        export_proxy_env_helper
        echo ""
        echo "================================================================="
        echo " AG-Wormhole: Provisioning Summary"
        echo "================================================================="
        echo "  Version: $EXTENSION_VERSION"
        echo "  Runtime: Antigravity AGY ($HOME/.gemini/bin/agy)"
        echo "  Tunnel Endpoint: $PROXY_ADDR ($PROXY_TYPE)"
        echo "-----------------------------------------------------------------"
        echo "  Configured: $SYNCED_STATE_COUNT AGY runtime environment(s) synchronized"
        echo "================================================================="
        echo ""
        echo "Setup complete: proxy=$PROXY_ADDR"
        exit 0
    fi

    error_log "No eligible language server binaries identified."
    exit 1
fi

TARGET_COUNT=$(echo "$TARGETS" | wc -l)
info_log "Identified $TARGET_COUNT language server binary target(s)"
echo ""

# ============================================================================
# Intercept and Configure Targets
# ============================================================================
CONFIGURED_COUNT=0
SKIPPED_COUNT=0

while IFS= read -r TARGET; do
    [ -z "$TARGET" ] && continue
    
    echo "-----------------------------------------------------------------"
    info_log "Processing target: $TARGET"
    BAK="${TARGET}.bak"
    
    if UPDATE_REASON=$(check_needs_update "$TARGET"); then
        info_log "Interception update required: $UPDATE_REASON"
    else
        info_log "Already configured and up-to-date (v$EXTENSION_VERSION, $PROXY_ADDR, $PROXY_TYPE)"
        SKIPPED_COUNT=$((SKIPPED_COUNT + 1))
        continue
    fi

    if [ ! -f "$BAK" ]; then
        if is_wrapper_script "$TARGET"; then
            error_log "Target is already an intercepted wrapper, but backup does not exist!"
            continue
        fi
        if [ ! -s "$TARGET" ]; then
            error_log "Target $TARGET is empty or invalid, skipping backup!"
            continue
        fi
        mv "$TARGET" "$BAK"
        info_log "Atomic backup created: $BAK"
    else
        debug_log "Backup confirmed: $BAK"
    fi

    WRAPPER_TMP="${TARGET}.tmp.$$"
    cat > "$WRAPPER_TMP" << 'WRAPPER_EOF'
#!/bin/bash
# ============================================================================
# AG-Wormhole - Syscall Redirection Sandbox Wrapper
# ============================================================================
# WRAPPER_VERSION="__EXTENSION_VERSION_PLACEHOLDER__"
# GENERATED="__TIMESTAMP_PLACEHOLDER__"
# ============================================================================

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT_NAME="$(basename "${BASH_SOURCE[0]}")"

PROXY_ADDR="__PROXY_ADDR_PLACEHOLDER__"
PROXY_TYPE="__PROXY_TYPE_PLACEHOLDER__"
EXTENSION_BIN_PATH="__EXTENSION_BIN_PATH_PLACEHOLDER__"

if [ ! -f "$SCRIPT_DIR/$SCRIPT_NAME.bak" ]; then
    echo "[AG-Wormhole][FATAL] Backup binary $SCRIPT_DIR/$SCRIPT_NAME.bak not found!" >&2
    exit 1
fi

find_binaries() {
    local arch=$(uname -m)
    local binary_name=""
    local lib_name=""
    case "$arch" in
        x86_64|amd64) 
            binary_name="mgraftcp-fakedns-linux-amd64"
            lib_name="libdnsredir-linux-amd64.so"
            ;;
        aarch64|arm64) 
            binary_name="mgraftcp-fakedns-linux-arm64"
            lib_name="libdnsredir-linux-arm64.so"
            ;;
        *) return 1 ;;
    esac
    
    # Method 1: Check primary active extension mount
    if [ -n "$EXTENSION_BIN_PATH" ] && [ -d "$EXTENSION_BIN_PATH" ]; then
        if [ -f "$EXTENSION_BIN_PATH/$binary_name" ]; then
            echo "$EXTENSION_BIN_PATH/$binary_name"
            if [ -f "$EXTENSION_BIN_PATH/$lib_name" ]; then
                echo "$EXTENSION_BIN_PATH/$lib_name"
            fi
            return 0
        fi
    fi
    
    # Method 2: Dynamic discovery across extension directories
    for dir in $(ls -d "$HOME/.ag-wormhole/extensions/"*ag-wormhole*/resources/bin \
                       "$HOME/.antigravity-ide-server/extensions/"*ag-wormhole*/resources/bin \
                       "$HOME/.antigravity-server/extensions/"*ag-wormhole*/resources/bin \
                       "$HOME/.vscode-server/extensions/"*ag-wormhole*/resources/bin \
                       2>/dev/null | sort -t'-' -k3 -V -r); do
        if [ -f "$dir/$binary_name" ]; then
            echo "$dir/$binary_name"
            if [ -f "$dir/$lib_name" ]; then
                echo "$dir/$lib_name"
            fi
            return 0
        fi
    done
    return 1
}

BINARIES=$(find_binaries)
MGRAFTCP_PATH=$(echo "$BINARIES" | head -1)
DNSREDIR_PATH=$(echo "$BINARIES" | tail -1)

if [ -z "$MGRAFTCP_PATH" ] || [ ! -f "$MGRAFTCP_PATH" ]; then
    # Fallback directly to native backup binary if redirection engine is absent
    exec "$SCRIPT_DIR/$SCRIPT_NAME.bak" "$@"
fi

chmod +x "$MGRAFTCP_PATH" 2>/dev/null || true

# Force Go runtime netdns to cgo for LD_PRELOAD intercept compatibility
export GODEBUG="${GODEBUG:+$GODEBUG,}netdns=cgo"

# Ensure explicit proxy environment variables are present inside the child process
PROXY_SCHEME="http"
if [ "$PROXY_TYPE" = "socks5" ]; then
    PROXY_SCHEME="socks5h"
fi
export http_proxy="${PROXY_SCHEME}://${PROXY_ADDR}"
export https_proxy="${PROXY_SCHEME}://${PROXY_ADDR}"
export HTTP_PROXY="${PROXY_SCHEME}://${PROXY_ADDR}"
export HTTPS_PROXY="${PROXY_SCHEME}://${PROXY_ADDR}"
export all_proxy="${PROXY_SCHEME}://${PROXY_ADDR}"
export ALL_PROXY="${PROXY_SCHEME}://${PROXY_ADDR}"
export no_proxy="${no_proxy:-localhost,127.0.0.1,::1}"
export NO_PROXY="${NO_PROXY:-localhost,127.0.0.1,::1}"

# Pre-flight Ingress L7 Readiness Wait & Dynamic Cluster Failover:
# Bound total startup probing to <=4.5s so the IDE never kills the Language Server for timing out.
# Give primary WORMHOLE_PORT a 1.5s priority window before failing over to PORT+1..PORT+5.
# Also recognize clean TCP EOF (`ssh -R` alive while local proxy is restarting) so the wrapper stays active.
WORMHOLE_HOST="${PROXY_ADDR%:*}"
WORMHOLE_PORT="${PROXY_ADDR##*:}"
_PORT_READY=0
if command -v python3 >/dev/null 2>&1; then
    _RESOLVED_ADDR=$(python3 - "$WORMHOLE_HOST" "$WORMHOLE_PORT" "$PROXY_TYPE" 2>/dev/null << 'PY_EOF'
import socket
import sys
import time

host = sys.argv[1]
base_port = int(sys.argv[2])
proxy_type = sys.argv[3].lower()
start = time.monotonic()
deadline = start + 4.5

def check_proto(port, mode, budget):
    if budget <= 0.05:
        return (False, False)
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.settimeout(budget)
    connected = False
    try:
        sock.connect((host, port))
        connected = True
        if mode == 'socks5':
            sock.sendall(b'\x05\x01\x00')
            data = sock.recv(2)
            if len(data) == 0:
                return (False, True)
            return (len(data) >= 2 and data[0] == 5, False)
        sock.sendall(b'HEAD / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n')
        data = sock.recv(16)
        if len(data) == 0:
            return (False, True)
        return (data.upper().startswith(b'HTTP/'), False)
    except (ConnectionRefusedError, socket.timeout, OSError):
        return (False, False)
    finally:
        try:
            sock.close()
        except Exception:
            pass

def probe_port(port):
    rem = deadline - time.monotonic()
    if rem <= 0.05:
        return (False, False)
    primary = 'socks5' if proxy_type == 'socks5' else 'http'
    alt = 'http' if primary == 'socks5' else 'socks5'
    ok1, eof1 = check_proto(port, primary, min(0.8, rem))
    if ok1:
        return (True, False)
    rem = deadline - time.monotonic()
    if rem > 0.15:
        ok2, eof2 = check_proto(port, alt, min(0.8, rem))
        if ok2:
            return (True, False)
        return (False, eof1 and eof2)
    return (False, False)

ssh_alive_port = None
while time.monotonic() < deadline:
    elapsed = time.monotonic() - start
    ports = [base_port] if elapsed < 1.5 else [base_port + o for o in (0, 1, 2, 3, 4, 5)]
    for p in ports:
        if time.monotonic() >= deadline:
            break
        healthy, clean_eof = probe_port(p)
        if healthy:
            print(f"{host}:{p}")
            sys.exit(0)
        if clean_eof and (ssh_alive_port is None or p == base_port):
            ssh_alive_port = p
    if time.monotonic() >= deadline:
        break
    time.sleep(0.15)
if ssh_alive_port is not None:
    print(f"{host}:{ssh_alive_port}")
    sys.exit(0)
sys.exit(1)
PY_EOF
)
    if [ -n "$_RESOLVED_ADDR" ]; then
        if [ "$_RESOLVED_ADDR" != "$PROXY_ADDR" ]; then
            PROXY_ADDR="$_RESOLVED_ADDR"
            export http_proxy="${PROXY_SCHEME}://${PROXY_ADDR}"
            export https_proxy="${PROXY_SCHEME}://${PROXY_ADDR}"
            export HTTP_PROXY="${PROXY_SCHEME}://${PROXY_ADDR}"
            export HTTPS_PROXY="${PROXY_SCHEME}://${PROXY_ADDR}"
            export all_proxy="${PROXY_SCHEME}://${PROXY_ADDR}"
            export ALL_PROXY="${PROXY_SCHEME}://${PROXY_ADDR}"
        fi
        _PORT_READY=1
    fi
elif command -v timeout >/dev/null 2>&1; then
    _probe_proto_bash() {
        local _h="$1"
        local _p="$2"
        local _mode="$3"
        if [ "$_mode" = "socks5" ]; then
            timeout 0.9 bash -c 'exec 3<>/dev/tcp/"$0"/"$1" 2>/dev/null || exit 2; printf "\x05\x01\x00" >&3 || exit 2; IFS= read -r -t 0.8 -n 1 _c <&3; _rc=$?; [ "$_rc" -eq 0 ] && [ -n "$_c" ] && exit 0; [ "$_rc" -eq 1 ] && exit 3; exit 1' "$_h" "$_p" 2>/dev/null
            return $?
        else
            timeout 0.9 bash -c 'exec 3<>/dev/tcp/"$0"/"$1" 2>/dev/null || exit 2; printf "HEAD / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n" >&3 || exit 2; IFS= read -r -t 0.8 _line <&3; _rc=$?; if [ "$_rc" -eq 0 ]; then case "$_line" in HTTP/*|http/*) exit 0 ;; *) exit 4 ;; esac; fi; [ "$_rc" -eq 1 ] && exit 3; exit 1' "$_h" "$_p" 2>/dev/null
            return $?
        fi
    }
    _probe_proxy_l7() {
        local _h="$1"
        local _p="$2"
        local _primary="http"
        local _alt="socks5"
        if [ "$PROXY_TYPE" = "socks5" ]; then
            _primary="socks5"
            _alt="http"
        fi
        local _rc1=0
        _probe_proto_bash "$_h" "$_p" "$_primary" || _rc1=$?
        [ "$_rc1" -eq 0 ] && return 0
        if [ "$_rc1" -eq 3 ] || [ "$_rc1" -eq 4 ]; then
            local _rc2=0
            _probe_proto_bash "$_h" "$_p" "$_alt" || _rc2=$?
            [ "$_rc2" -eq 0 ] && return 0
            [ "$_rc1" -eq 3 ] && [ "$_rc2" -eq 3 ] && return 3
        fi
        return 1
    }
    _SSH_ALIVE_PORT=""
    _DEADLINE=$((SECONDS + 5))
    for _i in 1 2 3 4 5 6 7 8 9 10 11 12; do
        [ "$SECONDS" -ge "$_DEADLINE" ] && break
        _rc_p=0
        _probe_proxy_l7 "${WORMHOLE_HOST}" "${WORMHOLE_PORT}" || _rc_p=$?
        if [ "$_rc_p" -eq 0 ]; then
            _PORT_READY=1
            break
        elif [ "$_rc_p" -eq 3 ]; then
            _SSH_ALIVE_PORT="${WORMHOLE_PORT}"
        fi
        if [ "$_i" -ge 5 ]; then
            for _OFFSET in 1 2 3 4 5; do
                [ "$SECONDS" -ge "$_DEADLINE" ] && break 2
                _CAND_PORT=$((WORMHOLE_PORT + _OFFSET))
                _rc_c=0
                _probe_proxy_l7 "${WORMHOLE_HOST}" "${_CAND_PORT}" || _rc_c=$?
                if [ "$_rc_c" -eq 0 ]; then
                    PROXY_ADDR="${WORMHOLE_HOST}:${_CAND_PORT}"
                    export http_proxy="${PROXY_SCHEME}://${PROXY_ADDR}"
                    export https_proxy="${PROXY_SCHEME}://${PROXY_ADDR}"
                    export HTTP_PROXY="${PROXY_SCHEME}://${PROXY_ADDR}"
                    export HTTPS_PROXY="${PROXY_SCHEME}://${PROXY_ADDR}"
                    export all_proxy="${PROXY_SCHEME}://${PROXY_ADDR}"
                    export ALL_PROXY="${PROXY_SCHEME}://${PROXY_ADDR}"
                    _PORT_READY=1
                    break 2
                elif [ "$_rc_c" -eq 3 ] && [ -z "$_SSH_ALIVE_PORT" ]; then
                    _SSH_ALIVE_PORT="${_CAND_PORT}"
                fi
            done
        fi
        sleep 0.25
    done
    if [ "$_PORT_READY" = "0" ] && [ -n "$_SSH_ALIVE_PORT" ]; then
        if [ "$_SSH_ALIVE_PORT" != "${WORMHOLE_PORT}" ]; then
            PROXY_ADDR="${WORMHOLE_HOST}:${_SSH_ALIVE_PORT}"
            export http_proxy="${PROXY_SCHEME}://${PROXY_ADDR}"
            export https_proxy="${PROXY_SCHEME}://${PROXY_ADDR}"
            export HTTP_PROXY="${PROXY_SCHEME}://${PROXY_ADDR}"
            export HTTPS_PROXY="${PROXY_SCHEME}://${PROXY_ADDR}"
            export all_proxy="${PROXY_SCHEME}://${PROXY_ADDR}"
            export ALL_PROXY="${PROXY_SCHEME}://${PROXY_ADDR}"
        fi
        _PORT_READY=1
    fi
else
    _PORT_READY=1
fi

if [ "$_PORT_READY" = "0" ]; then
    echo "[AG-Wormhole][NOTICE] Ingress proxy endpoint ${PROXY_ADDR} unreachable after pre-flight probe; falling back to native direct execution." >&2
    unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY all_proxy ALL_PROXY
    exec "$SCRIPT_DIR/$SCRIPT_NAME.bak" "$@"
fi

if [ "$PROXY_TYPE" = "socks5" ]; then
    exec "$MGRAFTCP_PATH" --socks5 "$PROXY_ADDR" "$SCRIPT_DIR/$SCRIPT_NAME.bak" "$@"
else
    exec "$MGRAFTCP_PATH" --http_proxy "$PROXY_ADDR" "$SCRIPT_DIR/$SCRIPT_NAME.bak" "$@"
fi
WRAPPER_EOF

    sed -i "s|__PROXY_ADDR_PLACEHOLDER__|$PROXY_ADDR|g" "$WRAPPER_TMP"
    sed -i "s|__PROXY_TYPE_PLACEHOLDER__|$PROXY_TYPE|g" "$WRAPPER_TMP"
    sed -i "s|__EXTENSION_VERSION_PLACEHOLDER__|$TARGET_WRAPPER_VERSION|g" "$WRAPPER_TMP"
    sed -i "s|__TIMESTAMP_PLACEHOLDER__|$(date -Iseconds)|g" "$WRAPPER_TMP"
    
    if [ -n "$EXTENSION_PATH" ]; then
        EXTENSION_BIN_DIR="$EXTENSION_PATH/resources/bin"
        sed -i "s|__EXTENSION_BIN_PATH_PLACEHOLDER__|$EXTENSION_BIN_DIR|g" "$WRAPPER_TMP"
    else
        sed -i "s|__EXTENSION_BIN_PATH_PLACEHOLDER__||g" "$WRAPPER_TMP"
    fi

    chmod +x "$WRAPPER_TMP"
    mv -f "$WRAPPER_TMP" "$TARGET"
    info_log "Interception sandbox injected successfully"
    info_log "  Target: $TARGET"
    info_log "  Endpoint: $PROXY_ADDR ($PROXY_TYPE)"
    CONFIGURED_COUNT=$((CONFIGURED_COUNT + 1))

done <<< "$TARGETS"

# ============================================================================
# Summary
# ============================================================================
echo ""
echo "================================================================="
echo " AG-Wormhole: Provisioning Summary"
echo "================================================================="
echo "  Version: $EXTENSION_VERSION"
echo "  Tunnel Endpoint: $PROXY_ADDR ($PROXY_TYPE)"
echo "-----------------------------------------------------------------"
if [ $CONFIGURED_COUNT -gt 0 ]; then
    echo "  Configured: $CONFIGURED_COUNT sandbox wrapper(s) deployed"
fi
if [ $SKIPPED_COUNT -gt 0 ]; then
    echo "  Skipped: $SKIPPED_COUNT wrapper(s) already synchronized"
fi
echo "================================================================="

if [ $CONFIGURED_COUNT -gt 0 ] || [ $SKIPPED_COUNT -gt 0 ]; then
    export_proxy_env_helper
fi

if [ $CONFIGURED_COUNT -gt 0 ]; then
    echo ""
    echo "Setup complete: proxy=$PROXY_ADDR"
    echo "Notice: Window reload required to activate the newly injected sandbox."
elif [ $SKIPPED_COUNT -gt 0 ]; then
    echo ""
    echo "Already configured with $PROXY_ADDR (v$EXTENSION_VERSION)"
else
    echo ""
    error_log "No language server binaries could be configured."
    exit 1
fi
