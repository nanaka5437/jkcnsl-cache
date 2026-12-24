using System.Net;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace jkcnsl_cache.Tests.Upstream;

// 公式ニコニコ実況: 放送枠は見つかったが、視聴セッションの WebSocket につながらないとき
public class NicovideoConnectFailureTests
{
    // watch ページは WebSocket の URL 入りで返し、WebSocket の接続要求は指定のコードで断る
    private sealed class RejectingHandler(HttpStatusCode status) : HttpMessageHandler
    {
        public TaskCompletionSource ConnectRequested { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            if (request.RequestUri!.Host == "live.nicovideo.jp")
            {
                const string props = """{"site":{"relive":{"webSocketUrl":"wss://a.live2.nicovideo.jp/unama/wsapi/v2/watch/1"}}}""";
                var html = $"""<html><script id="embedded-data" data-props="{WebUtility.HtmlEncode(props)}"></script></html>""";
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
                {
                    RequestMessage = request,
                    Content = new StringContent(html, Encoding.UTF8, "text/html"),
                });
            }
            ConnectRequested.TrySetResult();
            return Task.FromResult(new HttpResponseMessage(status) { RequestMessage = request });
        }
    }

    [Theory]
    [InlineData(HttpStatusCode.ServiceUnavailable, false)]   // 通常の再接続待ち
    [InlineData(HttpStatusCode.Forbidden, true)]             // 1 時間待つ。ウォッチドッグに再起動させない
    public async Task ConnectFailure_FallsBackToLocal(HttpStatusCode status, bool intentionalWait)
    {
        var handler = new RejectingHandler(status);
        using var metrics = new MetricsService();
        var channel = new NicovideoUpstreamChannel("jk1", "ch2646436", new ConfigurationBuilder().Build(),
            NullLogger.Instance, TimeSpan.FromMinutes(30), metrics, handler: handler);

        channel.EnsureRunning();
        await handler.ConnectRequested.Task.WaitAsync(TimeSpan.FromSeconds(10));
        for (var i = 0; i < 50 && (channel.Status != "fallbackLocal" || channel.IsIntentionalFallbackWait != intentionalWait); i++)
            await Task.Delay(20);

        Assert.Equal("fallbackLocal", channel.Status);   // 以前は「running」のまま、投稿も拒否していた
        Assert.Equal(intentionalWait, channel.IsIntentionalFallbackWait);
        var reply = await channel.PostCommentAsync(
            """{"type":"postComment","data":{"text":"テスト","vpos":100}}"""u8.ToArray(), CancellationToken.None);
        using var doc = JsonDocument.Parse(reply);
        Assert.Equal("postCommentResult", doc.RootElement.GetProperty("type").GetString());

        await channel.StopAsync().WaitAsync(TimeSpan.FromSeconds(10));
        Assert.False(channel.IsIntentionalFallbackWait);
    }
}
