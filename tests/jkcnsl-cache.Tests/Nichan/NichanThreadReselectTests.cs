using System.Net;
using System.Text;
using jkcnsl_cache.Nichan;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace jkcnsl_cache.Tests.Nichan;

// 5ch チャンネル: 追跡から外れたスレが、すぐまた選ばれたとき（勢いの順位が前後したときなど）
public class NichanThreadReselectTests
{
    private static readonly long KeyA = DateTimeOffset.UtcNow.AddMinutes(-30).ToUnixTimeSeconds();
    private static readonly long KeyB = KeyA + 1;
    private readonly string _postedAt = DateTimeOffset.UtcNow.ToOffset(TimeSpan.FromHours(9))
        .ToString("yyyy/MM/dd'(日) 'HH:mm:ss.ff");
    private readonly List<string> _received = [];
    private volatile string _listed = "A";       // スレ一覧に載っているスレ
    private volatile string _newRes = "";        // A に増えたレス

    private sealed class RoutingHandler(Func<string, string> body) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct) =>
            Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                RequestMessage = request,
                Content = new ByteArrayContent(NichanDatParser.ShiftJis.GetBytes(body(request.RequestUri!.AbsolutePath))),
            });
    }

    private string Respond(string path)
    {
        if (path.EndsWith("subject.txt", StringComparison.Ordinal))
            return _listed == "A" ? $"{KeyA}.dat<>A (3)\n" : $"{KeyB}.dat<>B (2)\n";
        string Res(string text, string title = "") => $"名無し<>sage<>{_postedAt} ID:x<>{text}<>{title}\n";
        return path.Contains($"{KeyA}.dat", StringComparison.Ordinal)
            ? Res("A1", "A") + Res("A2") + Res("A3") + (_newRes.Length > 0 ? Res(_newRes) : "")
            : Res("B1", "B") + Res("B2");
    }

    private int Count(string text)
    {
        lock (_received) return _received.Count(m => m.Contains($"\"content\":\"{text}\"", StringComparison.Ordinal));
    }

    private async Task WaitForAsync(string text)
    {
        for (var i = 0; i < 200 && Count(text) == 0; i++)
            await Task.Delay(50);
        Assert.Equal(1, Count(text));
    }

    [Fact]
    public async Task ReselectedThread_ContinuesWithoutRepeating()
    {
        var options = new NichanOptions
        {
            Enabled = true, MaxThreadsPerChannel = 1,
            SubjectInterval = TimeSpan.FromMilliseconds(300), DatInterval = TimeSpan.FromMilliseconds(50),
            InitialBacklog = TimeSpan.FromSeconds(30), PlaybackDelay = TimeSpan.Zero,
            HostMinInterval = TimeSpan.Zero, MaxConcurrentRequests = 2, BlockedWait = TimeSpan.FromMinutes(60),
            MaxCommentLength = 120, MaxLines = 4,
        };
        var http = new NichanHttpClient(options, new RoutingHandler(Respond), NullLogger<NichanHttpClient>.Instance);
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["CacheServer:Nichan:Boards:jk1:0:Board"] = "https://sora.5ch.io/livetx/",
        }).Build();
        var channel = new NichanUpstreamChannel("jk1n", "", http,
            new NichanBoardService(http, NullLogger<NichanBoardService>.Instance),
            new NichanBoardCatalog(config, NullLogger<NichanBoardCatalog>.Instance), null, config, NullLogger.Instance, null);
        using var subscription = channel.Subscribe(
            m => { lock (_received) _received.Add(Encoding.UTF8.GetString(m.Span)); }, () => 1);
        channel.EnsureRunning();

        await WaitForAsync("A3");
        _listed = "B";
        await WaitForAsync("B2");
        _newRes = "A4";              // 外れている間に付いたレス
        _listed = "A";
        await WaitForAsync("A4");
        await channel.StopAsync();

        Assert.Equal([1, 1, 1, 1], new[] { "A2", "A3", "B2", "A4" }.Select(Count));   // 以前は A2 と A3 が 2 回流れた
    }
}
