import test from "node:test";
import assert from "node:assert/strict";

import {
  buildDialerProxyConfig,
  buildLimiterSidecarFiles,
} from "../../../../tools/shared/mihomo/dialer-proxy-builder.mjs";

test("buildDialerProxyConfig emits target dialer-proxy, relay group, and shared AI relay rules", () => {
  const { config, summary } = buildDialerProxyConfig({
    relayProxies: [
      {
        name: "relay-hk-01",
        type: "ss",
        server: "relay1.example.com",
        port: "443",
        "plugin-opts": {
          host: "cdn.example.com",
          mode: "websocket",
          path: "/ss",
        },
        raw: `  - name: "relay-hk-01"
    type: ss
    server: relay1.example.com
    port: 443
    cipher: aes-256-gcm
    password: "password1"
`,
      },
      {
        name: "relay-us-02",
        type: "vmess",
        server: "relay2.example.com",
        port: "8443",
        uuid: "abcdef12-3456-7890-abcd-ef1234567890",
        "ws-opts": {
          path: "/relay",
          headers: {
            Host: "edge.example.com",
          },
        },
        raw: `  - name: relay-us-02
    type: vmess
    server: relay2.example.com
    port: 8443
    uuid: abcdef12-3456-7890-abcd-ef1234567890
    alterId: 0
    cipher: auto
`,
      },
    ],
    targetProxy: {
      name: "target-socks5",
      type: "socks5",
      server: "target.example.com",
      port: "1080",
      username: "  ",
      password: "",
      "dialer-proxy": "relay-group",
    },
  });

  assert.deepEqual(
    config.proxies.map(proxy => proxy.name),
    ["relay-hk-01", "relay-us-02", "target-socks5"]
  );
  assert.deepEqual(config.proxies[0], {
    name: "relay-hk-01",
    type: "ss",
    server: "relay1.example.com",
    port: "443",
    "plugin-opts": {
      host: "cdn.example.com",
      mode: "websocket",
      path: "/ss",
    },
  });
  assert.equal("raw" in config.proxies[0], false);
  assert.equal("cipher" in config.proxies[0], false);
  assert.equal("password" in config.proxies[0], false);
  assert.deepEqual(config.proxies[1], {
    name: "relay-us-02",
    type: "vmess",
    server: "relay2.example.com",
    port: "8443",
    uuid: "abcdef12-3456-7890-abcd-ef1234567890",
    "ws-opts": {
      path: "/relay",
      headers: {
        Host: "edge.example.com",
      },
    },
  });
  assert.equal("raw" in config.proxies[1], false);
  assert.equal("alterId" in config.proxies[1], false);
  assert.equal("cipher" in config.proxies[1], false);
  assert.deepEqual(config.proxies.at(-1), {
    name: "target-socks5",
    type: "socks5",
    server: "target.example.com",
    port: "1080",
    "dialer-proxy": "relay-group",
  });
  assert.deepEqual(config["proxy-groups"], [
    {
      name: "relay-group",
      type: "select",
      proxies: ["relay-hk-01", "relay-us-02"],
    },
    {
      name: "Proxy",
      type: "select",
      proxies: ["relay-hk-01", "relay-us-02", "target-socks5"],
    },
  ]);
  assert.ok(config.rules.includes("DOMAIN-SUFFIX,openai.com,target-socks5"));
  assert.ok(config.rules.includes("DOMAIN-SUFFIX,claude.ai,target-socks5"));
  assert.equal(config.rules.at(-1), "MATCH,DIRECT");
  assert.equal(
    config.rules.filter(rule => rule === "MATCH,DIRECT").length,
    1
  );
  assert.equal(config.ipv6, false);
  assert.equal(config["tcp-concurrent"], false);
  assert.equal(config["keep-alive-idle"], 15);
  assert.deepEqual(summary.enabledRulePacks, ["coreAiRelay", "extendedAiRelay"]);
  assert.equal(summary.limiter.enabled, false);
});

test("buildDialerProxyConfig rejects empty relay input", () => {
  assert.throws(
    () =>
      buildDialerProxyConfig({
        relayProxies: [],
        targetProxy: {
          name: "target-socks5",
          type: "socks5",
          server: "target.example.com",
          port: "1080",
          "dialer-proxy": "relay-group",
        },
      }),
    /at least one relay proxy/i
  );
});

const SAMPLE_RELAY = {
  name: "relay-hk-01",
  type: "ss",
  server: "relay1.example.com",
  port: "443",
};

test("limiter mode points Clash at local SOCKS and keeps home IP on the first hop", () => {
  const { config, summary } = buildDialerProxyConfig({
    relayProxies: [SAMPLE_RELAY],
    targetProxy: {
      name: "target-socks5",
      type: "socks5",
      server: "38.121.23.194",
      port: "33225",
      username: "user",
      password: "pass",
    },
    limiter: {
      enabled: true,
      maxConcurrent: 4,
      dialIntervalMs: 200,
    },
  });

  assert.deepEqual(config.proxies.at(-1), {
    name: "target-socks5",
    type: "socks5",
    server: "127.0.0.1",
    port: "1994",
    udp: false,
    "ip-version": "ipv4",
  });
  assert.equal("dialer-proxy" in config.proxies.at(-1), false);
  assert.equal("username" in config.proxies.at(-1), false);
  assert.equal(config.rules[0], "IP-CIDR,38.121.23.194/32,relay-group,no-resolve");
  assert.ok(config.rules.includes("DOMAIN,api.github.com,relay-group"));
  assert.ok(config.rules.includes("DOMAIN-SUFFIX,anthropic.com,target-socks5"));
  assert.equal(
    config.rules.some(rule => rule === "DOMAIN-SUFFIX,github.com,target-socks5"),
    false
  );
  assert.equal(summary.homeProxy.server, "38.121.23.194");
  assert.equal(summary.limiter.enabled, true);
  assert.equal(summary.limiter.maxConcurrent, 4);
});

test("limiter mode uses DOMAIN loop-avoidance when home proxy is a hostname", () => {
  const { config } = buildDialerProxyConfig({
    relayProxies: [SAMPLE_RELAY],
    targetProxy: {
      name: "target-socks5",
      server: "home.example.com",
      port: "1080",
    },
    limiter: { enabled: true },
  });

  assert.equal(config.rules[0], "DOMAIN,home.example.com,relay-group");
});

test("buildLimiterSidecarFiles writes home credentials into limiter json", () => {
  const { json, startScript } = buildLimiterSidecarFiles({
    targetProxy: {
      server: "38.121.23.194",
      port: "33225",
      username: "user",
      password: "secret",
    },
    limiter: { enabled: true, maxConcurrent: 3, dialIntervalMs: 150 },
  });

  assert.equal(json.listen, "127.0.0.1:1994");
  assert.equal(json.via, "127.0.0.1:1991");
  assert.equal(json.upstream, "38.121.23.194:33225");
  assert.equal(json.username, "user");
  assert.equal(json.password, "secret");
  assert.equal(json.max_concurrent, 3);
  assert.equal(json.dial_interval_ms, 150);
  assert.match(startScript, /socks-limiter\.py/);
  assert.match(startScript, /ai\.yaml/);
});
