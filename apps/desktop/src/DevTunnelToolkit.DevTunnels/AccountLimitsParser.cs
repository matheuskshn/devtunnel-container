using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;
using DevTunnelToolkit.Core;
using Microsoft.DevTunnels.Contracts;

namespace DevTunnelToolkit.DevTunnels;

internal static class AccountLimitsParser
{
    private static readonly Regex ByteSizePattern = new(
        @"^\s*([0-9]+(?:\.[0-9]+)?)\s*(b|kb|kib|mb|mib|gb|gib|tb|tib)\b",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    private static readonly Regex PercentPattern = new(
        @"\(\s*([0-9]+(?:\.[0-9]+)?)\s*%\s*\)",
        RegexOptions.CultureInvariant);

    public static TunnelUsageSnapshot? ExtractUsage(Tunnel tunnel, DateTimeOffset now)
    {
        var status = tunnel.Status;
        if (status is null) return null;
        long? downloadTotal = status.DownloadTotal is >= 0 ? (long)status.DownloadTotal.Value : null;
        long? uploadTotal = status.UploadTotal is >= 0 ? (long)status.UploadTotal.Value : null;
        long? downloadRate = status.DownloadRate?.Current is >= 0 ? (long)status.DownloadRate.Current : null;
        long? downloadRateLimit = status.DownloadRate?.Limit is >= 0 ? (long)status.DownloadRate.Limit.Value : null;
        long? uploadRate = status.UploadRate?.Current is >= 0 ? (long)status.UploadRate.Current : null;
        long? uploadRateLimit = status.UploadRate?.Limit is >= 0 ? (long)status.UploadRate.Limit.Value : null;
        int? hosts = status.HostConnectionCount is { Current: >= 0 } h ? (int)h.Current : null;
        int? clients = status.ClientConnectionCount is { Current: >= 0 } c ? (int)c.Current : null;
        if (downloadTotal is null && uploadTotal is null && downloadRate is null &&
            downloadRateLimit is null && uploadRate is null && uploadRateLimit is null &&
            hosts is null && clients is null)
            return null;
        return new TunnelUsageSnapshot(
            downloadTotal, uploadTotal,
            downloadRate, downloadRateLimit,
            uploadRate, uploadRateLimit,
            hosts, clients, now);
    }

    public static long? ParseByteSize(string? text)
    {
        if (string.IsNullOrWhiteSpace(text)) return null;
        var match = ByteSizePattern.Match(text);
        if (!match.Success) return null;
        if (!double.TryParse(match.Groups[1].Value, NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out var amount) || amount < 0)
            return null;
        var multiplier = match.Groups[2].Value.ToLowerInvariant() switch
        {
            "b" => 1d,
            "kb" or "kib" => 1024d,
            "mb" or "mib" => 1024d * 1024d,
            "gb" or "gib" => 1024d * 1024d * 1024d,
            "tb" or "tib" => 1024d * 1024d * 1024d * 1024d,
            _ => 0d
        };
        if (multiplier <= 0d) return null;
        var bytes = Math.Round(amount * multiplier);
        return bytes is >= 0 and <= long.MaxValue ? (long)bytes : null;
    }

    public static double? ParsePercent(string? text)
    {
        if (string.IsNullOrWhiteSpace(text)) return null;
        var match = PercentPattern.Match(text);
        if (!match.Success) return null;
        if (!double.TryParse(match.Groups[1].Value, NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out var value))
            return null;
        return value is >= 0 and <= 1000 ? value : null;
    }

    private static string? Clean(string? value, int maxLength)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        var trimmed = value.Trim();
        if (trimmed.Length > maxLength || trimmed.Any(char.IsControl)) return null;
        return trimmed;
    }

