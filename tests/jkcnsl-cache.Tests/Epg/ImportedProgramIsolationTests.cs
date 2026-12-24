using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace jkcnsl_cache.Tests.Epg;

// 外部から取り込んだ番組は epg_import_programs に置き、ベースの番組表（epg_programs）には混ぜない
public sealed class ImportedProgramIsolationTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "jkcnsl-epg-" + Guid.NewGuid().ToString("N"));
    private readonly FakeEpgHandler _handler = new();
    private readonly EpgStorageService _storage;
    private readonly ProgramInfoService _service;
    private static readonly DateOnly Day = new(2026, 11, 15);
    private static readonly DateTimeOffset Start = FakeEpgHandler.BroadcastStart(Day);

    public ImportedProgramIsolationTests()
    {
        var settings = new Dictionary<string, string?>
        {
            ["EpgStorage:DbPath"] = Path.Combine(_dir, "epg.db"),
            ["CacheServer:BroadcastTimeZone"] = "Asia/Tokyo",
        };
        foreach (var section in new[] { "AtxProgram", "OujProgram", "Bs4SubChannelProgram", "BsTbsSubChannelProgram", "BsFujiSubChannelProgram" })
            settings[$"CacheServer:{section}:Enabled"] = "false";
        var config = new ConfigurationBuilder().AddInMemoryCollection(settings).Build();
        _storage = new EpgStorageService(config, NullLogger<EpgStorageService>.Instance);
        _service = new ProgramInfoService(config, NullLogger<ProgramInfoService>.Instance,
            new ChannelsStreamBroadcaster(config), new ChannelCatalog(config), _storage, _handler);
    }

    // ベースの番組表だけを読む（取り込んだ番組は重ねない）
    private string[] BaseTitles(string channel) =>
        _storage.QueryPrograms(Start, Start.AddDays(2)).TryGetValue(channel, out var programs)
            ? programs.OrderBy(p => p.StartAt).Select(p => p.Title).ToArray()
            : [];

    private Task ImportAsync(string channel) => _service.ImportProgramsAsync(channel,
        [new EpgProgram("取り込み", Start.AddHours(3), Start.AddHours(4), "airwave", null, null)], CancellationToken.None);

    [Fact]
    public async Task TVerFailure_KeepsBaseProgramsOnly()
    {
        await _service.RefreshEpgAsync(Day, CancellationToken.None);
        await ImportAsync("jk14");

        _handler.FailingTVerAreas.Add(41);
        await _service.RefreshEpgAsync(Day, CancellationToken.None);

        Assert.Equal(["TVer jk14 11-15", "TVer jk14 11-16"], BaseTitles("jk14"));   // 以前は 11-15 が「取り込み」に置き換わって保存された
    }

    // 取得を無効にした（または更新間隔内の）取得元は前回の分を引き継ぐが、そこにも混ぜない
    [Fact]
    public async Task SkippedSource_DoesNotSaveImportedPrograms()
    {
        await _service.RefreshEpgAsync(Day, CancellationToken.None);
        await ImportAsync("jk333");
        await _service.RefreshEpgAsync(Day, CancellationToken.None);

        Assert.Empty(BaseTitles("jk333"));
    }

    public void Dispose()
    {
        _service.Dispose();
        Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
        try { Directory.Delete(_dir, recursive: true); } catch { }
    }
}
