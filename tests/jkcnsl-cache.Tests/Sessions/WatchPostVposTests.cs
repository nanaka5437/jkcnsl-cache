using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using jkcnsl_cache.Nichan;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace jkcnsl_cache.Tests.Sessions;

// 投稿の vpos は、/watch の room で伝えた vposBaseTime を基準にクライアントが計算して送ってくる。
// 基準は、上流につながったとき・ローカル待避に切り替わったときに変わる
public sealed class WatchPostVposTests : IAsyncLifetime
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "jkcnsl-watch-" + Guid.NewGuid().ToString("N"));
    private readonly CancellationTokenSource _cts = new(TimeSpan.FromSeconds(60));
    private readonly ServiceProvider _services;
    private readonly ChannelManager _channels;
    private readonly List<Task> _sessions = [];

    public WatchPostVposTests()
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["CacheServer:Channels:jk1r"] = "wss://127.0.0.1:1/",   // つながらない → ローカル待避になる
            ["CacheServer:LocalStream:PostIntervalMilliseconds"] = "0",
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

    private async Task<(WebSocket Ws, DateTimeOffset VposBase)> OpenWatchAsync()
    {
        var ws = await OpenAsync(server => _channels.HandleWatchSessionAsync("jk1r", server, _cts.Token));
        await SendAsync(ws, """{"type":"startWatching","data":{"room":{"commentable":true}}}""");
        var room = await ReceiveUntilAsync(ws, m => m.GetProperty("type").GetString() == "room");
        return (ws, room.GetProperty("data").GetProperty("vposBaseTime").GetDateTimeOffset());
    }

    private async Task WaitForFallbackAsync()
    {
        while (_channels.GetChannelStatus("jk1r").Status != "fallbackLocal")
            await Task.Delay(20, _cts.Token);
    }

    private async Task<int> PostAsync(WebSocket watch, WebSocket comments, int vpos)
    {
        await SendAsync(watch, $$$"""{"type":"postComment","data":{"text":"テスト","vpos":{{{vpos}}}}}""");
        var chat = await ReceiveUntilAsync(comments, m => m.TryGetProperty("chat", out _));
        return chat.GetProperty("chat").GetProperty("vpos").GetInt32();
    }

    [Fact]
    public async Task PostedVpos_FollowsBaseChangedAfterSessionStart()
    {
        // 先に待避中にしておき、その基準をセッションに伝える
        var comments = await OpenAsync(server => _channels.HandleCommentSessionAsync("jk1r", server, _cts.Token));
        await WaitForFallbackAsync();
        var (watch, firstBase) = await OpenWatchAsync();
        Assert.Equal(1000, await PostAsync(watch, comments, 1000));

        // つなぎ直して、待避の基準が変わる
        await Task.Delay(1500);
        await _channels.RestartChannelAsync("jk1r");
        await WaitForFallbackAsync();
        var (_, secondBase) = await OpenWatchAsync();
        Assert.True(secondBase > firstBase);

        // 同じ時刻を指すように直して配信される（以前はクライアントの値のままで、基準の差だけずれていた）
        Assert.Equal(1000 - (int)(secondBase - firstBase).TotalSeconds * 100, await PostAsync(watch, comments, 1000));
    }

    [Theory]
    [InlineData("""{"type":"postComment","data":{"text":"a","vpos":500}}""", """{"type":"postComment","data":{"text":"a","vpos":360500}}""")]
    [InlineData("""{"type":"postComment","data":{"text":"a"}}""", null)]
    [InlineData("""{"type":"postComment","data":{"text":"a","vpos":"500"}}""", null)]
    [InlineData("""{"type":"postComment","data":""", null)]
    [InlineData("""{"type":"postComment","data":{"text":"\ud83d","vpos":500}}""", null)]   // 絵文字の片割れだけ
    public void RebasePostVpos_ShiftsOnlyValidVpos(string json, string? expected)
    {
        // 上流の基準は 1 時間前
        var from = new DateTimeOffset(2026, 12, 24, 5, 0, 0, TimeSpan.FromHours(9));
        var rebased = UpstreamChannelBase.RebasePostVpos(Encoding.UTF8.GetBytes(json), from, from.AddHours(-1));
        Assert.Equal(expected ?? json, Encoding.UTF8.GetString(rebased.Span));
    }

    public Task InitializeAsync() => Task.CompletedTask;

    public async Task DisposeAsync()
    {
        await _cts.CancelAsync();
        await Task.WhenAll(_sessions).WaitAsync(TimeSpan.FromSeconds(10));
        await _services.DisposeAsync();
        try { Directory.Delete(_dir, recursive: true); } catch { }
    }
}
