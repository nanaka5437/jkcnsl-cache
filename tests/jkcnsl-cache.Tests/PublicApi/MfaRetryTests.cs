using System.Net;
using System.Text;
using jkcnsl_cache.Tests.Nichan;

namespace jkcnsl_cache.Tests.PublicApi;

// ワンタイムパスワードの送信に失敗したあとの、同じ mfaToken でのやり直し
public class MfaRetryTests
{
    private const string MfaUri = "https://account.nicovideo.jp/mfa?site=niconico&continue=1";
    private readonly CookieContainer _cookies = new();
    private readonly FakeHandler _handler = new();

    private string StartSession() => NicovideoAuth.AddMfaSession(new HttpClient(_handler), _cookies, MfaUri);

    private static Task<LoginResult> SubmitAsync(string token, string otp) =>
        NicovideoAuth.SubmitMfaAsync(token, otp, trustDevice: false, CancellationToken.None);

    private void ThenSuccess() => _handler.Then(HttpStatusCode.OK, configure: response =>
    {
        _cookies.Add(new Cookie("user_session", "user_session_1", "/", ".nicovideo.jp"));
        response.Headers.Add("x-niconico-id", "1");
    });

    [Fact]
    public async Task WrongOtp_CanBeRetriedWithSameToken()
    {
        _handler.Then(HttpStatusCode.OK, Encoding.UTF8.GetBytes(
            """<form class="f" action="/mfa?site=niconico&amp;continue=2" method="POST"><input name="otp"></form>"""));
        ThenSuccess();
        var token = StartSession();

        var first = await SubmitAsync(token, "000000");
        var second = await SubmitAsync(token, " 123456 ");

        Assert.Equal("ワンタイムパスワードが正しくありません", first.Error);
        Assert.Null(second.Error);   // 以前は「セッションが見つかりません」になり、ログインからやり直すしかなかった
        Assert.Equal("user_session_1", second.UserSession);
        // 2 回目は、出し直されたフォームの送信先へ送る
        Assert.Equal([MfaUri, "https://account.nicovideo.jp/mfa?site=niconico&continue=2"],
            _handler.Requests.Select(r => r.RequestUri!.AbsoluteUri));
    }

    [Fact]
    public async Task NetworkFailure_CanBeRetriedWithSameToken()
    {
        _handler.Then(_ => throw new HttpRequestException("切断"));
        ThenSuccess();
        var token = StartSession();

        Assert.NotNull((await SubmitAsync(token, "123456")).Error);
        Assert.Equal("user_session_1", (await SubmitAsync(token, "123456")).UserSession);
    }

    // ログイン画面などへ戻されたら、同じ mfaToken では続けられない。やり直し方がわかるエラーにする
    [Fact]
    public async Task RedirectedOutOfMfaPage_EndsSession()
    {
        _handler.Then(request =>
        {
            request.RequestUri = new Uri("https://account.nicovideo.jp/login?site=niconico");
            return new HttpResponseMessage(HttpStatusCode.OK);
        });
        var token = StartSession();

        Assert.Contains("もう一度ログイン", (await SubmitAsync(token, "123456")).Error);
        Assert.NotNull((await SubmitAsync(token, "123456")).Error);
        Assert.Single(_handler.Requests);
    }

    [Fact]
    public async Task SuccessfulToken_CannotBeReused()
    {
        ThenSuccess();
        var token = StartSession();

        Assert.Null((await SubmitAsync(token, "123456")).Error);
        Assert.NotNull((await SubmitAsync(token, "123456")).Error);
        Assert.Single(_handler.Requests);
    }
}
