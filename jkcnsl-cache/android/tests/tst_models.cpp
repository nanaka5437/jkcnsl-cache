#include <QJsonDocument>
#include <QSignalSpy>
#include <QtTest>
#include "channelmodel.h"
#include "commentmodel.h"

namespace {

QJsonObject json(const char *text) {
    return QJsonDocument::fromJson(QByteArray(text)).object();
}

const char *kSnapshot = R"({"type":"snapshot","channels":[
  {"id":1,"name":"NHK","video":"jk1","bs":false,"force":3,"viewers":4,"comments":5,"lastResNo":6,
   "program":{"title":"ニュース","startAt":"2026-12-06T10:00:00+09:00","endAt":"2026-12-06T11:00:00+09:00","genreCode":"0x0","genreName":"ニュース／報道"},
   "sources":[{"key":"jk1","sourceType":"official","configured":true,"running":true,"status":"running"}]},
  {"id":211,"name":"BS11","video":"jk211","bs":true,"program":null,
   "sources":[{"key":"jk211","sourceType":"official","configured":true,"running":false,"status":"stopped"},
              {"key":"jk211-local","sourceType":"local","configured":false,"running":true}]}
]})";

} // namespace

class TestModels : public QObject {
    Q_OBJECT

private slots:
    void snapshotFillsRows() {
        ChannelModel model;
        model.applySnapshot(json(kSnapshot));
        QCOMPARE(model.rowCount(), 2);

        const auto nhk = model.index(0);
        QCOMPARE(model.data(nhk, ChannelModel::NameRole).toString(), QStringLiteral("NHK"));
        QCOMPARE(model.data(nhk, ChannelModel::VideoRole).toString(), QStringLiteral("jk1"));
        QCOMPARE(model.data(nhk, ChannelModel::ForceRole).toInt(), 3);
        QCOMPARE(model.data(nhk, ChannelModel::ProgramTitleRole).toString(), QStringLiteral("ニュース"));
        QVERIFY(model.data(nhk, ChannelModel::HasProgramRole).toBool());

        const auto bs = model.index(1);
        QVERIFY(model.data(bs, ChannelModel::BsRole).toBool());
        QVERIFY(!model.data(bs, ChannelModel::HasProgramRole).toBool());
    }

    // snapshot に running が無いときは「設定済みで動いているソースがあるか」で決める
    void snapshotDerivesRunningFromConfiguredSources() {
        ChannelModel model;
        model.applySnapshot(json(kSnapshot));
        QVERIFY(model.data(model.index(0), ChannelModel::RunningRole).toBool());
        // jk211 は設定済みのソースが止まっていて、動いているのは未設定のソースだけ
        QVERIFY(!model.data(model.index(1), ChannelModel::RunningRole).toBool());
    }

    // stats に sources があれば、ソースの状態（待避中など）と running を置き換える
    void statsReplaceSourcesAndRunning() {
        ChannelModel model;
        model.applySnapshot(json(kSnapshot));
        QSignalSpy changed(&model, &QAbstractItemModel::dataChanged);

        model.applyStats(json(R"({"type":"stats","channels":[
          {"video":"jk211","force":42,"viewers":7,"comments":100,"lastResNo":99,
           "sources":[{"key":"jk211","sourceType":"official","configured":true,"running":true,"status":"fallbackLocal"}]},
          {"video":"unknown","force":1}
        ]})"));

