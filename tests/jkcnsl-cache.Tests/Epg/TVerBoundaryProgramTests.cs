using System.Net;
using System.Text;
using System.Text.Json;
using System.Web;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace jkcnsl_cache.Tests.Epg;

// TVer の番組表は、放送日の境目（5:00）をまたぐ番組を当日分と翌日分の両方に含めて返す
public sealed class TVerBoundaryProgramTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "jkcnsl-epg-" + Guid.NewGuid().ToString("N"));
    private static readonly DateOnly Day = new(2026, 11, 15);

    // jk4: 5:00〜翌 4:00 の番組と、4:00〜6:00 の境目をまたぐ番組
    private sealed class BoundaryHandler : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var query = HttpUtility.ParseQueryString(request.RequestUri!.Query);
            if (request.RequestUri.Host != "service-api.tver.jp")
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.NotFound));

            var date = DateOnly.ParseExact(query["date"]!, "yyyy/MM/dd");
            object[] contents = query["area"] == "23" && query["type"] == "ota"
                ? [new { broadcaster = new { id = "128" }, programs = new[] { Overnight(date.AddDays(-1)), Daytime(date), Overnight(date) } }]
                : [];
            var body = JsonSerializer.Serialize(new { result = new { contents } });
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(body, Encoding.UTF8, "application/json") });
        }

        private static object Overnight(DateOnly date) => Program($"深夜 {date:MM-dd}", FakeEpgHandler.BroadcastStart(date).AddHours(23), 2);
        private static object Daytime(DateOnly date) => Program($"日中 {date:MM-dd}", FakeEpgHandler.BroadcastStart(date).AddHours(1), 22);
        private static object Program(string title, DateTimeOffset start, int hours) =>
            new { title, startAt = start.ToUnixTimeSeconds(), endAt = start.AddHours(hours).ToUnixTimeSeconds() };
    }

    private static string[] Titles(ProgramInfoService service, DateOnly date)
    {
        using var doc = JsonDocument.Parse(JsonSerializer.Serialize(service.CreateSchedulePayload(date)));
        var jk4 = doc.RootElement.GetProperty("channels").EnumerateArray().Single(c => c.GetProperty("video").GetString() == "jk4");
        return jk4.GetProperty("programs").EnumerateArray().Select(p => p.GetProperty("title").GetString()!).ToArray();
    }

    [Fact]
    public async Task BoundaryProgramAppearsOnceOnBothDays()
    {
        var settings = new Dictionary<string, string?>
        {
            ["EpgStorage:DbPath"] = Path.Combine(_dir, "epg.db"),
            ["CacheServer:BroadcastTimeZone"] = "Asia/Tokyo",
        };
        foreach (var section in new[] { "AtxProgram", "OujProgram", "Bs4SubChannelProgram", "BsTbsSubChannelProgram", "BsFujiSubChannelProgram" })
            settings[$"CacheServer:{section}:Enabled"] = "false";
        var config = new ConfigurationBuilder().AddInMemoryCollection(settings).Build();
        using var service = new ProgramInfoService(config, NullLogger<ProgramInfoService>.Instance,
            new ChannelsStreamBroadcaster(config), new ChannelCatalog(config),
            new EpgStorageService(config, NullLogger<EpgStorageService>.Instance), new BoundaryHandler());

        await service.RefreshEpgAsync(Day, CancellationToken.None);

        Assert.Equal(["深夜 11-14", "日中 11-15", "深夜 11-15"], Titles(service, Day));   // 以前は「深夜 11-15」が 2 つ並んだ
        Assert.Equal(["深夜 11-15", "日中 11-16", "深夜 11-16"], Titles(service, Day.AddDays(1)));
    }

    public void Dispose()
    {
        Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
        try { Directory.Delete(_dir, recursive: true); } catch { }
    }
}
