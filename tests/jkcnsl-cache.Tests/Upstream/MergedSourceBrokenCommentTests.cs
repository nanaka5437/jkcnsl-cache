using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace jkcnsl_cache.Tests.Upstream;

// 統合ソース（jk{ID}m）は、避難所と 5ch から届いたコメントを書き直して流す
public class MergedSourceBrokenCommentTests
{
    private sealed class FakeSource(string channel) : UpstreamChannelBase(channel, NullLogger.Instance)
    {
        protected override Task ConnectAndReceiveAsync(CancellationToken ct) => Task.Delay(Timeout.Infinite, ct);
        public Task SendAsync(string json) => BroadcastAsync(Encoding.UTF8.GetBytes(json));
    }

    private static async Task WaitUntilAsync(Func<bool> condition)
    {
        for (var i = 0; i < 100 && !condition(); i++)
            await Task.Delay(20);
        Assert.True(condition());
    }

    // 書き直せないコメントが 1 件あっても、そのコメントを飛ばすだけで、続きは流れる
    [Theory]
    [InlineData("""{"chat":{"content":"bad \ud83d","no":2}}""")]   // 片割れのサロゲート
    [InlineData("""{"chat":{"content":"途中で切れた""")]             // JSON として壊れている
    public async Task BrokenComment_DoesNotInterruptOthers(string broken)
    {
        var refuge = new FakeSource("jk1r");
        var nichan = new FakeSource("jk1n");
        var merged = new MergedSourceChannel("jk1m", "thread", "jk1r", "jk1n",
            key => key == "jk1r" ? refuge : nichan, (_, _, _) => { }, _ => { },
            TimeSpan.FromMinutes(1), 100, new ConfigurationBuilder().Build(), NullLogger.Instance, null);
        var received = new ConcurrentQueue<string?>();
        using var subscription = merged.Subscribe(message =>
        {
            using var doc = JsonDocument.Parse(message);
            received.Enqueue(doc.RootElement.GetProperty("chat").GetProperty("content").GetString());
        }, () => 1);
        merged.EnsureRunning();
        await WaitUntilAsync(() => refuge.ClientCount > 0 && nichan.ClientCount > 0);

        await refuge.SendAsync("""{"chat":{"content":"前","no":1}}""");
        await refuge.SendAsync(broken);
        await Task.Delay(300);   // ここで止まると、つなぎ直すまでに届いた分が欠ける
        await nichan.SendAsync("""{"chat":{"content":"5ch","no":1}}""");
        await refuge.SendAsync("""{"chat":{"content":"後","no":3}}""");
        await WaitUntilAsync(() => received.Count >= 3);
        Assert.Equal(["前", "5ch", "後"], received);

        await merged.StopAsync().WaitAsync(TimeSpan.FromSeconds(10));
    }
}
