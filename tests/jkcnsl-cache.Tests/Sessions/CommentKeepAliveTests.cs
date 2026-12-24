using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Text;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;

namespace jkcnsl_cache.Tests.Sessions;

// コメントセッションの維持と切断。実際のサーバー（Kestrel）で、Ping の応答時間を 1 秒に縮めて確かめる
public sealed class CommentKeepAliveTests : IAsyncLifetime
{
    private static readonly TimeSpan PingTimeout = TimeSpan.FromSeconds(1);
    private readonly MetricsService _metrics = new();
    private readonly PushChannel _push = new();
    private readonly LocalStreamChannel _local;
    private WebApplication _app = null!;
    private Uri _address = null!;

    // 上流につながず、テストから直接コメントを流せるチャンネル
    private sealed class PushChannel() : UpstreamChannelBase("jk1", NullLogger.Instance)
    {
        protected override Task ConnectAndReceiveAsync(CancellationToken ct) => Task.Delay(Timeout.Infinite, ct);
        public Task PushAsync(string json) => BroadcastAsync(Encoding.UTF8.GetBytes(json));
    }

    public CommentKeepAliveTests() =>
        _local = new LocalStreamChannel("jk2", new ConfigurationBuilder().Build(), NullLogger.Instance,
            new LocalStreamConnectionLimiter(), _metrics);

    public async Task InitializeAsync()
    {
        var builder = WebApplication.CreateBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        _app = builder.Build();
        _app.UseWebSockets();
        _app.Map("/{channel}", async (HttpContext ctx, string channel) =>
        {
            using var ws = await ctx.WebSockets.AcceptWebSocketAsync(ChannelManager.CreateCommentAcceptContext(PingTimeout));
            UpstreamChannelBase target = channel == "local" ? _local : _push;
            await target.AddClientAndWaitAsync(ws, channel, ctx.RequestAborted);
        });
        await _app.StartAsync();
        _address = new Uri(_app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
    }

    public async Task DisposeAsync()
    {
        await _app.DisposeAsync();
        _metrics.Dispose();
    }

    private Task PublishAsync(string channel, string text) => channel == "local"
        ? _local.PostCommentAsync(Encoding.UTF8.GetBytes($$$"""{"type":"postComment","data":{"text":"{{{text}}}"}}"""), CancellationToken.None)
        : _push.PushAsync($$$"""{"chat":{"content":"{{{text}}}"}}""");

    // 受信するだけのクライアントは、Ping に自動で応答するので切られない
    [Theory]
    [InlineData("push")]
    [InlineData("local")]
    public async Task ReceiveOnlyClient_StaysConnected(string channel)
    {
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        using var client = new ClientWebSocket();
        client.Options.AddSubProtocol("msg.nicovideo.jp#json");
        await client.ConnectAsync(new Uri($"ws://{_address.Authority}/{channel}"), cts.Token);
        var buffer = new byte[4096];
        var receive = client.ReceiveAsync(buffer, cts.Token);

        await Task.Delay(PingTimeout * 4, cts.Token);
        Assert.False(receive.IsCompleted);
        Assert.Equal(WebSocketState.Open, client.State);

        await PublishAsync(channel, "まだつながっている");
        var result = await receive;
        Assert.Contains("まだつながっている", System.Text.RegularExpressions.Regex.Unescape(Encoding.UTF8.GetString(buffer, 0, result.Count)));
    }

    // 応答しなくなった接続（経路の途中で消えたなど）は、枠を占有し続けないよう切る
    [Theory]
    [InlineData("push")]
    [InlineData("local")]
    public async Task UnresponsiveClient_IsDisconnected(string channel)
    {
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        using var tcp = new TcpClient();
        await tcp.ConnectAsync(IPAddress.Loopback, _address.Port, cts.Token);
        var stream = tcp.GetStream();
        await stream.WriteAsync(Encoding.ASCII.GetBytes(
            $"GET /{channel} HTTP/1.1\r\nHost: {_address.Authority}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n" +
            "Sec-WebSocket-Protocol: msg.nicovideo.jp#json\r\n\r\n"), cts.Token);

        // Ping を受け取っても応答せずに読み続け、サーバーが切るのを待つ
        var received = new MemoryStream();
        var buffer = new byte[4096];
        try
        {
            for (int read; (read = await stream.ReadAsync(buffer, cts.Token)) > 0;)
                received.Write(buffer, 0, read);
        }
        catch (IOException) { }

        Assert.StartsWith("HTTP/1.1 101", Encoding.ASCII.GetString(received.ToArray()));
        Assert.Equal(0, channel == "local" ? _local.ClientCount : _push.ClientCount);
    }

    [Theory]
    [InlineData(null, 600)]
    [InlineData("120", 120)]
    [InlineData("5", 30)]
    public void AcceptContext_UsesConfiguredTimeout(string? configured, int expectedSeconds)
    {
        var context = ChannelManager.CreateCommentAcceptContext(ChannelManager.GetCommentIdleTimeout(
            new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["CacheServer:CommentIdleTimeoutSeconds"] = configured,
            }).Build()));

        Assert.Equal("msg.nicovideo.jp#json", context.SubProtocol);
        Assert.Equal(TimeSpan.FromSeconds(expectedSeconds), context.KeepAliveTimeout);
        Assert.Equal(TimeSpan.FromSeconds(30), context.KeepAliveInterval);
    }
}
