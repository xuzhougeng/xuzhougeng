import { coreAiRelay, extendedAiRelay, renderRulePackLines } from "./ai-rule-packs.mjs";

const STANDALONE_TERMINAL_RULES = ["MATCH,DIRECT"];
const DEFAULT_LIMITER_LISTEN = "127.0.0.1:1994";
const DEFAULT_LIMITER_VIA = "127.0.0.1:1991";
const LIMITER_BYPASS_TO_RELAY = [
  "DOMAIN-SUFFIX,docker.io",
  "DOMAIN,api.github.com",
  "DOMAIN-SUFFIX,github.com",
  "DOMAIN-SUFFIX,githubusercontent.com",
  "DOMAIN-SUFFIX,github.io",
];
const LIMITER_BYPASS_TO_DIRECT = [
  "DOMAIN-SUFFIX,apple-relay.apple.com",
  "DOMAIN-SUFFIX,apple-relay.fastly-edge.com",
  "DOMAIN-SUFFIX,apple-relay.cloudflare.com",
  "DOMAIN-SUFFIX,guzzoni.apple.com",
  "DOMAIN-SUFFIX,cp4.cloudflare.com",
  "DOMAIN-SUFFIX,gspe1-ssl.ls.apple.com",
  "DOMAIN-SUFFIX,smoot.apple.com",
];
const LIMITER_SKIP_PAYLOADS = new Set(
  [...LIMITER_BYPASS_TO_RELAY, ...LIMITER_BYPASS_TO_DIRECT].map(line => line.split(",")[1])
);

function normalizeArray(value) {
  return Array.isArray(value) ? value : [];
}

function normalizeProxyName(proxy) {
  return String(proxy?.name ?? "").trim();
}

function normalizeString(value) {
  return String(value ?? "").trim();
}

function sanitizeProxyFields(proxy) {
  const sanitized = {};

  for (const [key, value] of Object.entries(proxy ?? {})) {
    if (key === "raw") {
      continue;
    }

    if (value === undefined || value === null) {
      continue;
    }

    if (typeof value === "string") {
      const trimmed = value.trim();
      if (!trimmed) {
        continue;
      }
      sanitized[key] = trimmed;
      continue;
    }

    sanitized[key] = value;
  }

  return sanitized;
}

function normalizeRelayProxy(proxy) {
  return {
    ...sanitizeProxyFields(proxy),
    name: normalizeProxyName(proxy),
  };
}

function normalizeTargetProxy(proxy, relayGroup) {
  const source = sanitizeProxyFields(proxy);
  const dialerProxy = normalizeString(source["dialer-proxy"] ?? source.dialerProxy ?? relayGroup) || relayGroup;
  const normalized = {
    name: normalizeProxyName(source),
    type: normalizeString(source.type || "socks5") || "socks5",
    server: normalizeString(source.server),
    port: normalizeString(source.port),
    "dialer-proxy": dialerProxy,
  };

  const username = normalizeString(source.username);
  const password = normalizeString(source.password);

  if (username) {
    normalized.username = username;
  }

  if (password) {
    normalized.password = password;
  }

  return normalized;
}

function normalizeRuleLine(line) {
  const trimmed = String(line ?? "").trim();
  if (!trimmed || trimmed.startsWith("#")) {
    return null;
  }

  return trimmed.replace(/^-+\s*/, "");
}

function isIPv4(value) {
  return /^(?:\d{1,3}\.){3}\d{1,3}$/.test(String(value ?? "").trim());
}

function splitHostPort(value, fallbackHost, fallbackPort) {
  const text = String(value ?? "").trim();
  if (!text) {
    return { host: fallbackHost, port: String(fallbackPort) };
  }

  const idx = text.lastIndexOf(":");
  if (idx <= 0) {
    return { host: text, port: String(fallbackPort) };
  }

  return {
    host: text.slice(0, idx).trim() || fallbackHost,
    port: text.slice(idx + 1).trim() || String(fallbackPort),
  };
}

function homeLoopAvoidanceRule(server, relayGroup) {
  const host = normalizeString(server);
  if (!host) {
    return null;
  }

  if (isIPv4(host)) {
    return `IP-CIDR,${host}/32,${relayGroup},no-resolve`;
  }

  return `DOMAIN,${host},${relayGroup}`;
}

