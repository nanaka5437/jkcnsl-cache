import QtQuick
import QtTest
import "../../qml" as App

// チャンネル一覧の「地上波」「BS」見出しの折りたたみ
TestCase {
    name: "ChannelList"
    when: windowShown
    width: 360; height: 640
    visible: true

    QtObject {
        id: settings
        property string theme: "navy"
        property bool genreColorEnabled: false
    }

    // ChannelProxyModel のダミー。折りたたんだチャンネルの行もモデルには残る
    ListModel {
        id: channelModel
        property string searchText: ""
        property int bsFilter: 0
        property int hiddenCount: 0
        property bool sortByForce: false
        property bool manageMode: false
        property bool terrestrialCollapsed: false
        property bool bsCollapsed: false
        function isChannelHidden(video) { return false }
        function setChannelHidden(video, hidden) {}
        function clearHidden() {}
    }

    App.ChannelListPage { id: page; width: 360; height: 640 }

    function descendants(item, accept, found) {
        for (const child of item.children) {
            if (accept(child)) found.push(child)
            descendants(child, accept, found)
        }
        return found
    }

    function heading(bs) {
        return descendants(page.contentItem, item => item.isBS === bs && item.visible && item.height > 0, [])[0]
    }

    // 使い回しのために取り置かれた行も一覧の子に残る（reuseItems）ので、行は番号で引く
    function shownChannels() {
        const list = descendants(page.contentItem, item => item.itemAtIndex !== undefined, [])[0]
        const shown = []
        for (let i = 0; i < list.count; i++) {
            const row = list.itemAtIndex(i)
            if (row && row.visible && row.height > 0) shown.push(row.channelVideo)
        }
        return shown
    }

    function init() {
        channelModel.clear()
        channelModel.hiddenCount = 0
        channelModel.sortByForce = false
        channelModel.manageMode = false
        channelModel.terrestrialCollapsed = false
        channelModel.bsCollapsed = false
        for (const [video, bs] of [["jk1", false], ["jk2", false], ["jk101", true], ["jk211", true]])
            channelModel.append({ name: video, video: video, bs: bs, force: 0, viewers: 0, running: true,
                                  hasProgram: false, programTitle: "", programGenreCode: "" })
        tryVerify(() => shownChannels().length === 4 && heading(false) && heading(true), 1000)
    }

    function test_collapsedSectionCanBeOpenedAgain() {
        mouseClick(heading(false))
        verify(channelModel.terrestrialCollapsed)
        tryVerify(() => shownChannels().join() === "jk101,jk211", 1000)
        verify(heading(false) !== undefined, "折りたたんでも見出しは残る")

        mouseClick(heading(false))
        verify(!channelModel.terrestrialCollapsed)
        tryVerify(() => shownChannels().length === 4, 1000)
    }

    function test_bothSectionsCollapsed() {
        channelModel.terrestrialCollapsed = true
        channelModel.bsCollapsed = true
        tryVerify(() => shownChannels().length === 0, 1000)
        verify(heading(false) !== undefined)
        verify(heading(true) !== undefined)
    }

    // 勢い順と管理モードには見出しが無いので、隠したままにすると開く方法が無くなる
    function test_ignoredWithoutHeadings_data() {
        return [{ tag: "sortByForce" }, { tag: "manageMode" }]
    }
    function test_ignoredWithoutHeadings(data) {
        channelModel.terrestrialCollapsed = true
        tryVerify(() => shownChannels().length === 2, 1000)
        channelModel[data.tag] = true
        tryVerify(() => shownChannels().length === 4, 1000)
    }

    // バーからはみ出したボタンが、下の見出しへのタップを取らないように
    function test_buttonsStayInsideBar_data() {
        return [{ tag: "通常", manageMode: false, count: 5 }, { tag: "管理モード", manageMode: true, count: 2 }]
    }
    function test_buttonsStayInsideBar(data) {
        channelModel.hiddenCount = 1  // 管理モードの「全て表示」も出す
        channelModel.manageMode = data.manageMode
        const buttons = descendants(page.header, item => item.visible && item.clicked !== undefined, [])
        compare(buttons.length, data.count)
        for (const button of buttons)
            tryVerify(() => button.mapToItem(page.header, 0, button.height).y <= page.header.height, 1000,
                      button.text + " がバーからはみ出している")
    }
}
