using System.Text.Json;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace jkcnsl_cache.Tests.Epg;

// 個別の取得元（AT-X・放送大学・BS サブチャンネル）が応答しないときの番組表更新
public sealed class EpgSourceTimeoutTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "jkcnsl-epg-" + Guid.NewGuid().ToString("N"));
    private static readonly DateOnly Day = new(2026, 11, 15);

    // 指定したホストへの要求だけ、HttpClient の時間切れと同じ例外にする
    private sealed class TimeoutOn(string host, Action? onRequest = null) : DelegatingHandler(new FakeEpgHandler())
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            if (request.RequestUri!.Host != host) return base.SendAsync(request, ct);
            onRequest?.Invoke();
            throw new TaskCanceledException("HttpClient.Timeout");
        }
    }

    private ProgramInfoService Create(string enabledSection, HttpMessageHandler handler)
    {
        var settings = new Dictionary<string, string?>
        {
            ["EpgStorage:DbPath"] = Path.Combine(_dir, "epg.db"),
            ["CacheServer:BroadcastTimeZone"] = "Asia/Tokyo",
        };
        foreach (var section in new[] { "AtxProgram", "OujProgram", "Bs4SubChannelProgram", "BsTbsSubChannelProgram", "BsFujiSubChannelProgram" })
            settings[$"CacheServer:{section}:Enabled"] = section == enabledSection ? "true" : "false";
        var config = new ConfigurationBuilder().AddInMemoryCollection(settings).Build();
        return new ProgramInfoService(config, NullLogger<ProgramInfoService>.Instance,
            new ChannelsStreamBroadcaster(config), new ChannelCatalog(config),
            new EpgStorageService(config, NullLogger<EpgStorageService>.Instance), handler);
    }

    [Theory]
    [InlineData("AtxProgram", "api.atx.01core.app")]
    [InlineData("AtxProgram", "www.at-x.com")]
    [InlineData("OujProgram", "bangumi.ouj.ac.jp")]
    [InlineData("Bs4SubChannelProgram", "rakuraku2.bangumi.org")]
    [InlineData("BsTbsSubChannelProgram", "rakuraku2.bangumi.org")]
    [InlineData("BsFujiSubChannelProgram", "www.bsfuji.tv")]
    public async Task OneSourceTimingOut_StillUpdatesOtherChannels(string section, string host)
    {
        using var service = Create(section, new TimeoutOn(host));

        await service.RefreshEpgAsync(Day, CancellationToken.None);   // 以前はここで例外になり、全チャンネルの更新が捨てられた

        using var doc = JsonDocument.Parse(JsonSerializer.Serialize(service.CreateSchedulePayload(Day)));
        var jk4 = doc.RootElement.GetProperty("channels").EnumerateArray().Single(c => c.GetProperty("video").GetString() == "jk4");
        Assert.Equal("TVer jk4 11-15", Assert.Single(jk4.GetProperty("programs").EnumerateArray()).GetProperty("title").GetString());
    }

    // 停止・全体の時間切れによる中断は、これまでどおり更新をやめる
    [Theory]
    [InlineData("AtxProgram", "api.atx.01core.app")]
    [InlineData("OujProgram", "bangumi.ouj.ac.jp")]
    [InlineData("BsFujiSubChannelProgram", "www.bsfuji.tv")]
    public async Task CancellationStopsTheRefresh(string section, string host)
    {
        using var cts = new CancellationTokenSource();
        using var service = Create(section, new TimeoutOn(host, cts.Cancel));

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => service.RefreshEpgAsync(Day, cts.Token));
    }

    public void Dispose()
    {
        Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
        try { Directory.Delete(_dir, recursive: true); } catch { }
    }
}
