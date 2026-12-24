// main.ts から切り出した、DOM・グローバル状態に依存しない処理（単体テストの対象）
import type { ChannelInfo, ProgramInfo, ScheduleResponse } from './types'

// ---- 保存値の読み込み ----
// 保存値が壊れていても（手で書き換えた・古い形式など）起動を止めず、既定値に戻す
export type ReadableStorage = Pick<Storage, 'getItem'>

export function readStoredNumber(storage: ReadableStorage, key: string, fallback: number, min: number, max: number) {
  const raw = storage.getItem(key)
  const value = raw === null || raw.trim() === '' ? fallback : Number(raw)
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback
}

export function readStoredStringArray(storage: ReadableStorage, key: string): string[] {
  try {
    const value: unknown = JSON.parse(storage.getItem(key) ?? '[]')
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

// ---- 表示するチャンネルの選択 ----
// 選択を保存したあとでサーバーに増えたチャンネルを、表示する側に加える。
// known（知っているチャンネル）にあって selected に無いものは利用者が外したものなので、そのままにする。
// 変更があったら true を返す
export function includeNewChannels(selected: Set<string>, known: Set<string>, videos: string[]): boolean {
  const added = videos.filter(video => !known.has(video))
  for (const video of added) {
    known.add(video)
    selected.add(video)
  }
  return added.length > 0
}

// ---- チャンネル一覧ストリームの再接続間隔 ----
// 失敗が続くほど間隔を延ばし（5 秒→最大 60 秒）、ゆらぎを加えて、サーバー再起動の直後や
// 接続数の上限で断られたときに全クライアントが同じ瞬間につなぎ直さないようにする
export function channelsStreamRetryDelay(failures: number, random: () => number = Math.random) {
  const base = Math.min(60000, 5000 * 2 ** Math.max(0, failures - 1))
  return base * (0.5 + random() * 0.5) + 1000
}

// ---- 自分の投稿の見分け ----
// 自分の投稿を、届いたコメントの中から見分けるための記録（送信順）。
// 投稿結果にコメント番号（no）が付けば番号で照合し、付かなければ（ニコ生の上流など）本文で照合する。
// 失敗した投稿や時間切れのものは捨て、他人の同じ本文を自分の投稿と取り違えないようにする
interface PendingOwnPost {
  text: string
  sentAt: number
  resultReceived: boolean
  matched: boolean
  no?: number
}

export const OWN_POST_MATCH_WINDOW_MS = 15000

export class OwnPostTracker {
  private posts: PendingOwnPost[] = []

  get pendingCount() { return this.posts.length }

  clear() {
    this.posts = []
  }

  record(text: string, now: number) {
    this.posts.push({ text, sentAt: now, resultReceived: false, matched: false })
  }

  // 投稿結果（postCommentResult / error）は送信順に返るので、まだ結果の来ていない一番古い投稿に当てる
  applyResult(ok: boolean, no: unknown, now: number) {
    const post = this.posts.find(p => !p.resultReceived)
    if (!post) return
    if (!ok) {
      this.posts = this.posts.filter(p => p !== post)
      return
    }
    post.resultReceived = true
    if (typeof no === 'number' && Number.isInteger(no)) post.no = no
    this.prune(now)
  }

  takeMatch(chat: { no: number; content: string }, now: number) {
    this.prune(now)
    let post = this.posts.find(p => !p.matched && p.no !== undefined && p.no === chat.no)
    // 番号の分からない投稿だけ本文で照合する（番号の分かっている投稿は番号が一致したときだけ）
    post ??= this.posts.find(p => !p.matched && p.no === undefined && p.text === chat.content)
    if (!post) return false
    post.matched = true
    this.prune(now)
    return true
  }

  private prune(now: number) {
    this.posts = this.posts.filter(post =>
      !(post.matched && post.resultReceived) && now - post.sentAt < OWN_POST_MATCH_WINDOW_MS)
  }
}

// ---- 表示用の整形 ----
// サーバーから届いた URL をリンクにしてよいか（javascript: などを開かないよう https に限る）
export function isHttpsUrl(url: string | null | undefined): url is string {
  return typeof url === 'string' && /^https:\/\//.test(url)
}

export function formatJst(utcStr: string | null): string {
  if (!utcStr) return '時刻不明'
  const ms = new Date(utcStr).getTime()
  if (Number.isNaN(ms)) return '時刻不明'
  const d = new Date(ms + 9 * 3600000)
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(d.getUTCDate()).padStart(2, '0')
  const hh = String(d.getUTCHours()).padStart(2, '0')
  const mn = String(d.getUTCMinutes()).padStart(2, '0')
  return `${mm}/${dd} ${hh}:${mn}`
}

export function formatCountdown(ms: number): string {
  if (ms <= 0) return '間もなく開始'
  const h = Math.floor(ms / 3600000)
  const m = Math.floor((ms % 3600000) / 60000)
  const s = Math.floor((ms % 60000) / 1000)
  if (h > 0) return `あと${h}時間${m}分`
  if (m > 0) return `あと${m}分${s}秒`
  return `あと${s}秒`
}

// 手動の日付選択や進行中の取得を自動更新で上書きしない。
// 放送日の切り替えは端末のタイムゾーンに依存せず、API が返した期間で判断する。
export function shouldRefreshSchedule(
  schedule: Pick<ScheduleResponse, 'startAt' | 'endAt' | 'loaded'> | null,
  selectedDate: string | null,
  loading: boolean,
  pendingDate: string | null,
  trigger: 'clock' | 'programs',
  now: number,
) {
  if (loading || selectedDate != null) return false
  if (trigger === 'programs' || pendingDate || !schedule?.loaded) return true
  return !(Date.parse(schedule.startAt) <= now && now < Date.parse(schedule.endAt))
}

export function addDays(dateStr: string, days: number): string {
  const d = new Date(dateStr + 'T12:00:00')
  d.setDate(d.getDate() + days)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

// ---- チャンネル一覧ストリームの値の反映 ----
export interface StreamStat {
  force: number
  viewers: number
  comments: number
  lastResNo: number
}

// stats / programs で届いた最新値をチャンネル情報に重ねる。
// 番組はストリームで届いたもの（null も「番組なし」として）を優先し、
// 設定済みのソースが 1 つだけなら勢いなどの値はそのソースにも反映する
export function applyStreamState(
  channel: ChannelInfo,
  stat: StreamStat | undefined,
  streamPrograms: ReadonlyMap<string, ProgramInfo | null>,
): ChannelInfo {
  const program = streamPrograms.has(channel.video)
    ? streamPrograms.get(channel.video) ?? null
    : channel.program ?? null

  if (!stat) return { ...channel, program }

  const sources = channel.sources.map(source => ({ ...source }))
  const configuredSources = sources.filter(source => source.configured)
  if (configuredSources.length === 1) {
    configuredSources[0].force = stat.force
    configuredSources[0].viewers = stat.viewers
    configuredSources[0].totalComments = stat.comments
    configuredSources[0].lastResNo = stat.lastResNo
  }

  return {
    ...channel,
    force: stat.force,
    viewers: stat.viewers,
    totalComments: stat.comments,
    lastResNo: stat.lastResNo,
    program,
    sources,
  }
}
