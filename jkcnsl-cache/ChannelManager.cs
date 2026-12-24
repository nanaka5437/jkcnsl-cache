using System.Collections.Concurrent;
using System.Net;
using System.Net.Http;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using jkcnsl_cache.Nichan;

namespace jkcnsl_cache;

public class ChannelManager
{
    private readonly IConfiguration _config;
    private readonly ILogger<ChannelManager> _logger;
    private readonly ILoggerFactory _loggerFactory;
    private readonly NicovideoSearchService _searchService;
    private readonly LocalStreamConnectionLimiter _localStreamLimiter;
    private readonly ChannelCatalog _channelCatalog;
    private readonly MetricsService _metrics;
    private readonly CommentStorageService _commentStorage;
    private readonly NichanHttpClient _nichanHttp;
    private readonly NichanBoardService _nichanBoards;
    private readonly NichanBoardCatalog _nichanCatalog;
    private readonly NichanMomentumService _nichanMomentum;
    private readonly ProgramInfoService _programInfo;
    private readonly ConcurrentDictionary<string, UpstreamChannelBase> _channels = new();
    // upstreamValue -> それを共有するチャンネルキー群（エイリアス集計用）。
    // GetViewerCount 呼び出しのたびに _channels 全体を線形スキャンするのを避けるため、
    // チャンネル作成時（GetOrCreateChannel）にのみ登録し、参照はここから行う。
    private readonly ConcurrentDictionary<string, ConcurrentDictionary<string, byte>> _channelsByUpstreamValue = new(StringComparer.Ordinal);

    private static readonly HttpClient _watchScrapeClient = CreateWatchScrapeClient();
    private static HttpClient CreateWatchScrapeClient()
    {
        var client = new HttpClient(new SocketsHttpHandler
        {
            PooledConnectionLifetime = TimeSpan.FromMinutes(5),
            AutomaticDecompression = System.Net.DecompressionMethods.All,
            UseCookies = false,
        });
        client.Timeout = TimeSpan.FromSeconds(10);
        client.DefaultRequestHeaders.Add("User-Agent", "Mozilla/5.0");
        client.DefaultRequestHeaders.Add("Accept", "*/*");
        return client;
    }

    public ChannelManager(IConfiguration config, ILogger<ChannelManager> logger, ILoggerFactory loggerFactory,
        NicovideoSearchService searchService, LocalStreamConnectionLimiter localStreamLimiter,
        ChannelCatalog channelCatalog, MetricsService metrics, CommentStorageService commentStorage,
        NichanHttpClient nichanHttp, NichanBoardService nichanBoards, NichanBoardCatalog nichanCatalog,
        ProgramInfoService programInfo, NichanMomentumService nichanMomentum)
    {
        _nichanMomentum = nichanMomentum;
        _programInfo = programInfo;
        _nichanHttp = nichanHttp;
        _nichanBoards = nichanBoards;
        _nichanCatalog = nichanCatalog;
        _config = config;
        _logger = logger;
        _loggerFactory = loggerFactory;
        _searchService = searchService;
        _localStreamLimiter = localStreamLimiter;
        _channelCatalog = channelCatalog;
        _metrics = metrics;
        _commentStorage = commentStorage;
    }

    public DateTimeOffset? GetChannelScheduled(string channel) =>
        ResolveChannel(channel) is { } canonical && _channels.TryGetValue(canonical, out var ch)
            ? ch.ScheduledStartUtc
            : null;

    public bool IsChannelScheduled(string channel) =>
        ResolveChannel(channel) is { } canonical && _channels.TryGetValue(canonical, out var ch) && ch.IsScheduled;

    public (string Status, string? StatusText) GetChannelStatus(string channel)
    {
        var canonical = ResolveChannel(channel);
        if (canonical == null || !_channels.TryGetValue(canonical, out var ch))
            return ("idle", null);
        return (ch.Status, ch.StatusText);
    }

    public bool IsKnownChannel(string channel) =>
        ResolveChannel(channel) != null;

    public bool IsConfiguredChannel(string channel) =>
        !string.IsNullOrEmpty(GetUpstreamValue(channel));

    // 設定上の上流値。統合ソース（jk{ID}m）は設定に書かず、避難所と 5ch が揃っていれば自動で使える
    private string? GetUpstreamValue(string channel)
    {
        var value = _config[$"CacheServer:Channels:{channel}"];
        if (!string.IsNullOrEmpty(value)) return value;
        return TryGetMergedSources(channel, out _, out _, out _) ? MergedValue : null;
    }

    private const string MergedValue = "merged:";

    // jk{ID}m → 避難所 jk{ID}r と 5ch jk{ID}n。避難所が WebSocket の避難所（ローカルストリーム等ではない）で、
    // 5ch も設定されているときだけ統合ソースを用意する
    private bool TryGetMergedSources(string channel, out string threadId, out string refugeKey, out string nichanKey)
    {
        threadId = refugeKey = nichanKey = "";
        if (!_config.GetValue("CacheServer:MergedSource:Enabled", true)) return false;
        if (!Regex.IsMatch(channel, @"^jk\d+m$", RegexOptions.CultureInvariant)) return false;
        threadId = channel[..^1];
        refugeKey = threadId + "r";
        nichanKey = threadId + "n";
        var refugeValue = _config[$"CacheServer:Channels:{refugeKey}"];
        var nichanValue = _config[$"CacheServer:Channels:{nichanKey}"];
        return refugeValue != null &&
               (refugeValue.StartsWith("wss://", StringComparison.Ordinal) ||
                refugeValue.StartsWith("ws://", StringComparison.Ordinal)) &&
               IsNichanValue(nichanValue);
    }

