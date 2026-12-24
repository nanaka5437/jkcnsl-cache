import QtQuick
import QtTest
import "../../qml" as App

// コメント一覧が新着に合わせて進むか
TestCase {
    name: "CommentPage"
    when: windowShown
    width: 360; height: 640
    visible: true

    QtObject {
        id: settings
        property string theme: "navy"
        property string serverUrl: "http://localhost"
        property string userSession: ""
        property bool commentOverlayMode: false
        property real fontScale: 1
    }
    QtObject {
        id: channelModel
        property int sourceRevision: 0
        function getSourcesByVideo(video) { return [] }
    }
    QtObject {
        id: commentWs
        property bool connected: true
        property string channel: "jk1"
        signal chatReceived(var chat)
        function connectTo(url, channel) {}
        function disconnectNow() {}
    }
    QtObject {
        id: watchWs
        property bool connected: false
        signal postSuccess(int commentNo)
        signal postError(string code)
        function connectTo(url, channel, session) {}
        function disconnectNow() {}
    }
    QtObject { id: ngFilter; function isBlocked(userId) { return false } }

    // CommentModel のダミー。上限に達したら、古い行を消してから足す
    ListModel {
        id: commentModel
        property int limit: 500
        function addChat(content) {
            if (count >= limit) remove(0)
            append({ content: content, mail: "", userId: "" })
        }
    }

    App.CommentPage { id: page; width: 360; height: 640; channelVideo: "jk1"; channelName: "NHK" }

    function list() {
        const stack = [page.contentItem]
        while (stack.length > 0) {
            const item = stack.pop()
            if (item.itemAtIndex !== undefined && item.model === commentModel) return item
            for (const child of item.children) stack.push(child)
        }
        return null
    }

    function addComments(n) {
        for (let i = 0; i < n; i++) commentModel.addChat("コメント " + i)
        wait(50)
    }

    // いちばん新しい行が、一覧の下端に見えているか
    function newestShown() {
        const last = list().itemAtIndex(list().count - 1)
        return last !== null && Math.abs(last.y + last.height - list().contentY - list().height) < 1
    }

    function init() {
        commentModel.limit = 500
        commentModel.clear()
        addComments(40)
        verify(newestShown())
    }

    function test_followsNewComments() {
        addComments(1)
        verify(newestShown())
    }

    // 上限に達すると、1 件増えるごとに 1 件消える
    function test_followsAfterLimit() {
        commentModel.limit = 40
        for (let i = 0; i < 5; i++) {
            addComments(1)
            verify(newestShown(), (i + 1) + " 件目")
        }
    }

    function test_keepsPositionWhileReadingBack_data() {
        return [{ tag: "指で動かす", scroll: down => mouseDrag(list(), 180, down ? 100 : 400, 0, down ? 300 : -300) },
                { tag: "ホイール", scroll: down => mouseWheel(list(), 180, 200, 0, down ? 480 : -4800) }]
    }
    function test_keepsPositionWhileReadingBack(data) {
        data.scroll(true)
        tryVerify(() => !list().moving && !newestShown(), 5000)
        const y = list().contentY
        addComments(1)
        compare(list().contentY, y)

        // 末尾へ戻すと、また新着に合わせて進む
        for (let i = 0; i < 20 && !newestShown(); i++) {
            data.scroll(false)
            tryVerify(() => !list().moving, 5000)
        }
        addComments(1)
        verify(newestShown())
    }

    // 読み返している途中でソースを切り替えたら（一覧が空になる）、新着を追うところから始める
    function test_followsAgainAfterClear() {
        mouseDrag(list(), 180, 100, 0, 300)
        tryVerify(() => !list().moving, 5000)
        verify(!newestShown())
        commentModel.clear()
        addComments(40)
        verify(newestShown())
    }
}
