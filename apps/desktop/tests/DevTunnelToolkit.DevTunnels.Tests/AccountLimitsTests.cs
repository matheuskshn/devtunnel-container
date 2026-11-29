using System.Net;
using System.Text.Json;
using DevTunnelToolkit.Core;
using Microsoft.DevTunnels.Contracts;
using Xunit;

namespace DevTunnelToolkit.DevTunnels.Tests;

public sealed class AccountLimitsTests
{
    [Fact]
    public void ParseCliLimitsParsesSingleObjectAndStripsIdentityFields()
    {
        using var doc = JsonDocument.Parse("""
        {
          "userName": "private@example.test",
          "provider": "GitHub",
          "name": "BandwidthPerUser",
          "current": "1.1 MB (0%)",
          "limit": "5.0 GB",
          "resetsAfter": "2026-12-14 9:36 ",
          "description": "User Bandwidth Consumption"
        }
        """);
        var now = DateTimeOffset.Parse("2026-11-29T03:00:00Z");
        var snapshot = AccountLimitsParser.ParseCliLimits("acc-1", doc.RootElement, now);

        Assert.Equal("acc-1", snapshot.AccountId);
        Assert.Equal(now, snapshot.ObservedAt);
        var item = Assert.Single(snapshot.Items);
        Assert.Equal("BandwidthPerUser", item.Name);
        Assert.Equal("1.1 MB (0%)", item.CurrentText);
        Assert.Equal("5.0 GB", item.LimitText);
        Assert.Equal(5L * 1024 * 1024 * 1024, item.LimitBytes);
        Assert.Equal(0.0, item.Percent);
        Assert.Equal("2026-12-14 9:36", item.ResetsAfter);
    }

    [Fact]
    public void ParseCliLimitsComputesPercentWhenNotInline()
    {
        using var doc = JsonDocument.Parse("""
        [
          {
            "name": "BandwidthPerUser",
            "current": "2.5 GB",
            "limit": "5.0 GB",
            "resetsAfter": "30.00:00:00"
          }
        ]
        """);
        var snapshot = AccountLimitsParser.ParseCliLimits("acc-2", doc.RootElement, DateTimeOffset.UtcNow);
        var item = Assert.Single(snapshot.Items);
        Assert.Equal(50.0, item.Percent);
    }

    [Fact]
    public void ExtractUsageReadsTunnelStatusMetrics()
    {
        var now = DateTimeOffset.Parse("2026-11-29T03:00:00Z");
        var tunnel = new Tunnel
        {
            TunnelId = "demo",
            ClusterId = "use2",
            Status = new TunnelStatus
            {
                DownloadTotal = 3947UL * 1024 * 1024,
                UploadTotal = 1189UL * 1024 * 1024,
                DownloadRate = new RateStatus { Current = 128, Limit = 0 },
                UploadRate = new RateStatus { Current = 64, Limit = 1024 },
                HostConnectionCount = new ResourceStatus { Current = 1, Limit = 1 },
                ClientConnectionCount = new ResourceStatus { Current = 0, Limit = 10 }
            }
        };

        var usage = AccountLimitsParser.ExtractUsage(tunnel, now);
        Assert.NotNull(usage);
        Assert.Equal(3947L * 1024 * 1024, usage!.DownloadTotalBytes);
        Assert.Equal(1189L * 1024 * 1024, usage.UploadTotalBytes);
        Assert.Equal(128L, usage.DownloadRateBps);
        Assert.Equal(0L, usage.DownloadRateLimitBps);
        Assert.Equal(1, usage.HostConnections);
        Assert.Equal(0, usage.ClientConnections);
        Assert.Equal(now, usage.ObservedAt);
    }

    [Fact]
    public void IsQuotaExceededDetectsHttp429AndBandwidthPerUser()
    {
        Assert.True(DevTunnelService.IsQuotaExceeded(new HttpRequestException("rate limited", null, HttpStatusCode.TooManyRequests)));
        Assert.True(DevTunnelService.IsQuotaExceeded(new IOException("BandwidthPerUser exceeded")));
        Assert.True(DevTunnelService.IsQuotaExceeded(new ToolkitException("QUOTA_EXCEEDED")));
        Assert.False(DevTunnelService.IsQuotaExceeded(new IOException("transient socket reset")));
    }
}
