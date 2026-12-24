using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using jkcnsl_cache.Nichan;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace jkcnsl_cache.Tests.Sessions;

// startWatching で commentable=true を送っていないセッションの投稿は、上流に転送しない
public sealed class WatchPostRejectionTests : IAsyncLifetime
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "jkcnsl-reject-" + Guid.NewGuid().ToString("N"));
    private readonly CancellationTokenSource _cts = new(TimeSpan.FromSeconds(10));
    private readonly TcpListener _upstream = new(IPAddress.Loopback, 0);   // 接続は受けるが何も返さない（待避に切り替わらない）
    private readonly ServiceProvider _services;
    private readonly ChannelManager _channels;
    private readonly List<Task> _sessions = [];

    public WatchPostRejectionTests()
    {
        _upstream.Start();
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["CacheServer:Channels:jk1r"] = $"wss://127.0.0.1:{((IPEndPoint)_upstream.LocalEndpoint).Port}/",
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

    // サーバーの処理につながった WebSocket を返す
    private async Task<WebSocket> OpenAsync(Func<WebSocket, Task> serve)
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var client = new TcpClient();
        await client.ConnectAsync((IPEndPoint)listener.LocalEndpoint, _cts.Token);
        var server = await listener.AcceptTcpClientAsync(_cts.Token);
        _sessions.Add(serve(WebSocket.CreateFromStream(server.GetStream(), true, null, Timeout.InfiniteTimeSpan)));
        return WebSocket.CreateFromStream(client.GetStream(), false, null, Timeout.InfiniteTimeSpan);
    }

    private async Task<JsonElement> ReceiveUntilAsync(WebSocket ws, Func<JsonElement, bool> match)
    {
        var buffer = new byte[16384];
        while (true)
        {
            var result = await ws.ReceiveAsync(buffer, _cts.Token);
            Assert.Equal(WebSocketMessageType.Text, result.MessageType);
            var json = JsonDocument.Parse(buffer.AsMemory(0, result.Count)).RootElement;
            if (match(json)) return json;
        }
    }

    private Task SendAsync(WebSocket ws, string json) =>
        ws.SendAsync(Encoding.UTF8.GetBytes(json), WebSocketMessageType.Text, true, _cts.Token);

    // 以前は何も返さず、クライアントには投稿が消えたように見えていた
    [Fact]
    public async Task PostWithoutCommentable_IsAnsweredWithError()
    {
        var ws = await OpenAsync(server => _channels.HandleWatchSessionAsync("jk1r", server, _cts.Token));
        await SendAsync(ws, """{"type":"startWatching","data":{"room":{"commentable":false}}}""");
        await ReceiveUntilAsync(ws, m => m.GetProperty("type").GetString() == "room");

        await SendAsync(ws, """{"type":"postComment","data":{"text":"テスト","vpos":0}}""");
        var reply = await ReceiveUntilAsync(ws, _ => true);

        Assert.Equal("error", reply.GetProperty("type").GetString());
        Assert.Equal("COMMENT_POST_NOT_ALLOWED", reply.GetProperty("data").GetProperty("code").GetString());
    }

    public Task InitializeAsync() => Task.CompletedTask;

    public async Task DisposeAsync()
    {
        await _cts.CancelAsync();
        await Task.WhenAll(_sessions).WaitAsync(TimeSpan.FromSeconds(10));
        await _services.DisposeAsync();
        _upstream.Stop();
        try { Directory.Delete(_dir, recursive: true); } catch { }
    }
}
