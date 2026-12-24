using System.Text;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace jkcnsl_cache.Tests.Storage;

// コメント保存は数秒ごとにまとめて書き込む。壊れたコメントが混じっても、ほかのコメントは残す
public sealed class CommentStorageBatchTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "jkcnsl-comments-" + Guid.NewGuid().ToString("N"));

    [Theory]
    [InlineData("""{"chat":{"content":"bad \ud83d"}}""")]                     // 片割れのサロゲート（本文）
    [InlineData("""{"chat":{"content":"ok","user_id":"\udc00"}}""")]          // 片割れのサロゲート（本文以外）
    [InlineData("""{"chat":{"content":"途中で切れた""")]                      // JSON として壊れている
    public async Task BrokenComment_DoesNotLoseTheBatch(string broken)
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["CommentStorage:DbPath"] = Path.Combine(_dir, "comments.db"),
        }).Build();
        var storage = new CommentStorageService(config, NullLogger<CommentStorageService>.Instance);
        foreach (var json in new[] { """{"chat":{"content":"before"}}""", broken, """{"chat":{"content":"after"}}""" })
            storage.TryEnqueue("jk1", Encoding.UTF8.GetBytes(json));

        await storage.StartAsync(CancellationToken.None);
        for (var i = 0; i < 100 && storage.GetStatus().SessionInserted < 2; i++)
            await Task.Delay(50);
        await storage.StopAsync(CancellationToken.None);

        var contents = new List<string>();
        var now = DateTimeOffset.UtcNow;
        await foreach (var row in storage.ExportAsync(now.AddHours(-1), now.AddHours(1), null))
            contents.Add(row.Content);
        Assert.Equal(["before", "after"], contents);
    }

    public void Dispose()
    {
        Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
        try { Directory.Delete(_dir, recursive: true); } catch { }
    }
}
