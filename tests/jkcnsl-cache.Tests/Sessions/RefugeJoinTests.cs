using System.Net.WebSockets;
using System.Text;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace jkcnsl_cache.Tests.Sessions;

// 避難所チャンネルに新しいクライアントがつながるときの、最初のメッセージの送り方
public class RefugeJoinTests
{
    private const string Thread = """{"thread":{"resultcode":0,"thread":"jk10"}}""";
    private const string Comment = """{"chat":{"thread":"jk10","no":1,"content":"参加中に届いたコメント"}}""";

    // 送信内容を記録し、受信は切断まで待つだけの WebSocket
    private sealed class RecordingWebSocket(Action<string> onSend) : WebSocket
    {
        private readonly TaskCompletionSource _closed = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private WebSocketState _state = WebSocketState.Open;
        private readonly List<string> _sent = [];
        public string[] Sent { get { lock (_sent) return _sent.ToArray(); } }

        public override WebSocketCloseStatus? CloseStatus => null;
        public override string? CloseStatusDescription => null;
        public override string? SubProtocol => null;
        public override WebSocketState State => _state;
        public override void Abort() { _state = WebSocketState.Aborted; _closed.TrySetResult(); }
        public override void Dispose() => Abort();
        public override Task CloseAsync(WebSocketCloseStatus status, string? description, CancellationToken ct) =>
            CloseOutputAsync(status, description, ct);
        public override Task CloseOutputAsync(WebSocketCloseStatus status, string? description, CancellationToken ct)
        {
            _state = WebSocketState.Closed;
            _closed.TrySetResult();
            return Task.CompletedTask;
        }
        public override async Task<WebSocketReceiveResult> ReceiveAsync(ArraySegment<byte> buffer, CancellationToken ct)
        {
            await _closed.Task.WaitAsync(ct);
            return new WebSocketReceiveResult(0, WebSocketMessageType.Close, true);
        }
        public override Task SendAsync(ArraySegment<byte> buffer, WebSocketMessageType type, bool endOfMessage, CancellationToken ct)
        {
            var text = Encoding.UTF8.GetString(buffer);
            onSend(text);
            lock (_sent) _sent.Add(text);
            return Task.CompletedTask;
        }
    }

    private static UpstreamChannel CreateChannel(MetricsService metrics)
    {
        var channel = new UpstreamChannel("jk10r", "wss://example.invalid/", new ConfigurationBuilder().Build(),
            NullLogger.Instance, metrics);
        channel.CacheControlMessage(Encoding.UTF8.GetBytes(Thread));
        return channel;
    }

    // 以前は制御メッセージを送り終えてから登録していたので、その間のコメントが届かなかった
    [Fact]
    public async Task CommentArrivingWhileJoining_IsDelivered()
    {
        using var metrics = new MetricsService();
        var channel = CreateChannel(metrics);
        Task? broadcast = null;
        using var ws = new RecordingWebSocket(text =>
        {
            if (text == Thread)
                broadcast ??= channel.BroadcastAsync(Encoding.UTF8.GetBytes(Comment));
        });

        var session = channel.AddClientAndWaitAsync(ws, CancellationToken.None);
        for (var i = 0; i < 100 && ws.Sent.Length < 2; i++)
            await Task.Delay(20);

        Assert.NotNull(broadcast);
        await broadcast.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal([Thread, Comment], ws.Sent);   // 制御メッセージが先

        ws.Abort();
        await session.WaitAsync(TimeSpan.FromSeconds(10));
    }

    // 統合ソースなど、プロセス内の購読者にも同じ制御メッセージを渡す
    [Fact]
    public void Subscriber_ReceivesControlMessages()
    {
        using var metrics = new MetricsService();
        var received = new List<string>();

        using var subscription = CreateChannel(metrics).Subscribe(m => received.Add(Encoding.UTF8.GetString(m.Span)), () => 0);

        Assert.Equal([Thread], received);
    }
}