    // チャンネルの取得（作成・開始）と停止判定を直列にするロック。
    // これがないと「受信者 0 を確認 → 削除・停止」の間に新しいセッションが古いインスタンスを受け取り、
    // 止まったチャンネルにつながったり、_channels に無いインスタンスが動き続けたりする
    private readonly object _lifecycleLock = new();

    // チャンネルを取得して動かし、参照を 1 つ持つ。使い終わったら ReleaseChannel で返す。
    // 参照を持っている間は ReleaseIfIdle で止められない
    private UpstreamChannelBase AcquireChannel(string key, string upstreamValue)
    {
        lock (_lifecycleLock)
        {
            var upstream = GetOrCreateChannel(key, upstreamValue);
            upstream.AddSessionRef();
            upstream.EnsureRunning();
            return upstream;
        }
    }

    // AcquireChannel で得た参照を返す。stopIfIdle なら、受信者も参照もなくなったチャンネルを止める
    private void ReleaseChannel(string key, UpstreamChannelBase upstream, bool stopIfIdle)
    {
        lock (_lifecycleLock) upstream.ReleaseSessionRef();
        if (stopIfIdle) ReleaseIfIdle(key);
    }

    // 統合ソースが元ソースを使うときの取得（なければ作って動かす）。参照を 1 つ持つ
    private UpstreamChannelBase AcquireSourceChannel(string key) =>
        AcquireChannel(key, GetUpstreamValue(key) ?? "");

    // 受信者も購読者も参照もなくなった通常チャンネルを止める（監視専用チャンネルは止めない）
    private void ReleaseIfIdle(string key)
    {
        UpstreamChannelBase? stopped = null;
        lock (_lifecycleLock)
        {
            if (_channels.TryGetValue(key, out var upstream) &&
                upstream.ClientCount == 0 && upstream.SessionRefs == 0 && !upstream.IsMonitored &&
                _channels.TryRemove(new KeyValuePair<string, UpstreamChannelBase>(key, upstream)))
                stopped = upstream;
        }
        if (stopped != null)
            _ = stopped.StopAsync();
    }

