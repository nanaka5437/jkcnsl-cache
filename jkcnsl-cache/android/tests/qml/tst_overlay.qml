import QtQuick
import QtTest
import "../../qml" as App

TestCase {
    name: "CommentOverlay"
    when: windowShown

    QtObject {
        id: settings
        property int scrollSpeed: 7000
        property real scrollRange: 0.5
    }

    App.CommentOverlay { id: overlay; width: 360; height: 280 }

    // 履歴や勢いのあるチャンネルでは、描画の合間に何件もまとめて届く
    function test_commentsArrivingTogetherUseDifferentTracks() {
        for (let i = 0; i < overlay.trackCount; i++)
            overlay.addComment("コメント" + i, "#ffffff", 14, "naka")

        const rows = overlay.scrollItems.map(item => item.y / overlay.trackH)
        compare(rows, Array.from({ length: overlay.trackCount }, (_, i) => i))
    }
}
