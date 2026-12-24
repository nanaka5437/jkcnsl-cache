using jkcnsl_cache.Nichan;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace jkcnsl_cache.Tests.Sessions;

// 大文字を混ぜたチャンネル名でつないでも、同じチャンネルを使う
public sealed class ChannelKeyCaseTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "jkcnsl-key-" + Guid.NewGuid().ToString("N"));
    private readonly ServiceProvider _services;
    private readonly ChannelManager _channels;

    public ChannelKeyCaseTests()
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["CacheServer:Channels:jk1"] = "nicovideo:ch2646436",
            ["CacheServer:Channels:jk10r"] = "wss://example.invalid/",
            ["CommentStorage:DbPath"] = Path.Combine(_dir, "comments.db"),
            ["EpgStorage:DbPath"] = Path.Combine(_dir, "epg.db"),
        }).Build();
        var services = new ServiceCollection().AddSingleton<IConfiguration>(config).AddLogging();
        foreach (var type in new[]
        {
            typeof(ChannelManager), typeof(NicovideoSearchService), typeof(ChannelCatalog), typeof(ChannelsStreamBroadcaster),
            typeof(LocalStreamConnectionLimiter), typeof(MetricsService), typeof(EpgStorageService), typeof(ProgramInfoService),
            typeof(CommentStorageService), typeof(NichanHttpClient), typeof(NichanBoardService), typeof(NichanBoardCatalog),
            typeof(NichanMomentumService),
        })
            services.AddSingleton(type);
        _services = services.BuildServiceProvider();
        _channels = _services.GetRequiredService<ChannelManager>();
    }

    [Theory]
    [InlineData("jk1", "jk1")]
    [InlineData("JK1", "jk1")]
    [InlineData("CH2646436", "jk1")]
    [InlineData("Jk10", "jk10r")]
    [InlineData("jk10R", "jk10r")]
    [InlineData("JK2", null)]
    public void ResolveChannel_IgnoresCase(string requested, string? expected) =>
        Assert.Equal(expected, _channels.ResolveChannel(requested));

    public void Dispose()
    {
        _services.Dispose();
        Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
        try { Directory.Delete(_dir, recursive: true); } catch { }
    }
}