    public async Task HandleWatchSessionAsync(string channel, WebSocket ws, CancellationToken ct)
    {
        _metrics.WatchConnected();
        string? canonical = null;
        // 初期応答（room）を返すまでの間だけ持つ参照。watch セッション自体は受信者に数えないので、
        // その後は投稿のたびにチャンネルを引き直す（コメント接続のつなぎ直しでインスタンスが替わることがある）
        UpstreamChannelBase? handshakeUpstream = null;
        try
        {
            canonical = ResolveChannel(channel)!;
            var upstreamValue = GetUpstreamValue(canonical)!;
            var isLocalStream = IsLocalStreamValue(upstreamValue);
            var publicBase = (_config["CacheServer:PublicBaseUrl"] ?? "ws://localhost:5000").TrimEnd('/');
            var commentUri = $"{publicBase}/comment/{channel}";
            var watchKeepIntervalSec = Math.Max(5,
                _config.GetValue<int>("CacheServer:WatchKeepIntervalSeconds", 30));
            var watchIdleTimeoutSec = Math.Max(watchKeepIntervalSec * 2,
                _config.GetValue<int>("CacheServer:WatchIdleTimeoutSeconds", 90));
            var watchIdleTimeout = TimeSpan.FromSeconds(watchIdleTimeoutSec);
            var upstream = handshakeUpstream = AcquireChannel(canonical, upstreamValue);
            var threadId = upstream.GetDownstreamThreadId(channel);
            // 上流の実際の vposBaseTime があればそれを使う（vpos 計算が正確になる）
            var sessionVposBase = GetRoomVposBase(upstream) ?? TruncateToSeconds(DateTimeOffset.UtcNow);
            var vposBase = sessionVposBase.UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ss+00:00");
            var now = DateTimeOffset.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffzzz");

            // startWatching を受け取り commentable / cookie を確認する
            var buf = new byte[4096];
            bool commentable = false;
            string? clientCookie = null;
            DateTimeOffset lastLocalPostUtc = DateTimeOffset.MinValue;
            var localUserId = $"local-{Random.Shared.NextInt64(0x100000000L):x8}";
            var localPostInterval = TimeSpan.FromMilliseconds(Math.Max(0,
                _config.GetValue<int>("CacheServer:LocalStream:PostIntervalMilliseconds", 1000)));
            // ニコニコへの投稿は1セッション内でも一定の間隔を空ける（IP BAN防止）
            var nicovideoPostInterval = TimeSpan.FromMilliseconds(Math.Max(0,
                _config.GetValue<int>("CacheServer:NicovideoPostIntervalMilliseconds", 500)));
            DateTimeOffset lastNicovideoPostUtc = DateTimeOffset.MinValue;
            const int maxWatchMessageBytes = 65536;
            try
            {
                using var initStream = new MemoryStream();
                while (true)
                {
                    var r = await ReceiveWatchAsync(ws, buf, watchIdleTimeout, ct);
                    if (r.MessageType == WebSocketMessageType.Close)
                    {
                        await UpstreamChannelBase.CloseQuietlyAsync(ws, WebSocketCloseStatus.NormalClosure, "");
                        return;
                    }
                    if (r.MessageType != WebSocketMessageType.Text)
                    {
                        initStream.SetLength(0);
                        if (r.EndOfMessage) break;
                        continue;
                    }
                    if (initStream.Length + r.Count > maxWatchMessageBytes)
                    {
                        _logger.LogWarning("[{Ch}] watch 初期メッセージサイズ上限超過のため切断します", channel);
                        await UpstreamChannelBase.CloseQuietlyAsync(ws, WebSocketCloseStatus.MessageTooBig, "message too big");
                        return;
                    }
                    initStream.Write(buf, 0, r.Count);
                    if (r.EndOfMessage) break;
                }
                if (initStream.Length > 0)
                {
                    try
                    {
                        using var doc = JsonDocument.Parse(initStream.GetBuffer().AsMemory(0, (int)initStream.Length));
                        if (doc.RootElement.TryGetProperty("data", out var data))
                        {
                            if (data.TryGetProperty("room", out var room) &&
                                room.TryGetProperty("commentable", out var cp) &&
                                (cp.ValueKind == JsonValueKind.True || cp.ValueKind == JsonValueKind.False))
                                commentable = cp.GetBoolean();
                            if (data.TryGetProperty("cookie", out var ck) && ck.ValueKind == JsonValueKind.String)
                                clientCookie = ck.GetString();
                        }
                    }
                    catch { }
                }
            }
            catch (TimeoutException)
            {
                _logger.LogDebug("[{Ch}] watch初期メッセージ未受信のため切断します: timeoutSeconds={T}",
                    channel, watchIdleTimeoutSec);
                return;
            }
            catch (OperationCanceledException) { return; }

            // seat → serverTime → room の順に応答
            var initialCommentable = commentable || isLocalStream || upstream.IsLocalFallbackActive;

            _logger.LogDebug("[{Ch}] watch接続 commentable={C} vposBase={V}",
                channel, initialCommentable, vposBase);
            await SendTextAsync(ws, $$$"""{"type":"seat","data":{"keepIntervalSec":{{{watchKeepIntervalSec}}}}}""", ct);
            await SendTextAsync(ws, $$$"""{"type":"serverTime","data":{"currentMs":"{{{now}}}"}}""", ct);
            await SendTextAsync(ws,
                $$$"""{"type":"room","data":{"messageServer":{"uri":"{{{commentUri}}}"},"threadId":"{{{threadId}}}","yourPostKey":"","vposBaseTime":"{{{vposBase}}}"}}""",
                ct);

            // 以降は upstream を使わない（投稿ごとに AcquireChannel で引き直す）。
            // 止めるかどうかの判断はセッション終了時の ReleaseIfIdle に任せる
            ReleaseChannel(canonical, upstream, stopIfIdle: false);
            handshakeUpstream = null;

            // メッセージループ: keepSeat は生存確認、postComment は上流に転送
            try
            {
                using var msgStream = new MemoryStream();
                while (ws.State == WebSocketState.Open)
                {
                    var result = await ReceiveWatchAsync(ws, buf, watchIdleTimeout, ct);
                    if (result.MessageType == WebSocketMessageType.Close) break;
                    if (result.MessageType != WebSocketMessageType.Text)
                    {
                        msgStream.SetLength(0);
                        continue;
                    }
                    if (msgStream.Length + result.Count > maxWatchMessageBytes)
                    {
                        _logger.LogWarning("[{Ch}] watch メッセージサイズ上限超過のため切断します", channel);
                        await UpstreamChannelBase.CloseQuietlyAsync(ws, WebSocketCloseStatus.MessageTooBig, "message too big");
                        break;
                    }
                    msgStream.Write(buf, 0, result.Count);
                    if (!result.EndOfMessage) continue;

                    var msgLen = (int)msgStream.Length;
                    var msgBytes = msgStream.GetBuffer();
                    msgStream.SetLength(0);

                    string? msgType = null;
                    try
                    {
                        using var doc = System.Text.Json.JsonDocument.Parse(msgBytes.AsMemory(0, msgLen));
                        if (doc.RootElement.TryGetProperty("type", out var tp))
                            msgType = tp.GetString();
                    }
                    catch { }

                    if (msgType == "keepSeat")
                        continue;

                    if (msgType == "postComment")
                    {
                        _metrics.RecordPostAttempt();
                        // セッション開始時のインスタンスを使い続けると、コメント接続がつなぎ直されて
                        // チャンネルが作り直されたあと、止まった古いインスタンスへ投稿してしまう
                        var postUpstream = AcquireChannel(canonical, upstreamValue);
                        try
                        {
                            var isLocalPostTarget = isLocalStream || postUpstream.IsLocalFallbackActive;
                            if (isLocalPostTarget && DateTimeOffset.UtcNow - lastLocalPostUtc < localPostInterval)
                            {
                                await ws.SendAsync(
                                    "{\"type\":\"error\",\"data\":{\"code\":\"POST_TOO_FAST\"}}"u8.ToArray(),
                                    WebSocketMessageType.Text, true, ct);
                                _metrics.RecordPostResult("POST_TOO_FAST");
                                continue;
                            }
                            if (!isLocalPostTarget && DateTimeOffset.UtcNow - lastNicovideoPostUtc < nicovideoPostInterval)
                            {
                                await ws.SendAsync(
                                    "{\"type\":\"error\",\"data\":{\"code\":\"POST_TOO_FAST\"}}"u8.ToArray(),
                                    WebSocketMessageType.Text, true, ct);
                                _metrics.RecordPostResult("POST_TOO_FAST");
                                continue;
                            }

                            if (!commentable && !isLocalPostTarget)
                            {
                                _logger.LogWarning("[{Ch}] commentable=false のため投稿を拒否", channel);
                                await ws.SendAsync(
                                    "{\"type\":\"error\",\"data\":{\"code\":\"COMMENT_POST_NOT_ALLOWED\"}}"u8.ToArray(),
                                    WebSocketMessageType.Text, true, ct);
                                _metrics.RecordPostResult("COMMENT_POST_NOT_ALLOWED");
                                continue;
                            }

                            // クライアントの vpos は room で伝えた基準で計算されている。その後に上流の基準が分かった・
                            // 変わったとき（最初の視聴者は上流につながる前に room を受け取る）は、ずれを直してから投稿する
                            ReadOnlyMemory<byte> postBody = msgBytes.AsMemory(0, msgLen);
                            if (GetRoomVposBase(postUpstream) is { } currentVposBase)
                                postBody = UpstreamChannelBase.RebasePostVpos(postBody, sessionVposBase, currentVposBase);

                            ReadOnlyMemory<byte> response;
                            var watchTarget = postUpstream.WatchTarget;
                            if (!isLocalPostTarget && !string.IsNullOrEmpty(clientCookie) && !string.IsNullOrEmpty(watchTarget))
                            {
                                // per-client NicoNico セッション経由で投稿
                                _logger.LogDebug("[{Ch}] per-client投稿: target={T}", channel, watchTarget);
                                response = await PostViaNicovideoAsync(
                                    watchTarget, clientCookie, postBody, _logger, channel, ct);
                            }
                            else
                            {
                                // 共有 upstream セッション経由で投稿（NX-Jikkyo 等）
                                var postJson = isLocalPostTarget
                                    ? AddLocalUserId(postBody, localUserId)
                                    : postBody;
                                response = await postUpstream.PostCommentAsync(postJson, ct);
                            }
                            if (isLocalPostTarget)
                                lastLocalPostUtc = DateTimeOffset.UtcNow;
                            else
                                lastNicovideoPostUtc = DateTimeOffset.UtcNow;

                            _metrics.RecordPostResult(ParsePostResultCode(response));
                            _logger.LogDebug("[{Ch}] postComment応答: {R}", channel,
                                Encoding.UTF8.GetString(response.Span));
                            await ws.SendAsync(response, WebSocketMessageType.Text, true, ct);
                        }
                        finally
                        {
                            ReleaseChannel(canonical, postUpstream, stopIfIdle: false);
                        }
                    }
                }
            }
            catch (TimeoutException)
            {
                _logger.LogDebug("[{Ch}] watch無通信タイムアウトのため切断します: timeoutSeconds={T}",
                    channel, watchIdleTimeoutSec);
            }
            catch (OperationCanceledException) { }
            catch (WebSocketException) { }
            catch (InvalidOperationException) { }

            await UpstreamChannelBase.CloseQuietlyAsync(ws, WebSocketCloseStatus.NormalClosure, "");
        }
        // 最初のやり取りの途中で回線が切れた場合。よくあることなので、未処理の例外としてログに残さない
        catch (WebSocketException) { }
        catch (OperationCanceledException) { }
        finally
        {
            _metrics.WatchDisconnected();
            // 初期応答の途中で終わった場合は、ここで参照を返す
            if (canonical != null && handshakeUpstream != null)
                ReleaseChannel(canonical, handshakeUpstream, stopIfIdle: false);
            // /watch だけつないで /comment に来なかった場合も、開始したチャンネルを残さない
            // （統合ソースが残ると、元の 5ch・避難所を購読したまま取得を続けてしまう）
            if (canonical != null) ReleaseIfIdle(canonical);
        }
    }

