import type { Tunnel, TunnelStatus } from "@microsoft/dev-tunnels-contracts";
import { check, HubError } from "./model.js";

export interface TunnelUsage {
  download_total_bytes?: number;
  upload_total_bytes?: number;
  download_rate_bps?: number;
  download_rate_limit_bps?: number;
  upload_rate_bps?: number;
  upload_rate_limit_bps?: number;
  host_connections?: number;
  client_connections?: number;
  observed_at: string;
}

export interface AccountLimit {
  name: string;
  current_text?: string;
  limit_text?: string;
  current_bytes?: number;
  limit_bytes?: number;
  percent?: number;
  resets_after?: string;
  description?: string;
}

export interface AccountLimits {
  items: AccountLimit[];
  observed_at: string;
}

const BYTE_UNITS: Record<string, number> = {
  b: 1,
  kb: 1024,
  kib: 1024,
  mb: 1024 ** 2,
  mib: 1024 ** 2,
  gb: 1024 ** 3,
  gib: 1024 ** 3,
  tb: 1024 ** 4,
  tib: 1024 ** 4,
};

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function resourceCount(value: TunnelStatus["hostConnectionCount"]): number | undefined {
  if (typeof value === "number") return nonNegativeNumber(value);
  if (value && typeof value === "object") return nonNegativeNumber(value.current);
  return undefined;
}

function ratePair(value: TunnelStatus["downloadRate"]): [number | undefined, number | undefined] {
  if (!value || typeof value !== "object") return [undefined, undefined];
  return [nonNegativeNumber(value.current), nonNegativeNumber(value.limit)];
}

export function extractTunnelUsage(tunnel: Tunnel, now = new Date()): TunnelUsage | undefined {
  const status = tunnel.status;
  if (!status || typeof status !== "object") return undefined;
  const download_total_bytes = nonNegativeNumber(status.downloadTotal);
  const upload_total_bytes = nonNegativeNumber(status.uploadTotal);
  const [download_rate_bps, download_rate_limit_bps] = ratePair(status.downloadRate);
  const [upload_rate_bps, upload_rate_limit_bps] = ratePair(status.uploadRate);
  const host_connections = resourceCount(status.hostConnectionCount);
  const client_connections = resourceCount(status.clientConnectionCount);
  const hasAny =
    download_total_bytes !== undefined ||
    upload_total_bytes !== undefined ||
    download_rate_bps !== undefined ||
    download_rate_limit_bps !== undefined ||
    upload_rate_bps !== undefined ||
    upload_rate_limit_bps !== undefined ||
    host_connections !== undefined ||
    client_connections !== undefined;
  if (!hasAny) return undefined;
  return {
    ...(download_total_bytes !== undefined ? { download_total_bytes } : {}),
    ...(upload_total_bytes !== undefined ? { upload_total_bytes } : {}),
    ...(download_rate_bps !== undefined ? { download_rate_bps } : {}),
    ...(download_rate_limit_bps !== undefined ? { download_rate_limit_bps } : {}),
    ...(upload_rate_bps !== undefined ? { upload_rate_bps } : {}),
    ...(upload_rate_limit_bps !== undefined ? { upload_rate_limit_bps } : {}),
    ...(host_connections !== undefined ? { host_connections } : {}),
    ...(client_connections !== undefined ? { client_connections } : {}),
    observed_at: now.toISOString(),
  };
}

export function parseByteSize(text: unknown): number | undefined {
  if (typeof text !== "string") return undefined;
  const match = /^\s*([0-9]+(?:\.[0-9]+)?)\s*(b|kb|kib|mb|mib|gb|gib|tb|tib)\b/i.exec(text);
  if (!match) return undefined;
  const amount = Number(match[1]);
  const multiplier = BYTE_UNITS[match[2].toLowerCase()];
  if (!Number.isFinite(amount) || amount < 0 || !multiplier) return undefined;
  const bytes = Math.round(amount * multiplier);
  return Number.isSafeInteger(bytes) ? bytes : undefined;
}

export function parsePercent(text: unknown): number | undefined {
  if (typeof text !== "string") return undefined;
  const match = /\(\s*([0-9]+(?:\.[0-9]+)?)\s*%\s*\)/.exec(text);
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) && value >= 0 && value <= 1000 ? value : undefined;
}

function cleanText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength || /[\x00-\x1f\x7f]/.test(trimmed)) return undefined;
  return trimmed;
}

function normalizeLimitEntry(entry: unknown): AccountLimit {
  check(entry && typeof entry === "object" && !Array.isArray(entry), "LIMITS_SCHEMA_UNSUPPORTED");
  const raw = entry as Record<string, unknown>;
  const name = cleanText(raw.name ?? raw.Name, 128);
  check(name !== undefined, "LIMITS_SCHEMA_UNSUPPORTED");
  const current_text = cleanText(raw.current ?? raw.Current, 128);
  const limit_text = cleanText(raw.limit ?? raw.Limit, 128);
  const resets_after = cleanText(raw.resetsAfter ?? raw.ResetsAfter ?? raw.resetTime, 128);
  const description = cleanText(raw.description ?? raw.Description, 256);
  const current_bytes =
    nonNegativeNumber(raw.currentBytes) ?? parseByteSize(current_text);
  const limit_bytes =
    nonNegativeNumber(raw.limitBytes) ?? parseByteSize(limit_text);
  let percent = parsePercent(current_text);
  if (percent === undefined && current_bytes !== undefined && limit_bytes !== undefined && limit_bytes > 0) {
    percent = Math.round((current_bytes / limit_bytes) * 1000) / 10;
  }
  return {
    name,
    ...(current_text !== undefined ? { current_text } : {}),
    ...(limit_text !== undefined ? { limit_text } : {}),
    ...(current_bytes !== undefined ? { current_bytes } : {}),
    ...(limit_bytes !== undefined ? { limit_bytes } : {}),
    ...(percent !== undefined ? { percent } : {}),
    ...(resets_after !== undefined ? { resets_after } : {}),
    ...(description !== undefined ? { description } : {}),
  };
}

export function parseCliLimits(value: unknown, now = new Date()): AccountLimits {
  let rawItems: unknown[];
  if (Array.isArray(value)) {
    rawItems = value;
  } else if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(obj.limits)) rawItems = obj.limits;
    else if (typeof obj.name === "string" || typeof obj.Name === "string") rawItems = [obj];
    else rawItems = [];
  } else {
    throw new HubError("LIMITS_SCHEMA_UNSUPPORTED");
  }
  check(rawItems.length <= 32, "LIMITS_SCHEMA_UNSUPPORTED");
  return {
    items: rawItems.map(normalizeLimitEntry),
    observed_at: now.toISOString(),
  };
}

export function isQuotaExceededOutput(text: string): boolean {
  return /\bHTTP\s*429\b|\bstatus\s*(?:code\s*)?429\b|too many requests|BandwidthPerUser|rate limit exceeded|quota exceeded/i.test(
    text,
  );
}
