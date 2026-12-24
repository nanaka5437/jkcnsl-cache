import { describe, expect, it } from 'vitest'
import {
  OWN_POST_MATCH_WINDOW_MS,
  OwnPostTracker,
  addDays,
  shouldRefreshSchedule,
  applyStreamState,
  channelsStreamRetryDelay,
  formatCountdown,
  formatJst,
  includeNewChannels,
  isHttpsUrl,
  readStoredNumber,
  readStoredStringArray,
} from './clientLogic'
import type { ChannelInfo, ChannelSource } from './types'

function storage(values: Record<string, string>) {
  return { getItem: (key: string) => (key in values ? values[key] : null) }
}

describe('readStoredNumber', () => {
  it('未保存・空文字は既定値', () => {
    expect(readStoredNumber(storage({}), 'k', 1, 0, 2)).toBe(1)
    expect(readStoredNumber(storage({ k: '  ' }), 'k', 1, 0, 2)).toBe(1)
  })
  it('数値でない値は既定値', () => {
    expect(readStoredNumber(storage({ k: 'abc' }), 'k', 1, 0, 2)).toBe(1)
    expect(readStoredNumber(storage({ k: 'NaN' }), 'k', 1, 0, 2)).toBe(1)
    expect(readStoredNumber(storage({ k: 'Infinity' }), 'k', 1, 0, 2)).toBe(1)
  })
  it('範囲外は範囲内に丸める', () => {
    expect(readStoredNumber(storage({ k: '5' }), 'k', 1, 0, 2)).toBe(2)
    expect(readStoredNumber(storage({ k: '-1' }), 'k', 1, 0, 2)).toBe(0)
    expect(readStoredNumber(storage({ k: '0.5' }), 'k', 1, 0, 2)).toBe(0.5)
  })
})

describe('readStoredStringArray', () => {
  it('壊れた JSON・配列以外は空配列', () => {
    expect(readStoredStringArray(storage({ k: '{' }), 'k')).toEqual([])
    expect(readStoredStringArray(storage({ k: '{"a":1}' }), 'k')).toEqual([])
    expect(readStoredStringArray(storage({ k: 'null' }), 'k')).toEqual([])
    expect(readStoredStringArray(storage({}), 'k')).toEqual([])
  })
  it('文字列以外の要素は捨てる', () => {
    expect(readStoredStringArray(storage({ k: '["a",1,null,"b",{}]' }), 'k')).toEqual(['a', 'b'])
  })
})

describe('includeNewChannels', () => {
  it('初回は、すべてのチャンネルを表示する側に入れる', () => {
    const selected = new Set<string>()
    const known = new Set<string>()
    expect(includeNewChannels(selected, known, ['jk1', 'jk2'])).toBe(true)
    expect([...selected]).toEqual(['jk1', 'jk2'])
    expect([...known]).toEqual(['jk1', 'jk2'])
  })
  it('増えたチャンネルだけを加え、利用者が外したチャンネルは戻さない', () => {
    const selected = new Set(['jk1'])
    const known = new Set(['jk1', 'jk2'])
    expect(includeNewChannels(selected, known, ['jk1', 'jk2', 'jk3'])).toBe(true)
    expect([...selected]).toEqual(['jk1', 'jk3'])
    expect([...known]).toEqual(['jk1', 'jk2', 'jk3'])
  })
  it('増えていなければ何も変えない（サーバーから消えたチャンネルの選択も残す）', () => {
    const selected = new Set(['jk1', 'jk3'])
    const known = new Set(['jk1', 'jk2', 'jk3'])
    expect(includeNewChannels(selected, known, ['jk1', 'jk2'])).toBe(false)
    expect([...selected]).toEqual(['jk1', 'jk3'])
  })
})

