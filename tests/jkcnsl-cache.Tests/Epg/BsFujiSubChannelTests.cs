using System.Text.Json;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace jkcnsl_cache.Tests.Epg;

// BSフジの番組表 JSON（1 日は 4:55〜28:55、翌日の時刻は 24 時以降で書かれる）
public sealed class BsFujiSubChannelTests
{
    private static string Json(params (string Date, (string Title, string Hour, string Minute, string End)[] Programs)[] days) =>
        JsonSerializer.Serialize(new
        {
            days = days.Select(day => new
            {
                date = day.Date,
                info = new[]
                {
                    new
                    {
                        ch = "182",
                        program = day.Programs.Select(p => new
                        {
                            title = p.Title, start_hour = p.Hour, start_min = p.Minute, end_time = p.End, genre_name = "", genre = "",
                        }),
                    },
                },
            }),
        });

    private static DateTimeOffset Jst(int day, int hour, int minute) => new(2026, 12, day, hour, minute, 0, TimeSpan.FromHours(9));

    [Fact]
    public void FirstProgramOfTheDayStartsBeforeFive()
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["CacheServer:BroadcastTimeZone"] = "Asia/Tokyo",
            ["EpgStorage:DbPath"] = Path.Combine(Path.GetTempPath(), "jkcnsl-epg-" + Guid.NewGuid().ToString("N"), "epg.db"),
        }).Build();
        using var service = new ProgramInfoService(config, NullLogger<ProgramInfoService>.Instance,
            new ChannelsStreamBroadcaster(config), new ChannelCatalog(config),
            new EpgStorageService(config, NullLogger<EpgStorageService>.Instance), new FakeEpgHandler());

        var programs = service.ParseBsFujiSubChannelPrograms(
        [
            Json(
                ("20261224", [("朝1", "4", "55", "0525"), ("朝2", "5", "25", "0528"), ("深夜1", "24", "30", "2800"), ("深夜2", "28", "0", "2855")]),
                ("20261225", [("翌朝", "4", "55", "0500")])),
        ], "182");

        // 以前は 4:55 開始の番組が翌日扱いになり、終了より後に始まるとして捨てられていた
        Assert.Equal(
        [
            ("朝1", Jst(24, 4, 55), Jst(24, 5, 25)),
            ("朝2", Jst(24, 5, 25), Jst(24, 5, 28)),
            ("深夜1", Jst(25, 0, 30), Jst(25, 4, 0)),
            ("深夜2", Jst(25, 4, 0), Jst(25, 4, 55)),
            ("翌朝", Jst(25, 4, 55), Jst(25, 5, 0)),
        ], programs.Select(p => (p.Title, p.StartAt, p.EndAt)));
    }
}
