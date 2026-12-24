import QtQuick
import QtTest
import "../../qml/Colors.js" as Colors

TestCase {
    name: "Colors"

    readonly property string unknownColor: Colors.genreColor("")

    // サーバー（ProgramInfoService）が返すジャンルコードには、すべて専用の色がある
    function test_genreColor() {
        const codes = ["0x0", "0x1", "0x2", "0x3", "0x4", "0x5", "0x6", "0x7", "0x8", "0x9", "0xA", "0xB", "0xF"]
        for (const code of codes) {
            verify(Colors.genreColor(code) !== unknownColor, code)
            compare(Colors.genreColor(code.toLowerCase()), Colors.genreColor(code))
        }
    }

    function test_unknownGenre() {
        compare(Colors.genreColor("0xC"), unknownColor)
        compare(Colors.genreColor(null), unknownColor)
        compare(Colors.genreColor(undefined), unknownColor)
    }
}
