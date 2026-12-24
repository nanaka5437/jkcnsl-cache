using Microsoft.Extensions.Logging.Abstractions;

namespace jkcnsl_cache.Tests.Upstream;

// 上流の再接続ループ（UpstreamChannelBase）
public class ReconnectLoopTests
{
    private sealed class ScriptedChannel(Func<CancellationToken, Task> connect)
        : UpstreamChannelBase("jk1", NullLogger.Instance)
    {
        protected override Task ConnectAndReceiveAsync(CancellationToken ct) => connect(ct);
    }

    // HttpClient の時間切れは TaskCanceledException になる。停止の指示と取り違えてループを終えない
    [Fact]
    public async Task HttpTimeout_KeepsReconnecting()
    {
        var failed = new TaskCompletionSource();
        var channel = new ScriptedChannel(async _ =>
        {
            await Task.Yield();
            failed.TrySetResult();
            throw new TaskCanceledException("HttpClient.Timeout");
        });

        channel.EnsureRunning();
        await failed.Task.WaitAsync(TimeSpan.FromSeconds(10));
        await Task.Delay(300);
        Assert.True(channel.IsRunning);   // 再接続までの待ちに入っている

        await channel.StopAsync().WaitAsync(TimeSpan.FromSeconds(10));
        Assert.False(channel.IsRunning);
    }

    [Fact]
    public async Task Stop_EndsLoopWhileConnected()
    {
        var connected = new TaskCompletionSource();
        var channel = new ScriptedChannel(ct =>
        {
            connected.TrySetResult();
            return Task.Delay(Timeout.Infinite, ct);
        });

        channel.EnsureRunning();
        await connected.Task.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.True(channel.IsRunning);

        await channel.StopAsync().WaitAsync(TimeSpan.FromSeconds(10));
        Assert.False(channel.IsRunning);
    }
}