    // room で伝える vposBaseTime。伝える形式に合わせて秒単位にそろえる
    private static DateTimeOffset? GetRoomVposBase(UpstreamChannelBase upstream) =>
        upstream.VposBaseTime is { } time ? TruncateToSeconds(time) : null;

    private static DateTimeOffset TruncateToSeconds(DateTimeOffset time) =>
        DateTimeOffset.FromUnixTimeSeconds(time.ToUnixTimeSeconds());

    private static async Task<WebSocketReceiveResult> ReceiveWatchAsync(
        WebSocket ws, byte[] buffer, TimeSpan idleTimeout, CancellationToken ct)
    {
        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeoutCts.CancelAfter(idleTimeout);
        try
        {
            return await ws.ReceiveAsync(buffer, timeoutCts.Token);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new TimeoutException();
        }
    }

    private static readonly TimeSpan CommentPingInterval = TimeSpan.FromSeconds(30);

    // コメントセッションの受け入れ設定。通信経路の途中で消えた接続を見つけるため、定期的に Ping を送り、
    // CommentIdleTimeoutSeconds の間応答がなければ切る。
    // 「何も送ってこない」ことを理由に切ると、受信するだけの正常なクライアントまで定期的に切れてしまう
    public WebSocketAcceptContext CreateCommentAcceptContext() => CreateCommentAcceptContext(GetCommentIdleTimeout(_config));

    internal static TimeSpan GetCommentIdleTimeout(IConfiguration config) =>
        TimeSpan.FromSeconds(Math.Max(30, config.GetValue("CacheServer:CommentIdleTimeoutSeconds", 600)));

    internal static WebSocketAcceptContext CreateCommentAcceptContext(TimeSpan timeout) => new()
    {
        SubProtocol = "msg.nicovideo.jp#json",
        KeepAliveInterval = timeout < CommentPingInterval ? timeout : CommentPingInterval,
        KeepAliveTimeout = timeout,
    };