describe('channelsStreamRetryDelay', () => {
  it('失敗回数に応じて 5 秒から倍々に延び、60 秒で頭打ちになる（ゆらぎ最大のとき）', () => {
    const max = () => 1
    expect(channelsStreamRetryDelay(1, max)).toBe(6000)
    expect(channelsStreamRetryDelay(2, max)).toBe(11000)
    expect(channelsStreamRetryDelay(3, max)).toBe(21000)
    expect(channelsStreamRetryDelay(10, max)).toBe(61000)
    expect(channelsStreamRetryDelay(100, max)).toBe(61000)
  })
  it('ゆらぎで半分まで短くなる', () => {
    expect(channelsStreamRetryDelay(1, () => 0)).toBe(3500)
    expect(channelsStreamRetryDelay(0, () => 0)).toBe(3500)
  })
})

describe('OwnPostTracker', () => {
  const chat = (no: number, content: string) => ({ no, content })

  it('番号付きの投稿結果は番号で照合し、同じ本文の他人のコメントを取り違えない', () => {
    const t = new OwnPostTracker()
    t.record('こんにちは', 0)
    t.applyResult(true, 1001, 10)
    expect(t.takeMatch(chat(1000, 'こんにちは'), 20)).toBe(false) // 他人の同じ本文
    expect(t.takeMatch(chat(1001, 'こんにちは'), 30)).toBe(true)
    expect(t.pendingCount).toBe(0)
  })

  it('番号のない投稿結果は本文で照合する', () => {
    const t = new OwnPostTracker()
    t.record('abc', 0)
    t.applyResult(true, undefined, 10)
    expect(t.takeMatch(chat(5, 'xyz'), 20)).toBe(false)
    expect(t.takeMatch(chat(6, 'abc'), 30)).toBe(true)
    expect(t.takeMatch(chat(7, 'abc'), 40)).toBe(false) // 1 回の投稿は 1 回だけ一致
  })

  it('結果より先にコメントが届いても本文で照合できる', () => {
    const t = new OwnPostTracker()
    t.record('早い', 0)
    expect(t.takeMatch(chat(9, '早い'), 5)).toBe(true)
    t.applyResult(true, 9, 10)
    expect(t.pendingCount).toBe(0)
  })

  it('失敗した投稿は捨てる', () => {
    const t = new OwnPostTracker()
    t.record('失敗', 0)
    t.applyResult(false, undefined, 10)
    expect(t.pendingCount).toBe(0)
    expect(t.takeMatch(chat(1, '失敗'), 20)).toBe(false)
  })

  it('投稿結果は送信順に古い投稿から当てる', () => {
    const t = new OwnPostTracker()
    t.record('一つ目', 0)
    t.record('二つ目', 1)
    t.applyResult(false, undefined, 10) // 一つ目が失敗
    t.applyResult(true, 50, 11)         // 二つ目に番号 50
    expect(t.takeMatch(chat(50, '二つ目'), 20)).toBe(true)
    expect(t.takeMatch(chat(51, '一つ目'), 21)).toBe(false)
  })

  it('時間切れの投稿とは照合しない', () => {
    const t = new OwnPostTracker()
    t.record('遅い', 0)
    expect(t.takeMatch(chat(1, '遅い'), OWN_POST_MATCH_WINDOW_MS)).toBe(false)
    expect(t.pendingCount).toBe(0)
  })

  it('整数でない番号は無視して本文で照合する', () => {
    const t = new OwnPostTracker()
    t.record('x', 0)
    t.applyResult(true, '12', 1)
    expect(t.takeMatch(chat(12, 'x'), 2)).toBe(true)
  })

  it('clear で記録を捨てる', () => {
    const t = new OwnPostTracker()
    t.record('a', 0)
    t.clear()
    expect(t.takeMatch(chat(1, 'a'), 1)).toBe(false)
  })
})

describe('isHttpsUrl', () => {
  it('https だけを許す', () => {
    expect(isHttpsUrl('https://example.test/thread')).toBe(true)
    expect(isHttpsUrl('http://example.test/')).toBe(false)
    expect(isHttpsUrl('javascript:alert(1)')).toBe(false)
    expect(isHttpsUrl(' https://example.test/')).toBe(false)
    expect(isHttpsUrl(null)).toBe(false)
    expect(isHttpsUrl(undefined)).toBe(false)
  })
})

