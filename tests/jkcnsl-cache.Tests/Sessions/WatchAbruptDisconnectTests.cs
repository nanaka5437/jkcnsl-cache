using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Text;
using jkcnsl_cache.Nichan;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace jkcnsl_cache.Tests.Sessions;

// 回線が切れるなど、クライアントが終了の手順を踏まずにいなくなるのは異常ではない
public sealed class WatchAbruptDisconnectTests : IAsyncLifetime
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "jkcnsl-abrupt-" + Guid.NewGuid().ToString("N"));
    private readonly CancellationTokenSource _cts = new(TimeSpan.FromSeconds(10));
    private readonly ServiceProvider _services;
    private readonly ChannelManager _channels;

    public WatchAbruptDisconnectTests()
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["CacheServer:Channels:jk1r"] = "wss://127.0.0.1:1/",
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

    // 以前は WebSocketException のまま抜けて、サーバーのログに「未処理の例外」として残っていた
    [Theory]
    [InlineData(null)]                                                               // 最初のメッセージを待っている間
    [InlineData("""{"type":"startWatching","data":{"room":{"commentable":true}}}""")]   // 応答を返している間
    public async Task AbruptDisconnect_EndsSessionQuietly(string? firstMessage)
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        using var client = new TcpClient { LingerState = new LingerOption(true, 0) };   // 閉じると RST を送る
        await client.ConnectAsync((IPEndPoint)listener.LocalEndpoint, _cts.Token);
        using var server = await listener.AcceptTcpClientAsync(_cts.Token);
        using var ws = WebSocket.CreateFromStream(client.GetStream(), false, null, Timeout.InfiniteTimeSpan);
        if (firstMessage != null)
            await ws.SendAsync(Encoding.UTF8.GetBytes(firstMessage), WebSocketMessageType.Text, true, _cts.Token);
        client.Close();

        using var serverWs = WebSocket.CreateFromStream(server.GetStream(), true, null, Timeout.InfiniteTimeSpan);
        await _channels.HandleWatchSessionAsync("jk1r", serverWs, _cts.Token);

        Assert.False(_cts.IsCancellationRequested);
    }

    public Task InitializeAsync() => Task.CompletedTask;

    public async Task DisposeAsync()
    {
        await _cts.CancelAsync();
        await _services.DisposeAsync();
        try { Directory.Delete(_dir, recursive: true); } catch { }
    }
}