    public async Task HandleCommentSessionAsync(string channel, WebSocket ws, CancellationToken ct)
    {
        _metrics.CommentConnected();
        string? canonical = null;
        UpstreamChannelBase? upstream = null;
        try
        {
            canonical = ResolveChannel(channel)!;
            var upstreamValue = GetUpstreamValue(canonical) ?? "";
            // セッションの間ずっと参照を持つ。クライアントとして登録されるまでの間
            // （初期メッセージの送信中など）に、ほかのセッションの終了で止められないようにする
            upstream = AcquireChannel(canonical, upstreamValue);

            await upstream.AddClientAndWaitAsync(ws, channel, ct);
        }
        finally
        {
            _metrics.CommentDisconnected();
            // 監視専用チャンネルは停止しない。クライアントが全員切断した通常チャンネルは停止
            // （セッションが例外で終わったときも止め損ねないよう finally で行う）
            if (canonical != null && upstream != null)
                ReleaseChannel(canonical, upstream, stopIfIdle: true);
            else if (canonical != null)
                ReleaseIfIdle(canonical);
        }
    }

    // watchdog 用: 監視中チャンネルのうち、ローカル待避が一定時間続いているものを検出するためのスナップショット
    public IReadOnlyList<(string Channel, string Status, DateTimeOffset? FallbackSinceUtc, bool IsScheduled, bool IsIntentionalFallbackWait)> GetMonitoredChannelFallbackStates() =>
        _channels
            .Where(kv => kv.Value.IsMonitored)
            .Select(kv => (kv.Key, kv.Value.Status, kv.Value.LocalFallbackSinceUtc, kv.Value.IsScheduled, kv.Value.IsIntentionalFallbackWait))
            .ToArray();

    // watchdog 用: fallbackLocal に固まって復帰しないチャンネルを強制再起動する
    public Task RestartChannelAsync(string channel) =>
        _channels.TryGetValue(channel, out var ch) ? ch.RestartAsync() : Task.CompletedTask;

    public void StartMonitoring(string channel)
    {
        var canonical = ResolveChannel(channel);
        if (canonical == null) return;
        var upstreamValue = GetUpstreamValue(canonical);
        if (string.IsNullOrEmpty(upstreamValue)) return;
        lock (_lifecycleLock)
        {
            var upstream = GetOrCreateChannel(canonical, upstreamValue);
            upstream.IsMonitored = true;
            upstream.EnsureRunning();
        }
    }

    public (bool Running, string Type, string? CurrentTarget, int Force, int Viewers, long TotalComments, long LastResNo) GetChannelFullStats(string channel)
    {
        var canonical = ResolveChannel(channel) ?? channel;
        var upstreamValue = GetUpstreamValue(canonical) ?? "";
        var type = upstreamValue switch
        {
            _ when upstreamValue.StartsWith("nicovideo:ch", StringComparison.Ordinal) => "公式",
            "nicovideo:" => "非公式",
            _ when IsLocalStreamValue(upstreamValue) => "ローカル",
            _ when IsNichanValue(upstreamValue) => "5ch",
            MergedValue => "統合",
            _ when upstreamValue.StartsWith("wss://", StringComparison.Ordinal) ||
                   upstreamValue.StartsWith("ws://", StringComparison.Ordinal) => "避難所",
            _ => "-"
        };
        if (!_channels.TryGetValue(canonical, out var ch))
            return (false, type, null, GetForce(canonical, upstreamValue, null), 0, 0, 0);
        var viewers = GetViewerCount(canonical, upstreamValue, ch);
        return (ch.IsRunning, type, ch.CurrentTarget, GetForce(canonical, upstreamValue, ch), viewers, ch.TotalComments, ch.LastResNo);
    }

    public (int Force, int Viewers, long TotalComments, long LastResNo) GetChannelStats(string channel)
    {
        var canonical = ResolveChannel(channel) ?? channel;
        var upstreamValue = GetUpstreamValue(canonical);
        if (!_channels.TryGetValue(canonical, out var ch))
            return (GetForce(canonical, upstreamValue, null), 0, 0, 0);
        var viewers = GetViewerCount(canonical, upstreamValue, ch);
        return (GetForce(canonical, upstreamValue, ch), viewers, ch.TotalComments, ch.LastResNo);
    }

    // 勢い（直近 1 分のコメント数）。5ch ソースはコメント受信者がいる間しか dat を取得しないので、
    // 受信者がいないときは subject.txt のレス数の増え方から求めた値（NichanMomentumService）を返す。
    // 受信者が来た直後も、配信数が 1 分ぶんたまるまでは同じ値を返す（接続した瞬間に勢いが 0 へ落ちないように）。
    private int GetForce(string canonical, string? upstreamValue, UpstreamChannelBase? channel)
    {
        if (IsNichanValue(upstreamValue) &&
            (channel == null || channel.ClientCount == 0 || channel is NichanUpstreamChannel { IsForceReady: false }))
            return _nichanMomentum.GetForce(canonical);
        return channel?.Force ?? 0;
    }

    private static bool IsSharedUpstreamAliasTarget(string? upstreamValue)
    {
        if (string.IsNullOrEmpty(upstreamValue)) return false;
        if (upstreamValue.StartsWith("ws://", StringComparison.OrdinalIgnoreCase) ||
            upstreamValue.StartsWith("wss://", StringComparison.OrdinalIgnoreCase))
            return true;
        // "nicovideo:" (非公式検索) や "5ch:" / "merged:" / "localstream:" はチャンネルごとに別上流
        return upstreamValue.StartsWith("nicovideo:", StringComparison.Ordinal) &&
               upstreamValue.Length > "nicovideo:".Length;
    }

