import test from "node:test";
import assert from "node:assert/strict";
import {
  extractTunnelUsage,
  parseByteSize,
  parsePercent,
  parseCliLimits,
  isQuotaExceededOutput,
} from "../dist/limits.js";
import { parseConfig } from "../dist/model.js";
import { validateState } from "../dist/state.js";

test("extractTunnelUsage captures download/upload totals, rates and connection counts", () => {
  const now = new Date("2026-11-29T03:00:00.000Z");
  const usage = extractTunnelUsage(
    {
      tunnelId: "demo",
      clusterId: "use2",
      status: {
        downloadTotal: 3947 * 1024 * 1024,
        uploadTotal: 1189 * 1024 * 1024,
        downloadRate: { current: 1200, limit: 0 },
        uploadRate: { current: 450, limit: 10000 },
        hostConnectionCount: { current: 1, limit: 1 },
        clientConnectionCount: 2,
      },
    },
    now,
  );
  assert.deepEqual(usage, {
    download_total_bytes: 3947 * 1024 * 1024,
    upload_total_bytes: 1189 * 1024 * 1024,
    download_rate_bps: 1200,
    download_rate_limit_bps: 0,
    upload_rate_bps: 450,
    upload_rate_limit_bps: 10000,
    host_connections: 1,
    client_connections: 2,
    observed_at: "2026-11-29T03:00:00.000Z",
  });
  assert.equal(extractTunnelUsage({ tunnelId: "empty" }, now), undefined);
});

test("parseByteSize and parsePercent parse official CLI formatted values", () => {
  assert.equal(parseByteSize("0 B (0%)"), 0);
  assert.equal(parseByteSize("5.0 GB"), 5 * 1024 ** 3);
  assert.equal(parseByteSize("1.1 MB (0%)"), Math.round(1.1 * 1024 ** 2));
  assert.equal(parseByteSize("invalid"), undefined);
  assert.equal(parsePercent("1.1 MB (0%)"), 0);
  assert.equal(parsePercent("4.9 GB (98.5%)"), 98.5);
  assert.equal(parsePercent("5.0 GB"), undefined);
});

test("parseCliLimits accepts single object or array and strips identity fields", () => {
  const now = new Date("2026-11-29T03:00:00.000Z");
  const single = parseCliLimits(
    {
      userName: "private-user@example.test",
      provider: "GitHub",
      name: "BandwidthPerUser",
      current: "1.1 MB (0%)",
      limit: "5.0 GB",
      resetsAfter: "2026-12-14 9:36 ",
      description: "User Bandwidth Consumption",
    },
    now,
  );
  assert.equal(single.observed_at, "2026-11-29T03:00:00.000Z");
  assert.equal(single.items.length, 1);
  assert.equal(single.items[0].name, "BandwidthPerUser");
  assert.equal(single.items[0].resets_after, "2026-12-14 9:36");
  assert.equal(single.items[0].limit_bytes, 5 * 1024 ** 3);
  assert.equal(single.items[0].percent, 0);
  assert.equal("userName" in single.items[0], false);
  assert.equal("provider" in single.items[0], false);

  const list = parseCliLimits(
    [
      { name: "BandwidthPerUser", current: "2.5 GB", limit: "5.0 GB" },
    ],
    now,
  );
  assert.equal(list.items[0].percent, 50);

  assert.throws(
    () => parseCliLimits(Array.from({ length: 33 }, (_, i) => ({ name: `L${i}` })), now),
    /LIMITS_SCHEMA_UNSUPPORTED/,
  );
});

test("isQuotaExceededOutput classifies HTTP 429 and BandwidthPerUser messages", () => {
  assert.equal(isQuotaExceededOutput("Response status code does not indicate success: 429 (Too Many Requests)."), true);
  assert.equal(isQuotaExceededOutput("Rate limit exceeded: BandwidthPerUser"), true);
  assert.equal(isQuotaExceededOutput("HTTP 429 returned by relay"), true);
  assert.equal(isQuotaExceededOutput("Tunnel not found: demo.use2"), false);
});

test("validateState accepts valid usage/limits and rejects malformed values", () => {
  const config = parseConfig({});
  const baseSession = {
    id: "sess-1",
    provider: "microsoft",
    tunnel_name: "devhub-user",
    tunnel_id: "devhub-user.use2",
    tunnel_expiration_hours: 48,
    auth_expected_hours: 24,
    auth_warning_hours: 2,
    proxy_port: 3140,
    listener: 18001,
    desired: true,
    status: "running",
    created_at: "2026-11-29T03:00:00.000Z",
    tunnel_usage: {
      download_total_bytes: 1024,
      upload_total_bytes: 512,
      host_connections: 1,
      client_connections: 0,
      observed_at: "2026-11-29T03:00:00.000Z",
    },
    account_limits: {
      items: [
        {
          name: "BandwidthPerUser",
          current_text: "0 B (0%)",
          limit_text: "5.0 GB",
          current_bytes: 0,
          limit_bytes: 5 * 1024 ** 3,
          percent: 0,
          resets_after: "30.00:00:00",
        },
      ],
      observed_at: "2026-11-29T03:00:00.000Z",
    },
  };
  const state = { version: 1, hub_id: config.hubId, next_listener: 18002, sessions: [baseSession] };
  assert.doesNotThrow(() => validateState(state, config));

  const badUsage = structuredClone(state);
  badUsage.sessions[0].tunnel_usage.download_total_bytes = -1;
  assert.throws(() => validateState(badUsage, config), /INVALID_SESSION_USAGE_STATE/);

  const badLimits = structuredClone(state);
  badLimits.sessions[0].account_limits.items[0].name = "bad\nname";
  assert.throws(() => validateState(badLimits, config), /INVALID_SESSION_LIMITS_STATE/);
});