    public static AccountLimitsSnapshot ParseCliLimits(string accountId, JsonElement root, DateTimeOffset now)
    {
        var entries = new List<JsonElement>();
        if (root.ValueKind == JsonValueKind.Array)
        {
            foreach (var item in root.EnumerateArray()) entries.Add(item);
        }
        else if (root.ValueKind == JsonValueKind.Object)
        {
            if (root.TryGetProperty("limits", out var nested) && nested.ValueKind == JsonValueKind.Array)
            {
                foreach (var item in nested.EnumerateArray()) entries.Add(item);
            }
            else if (OfficialCliJson.String(root, "name") is not null || OfficialCliJson.String(root, "Name") is not null)
            {
                entries.Add(root);
            }
        }
        else
        {
            throw new ToolkitException("CLI_LIMITS_SCHEMA_UNSUPPORTED");
        }
        if (entries.Count > 32) throw new ToolkitException("CLI_LIMITS_SCHEMA_UNSUPPORTED");

        var items = new List<AccountLimitItem>(entries.Count);
        foreach (var entry in entries)
        {
            if (entry.ValueKind != JsonValueKind.Object) throw new ToolkitException("CLI_LIMITS_SCHEMA_UNSUPPORTED");
            var name = Clean(OfficialCliJson.String(entry, "name") ?? OfficialCliJson.String(entry, "Name"), 128)
                ?? throw new ToolkitException("CLI_LIMITS_SCHEMA_UNSUPPORTED");
            var currentText = Clean(OfficialCliJson.String(entry, "current") ?? OfficialCliJson.String(entry, "Current"), 128);
            var limitText = Clean(OfficialCliJson.String(entry, "limit") ?? OfficialCliJson.String(entry, "Limit"), 128);
            var resetsAfter = Clean(OfficialCliJson.String(entry, "resetsAfter") ?? OfficialCliJson.String(entry, "ResetsAfter"), 128);
            var description = Clean(OfficialCliJson.String(entry, "description") ?? OfficialCliJson.String(entry, "Description"), 256);
            var currentBytes = ParseByteSize(currentText);
            var limitBytes = ParseByteSize(limitText);
            var percent = ParsePercent(currentText);
            if (percent is null && currentBytes is not null && limitBytes is > 0)
                percent = Math.Round((double)currentBytes.Value / limitBytes.Value * 100.0, 1);
            items.Add(new AccountLimitItem(name, currentText, limitText, currentBytes, limitBytes, percent, resetsAfter, description));
        }
        return new AccountLimitsSnapshot(accountId, [.. items], now);
    }

    public static AccountLimitsSnapshot ParseSdkLimits(string accountId, IEnumerable<NamedRateStatus> limits, DateTimeOffset now)
    {
        var items = new List<AccountLimitItem>();
        foreach (var limit in limits.Take(32))
        {
            var name = Clean(limit.Name, 128);
            if (name is null) continue;
            long? currentBytes = limit.Current >= 0 ? (long)limit.Current : null;
            long? limitBytes = limit.Limit is >= 0 ? (long)limit.Limit.Value : null;
            double? percent = currentBytes is not null && limitBytes is > 0
                ? Math.Round((double)currentBytes.Value / limitBytes.Value * 100.0, 1)
                : null;
            string? resetsAfter = limit.ResetTime is > 0
                ? DateTimeOffset.FromUnixTimeSeconds(limit.ResetTime.Value).ToString("u", CultureInfo.InvariantCulture)
                : null;
            items.Add(new AccountLimitItem(
                name,
                currentBytes is not null ? FormatBytes(currentBytes.Value) : null,
                limitBytes is not null ? FormatBytes(limitBytes.Value) : null,
                currentBytes,
                limitBytes,
                percent,
                resetsAfter,
                Clean(limit.LimitSource, 256)));
        }
        return new AccountLimitsSnapshot(accountId, [.. items], now);
    }

    public static string FormatBytes(long bytes)
    {
        string[] units = ["B", "KB", "MB", "GB", "TB"];
        double value = Math.Max(0, bytes);
        var idx = 0;
        while (value >= 1024 && idx < units.Length - 1) { value /= 1024; idx++; }
        return idx == 0
            ? $"{(long)Math.Round(value)} B"
            : $"{value.ToString(value >= 100 ? "0" : "0.0", CultureInfo.InvariantCulture)} {units[idx]}";
    }
}