        QCOMPARE(changed.count(), 1);  // 知らないチャンネルは無視する
        const auto bs = model.index(1);
        QCOMPARE(model.data(bs, ChannelModel::ForceRole).toInt(), 42);
        QCOMPARE(model.data(bs, ChannelModel::CommentsRole).toLongLong(), 100LL);
        QVERIFY(model.data(bs, ChannelModel::RunningRole).toBool());
        const QVariantList sources = model.getSourcesByVideo(QStringLiteral("jk211"));
        QCOMPARE(sources.size(), 1);
        QCOMPARE(sources.at(0).toMap().value("status").toString(), QStringLiteral("fallbackLocal"));
    }

    // sources の無い stats は数値だけ更新し、ソースはそのまま
    void statsWithoutSourcesKeepSources() {
        ChannelModel model;
        model.applySnapshot(json(kSnapshot));
        model.applyStats(json(R"({"channels":[{"video":"jk211","force":5}]})"));
        QCOMPARE(model.data(model.index(1), ChannelModel::ForceRole).toInt(), 5);
        QCOMPARE(model.getSourcesByVideo(QStringLiteral("jk211")).size(), 2);
        QVERIFY(!model.data(model.index(1), ChannelModel::RunningRole).toBool());
    }

    void programsUpdateAndClear() {
        ChannelModel model;
        model.applySnapshot(json(kSnapshot));
        model.applyPrograms(json(R"({"channels":[
          {"video":"jk1","program":null},
          {"video":"jk211","program":{"title":"アニメ","genreCode":"0x7","genreName":"アニメ／特撮"}}
        ]})"));
        QVERIFY(!model.data(model.index(0), ChannelModel::HasProgramRole).toBool());
        QCOMPARE(model.data(model.index(1), ChannelModel::ProgramTitleRole).toString(), QStringLiteral("アニメ"));
    }

    void getSourcesOutOfRange() {
        ChannelModel model;
        model.applySnapshot(json(kSnapshot));
        QVERIFY(model.getSources(-1).isEmpty());
        QVERIFY(model.getSources(5).isEmpty());
        QVERIFY(model.getSourcesByVideo(QStringLiteral("nope")).isEmpty());
    }

    // 公式が未設定のチャンネルを、設定済みのソースで開く
    void defaultSourceKeyPrefersConfiguredSource() {
        ChannelModel model;
        model.applySnapshot(json(R"({"type":"snapshot","channels":[
          {"id":1,"video":"jk1","sources":[{"key":"jk1","configured":true},{"key":"jk1r","configured":true}]},
          {"id":10,"video":"jk10","sources":[{"key":"jk10","configured":false},{"key":"co10","configured":true},{"key":"jk10r","configured":true}]},
          {"id":12,"video":"jk12","sources":[{"key":"jk12","configured":false},{"key":"jk12r","configured":false},{"key":"jk12n","configured":true}]},
          {"id":13,"video":"jk13","sources":[{"key":"jk13","configured":false}]}
        ]})"));
        QCOMPARE(model.defaultSourceKey(QStringLiteral("jk1")), QStringLiteral("jk1"));
        QCOMPARE(model.defaultSourceKey(QStringLiteral("jk10")), QStringLiteral("jk10r"));
        QCOMPARE(model.defaultSourceKey(QStringLiteral("jk12")), QStringLiteral("jk12n"));
        QCOMPARE(model.defaultSourceKey(QStringLiteral("jk13")), QStringLiteral("jk13"));
        QCOMPARE(model.defaultSourceKey(QStringLiteral("jk999")), QStringLiteral("jk999"));
    }

    void commentModelSkipsEmptyContent() {
        CommentModel model;
        model.addChat({{"content", QString()}, {"no", 1}});
        QCOMPARE(model.rowCount(), 0);
        model.addChat({{"content", QStringLiteral("hi")}, {"no", 2}, {"userId", QStringLiteral("u")}});
        QCOMPARE(model.rowCount(), 1);
        QCOMPARE(model.data(model.index(0), CommentModel::ContentRole).toString(), QStringLiteral("hi"));
        QCOMPARE(model.data(model.index(0), CommentModel::UserIdRole).toString(), QStringLiteral("u"));
    }

    // 古いものから捨てて 500 件を超えない
    void commentModelCapsAt500() {
        CommentModel model;
        for (int i = 1; i <= 520; ++i)
            model.addChat({{"content", QStringLiteral("c%1").arg(i)}, {"no", i}});
        QCOMPARE(model.rowCount(), 500);
        QCOMPARE(model.data(model.index(0), CommentModel::NoRole).toInt(), 21);
        QCOMPARE(model.data(model.index(499), CommentModel::NoRole).toInt(), 520);
    }

    void commentModelClear() {
        CommentModel model;
        QSignalSpy countChanged(&model, &CommentModel::countChanged);
        model.clear();  // 空なら何もしない
        QCOMPARE(countChanged.count(), 0);
        model.addChat({{"content", QStringLiteral("x")}});
        model.clear();
        QCOMPARE(model.rowCount(), 0);
        QCOMPARE(countChanged.count(), 2);
    }
};

QTEST_GUILESS_MAIN(TestModels)
#include "tst_models.moc"