function rulePayload(line) {
  const parts = String(line ?? "").split(",");
  return parts[1] ?? "";
}

export function normalizeLimiterOptions(input = {}) {
  const source = input && typeof input === "object" ? input : {};
  const listen = splitHostPort(source.listen || DEFAULT_LIMITER_LISTEN, "127.0.0.1", 1994);
  const via = splitHostPort(source.via || DEFAULT_LIMITER_VIA, "127.0.0.1", 1991);

  return {
    enabled: Boolean(source.enabled),
    listen: `${listen.host}:${listen.port}`,
    listenHost: listen.host,
    listenPort: listen.port,
    via: `${via.host}:${via.port}`,
    viaHost: via.host,
    viaPort: via.port,
    maxConcurrent: Math.max(1, Number(source.maxConcurrent ?? source.max_concurrent ?? 8) || 8),
    dialIntervalMs: Math.max(0, Number(source.dialIntervalMs ?? source.dial_interval_ms ?? 250) || 0),
    queueWaitS: Math.max(1, Number(source.queueWaitS ?? source.queue_wait_s ?? 8) || 8),
    handshakeTimeoutS: Math.max(1, Number(source.handshakeTimeoutS ?? source.handshake_timeout_s ?? 20) || 20),
  };
}

function buildLocalLimiterProxy(targetName, limiter) {
  return {
    name: targetName,
    type: "socks5",
    server: limiter.listenHost,
    port: limiter.listenPort,
    udp: false,
    "ip-version": "ipv4",
  };
}

function buildLimiterRules({ relayGroup, targetName, homeServer, limiterEnabled }) {
  const enabledRulePacks = [coreAiRelay, extendedAiRelay];
  const packLines = enabledRulePacks
    .flatMap(rulePack => renderRulePackLines(rulePack, targetName))
    .map(normalizeRuleLine)
    .filter(Boolean);

  if (!limiterEnabled) {
    return {
      enabledRulePacks,
      rules: packLines.concat(STANDALONE_TERMINAL_RULES),
    };
  }

  const prefix = [];
  const loopRule = homeLoopAvoidanceRule(homeServer, relayGroup);
  if (loopRule) {
    prefix.push(loopRule);
  }

  for (const line of LIMITER_BYPASS_TO_RELAY) {
    prefix.push(`${line},${relayGroup}`);
  }
  for (const line of LIMITER_BYPASS_TO_DIRECT) {
    prefix.push(`${line},DIRECT`);
  }

  const filtered = packLines.filter(line => !LIMITER_SKIP_PAYLOADS.has(rulePayload(line)));

  return {
    enabledRulePacks,
    rules: prefix.concat(filtered).concat(STANDALONE_TERMINAL_RULES),
  };
}

