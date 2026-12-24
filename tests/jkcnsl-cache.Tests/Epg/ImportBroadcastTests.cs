using System.Net.WebSockets;
using System.Text;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace jkcnsl_cache.Tests.Epg;

// 外部から番組を取り込んだときの、視聴中のクライアントへの配信
public sealed class ImportBroadcastTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "jkcnsl-import-" + Guid.NewGuid().ToString("N"));

    // 送信の途中で onSending を呼び、そこで取り消されたら本物と同じく接続ごと中断する
    private sealed class ViewerWebSocket : WebSocket
    {
        private WebSocketState _state = WebSocketState.Open;
        public List<string> Sent { get; } = [];
        public Action OnSending { get; set; } = () => { };
        public override WebSocketCloseStatus? CloseStatus => null;
        public override string? CloseStatusDescription => null;
        public override string? SubProtocol => null;
        public override WebSocketState State => _state;
        public override void Abort() => _state = WebSocketState.Aborted;
        public override void Dispose() { }
        public override Task CloseAsync(WebSocketCloseStatus status, string? description, CancellationToken ct) => Task.CompletedTask;
        public override Task CloseOutputAsync(WebSocketCloseStatus status, string? description, CancellationToken ct) => Task.CompletedTask;
        public override Task<WebSocketReceiveResult> ReceiveAsync(ArraySegment<byte> buffer, CancellationToken ct) =>
            Task.FromException<WebSocketReceiveResult>(new NotSupportedException());
        public override Task SendAsync(ArraySegment<byte> buffer, WebSocketMessageType type, bool endOfMessage, CancellationToken ct)
        {
            OnSending();
            if (ct.IsCancellationRequested)
            {
                Abort();
                return Task.FromCanceled(ct);
            }
            Sent.Add(Encoding.UTF8.GetString(buffer));
            return Task.CompletedTask;
        }
    }

    [Fact]
    public async Task UploaderDisconnect_DoesNotInterruptViewers()
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["EpgStorage:DbPath"] = Path.Combine(_dir, "epg.db"),
        }).Build();
        var broadcaster = new ChannelsStreamBroadcaster(config);
        var storage = new EpgStorageService(config, NullLogger<EpgStorageService>.Instance);
        using var service = new ProgramInfoService(config, NullLogger<ProgramInfoService>.Instance,
            broadcaster, new ChannelCatalog(config), storage);
        var viewer = new ViewerWebSocket();
        await broadcaster.AddWithInitialAsync(viewer, () => new { type = "snapshot" }, CancellationToken.None);

        // 配信の途中で、取り込み元が接続を切る
        using var uploader = new CancellationTokenSource();
        viewer.OnSending = uploader.Cancel;
        var now = DateTimeOffset.UtcNow;
        var (_, changed) = await service.ImportProgramsAsync("jk1",
            [new EpgProgram("取り込み", now.AddHours(-1), now.AddHours(1), "airwave", null, null)], uploader.Token);

        Assert.True(changed);
        Assert.Equal(WebSocketState.Open, viewer.State);   // 以前は中断され、番組の更新も届かなかった
        Assert.Contains("\"programs\"", viewer.Sent.Last());
    }

    public void Dispose()
    {
        Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
        try { Directory.Delete(_dir, recursive: true); } catch { }
    }
}