    private int GetViewerCount(string canonical, string? upstreamValue, UpstreamChannelBase channel)
    {
        if (!IsSharedUpstreamAliasTarget(upstreamValue) ||
            !_channelsByUpstreamValue.TryGetValue(upstreamValue!, out var aliasKeys))
            return channel.ViewerCount;

        var total = 0;
        foreach (var key in aliasKeys.Keys)
        {
            if (_channels.TryGetValue(key, out var ch))
                total += ch.ViewerCount;
        }
        return total;
    }

    public (int Force, int Viewers, long TotalComments, long LastResNo) GetAggregatedStats(IEnumerable<string> channels)
    {
        var force = 0;
        var viewers = 0;
        long totalComments = 0;
        long lastResNo = 0;

        foreach (var channel in channels.Where(IsConfiguredChannel))
        {
            var stats = GetChannelStats(channel);
            force += stats.Force;
            viewers += stats.Viewers;
            totalComments += stats.TotalComments;
            lastResNo = Math.Max(lastResNo, stats.LastResNo);
        }

        return (force, viewers, totalComments, lastResNo);
    }

    public string? ResolveChannel(string channel)
    {
        if (string.IsNullOrWhiteSpace(channel)) return null;

        // 設定の検索は大文字と小文字を区別しない。そろえておかないと、/comment/JK1 が jk1 とは別のチャンネルとして動き、
        // 上流への接続もコメントの保存も二重になる
        channel = channel.ToLowerInvariant();

        if (channel.StartsWith("ch", StringComparison.Ordinal))
        {
            var officialValue = "nicovideo:" + channel;
            var officialChannel = _channelCatalog.All.FirstOrDefault(info =>
                string.Equals(_config[$"CacheServer:Channels:{info.Video}"], officialValue, StringComparison.Ordinal));
            if (officialChannel != null) return officialChannel.Video;
        }

        if (IsConfiguredChannel(channel)) return channel;

        if (Regex.IsMatch(channel, @"^jk\d+$", RegexOptions.CultureInvariant))
        {
            var refugeChannel = channel + "r";
            if (IsConfiguredChannel(refugeChannel)) return refugeChannel;
        }

        return null;
    }

    public async Task StopMonitoredAsync()
    {
        var tasks = _channels.Values
            .Where(c => c.IsMonitored)
            .Select(c => c.StopAsync());
        await Task.WhenAll(tasks);
    }

    // "nicovideo:{lvId}" なら NicovideoUpstreamChannel、それ以外は UpstreamChannel (避難所)
    // lvId が空（"nicovideo:"）の非公式チャンネルには NicovideoSearchService を渡す
    private UpstreamChannelBase GetOrCreateChannel(string channel, string upstreamValue) =>
        _channels.GetOrAdd(channel, _ =>
        {
            if (IsSharedUpstreamAliasTarget(upstreamValue))
            {
                _channelsByUpstreamValue
                    .GetOrAdd(upstreamValue, _ => new ConcurrentDictionary<string, byte>(StringComparer.Ordinal))
                    [channel] = 0;
            }

            UpstreamChannelBase ch;
            if (upstreamValue == MergedValue && TryGetMergedSources(channel, out var threadId, out var refugeKey, out var nichanKey))
            {
                // 統合ソースのコメントは元ソース側で保存済みなので、ここでは保存しない
                return new MergedSourceChannel(channel, threadId, refugeKey, nichanKey,
                    AcquireSourceChannel, ReleaseChannel, ReleaseIfIdle,
                    _nichanHttp.Options.HistoryDuration, _nichanHttp.Options.HistoryLimit,
                    _config, _loggerFactory.CreateLogger<MergedSourceChannel>(), _metrics);
            }
            if (IsNichanValue(upstreamValue))
            {
                ch = new NichanUpstreamChannel(channel, upstreamValue[NichanPrefix.Length..],
                    _nichanHttp, _nichanBoards, _nichanCatalog, _programInfo, _config,
                    _loggerFactory.CreateLogger<NichanUpstreamChannel>(),
                    _metrics);
                // 5ch のレスは既定では保存・エクスポートの対象にしない
                if (_nichanHttp.Options.StoreComments)
                    ch.CommentStorage = _commentStorage;
                return ch;
            }
            else if (IsLocalStreamValue(upstreamValue))
            {
                ch = new LocalStreamChannel(channel, _config,
                    _loggerFactory.CreateLogger<LocalStreamChannel>(),
                    _localStreamLimiter,
                    _metrics);
            }
            else if (upstreamValue.StartsWith("nicovideo:", StringComparison.Ordinal))
            {
                var lvId = upstreamValue["nicovideo:".Length..];
                ch = new NicovideoUpstreamChannel(channel, lvId, _config,
                    _loggerFactory.CreateLogger<NicovideoUpstreamChannel>(),
                    TimeSpan.FromMinutes(_config.GetValue<int>("CacheServer:NoStreamCheckIntervalMinutes", 30)),
                    _metrics,
                    string.IsNullOrEmpty(lvId) ? _searchService : null);
            }
            else
            {
                ch = new UpstreamChannel(channel, upstreamValue, _config,
                    _loggerFactory.CreateLogger<UpstreamChannel>(),
                    _metrics);
            }
            ch.CommentStorage = _commentStorage;
            return ch;
        });

    private const string NichanPrefix = "5ch:";