export function buildLimiterSidecarFiles({ targetProxy, limiter, yamlName = "ai.yaml" } = {}) {
  const options = normalizeLimiterOptions({ ...limiter, enabled: true });
  const home = sanitizeProxyFields(targetProxy);
  const username = normalizeString(home.username);
  const password = normalizeString(home.password);
  const json = {
    listen: options.listen,
    via: options.via,
    upstream: `${normalizeString(home.server)}:${normalizeString(home.port)}`,
    username,
    password,
    max_concurrent: options.maxConcurrent,
    max_inflight_dials: 1,
    dial_interval_ms: options.dialIntervalMs,
    queue_wait_s: options.queueWaitS,
    handshake_timeout_s: options.handshakeTimeoutS,
  };

  const startScript = `#!/usr/bin/env bash
# Start the local SOCKS limiter, then mihomo.
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
LIMITER_PY="$DIR/socks-limiter.py"
LIMITER_CFG="$DIR/socks-limiter.json"
LIMITER_LOG="\${LIMITER_LOG:-/tmp/socks-limiter.log}"
MIHOMO_BIN="\${MIHOMO_BIN:-$(command -v mihomo)}"
MIHOMO_CFG="\${1:-$DIR/${yamlName}}"
MIHOMO_LOG="\${MIHOMO_LOG:-/tmp/mihomo-ai.log}"

listen_ok() {
  local port="$1"
  ss -lptn 2>/dev/null | grep -q ":\${port} " || netstat -lnt 2>/dev/null | grep -q ":\${port} "
}

if [ ! -f "$LIMITER_PY" ] || [ ! -f "$LIMITER_CFG" ]; then
  echo "error: socks-limiter.py / socks-limiter.json must sit next to this script" >&2
  exit 1
fi
if [ ! -f "$MIHOMO_CFG" ]; then
  echo "error: mihomo config not found: $MIHOMO_CFG" >&2
  exit 1
fi
if [ -z "$MIHOMO_BIN" ]; then
  echo "error: mihomo not found" >&2
  exit 1
fi

if ! listen_ok ${options.listenPort}; then
  nohup python3 "$LIMITER_PY" -c "$LIMITER_CFG" >>"$LIMITER_LOG" 2>&1 &
  echo $! >/tmp/socks-limiter.pid
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    listen_ok ${options.listenPort} && break
    sleep 0.1
  done
  listen_ok ${options.listenPort} || { echo "limiter failed to bind :${options.listenPort}"; tail -20 "$LIMITER_LOG"; exit 1; }
  echo "limiter pid $(cat /tmp/socks-limiter.pid) log $LIMITER_LOG"
else
  echo "limiter already on :${options.listenPort}"
fi

if ! listen_ok 1990; then
  nohup "$MIHOMO_BIN" -f "$MIHOMO_CFG" >>"$MIHOMO_LOG" 2>&1 &
  echo $! >/tmp/mihomo-ai.pid
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
    listen_ok 1990 && break
    sleep 0.2
  done
  listen_ok 1990 || { echo "mihomo failed to bind :1990"; tail -20 "$MIHOMO_LOG"; exit 1; }
  echo "mihomo pid $(cat /tmp/mihomo-ai.pid) log $MIHOMO_LOG"
else
  echo "mihomo already on :1990"
fi

echo "ready: HTTP 127.0.0.1:1990  (AI -> limiter :${options.listenPort} -> home SOCKS)"
`;

  return {
    json,
    jsonText: `${JSON.stringify(json, null, 2)}\n`,
    startScript,
    limiter: options,
  };
}

export function buildDialerProxyConfig(input = {}) {
  const relayProxies = normalizeArray(input.relayProxies)
    .map(normalizeRelayProxy)
    .filter(proxy => proxy.name);

  if (!relayProxies.length) {
    throw new Error("Dialer-Proxy requires at least one relay proxy");
  }

  const requestedRelayGroup = String(
    input.relayGroup ??
      input.targetProxy?.["dialer-proxy"] ??
      input.targetProxy?.dialerProxy ??
      "relay-group"
  ).trim();
  const relayGroup = requestedRelayGroup || "relay-group";
  const homeProxy = normalizeTargetProxy(input.targetProxy, relayGroup);
  const limiter = normalizeLimiterOptions(input.limiter);
  const targetName = homeProxy.name;
  const publishedProxy = limiter.enabled
    ? buildLocalLimiterProxy(targetName, limiter)
    : homeProxy;
  const proxyNames = relayProxies.map(proxy => proxy.name);
  const { enabledRulePacks, rules } = buildLimiterRules({
    relayGroup,
    targetName,
    homeServer: homeProxy.server,
    limiterEnabled: limiter.enabled,
  });

  const config = {
    port: 1990,
    "socks-port": 1991,
    "allow-lan": true,
    mode: "rule",
    "log-level": "info",
    "external-controller": "127.0.0.1:1993",
    ipv6: false,
    "tcp-concurrent": false,
    "keep-alive-idle": 15,
    "keep-alive-interval": 15,
    proxies: [...relayProxies, publishedProxy],
    "proxy-groups": [
      {
        name: relayGroup,
        type: "select",
        proxies: proxyNames,
      },
      {
        name: "Proxy",
        type: "select",
        proxies: [...proxyNames, targetName].filter(Boolean),
      },
    ],
    rules,
  };

  return {
    config,
    summary: {
      relayGroup,
      relayProxyNames: proxyNames,
      targetProxyName: targetName,
      homeProxy,
      limiter,
      enabledRulePacks: enabledRulePacks.map(rulePack => rulePack.name),
      ruleCount: rules.length,
    },
  };
}
