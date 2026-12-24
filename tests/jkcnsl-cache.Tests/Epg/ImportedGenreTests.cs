namespace jkcnsl_cache.Tests.Epg;

// 外部インポート（POST /api/admin/epg/import）のジャンルの正規化
public class ImportedGenreTests
{
    [Theory]
    [InlineData("70", null, "0x7", "アニメ／特撮")]          // EDCB アップローダー（大分類＋中分類）
    [InlineData("a3", null, "0xA", "趣味／教育")]
    [InlineData("7", null, "0x7", "アニメ／特撮")]
    [InlineData("0x7", null, "0x7", "アニメ／特撮")]
    [InlineData(" 0XF ", null, "0xF", "その他")]
    [InlineData("0x31", "連続ドラマ", "0x3", "連続ドラマ")]  // 名前の指定があればそのまま使う
    [InlineData("E0", null, "0xE", null)]                     // 名前のない大分類
    [InlineData("anime", null, "ANIME", null)]                // 知らない形式は変えない
    [InlineData(" ", " ", null, null)]
    [InlineData(null, null, null, null)]
    [InlineData(null, "スポーツ", null, "スポーツ")]
    public void NormalizesToMajorGenreCode(string? code, string? name, string? expectedCode, string? expectedName) =>
        Assert.Equal((expectedCode, expectedName), ProgramInfoService.NormalizeImportedGenre(code, name));
}