describe('formatJst / formatCountdown / addDays', () => {
  it('UTC を JST で表示する', () => {
    expect(formatJst('2026-12-31T15:30:00Z')).toBe('01/01 00:30')
    expect(formatJst(null)).toBe('時刻不明')
  })
  it('残り時間の表示', () => {
    expect(formatCountdown(0)).toBe('間もなく開始')
    expect(formatCountdown(-5)).toBe('間もなく開始')
    expect(formatCountdown(45_000)).toBe('あと45秒')
    expect(formatCountdown(125_000)).toBe('あと2分5秒')
    expect(formatCountdown(3 * 3600_000 + 15 * 60_000)).toBe('あと3時間15分')
  })
  it('日付の加減算は月・年をまたぐ', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28')
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29')
  })
})

describe('shouldRefreshSchedule', () => {
  const day = { startAt: '2026-12-12T05:00:00+09:00', endAt: '2026-12-13T05:00:00+09:00', loaded: true }
  const end = Date.parse('2026-12-12T20:00:00Z')

  it('日付選択中・選択後は自動取得で上書きしない', () => {
    for (const trigger of ['clock', 'programs'] as const) {
      expect(shouldRefreshSchedule(null, null, true, null, trigger, end)).toBe(false)
      expect(shouldRefreshSchedule(day, '2026-12-12', false, null, trigger, end)).toBe(false)
    }
  })

  it('放送日の終了時刻から次の日を取得する', () => {
    expect(shouldRefreshSchedule(day, null, false, null, 'clock', end - 1)).toBe(false)
    expect(shouldRefreshSchedule(day, null, false, null, 'clock', end)).toBe(true)
    expect(shouldRefreshSchedule(day, null, false, null, 'programs', end - 1)).toBe(true)
  })

  it('当日の番組表が未取得なら同じ放送日でも再試行する', () => {
    expect(shouldRefreshSchedule({ ...day, loaded: false }, null, false, null, 'clock', end - 1)).toBe(true)
  })
})

describe('applyStreamState', () => {
  const source = (key: string, configured: boolean): ChannelSource => ({
    key, sourceType: 'official', label: key, configured, running: true, currentTarget: null,
    force: 0, viewers: 0, totalComments: 0, lastResNo: 0, isReserved: false, scheduledStartUtc: null,
    status: 'running', statusText: null, commentable: true, requiresAuth: true,
    watchUrl: `/watch/${key}`, commentUrl: `/comment/${key}`,
  } as ChannelSource)
  const channel = (sources: ChannelSource[]): ChannelInfo => ({
    id: 1, name: 'NHK', video: 'jk1', bs: false, running: true, currentTarget: null,
    force: 0, viewers: 0, totalComments: 0, lastResNo: 0,
    program: { title: '元の番組' } as ChannelInfo['program'],
    sources,
  } as ChannelInfo)
  const stat = { force: 10, viewers: 20, comments: 30, lastResNo: 40 }

  it('stat がなければ番組だけ反映する', () => {
    const programs = new Map([['jk1', null]])
    const result = applyStreamState(channel([source('a', true)]), undefined, programs)
    expect(result.program).toBeNull()
    expect(result.force).toBe(0)
  })

  it('ストリームに番組がなければ元の番組を使う', () => {
    const result = applyStreamState(channel([source('a', true)]), stat, new Map())
    expect(result.program?.title).toBe('元の番組')
  })

  it('設定済みソースが 1 つなら勢いなどをそのソースにも反映する', () => {
    const original = channel([source('a', true), source('b', false)])
    const result = applyStreamState(original, stat, new Map())
    expect(result.force).toBe(10)
    expect(result.totalComments).toBe(30)
    expect(result.sources[0]).toMatchObject({ force: 10, viewers: 20, totalComments: 30, lastResNo: 40 })
    expect(result.sources[1].force).toBe(0)
    expect(original.sources[0].force).toBe(0) // 元のオブジェクトは変えない
  })

  it('設定済みソースが複数ならソースの値はそのまま', () => {
    const result = applyStreamState(channel([source('a', true), source('b', true)]), stat, new Map())
    expect(result.force).toBe(10)
    expect(result.sources.map(s => s.force)).toEqual([0, 0])
  })
})