    // ステータスページ「5ch」タブ用: 設定済みの 5ch ソースと、その取得状況
    public NichanStatusPayload GetNichanStatus()
    {
        var options = _nichanHttp.Options;
        var (totals, series, hosts) = _nichanHttp.Stats.Snapshot(_nichanHttp.GetBlockedUntil);
        var order = _channelCatalog.All
            .Select((info, index) => (info.Video + "n", index))
            .ToDictionary(x => x.Item1, x => x.index, StringComparer.Ordinal);
        var channels = _config.GetSection("CacheServer:Channels").GetChildren()
            .Where(section => IsNichanValue(section.Value))
            .OrderBy(section => order.TryGetValue(section.Key, out var index) ? index : int.MaxValue)
            .ThenBy(section => section.Key, StringComparer.Ordinal)
            .Select(section => _channels.TryGetValue(section.Key, out var ch) && ch is NichanUpstreamChannel nichan
                ? nichan.GetStatusSnapshot(ch.ClientCount) with { Force = GetForce(section.Key, section.Value, ch) }
                : new NichanChannelStatusDto(section.Key, "idle", null, false, 0, 0,
                    GetForce(section.Key, section.Value, null), 0, []))
            .ToArray();
        return new NichanStatusPayload(
            options.Enabled,
            new
            {
                subjectIntervalSec = (int)options.SubjectInterval.TotalSeconds,
                datIntervalSec = (int)options.DatInterval.TotalSeconds,
                maxThreadsPerChannel = options.MaxThreadsPerChannel,
                playbackDelaySec = (int)options.PlaybackDelay.TotalSeconds,
                hostMinIntervalMs = (int)options.HostMinInterval.TotalMilliseconds,
                storeComments = options.StoreComments,
                backgroundMomentum = options.BackgroundMomentum,
            },
            totals, series, hosts, _nichanBoards.GetBoardStatuses(), channels);
    }

    private static bool IsNichanValue(string? upstreamValue) =>
        upstreamValue?.StartsWith(NichanPrefix, StringComparison.OrdinalIgnoreCase) == true;

    private static bool IsLocalStreamValue(string? upstreamValue) =>
        upstreamValue?.StartsWith("localstream:", StringComparison.OrdinalIgnoreCase) == true;

    private static Task SendTextAsync(WebSocket ws, string text, CancellationToken ct) =>
        ws.SendAsync(new ArraySegment<byte>(Encoding.UTF8.GetBytes(text)), WebSocketMessageType.Text, true, ct);

    private static ReadOnlyMemory<byte> AddLocalUserId(ReadOnlyMemory<byte> json, string userId)
    {
        try
        {
            using var doc = JsonDocument.Parse(json);
            using var ms = new MemoryStream();
            using var writer = new Utf8JsonWriter(ms);
            writer.WriteStartObject();
            foreach (var prop in doc.RootElement.EnumerateObject())
            {
                if (prop.NameEquals("data") && prop.Value.ValueKind == JsonValueKind.Object)
                {
                    writer.WritePropertyName("data");
                    writer.WriteStartObject();
                    foreach (var dataProp in prop.Value.EnumerateObject())
                        dataProp.WriteTo(writer);
                    writer.WriteString("localUserId", userId);
                    writer.WriteEndObject();
                }
                else
                {
                    prop.WriteTo(writer);
                }
            }
            writer.WriteEndObject();
            writer.Flush();
            return ms.ToArray();
        }
        catch
        {
            return json;
        }
    }

    private static string? ParsePostResultCode(ReadOnlyMemory<byte> response)
    {
        try
        {
            using var doc = JsonDocument.Parse(response);
            var type = doc.RootElement.TryGetProperty("type", out var typeElement)
                ? typeElement.GetString()
                : null;
            if (string.Equals(type, "postCommentResult", StringComparison.OrdinalIgnoreCase))
                return "OK";
            if (string.Equals(type, "error", StringComparison.OrdinalIgnoreCase) &&
                doc.RootElement.TryGetProperty("data", out var data) &&
                data.TryGetProperty("code", out var code))
                return code.GetString() ?? "ERROR";
        }
        catch { }
        return "ERROR";
    }

