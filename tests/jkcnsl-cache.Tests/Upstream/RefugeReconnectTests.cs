using System.Text;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace jkcnsl_cache.Tests.Upstream;

// 避難所の上流は、つなぐたびに直近 10 件のコメントを送り直してくる
public class RefugeReconnectTests
{
    private static byte[] Chat(string thread, long no) =>
        Encoding.UTF8.GetBytes($$$"""{"chat":{"thread":"{{{thread}}}","no":{{{no}}},"vpos":1,"content":"c{{{no}}}"}}""");

    private static async Task ReceiveAsync(UpstreamChannel channel, string thread, params long[] numbers)
    {
        foreach (var no in numbers)
            await channel.HandleCommentMessageAsync(Chat(thread, no));
    }

    [Fact]
    public async Task CommentsResentOnReconnect_AreDeliveredOnce()
    {
        using var metrics = new MetricsService();
        var channel = new UpstreamChannel("jk10r", "wss://example.invalid/", new ConfigurationBuilder().Build(),
            NullLogger.Instance, metrics);
        var received = new List<string>();
        using var subscription = channel.Subscribe(m => received.Add(Encoding.UTF8.GetString(m.Span)), () => 0);

        await ReceiveAsync(channel, "t1", 1, 2, 3);
        await channel.HandleCommentMessageAsync("""{"ping":{"content":"rf:0"}}"""u8.ToArray());
        await ReceiveAsync(channel, "t1", 2, 3, 4);                                              // 再接続後の送り直し（4 は切断中の新着）
        await channel.HandleCommentMessageAsync("""{"ping":{"content":"rf:0"}}"""u8.ToArray());
        await ReceiveAsync(channel, "t2", 1);                                                    // 日付が変わってスレッドが新しくなった

        var expected = new[] { Chat("t1", 1), Chat("t1", 2), Chat("t1", 3), """{"ping":{"content":"rf:0"}}"""u8.ToArray(),
            Chat("t1", 4), """{"ping":{"content":"rf:0"}}"""u8.ToArray(), Chat("t2", 1) };
        Assert.Equal(expected.Select(Encoding.UTF8.GetString), received);
        Assert.Equal(5, channel.TotalComments);
        Assert.Equal(5, channel.Force);
    }

    // 覚えておくのは直近の分だけ（溜まり続けない）。送り直される 10 件には十分足りる
    [Fact]
    public async Task RemembersOnlyRecentComments()
    {
        using var metrics = new MetricsService();
        var channel = new UpstreamChannel("jk10r", "wss://example.invalid/", new ConfigurationBuilder().Build(),
            NullLogger.Instance, metrics);

        await ReceiveAsync(channel, "t1", Enumerable.Range(1, 1000).Select(i => (long)i).ToArray());
        await ReceiveAsync(channel, "t1", Enumerable.Range(991, 10).Select(i => (long)i).ToArray());

        Assert.Equal(1000, channel.TotalComments);
        Assert.Equal(100, channel.RememberedCommentCount);
    }
}