    // NicoNico の watch ページをスクレイピングして WebSocket URL を取得
    private static async Task<string?> ScrapeNicoWatchUrlAsync(
        string watchTarget, string cookie, CancellationToken ct)
    {
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Get,
                $"https://live.nicovideo.jp/watch/{watchTarget}");
            request.Headers.TryAddWithoutValidation("Cookie", cookie);
            using var response = await _watchScrapeClient.SendAsync(request, ct);
            var html = await response.Content.ReadAsStringAsync(ct);
            var m = Regex.Match(html, @"<script[^>]* id=""embedded-data""[^>]*>");
            if (!m.Success) return null;
            m = Regex.Match(m.Value, @" data-props=""([^""]*)""");
            if (!m.Success) return null;
            using var doc = JsonDocument.Parse(WebUtility.HtmlDecode(m.Groups[1].Value));
            if (!doc.RootElement.TryGetProperty("site", out var site)) return null;
            if (!site.TryGetProperty("relive", out var relive)) return null;
            if (!relive.TryGetProperty("webSocketUrl", out var wsUrl)) return null;
            var url = wsUrl.GetString();
            return Regex.IsMatch(url ?? "", @"^wss://[0-9A-Za-z.-]+\.nicovideo\.jp/") ? url : null;
        }
        catch { ct.ThrowIfCancellationRequested(); return null; }
    }

    // per-client NicoNico watch セッションを使って postComment を転送
    private static bool IsValidHeaderValue(string value)
    {
        foreach (var ch in value)
        {
            if (ch < 0x20 || ch > 0x7E)
                return false;
        }
        return true;
    }

    private static async Task<ReadOnlyMemory<byte>> PostViaNicovideoAsync(
        string watchTarget, string cookie, ReadOnlyMemory<byte> postJson,
        ILogger logger, string channel, CancellationToken ct)
    {
        if (!IsValidHeaderValue(cookie))
        {
            logger.LogWarning("[{Ch}] 不正な文字を含む Cookie のため投稿を拒否しました", channel);
            return "{\"type\":\"error\",\"data\":{\"code\":\"COMMENT_POST_NOT_ALLOWED\"}}"u8.ToArray();
        }

        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeoutCts.CancelAfter(TimeSpan.FromSeconds(15));

        try
        {
            // watch URL をスクレイピング（cookie 付きで user-specific token を取得）
            var watchUrl = await ScrapeNicoWatchUrlAsync(watchTarget, cookie, timeoutCts.Token);
            if (watchUrl == null)
            {
                logger.LogWarning("[{Ch}] watch URL の取得に失敗しました", channel);
                return "{\"type\":\"error\",\"data\":{\"code\":\"COMMENT_POST_NOT_ALLOWED\"}}"u8.ToArray();
            }

            using var watchWs = new ClientWebSocket();
            watchWs.Options.SetRequestHeader("User-Agent", "Mozilla/5.0");
            watchWs.Options.SetRequestHeader("Origin", "https://live.nicovideo.jp");
            watchWs.Options.SetRequestHeader("Cache-Control", "no-cache");
            watchWs.Options.SetRequestHeader("Sec-Fetch-Dest", "empty");
            watchWs.Options.SetRequestHeader("Sec-Fetch-Mode", "websocket");
            watchWs.Options.SetRequestHeader("Sec-Fetch-Site", "same-site");
            watchWs.Options.SetRequestHeader("Cookie", cookie);

            await watchWs.ConnectAsync(new Uri(watchUrl), timeoutCts.Token);
            await SendWsTextAsync(watchWs,
                """{"type":"startWatching","data":{"reconnect":false}}""", timeoutCts.Token);

            var buf = new byte[16384];
            int bufCount = 0;
            bool seatReceived = false;

            // seat を待つ（新APIは room ではなく seat でセッション確立を示す）
            while (!seatReceived)
            {
                if (bufCount >= buf.Length)
                    return "{\"type\":\"error\",\"data\":{\"code\":\"COMMENT_POST_NOT_ALLOWED\"}}"u8.ToArray();
                var r = await watchWs.ReceiveAsync(
                    new ArraySegment<byte>(buf, bufCount, buf.Length - bufCount), timeoutCts.Token);
                if (r.MessageType == WebSocketMessageType.Close)
                    return "{\"type\":\"error\",\"data\":{\"code\":\"COMMENT_POST_NOT_ALLOWED\"}}"u8.ToArray();
                bufCount += r.Count;
                if (!r.EndOfMessage) continue;

                using var doc = JsonDocument.Parse(buf.AsMemory(0, bufCount));
                var msgCount = bufCount;
                bufCount = 0;
                var type = doc.RootElement.TryGetProperty("type", out var tp) ? tp.GetString() : null;
                switch (type)
                {
                    case "ping":
                        await SendWsTextAsync(watchWs, """{"type":"pong"}""", timeoutCts.Token);
                        break;
                    case "error":
                        return buf.AsMemory(0, msgCount).ToArray();
                    case "seat":
                        seatReceived = true;
                        break;
                }
            }

            // postComment を送信
            await watchWs.SendAsync(postJson, WebSocketMessageType.Text, true, timeoutCts.Token);

            // postCommentResult / error を待つ
            bufCount = 0;
            while (true)
            {
                if (bufCount >= buf.Length)
                    return "{\"type\":\"error\",\"data\":{\"code\":\"COMMENT_POST_NOT_ALLOWED\"}}"u8.ToArray();
                var r = await watchWs.ReceiveAsync(
                    new ArraySegment<byte>(buf, bufCount, buf.Length - bufCount), timeoutCts.Token);
                if (r.MessageType == WebSocketMessageType.Close)
                    return "{\"type\":\"error\",\"data\":{\"code\":\"COMMENT_POST_NOT_ALLOWED\"}}"u8.ToArray();
                bufCount += r.Count;
                if (!r.EndOfMessage) continue;

                using var doc = JsonDocument.Parse(buf.AsMemory(0, bufCount));
                var msgCount = bufCount;
                bufCount = 0;
                var type = doc.RootElement.TryGetProperty("type", out var tp) ? tp.GetString() : null;
                if (type == "ping")
                    await SendWsTextAsync(watchWs, """{"type":"pong"}""", timeoutCts.Token);
                else if (type == "postCommentResult" || type == "error")
                    return buf.AsMemory(0, msgCount).ToArray();
            }
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            return "{\"type\":\"error\",\"data\":{\"code\":\"TIMEOUT\"}}"u8.ToArray();
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "[{Ch}] per-client投稿セッションエラー", channel);
            return "{\"type\":\"error\",\"data\":{\"code\":\"COMMENT_POST_NOT_ALLOWED\"}}"u8.ToArray();
        }
    }

    private static Task SendWsTextAsync(ClientWebSocket ws, string text, CancellationToken ct) =>
        ws.SendAsync(new ArraySegment<byte>(Encoding.UTF8.GetBytes(text)),
            WebSocketMessageType.Text, true, ct);
}
