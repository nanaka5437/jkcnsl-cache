import './style.css'
import type {
  StatusResponse,
  ChannelInfo,
  ChannelSource,
  Chat,
  NichanThreadsMessage,
  ChannelsStreamMessage,
  ProgramInfo,
  ScheduleResponse,
  ScheduleProgram,
  ScheduleDateRange,
} from './types'
import { CommentOverlay } from './overlay'
import { POST_COLORS, POST_POSITIONS, POST_SIZES, parseCommandState, buildPostMail, compactPostMail, parsePostMail } from './postMail'
import {
  readStoredNumber,
  readStoredStringArray,
  includeNewChannels,
  channelsStreamRetryDelay,
  OwnPostTracker,
  isHttpsUrl,
  formatJst,
  formatCountdown,
  addDays,
  shouldRefreshSchedule,
  applyStreamState,
} from './clientLogic'

const LS_OPACITY = 'jkcnsl-overlay-opacity'
const LS_THEME = 'jkcnsl-theme'
const THEMES = [
  { value: 'navy', label: 'ネイビー' },
  { value: 'dark', label: 'ダーク' },
  { value: 'green', label: 'グリーン' },
  { value: 'wine', label: 'ワイン' },
  { value: 'white', label: 'ホワイト' },
  { value: 'cream', label: 'クリーム' },
]
const THEME_VALUES = new Set(THEMES.map(theme => theme.value))

// ─── State ────────────────────────────────────────────────────────────────────
let channels: ChannelInfo[] = []
let selectedChannel: string | null = null
let channelsWs: WebSocket | null = null
let ws: WebSocket | null = null
let overlay: CommentOverlay | null = null
const streamStats = new Map<string, { force: number; viewers: number; comments: number; lastResNo: number }>()
const streamPrograms = new Map<string, ProgramInfo | null>()
type ViewMode = 'watch' | 'schedule'
let viewMode: ViewMode = 'watch'
let schedule: ScheduleResponse | null = null
let scheduleLoading = false
let scheduleRefreshQueued = false
let scheduleFetchEpoch = 0
let schedulePendingDate: string | null = null
let scheduleSelectedDate: string | null = null
let scheduleDateRange: ScheduleDateRange = { earliestDate: null, latestDate: null }
const LS_NG          = 'jkcnsl-ng-users'
const LS_FONT_SCALE  = 'jkcnsl-font-scale'
const LS_SCROLL_SPEED = 'jkcnsl-scroll-speed'
const LS_SCROLL_RANGE = 'jkcnsl-scroll-range'
const LS_SCROLL_LIMIT = 'jkcnsl-scroll-limit'
const LS_COLLAPSED_CHANNELS = 'jkcnsl-collapsed-channels'
const LS_SIDEBAR_SEARCH = 'jkcnsl-sidebar-search'
const LS_SIDEBAR_CHANNEL_FILTERS = 'jkcnsl-sidebar-channel-filters'
const LS_SIDEBAR_CHANNEL_FILTERS_SET = 'jkcnsl-sidebar-channel-filters-set'
const LS_SIDEBAR_CHANNEL_FILTERS_KNOWN = 'jkcnsl-sidebar-channel-filters-known'
const LS_CHANNEL_PROGRAM_GENRE_COLOR = 'jkcnsl-channel-program-genre-color'
const LS_SCHEDULE_GENRE_FILTERS = 'jkcnsl-schedule-genre-filters'
const LS_SCHEDULE_CHANNEL_FILTERS = 'jkcnsl-schedule-channel-filters'
const LS_SCHEDULE_CHANNEL_FILTERS_SET = 'jkcnsl-schedule-channel-filters-set'
const LS_SCHEDULE_CHANNEL_FILTERS_KNOWN = 'jkcnsl-schedule-channel-filters-known'
const MIN_SCROLL_DURATION_MS = 2000
const MAX_SCROLL_DURATION_MS = 12000

let savedOpacity      = readStoredNumber(localStorage, LS_OPACITY, 1, 0, 1)
let savedFontScale    = readStoredNumber(localStorage, LS_FONT_SCALE, 1, 0.5, 2)
let savedScrollDuration = readStoredNumber(localStorage, LS_SCROLL_SPEED, MIN_SCROLL_DURATION_MS, MIN_SCROLL_DURATION_MS, MAX_SCROLL_DURATION_MS)
let savedScrollRange = readStoredNumber(localStorage, LS_SCROLL_RANGE, 0.7, 0.5, 1)
let savedScrollLimit = readStoredNumber(localStorage, LS_SCROLL_LIMIT, 320, 50, 400)
let savedTheme = localStorage.getItem(LS_THEME) ?? 'navy'
if (savedTheme === 'pastel') savedTheme = 'white'
if (!THEME_VALUES.has(savedTheme)) savedTheme = 'navy'
document.documentElement.dataset.theme = savedTheme
let sidebarSearchText = localStorage.getItem(LS_SIDEBAR_SEARCH) ?? ''
let channelProgramGenreColor = localStorage.getItem(LS_CHANNEL_PROGRAM_GENRE_COLOR) === '1'
const sidebarChannelFilters = new Set<string>(readStoredStringArray(localStorage, LS_SIDEBAR_CHANNEL_FILTERS))
let sidebarChannelFiltersInitialized = localStorage.getItem(LS_SIDEBAR_CHANNEL_FILTERS_SET) === '1'
const sidebarKnownChannels = new Set<string>(readStoredStringArray(localStorage, LS_SIDEBAR_CHANNEL_FILTERS_KNOWN))
const scheduleGenreFilters = new Set<string>(readStoredStringArray(localStorage, LS_SCHEDULE_GENRE_FILTERS))
const scheduleChannelFilters = new Set<string>(readStoredStringArray(localStorage, LS_SCHEDULE_CHANNEL_FILTERS))
let scheduleChannelFiltersInitialized = localStorage.getItem(LS_SCHEDULE_CHANNEL_FILTERS_SET) === '1'
const scheduleKnownChannels = new Set<string>(readStoredStringArray(localStorage, LS_SCHEDULE_CHANNEL_FILTERS_KNOWN))
let scheduleChannelSearchText = ''
let scheduleDrag: {
  active: boolean
  moved: boolean
  startX: number
  startY: number
  scrollLeft: number
  scrollTop: number
} | null = null
let commentLogQueue: Chat[] = []
// 5ch ソースのスレ絞り込み（表示しないスレの id）。スレは入れ替わるので保存しない
let nichanThreads: NichanThreadsMessage | null = null
const nichanHiddenThreads = new Set<string>()
let commentLogFlushScheduled = false
const COMMENT_LOG_MAX_ITEMS = 100
const COMMENT_LOG_FLUSH_LIMIT = 24
const COMMENT_LOG_ENABLED = true
let channelListRenderPending = false
let channelListPointerInside = false
type WsState = 'idle' | 'connecting' | 'connected' | 'disconnected'
let wsState: WsState = 'idle'
let reconnectAt = 0
let manualDisconnected = false
let connectionEpoch = 0
let watchWs: WebSocket | null = null
let watchKeepSeatTimer: number | null = null
// 自分の投稿を、届いたコメントの中から見分けるための記録（clientLogic.ts の OwnPostTracker）
const ownPosts = new OwnPostTracker()

let vposBaseTime: number | null = null
const LS_COOKIE    = 'jkcnsl-user-cookie'
const LS_MFA_TOKEN = 'jkcnsl-mfa-token'
const LS_LOGIN_EMAIL = 'jkcnsl-login-email'
const LS_POST_MAIL = 'jkcnsl-post-mail'
const DEFAULT_POST_MAIL = 'white naka medium defont'
let userCookie      = localStorage.getItem(LS_COOKIE) ?? ''
let mfaTrustedToken = localStorage.getItem(LS_MFA_TOKEN) ?? ''
let savedLoginEmail = localStorage.getItem(LS_LOGIN_EMAIL) ?? ''
let savedPostMail   = localStorage.getItem(LS_POST_MAIL) ?? DEFAULT_POST_MAIL

const ngSet = new Set<string>(readStoredStringArray(localStorage, LS_NG))
const collapsedChannels = new Set<string>(readStoredStringArray(localStorage, LS_COLLAPSED_CHANNELS))
const GENRES = [
  { code: '0x0', name: 'ニュース／報道' },
  { code: '0x1', name: 'スポーツ' },
  { code: '0x2', name: '情報／ワイドショー' },
  { code: '0x3', name: 'ドラマ' },
  { code: '0x4', name: '音楽' },
  { code: '0x5', name: 'バラエティ' },
  { code: '0x6', name: '映画' },
  { code: '0x7', name: 'アニメ／特撮' },
  { code: '0x8', name: 'ドキュメンタリー／教養' },
  { code: '0x9', name: '劇場／公演' },
  { code: '0xA', name: '趣味／教育' },
  { code: '0xB', name: '福祉' },
  { code: '0xF', name: 'その他' },
]

function saveNg() {
  localStorage.setItem(LS_NG, JSON.stringify([...ngSet]))
}

function saveCollapsedChannels() {
  localStorage.setItem(LS_COLLAPSED_CHANNELS, JSON.stringify([...collapsedChannels]))
}

function saveSidebarChannelFilters() {
  localStorage.setItem(LS_SIDEBAR_CHANNEL_FILTERS, JSON.stringify([...sidebarChannelFilters]))
  localStorage.setItem(LS_SIDEBAR_CHANNEL_FILTERS_SET, '1')
  localStorage.setItem(LS_SIDEBAR_CHANNEL_FILTERS_KNOWN, JSON.stringify([...sidebarKnownChannels]))
  sidebarChannelFiltersInitialized = true
}

function ensureSidebarChannelFiltersInitialized() {
  if (channels.length === 0)
    return

  // 以前の版は「知っているチャンネル」を保存していない。一覧に無いのが、利用者が外したからか、あとから増えたからかを
  // 区別できないので、最初の一度だけは今あるチャンネルをすべて知っているものとし、選択を変えない
  if (sidebarChannelFiltersInitialized && localStorage.getItem(LS_SIDEBAR_CHANNEL_FILTERS_KNOWN) === null) {
    for (const ch of channels)
      sidebarKnownChannels.add(ch.video)
    saveSidebarChannelFilters()
    return
  }

  if (includeNewChannels(sidebarChannelFilters, sidebarKnownChannels, channels.map(ch => ch.video)))
    saveSidebarChannelFilters()
}

function renderSidebarChannelOptions() {
  sidebarChannelOptions.innerHTML = ''
  ensureSidebarChannelFiltersInitialized()
  const groups = [
    { label: '地上波', items: channels.filter(ch => !ch.bs) },
    { label: 'BS', items: channels.filter(ch => ch.bs) },
  ]
  for (const group of groups) {
    if (group.items.length === 0) continue
    const header = document.createElement('div')
    header.className = 'sidebar-channel-filter-group'
    header.textContent = group.label
    sidebarChannelOptions.append(header)
    for (const ch of group.items) {
      const label = document.createElement('label')
      label.className = 'sidebar-channel-option'
      const checkbox = document.createElement('input')
      checkbox.type = 'checkbox'
      checkbox.checked = sidebarChannelFilters.has(ch.video)
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) sidebarChannelFilters.add(ch.video)
        else sidebarChannelFilters.delete(ch.video)
        saveSidebarChannelFilters()
        renderChannelList(true)
      })
      const name = document.createElement('span')
      name.textContent = ch.name
      const video = document.createElement('span')
      video.className = 'sidebar-channel-option-video'
      video.textContent = ch.video
      label.append(checkbox, name, video)
      sidebarChannelOptions.append(label)
    }
  }
}

function setSidebarChannelFilters(videos: string[]) {
  sidebarChannelFilters.clear()
  for (const video of videos)
    sidebarChannelFilters.add(video)
  saveSidebarChannelFilters()
  renderSidebarChannelOptions()
  renderChannelList(true)
}

function addSidebarChannelFilters(videos: string[]) {
  for (const video of videos)
    sidebarChannelFilters.add(video)
  saveSidebarChannelFilters()
  renderSidebarChannelOptions()
  renderChannelList(true)
}

function saveScheduleGenreFilters() {
  localStorage.setItem(LS_SCHEDULE_GENRE_FILTERS, JSON.stringify([...scheduleGenreFilters]))
}

function saveScheduleChannelFilters() {
  localStorage.setItem(LS_SCHEDULE_CHANNEL_FILTERS, JSON.stringify([...scheduleChannelFilters]))
  localStorage.setItem(LS_SCHEDULE_CHANNEL_FILTERS_SET, '1')
  localStorage.setItem(LS_SCHEDULE_CHANNEL_FILTERS_KNOWN, JSON.stringify([...scheduleKnownChannels]))
  scheduleChannelFiltersInitialized = true
}

function sourceScheduleChannels() {
  return schedule?.channels.length ? schedule.channels : channels
}

function ensureScheduleChannelFiltersInitialized() {
  const sourceChannels = sourceScheduleChannels()
  if (sourceChannels.length === 0)
    return

  if (!scheduleChannelFiltersInitialized) {
    for (const ch of sourceChannels) {
      scheduleChannelFilters.add(ch.video)
      scheduleKnownChannels.add(ch.video)
    }
    saveScheduleChannelFilters()
    return
  }

  if (includeNewChannels(scheduleChannelFilters, scheduleKnownChannels, sourceChannels.map(ch => ch.video)))
    saveScheduleChannelFilters()
  else
    localStorage.setItem(LS_SCHEDULE_CHANNEL_FILTERS_KNOWN, JSON.stringify([...scheduleKnownChannels]))
}

function renderScheduleGenreOptions() {
  scheduleGenreOptions.innerHTML = ''
  for (const genre of GENRES) {
    const label = document.createElement('label')
    label.className = `schedule-genre-option ${genreClass(genre.code)}`
    const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'
    checkbox.checked = scheduleGenreFilters.has(genre.code)
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) scheduleGenreFilters.add(genre.code)
      else scheduleGenreFilters.delete(genre.code)
      saveScheduleGenreFilters()
      renderSchedule()
    })
    const swatch = document.createElement('span')
    swatch.className = 'schedule-genre-swatch'
    const text = document.createElement('span')
    text.textContent = genre.name
    label.append(checkbox, swatch, text)
    scheduleGenreOptions.append(label)
  }
}

function renderScheduleChannelOptions() {
  scheduleChannelOptions.innerHTML = ''
  ensureScheduleChannelFiltersInitialized()
  const query = scheduleChannelSearchText.trim().toLowerCase()
  const sourceChannels = sourceScheduleChannels()
  const groups = [
    { label: '地上波', items: sourceChannels.filter(ch => !ch.bs) },
    { label: 'BS', items: sourceChannels.filter(ch => ch.bs) },
  ]
  for (const group of groups) {
    const items = group.items.filter(ch =>
      !query || ch.name.toLowerCase().includes(query) || ch.video.toLowerCase().includes(query))
    if (items.length === 0) continue
    const header = document.createElement('div')
    header.className = 'schedule-channel-filter-group'
    header.textContent = group.label
    scheduleChannelOptions.append(header)
    for (const ch of items) {
      const label = document.createElement('label')
      label.className = 'schedule-channel-option'
      const checkbox = document.createElement('input')
      checkbox.type = 'checkbox'
      checkbox.checked = scheduleChannelFilters.has(ch.video)
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) scheduleChannelFilters.add(ch.video)
        else scheduleChannelFilters.delete(ch.video)
        saveScheduleChannelFilters()
        renderSchedule()
      })
      const name = document.createElement('span')
      name.textContent = ch.name
      const video = document.createElement('span')
      video.className = 'schedule-channel-option-video'
      video.textContent = ch.video
      label.append(checkbox, name, video)
      scheduleChannelOptions.append(label)
    }
  }
}

function setScheduleChannelFilters(videos: string[]) {
  scheduleChannelFilters.clear()
  for (const video of videos)
    scheduleChannelFilters.add(video)
  saveScheduleChannelFilters()
  renderScheduleChannelOptions()
  renderSchedule()
}

function addScheduleChannelFilters(videos: string[]) {
  for (const video of videos)
    scheduleChannelFilters.add(video)
  saveScheduleChannelFilters()
  renderScheduleChannelOptions()
  renderSchedule()
}

function escapeAttr(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

// ─── DOM ──────────────────────────────────────────────────────────────────────
const app = document.getElementById('app')!
app.innerHTML = `
<div id="layout">
  <aside id="sidebar">
    <div id="sidebar-header">
      <span>ニコニコ実況</span>
      <button id="sidebar-settings-btn" title="チャンネル一覧設定" type="button">⚙</button>
    </div>
    <div id="view-tabs">
      <button id="watch-tab" class="active" type="button">実況</button>
      <button id="schedule-tab" type="button">番組表</button>
    </div>
    <div id="sidebar-settings-panel" hidden>
      <div class="sidebar-settings-section">
        <div class="sidebar-settings-label">外観</div>
        <label class="sidebar-settings-select">
          <span>テーマ</span>
          <select id="theme-select">
            ${THEMES.map(theme =>
              `<option value="${theme.value}" ${savedTheme === theme.value ? 'selected' : ''}>${theme.label}</option>`)
              .join('')}
          </select>
        </label>
      </div>
      <div class="sidebar-settings-section">
        <div class="sidebar-settings-label">表示</div>
        <label class="sidebar-settings-check">
          <input type="checkbox" id="channel-program-genre-color" ${channelProgramGenreColor ? 'checked' : ''} />
          <span>番組名にジャンル色を使う</span>
        </label>
      </div>
      <div class="sidebar-settings-section">
        <div class="sidebar-settings-head">
          <span>表示チャンネル</span>
          <button id="sidebar-channel-all" type="button">全表示</button>
        </div>
        <div class="sidebar-channel-actions">
          <button id="sidebar-channel-clear" type="button">全解除</button>
          <button id="sidebar-channel-terrestrial" type="button">地上波追加</button>
          <button id="sidebar-channel-bs" type="button">BS追加</button>
        </div>
        <input id="search" type="search" placeholder="チャンネル一覧検索…" value="${escapeAttr(sidebarSearchText)}" />
        <div id="sidebar-channel-options"></div>
      </div>
      <div class="sidebar-settings-section">
        <button id="sidebar-reset" type="button">設定リセット</button>
      </div>
    </div>
    <ul id="ch-list"></ul>
  </aside>
  <main id="main">
    <div id="stage">
      <div id="overlay-area"></div>
      <div id="program-banner"></div>
      <div id="stage-info"></div>
      <button id="connection-action-btn" type="button" hidden>切断</button>
      <button id="settings-btn" title="設定" type="button">⚙</button>
      <div id="settings-panel" hidden>
        <div class="settings-row">
          <span>透過率</span>
          <input type="range" id="opacity-slider" min="0" max="100" step="1"
                 value="${Math.round(savedOpacity * 100)}" />
          <span id="opacity-val">${Math.round(savedOpacity * 100)}%</span>
        </div>
        <div class="settings-row">
          <span>文字サイズ</span>
          <input type="range" id="font-slider" min="50" max="200" step="10"
                 value="${Math.round(savedFontScale * 100)}" />
          <span id="font-val">${Math.round(savedFontScale * 100)}%</span>
        </div>
        <div class="settings-row">
          <span>流れる速さ</span>
          <input type="range" id="speed-slider" min="2" max="12" step="1"
                 value="${Math.round(savedScrollDuration / 1000)}" />
          <span id="speed-val">${Math.round(savedScrollDuration / 1000)}秒</span>
        </div>
        <div class="settings-row">
          <span>表示範囲</span>
          <input type="range" id="scroll-range-slider" min="50" max="100" step="5"
                 value="${Math.round(savedScrollRange * 100)}" />
          <span id="scroll-range-val">${Math.round(savedScrollRange * 100)}%</span>
        </div>
        <div class="settings-row">
          <span>同時表示数</span>
          <input type="range" id="scroll-limit-slider" min="50" max="400" step="10"
                 value="${savedScrollLimit}" />
          <span id="scroll-limit-val">${savedScrollLimit}</span>
        </div>
        <div class="settings-divider"></div>
        <div class="settings-section-label">NGユーザー <span id="ng-count"></span></div>
        <ul id="ng-list"></ul>
        <div id="ng-empty">なし</div>
        <div class="settings-divider"></div>
        <div class="settings-section-label">ニコニコアカウント</div>
        <div class="settings-cookie-row">
          <input type="email" id="login-email" placeholder="メールアドレス" autocomplete="email" />
        </div>
        <div class="settings-cookie-row">
          <input type="password" id="login-password" placeholder="パスワード" autocomplete="current-password" />
          <button id="login-btn">ログイン</button>
        </div>
        <div id="mfa-area" hidden>
          <div class="settings-cookie-row">
            <input type="text" id="otp-input" placeholder="6桁のワンタイムパスワード"
                   maxlength="6" inputmode="numeric" autocomplete="one-time-code" />
            <button id="otp-btn">送信</button>
          </div>
          <label class="otp-trust-label">
            <input type="checkbox" id="otp-trust" checked /> この端末を信頼する
          </label>
        </div>
        <div id="cookie-status"></div>
        <div id="cookie-hint">2段階認証に対応</div>
      </div>
    </div>
    <section id="schedule-view" hidden>
      <div id="schedule-toolbar">
        <span id="schedule-status"></span>
        <div id="schedule-date-nav">
          <button id="schedule-prev-date" type="button" title="前の日">◀</button>
          <input type="date" id="schedule-date-input" />
          <button id="schedule-next-date" type="button" title="次の日">▶</button>
          <button id="schedule-today-btn" type="button">今日</button>
        </div>
        <button id="schedule-settings-btn" title="番組表設定" type="button">⚙</button>
      </div>
      <div id="schedule-settings-panel" hidden>
        <div class="schedule-settings-head">
          <span>ジャンル</span>
          <button id="schedule-genre-clear" type="button">解除</button>
        </div>
        <div id="schedule-genre-options"></div>
        <div class="schedule-settings-divider"></div>
        <div class="schedule-settings-head">
          <span>チャンネル</span>
          <button id="schedule-channel-all" type="button">全表示</button>
        </div>
        <div class="schedule-channel-actions">
          <button id="schedule-channel-clear" type="button">全解除</button>
          <button id="schedule-channel-terrestrial" type="button">地上波追加</button>
          <button id="schedule-channel-bs" type="button">BS追加</button>
        </div>
        <input id="schedule-channel-search" type="search" placeholder="チャンネル検索" />
        <div id="schedule-channel-options"></div>
      </div>
      <div id="schedule-scroll">
        <div id="schedule-grid"></div>
      </div>
    </section>
    <div id="comment-panel">
      <div id="nichan-threads" hidden></div>
      <div id="comment-list-wrap"><ul id="comment-list"></ul></div>
      <div id="post-area" hidden>
        <button id="cmd-toggle" title="コマンドを選択" type="button">▼</button>
        <div id="cmd-palette" hidden>
          <div class="cmd-head">
            <span>コマンド</span>
            <button id="cmd-reset" type="button">デフォルト</button>
          </div>
          <div class="cmd-label">色</div>
          <div class="cmd-row" id="cmd-colors"></div>
          <div class="cmd-label">位置</div>
          <div class="cmd-row cmd-segments" id="cmd-positions"></div>
          <div class="cmd-label">サイズ</div>
          <div class="cmd-row cmd-segments" id="cmd-sizes"></div>
          <div class="cmd-label">直接入力</div>
          <input id="post-mail" type="text" placeholder="コマンドを入力" />
        </div>
        <input id="post-text" type="text" placeholder="コメントを入力 (75文字)" maxlength="75" />
        <button id="post-anon" class="anon-on" title="匿名 ON/OFF">184</button>
        <button id="post-btn">投稿</button>
      </div>
      <div id="status-bar"></div>
    </div>
  </main>
</div>
`

const chListEl    = document.getElementById('ch-list')!
const searchEl    = document.getElementById('search') as HTMLInputElement
const sidebarSettingsBtn = document.getElementById('sidebar-settings-btn')!
const sidebarSettingsPanel = document.getElementById('sidebar-settings-panel') as HTMLElement
const sidebarReset = document.getElementById('sidebar-reset')!
const sidebarChannelAll = document.getElementById('sidebar-channel-all')!
const sidebarChannelClear = document.getElementById('sidebar-channel-clear')!
const sidebarChannelTerrestrial = document.getElementById('sidebar-channel-terrestrial')!
const sidebarChannelBs = document.getElementById('sidebar-channel-bs')!
const sidebarChannelOptions = document.getElementById('sidebar-channel-options')!
const themeSelect = document.getElementById('theme-select') as HTMLSelectElement
const watchTab     = document.getElementById('watch-tab')!
const scheduleTab  = document.getElementById('schedule-tab')!
const overlayArea = document.getElementById('overlay-area')!
const programBanner = document.getElementById('program-banner')!
const stageInfo   = document.getElementById('stage-info')!
const connectionActionBtn = document.getElementById('connection-action-btn') as HTMLButtonElement
const commentList = document.getElementById('comment-list')!
const nichanThreadsEl = document.getElementById('nichan-threads') as HTMLElement
const statusBar   = document.getElementById('status-bar')!
const settingsBtn = document.getElementById('settings-btn')!
const settingsPanel = document.getElementById('settings-panel') as HTMLElement
const opacitySlider = document.getElementById('opacity-slider') as HTMLInputElement
const opacityVal    = document.getElementById('opacity-val')!
const ngListEl      = document.getElementById('ng-list')!
const ngEmpty       = document.getElementById('ng-empty')!
const ngCount       = document.getElementById('ng-count')!
const fontSlider    = document.getElementById('font-slider') as HTMLInputElement
const fontVal       = document.getElementById('font-val')!
const speedSlider   = document.getElementById('speed-slider') as HTMLInputElement
const speedVal      = document.getElementById('speed-val')!
const scrollRangeSlider = document.getElementById('scroll-range-slider') as HTMLInputElement
const scrollRangeVal = document.getElementById('scroll-range-val')!
const scrollLimitSlider = document.getElementById('scroll-limit-slider') as HTMLInputElement
const scrollLimitVal = document.getElementById('scroll-limit-val')!
const channelProgramGenreColorInput = document.getElementById('channel-program-genre-color') as HTMLInputElement
const loginEmail    = document.getElementById('login-email') as HTMLInputElement
const loginPassword = document.getElementById('login-password') as HTMLInputElement
const loginBtn      = document.getElementById('login-btn')!
const cookieStatus  = document.getElementById('cookie-status')!
const mfaArea       = document.getElementById('mfa-area') as HTMLElement
const otpInput      = document.getElementById('otp-input') as HTMLInputElement
const otpBtn        = document.getElementById('otp-btn')!
const otpTrust      = document.getElementById('otp-trust') as HTMLInputElement
const postArea      = document.getElementById('post-area') as HTMLElement
const postMail      = document.getElementById('post-mail') as HTMLInputElement
const cmdToggle     = document.getElementById('cmd-toggle')!
const cmdPalette    = document.getElementById('cmd-palette') as HTMLElement
const cmdReset      = document.getElementById('cmd-reset')!
const cmdColors     = document.getElementById('cmd-colors')!
const cmdPositions  = document.getElementById('cmd-positions')!
const cmdSizes      = document.getElementById('cmd-sizes')!
const postText      = document.getElementById('post-text') as HTMLInputElement
const postAnonBtn   = document.getElementById('post-anon')!
const postBtn       = document.getElementById('post-btn')!
const stageEl       = document.getElementById('stage') as HTMLElement
const commentPanel  = document.getElementById('comment-panel') as HTMLElement
const scheduleView  = document.getElementById('schedule-view') as HTMLElement
const scheduleStatus = document.getElementById('schedule-status')!
const scheduleSettingsBtn = document.getElementById('schedule-settings-btn')!
const scheduleSettingsPanel = document.getElementById('schedule-settings-panel') as HTMLElement
const scheduleGenreOptions = document.getElementById('schedule-genre-options')!
const scheduleGenreClear = document.getElementById('schedule-genre-clear')!
const scheduleChannelAll = document.getElementById('schedule-channel-all')!
const scheduleChannelClear = document.getElementById('schedule-channel-clear')!
const scheduleChannelTerrestrial = document.getElementById('schedule-channel-terrestrial')!
const scheduleChannelBs = document.getElementById('schedule-channel-bs')!
const scheduleChannelSearch = document.getElementById('schedule-channel-search') as HTMLInputElement
const scheduleChannelOptions = document.getElementById('schedule-channel-options')!
const scheduleScroll = document.getElementById('schedule-scroll')!
const scheduleGrid  = document.getElementById('schedule-grid')!
const schedulePrevDateBtn = document.getElementById('schedule-prev-date') as HTMLButtonElement
const scheduleNextDateBtn = document.getElementById('schedule-next-date') as HTMLButtonElement
const scheduleDateInput = document.getElementById('schedule-date-input') as HTMLInputElement
const scheduleTodayBtn  = document.getElementById('schedule-today-btn') as HTMLButtonElement

chListEl.addEventListener('pointerenter', () => { channelListPointerInside = true })
chListEl.addEventListener('pointerleave', () => {
  channelListPointerInside = false
  if (channelListRenderPending) {
    channelListRenderPending = false
    renderChannelList(true)
  }
})

// ─── Settings ─────────────────────────────────────────────────────────────────
settingsBtn.addEventListener('click', () => {
  settingsPanel.hidden = !settingsPanel.hidden
})
connectionActionBtn.addEventListener('click', () => {
  if (manualDisconnected)
    reconnectSelectedChannel()
  else
    disconnectSelectedChannel()
})
sidebarSettingsBtn.addEventListener('click', () => {
  sidebarSettingsPanel.hidden = !sidebarSettingsPanel.hidden
})
sidebarChannelAll.addEventListener('click', () => setSidebarChannelFilters(channels.map(ch => ch.video)))
sidebarChannelClear.addEventListener('click', () => setSidebarChannelFilters([]))
sidebarChannelTerrestrial.addEventListener('click', () =>
  addSidebarChannelFilters(channels.filter(ch => !ch.bs).map(ch => ch.video)))
sidebarChannelBs.addEventListener('click', () =>
  addSidebarChannelFilters(channels.filter(ch => ch.bs).map(ch => ch.video)))
themeSelect.addEventListener('change', () => {
  savedTheme = themeSelect.value
  localStorage.setItem(LS_THEME, savedTheme)
  document.documentElement.dataset.theme = savedTheme
})
sidebarReset.addEventListener('click', () => {
  if (!confirm('チャンネル一覧の検索・表示設定・折りたたみ状態をリセットしますか？'))
    return
  sidebarSearchText = ''
  searchEl.value = ''
  channelProgramGenreColor = false
  channelProgramGenreColorInput.checked = false
  collapsedChannels.clear()
  sidebarChannelFilters.clear()
  sidebarKnownChannels.clear()
  includeNewChannels(sidebarChannelFilters, sidebarKnownChannels, channels.map(ch => ch.video))
  localStorage.removeItem(LS_SIDEBAR_SEARCH)
  localStorage.setItem(LS_CHANNEL_PROGRAM_GENRE_COLOR, '0')
  saveSidebarChannelFilters()
  saveCollapsedChannels()
  applyChannelProgramGenreColorSetting()
  renderSidebarChannelOptions()
  renderChannelList(true)
})

function applyChannelProgramGenreColorSetting() {
  app.classList.toggle('channel-program-genre-color', channelProgramGenreColor)
}

channelProgramGenreColorInput.addEventListener('change', () => {
  channelProgramGenreColor = channelProgramGenreColorInput.checked
  localStorage.setItem(LS_CHANNEL_PROGRAM_GENRE_COLOR, channelProgramGenreColor ? '1' : '0')
  applyChannelProgramGenreColorSetting()
})

watchTab.addEventListener('click', () => setViewMode('watch'))
scheduleTab.addEventListener('click', () => setViewMode('schedule'))
scheduleSettingsBtn.addEventListener('click', () => {
  scheduleSettingsPanel.hidden = !scheduleSettingsPanel.hidden
})
scheduleGenreClear.addEventListener('click', () => {
  scheduleGenreFilters.clear()
  saveScheduleGenreFilters()
  renderScheduleGenreOptions()
  renderSchedule()
})
scheduleChannelAll.addEventListener('click', () =>
  setScheduleChannelFilters(sourceScheduleChannels().map(ch => ch.video)))
scheduleChannelClear.addEventListener('click', () => setScheduleChannelFilters([]))
scheduleChannelTerrestrial.addEventListener('click', () => {
  addScheduleChannelFilters(sourceScheduleChannels().filter(ch => !ch.bs).map(ch => ch.video))
})
scheduleChannelBs.addEventListener('click', () => {
  addScheduleChannelFilters(sourceScheduleChannels().filter(ch => ch.bs).map(ch => ch.video))
})
scheduleChannelSearch.addEventListener('input', () => {
  scheduleChannelSearchText = scheduleChannelSearch.value
  renderScheduleChannelOptions()
})
schedulePrevDateBtn.addEventListener('click', () => {
  const base = schedule?.date ?? currentBroadcastDateString()
  fetchSchedule(addDays(base, -1))
})
scheduleNextDateBtn.addEventListener('click', () => {
  const base = schedule?.date ?? currentBroadcastDateString()
  fetchSchedule(addDays(base, 1))
})
scheduleDateInput.addEventListener('change', () => {
  if (scheduleDateInput.value) fetchSchedule(scheduleDateInput.value)
})
scheduleTodayBtn.addEventListener('click', () => {
  scheduleSelectedDate = null
  fetchSchedule()
})

function setViewMode(mode: ViewMode) {
  viewMode = mode
  watchTab.classList.toggle('active', mode === 'watch')
  scheduleTab.classList.toggle('active', mode === 'schedule')
  stageEl.hidden = mode !== 'watch'
  commentPanel.hidden = mode !== 'watch'
  scheduleView.hidden = mode !== 'schedule'
  if (mode === 'schedule') {
    // 番組表を閉じている間の更新は取りに行っていないので、開くたびに取り直す
    refreshSchedule('programs')
    updateScheduleDateNav()
  }
}

opacitySlider.addEventListener('input', () => {
  savedOpacity = Number(opacitySlider.value) / 100
  opacityVal.textContent = Math.round(savedOpacity * 100) + '%'
  localStorage.setItem(LS_OPACITY, String(savedOpacity))
  if (overlay) overlay.opacity = savedOpacity
})

fontSlider.addEventListener('input', () => {
  savedFontScale = Number(fontSlider.value) / 100
  fontVal.textContent = Math.round(savedFontScale * 100) + '%'
  localStorage.setItem(LS_FONT_SCALE, String(savedFontScale))
  if (overlay) overlay.fontScale = savedFontScale
})

speedSlider.addEventListener('input', () => {
  savedScrollDuration = Number(speedSlider.value) * 1000
  speedVal.textContent = speedSlider.value + '秒'
  localStorage.setItem(LS_SCROLL_SPEED, String(savedScrollDuration))
  if (overlay) overlay.scrollDuration = savedScrollDuration
})

scrollRangeSlider.addEventListener('input', () => {
  savedScrollRange = Number(scrollRangeSlider.value) / 100
  scrollRangeVal.textContent = scrollRangeSlider.value + '%'
  localStorage.setItem(LS_SCROLL_RANGE, String(savedScrollRange))
  if (overlay) overlay.scrollRange = savedScrollRange
})

scrollLimitSlider.addEventListener('input', () => {
  savedScrollLimit = Number(scrollLimitSlider.value)
  scrollLimitVal.textContent = String(savedScrollLimit)
  localStorage.setItem(LS_SCROLL_LIMIT, String(savedScrollLimit))
  if (overlay) overlay.maxScrollComments = savedScrollLimit
})

// ─── Login
loginEmail.value = savedLoginEmail

let pendingMfaToken = ""
let pendingLoginEmail = ""

function updateLoginUi() {
  loginBtn.textContent = userCookie ? 'ログアウト' : 'ログイン'
  if (userCookie) {
    cookieStatus.textContent = '✓ ログイン済み'
    cookieStatus.className = 'cookie-ok'
  }
  updatePostArea()
}

function saveLoginEmail(email: string) {
  savedLoginEmail = email
  localStorage.setItem(LS_LOGIN_EMAIL, email)
  loginEmail.value = email
}

function applySession(userSession: string, mfaTrustedDeviceToken?: string, email?: string) {
  userCookie = 'user_session=' + userSession
  localStorage.setItem(LS_COOKIE, userCookie)
  if (email) saveLoginEmail(email)
  if (mfaTrustedDeviceToken) {
    mfaTrustedToken = mfaTrustedDeviceToken
    localStorage.setItem(LS_MFA_TOKEN, mfaTrustedDeviceToken)
  }
  loginPassword.value = ''
  mfaArea.hidden = true
  cookieStatus.textContent = '✓ ログイン成功'
  cookieStatus.className = 'cookie-ok'
  loginBtn.textContent = 'ログアウト'
  updatePostArea()
  if (selectedChannel && !manualDisconnected) connectWatchWs(selectedChannel)
}

function doLogout() {
  userCookie = ''
  localStorage.removeItem(LS_COOKIE)
  loginPassword.value = ''
  pendingMfaToken = ''
  pendingLoginEmail = ''
  mfaArea.hidden = true
  watchWs?.close()
  watchWs = null
  clearWatchKeepSeatTimer()
  vposBaseTime = null
  ownPosts.clear()
  cookieStatus.textContent = 'ログアウトしました'
  cookieStatus.className = 'cookie-none'
  loginBtn.textContent = 'ログイン'
  updatePostArea()
  if (selectedChannel && !manualDisconnected && isSelectedAccountlessPostSource())
    connectWatchWs(selectedChannel)
}

async function doLogin() {
  if (userCookie || loginBtn.hasAttribute('disabled')) return
  const email = loginEmail.value.trim()
  const password = loginPassword.value
  if (!email || !password) return
  loginBtn.textContent = '接続中…'
  loginBtn.setAttribute('disabled', '')
  cookieStatus.textContent = ''
  mfaArea.hidden = true
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, mfaTrustedDeviceToken: mfaTrustedToken || null }),
    })
    const json = await res.json() as { userSession?: string; mfaTrustedDeviceToken?: string; mfaRequired?: boolean; mfaToken?: string; error?: string }
    if (json.error) {
      cookieStatus.textContent = json.error
      cookieStatus.className = 'cookie-none'
    } else if (json.mfaRequired && json.mfaToken) {
      pendingMfaToken = json.mfaToken
      pendingLoginEmail = email
      mfaArea.hidden = false
      otpInput.value = ''
      otpInput.focus()
      cookieStatus.textContent = '2段階認証コードを入力してください'
      cookieStatus.className = 'cookie-none'
    } else if (json.userSession) {
      applySession(json.userSession, json.mfaTrustedDeviceToken, email)
    }
  } catch {
    cookieStatus.textContent = 'ネットワークエラー'
    cookieStatus.className = 'cookie-none'
  } finally {
    loginBtn.textContent = userCookie ? 'ログアウト' : 'ログイン'
    loginBtn.removeAttribute('disabled')
  }
}

async function doMfa() {
  if (otpBtn.hasAttribute('disabled')) return
  const otp = otpInput.value.trim()
  if (!otp || !pendingMfaToken) return
  otpBtn.textContent = '送信中…'
  otpBtn.setAttribute('disabled', '')
  try {
    const res = await fetch('/api/login/mfa', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mfaToken: pendingMfaToken, otp, trustDevice: otpTrust.checked }),
    })
    const json = await res.json() as { userSession?: string; mfaTrustedDeviceToken?: string; error?: string }
    if (json.error) {
      cookieStatus.textContent = json.error
      cookieStatus.className = 'cookie-none'
    } else if (json.userSession) {
      pendingMfaToken = ''
      applySession(json.userSession, json.mfaTrustedDeviceToken, pendingLoginEmail)
      pendingLoginEmail = ''
    }
  } catch {
    cookieStatus.textContent = 'ネットワークエラー'
    cookieStatus.className = 'cookie-none'
  } finally {
    otpBtn.textContent = '送信'
    otpBtn.removeAttribute('disabled')
  }
}

loginBtn.addEventListener('click', () => { if (userCookie) doLogout(); else doLogin() })
loginPassword.addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin() })
otpBtn.addEventListener('click', doMfa)
otpInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') doMfa() })

// ─── NG list
function renderNgList() {
  ngListEl.innerHTML = ""
  const ids = [...ngSet]
  ngEmpty.hidden = ids.length > 0
  ngCount.textContent = ids.length > 0 ? "(" + ids.length + ")" : ""
  for (const uid of ids) {
    const li = document.createElement("li")
    li.className = "ng-entry"
    const label = document.createElement("span")
    label.className = "ng-uid"
    label.textContent = uid.length > 16 ? uid.slice(0, 14) + "…" : uid
    label.title = uid
    const btn = document.createElement("button")
    btn.className = "ng-remove-btn"
    btn.textContent = "解除"
    btn.addEventListener("click", () => { ngSet.delete(uid); saveNg(); renderNgList() })
    li.append(label, btn)
    ngListEl.appendChild(li)
  }
}

function addNg(uid: string) {
  ngSet.add(uid)
  saveNg()
  renderNgList()
  commentList.querySelectorAll<HTMLElement>("[data-uid]").forEach(el => {
    if (el.dataset.uid === uid) el.remove()
  })
}

renderNgList()

// ─── Channel list ─────────────────────────────────────────────────────────────
async function fetchStatus() {
  try {
    const res = await fetch('/api/status')
    const data: StatusResponse = await res.json()
    channels = mergeStatusChannels(data.channels)
  renderScheduleChannelOptions()
  renderSidebarChannelOptions()
    renderChannelList()
    updateProgramBanner()
    updateStageInfo()
  } catch { /* サーバー未起動時は無視 */ }
}

function mergeStatusChannels(nextChannels: ChannelInfo[]) {
  const merged = nextChannels.map(ch => applyStreamStateToChannel(ch))
  return merged
}

// 失敗が続くほど間隔を延ばし（5 秒→最大 60 秒）、ゆらぎを加えて、サーバー再起動の直後や
// 接続数の上限で断られたときに全クライアントが同じ瞬間につなぎ直さないようにする
let channelsStreamFailures = 0
let channelsStreamRetryTimer: number | null = null

function connectChannelsStream() {
  if (channelsStreamRetryTimer !== null) {
    clearTimeout(channelsStreamRetryTimer)
    channelsStreamRetryTimer = null
  }
  channelsWs?.close()
  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  const socket = new WebSocket(`${proto}://${location.host}/api/channels/ws`)
  channelsWs = socket
  socket.onopen = () => { channelsStreamFailures = 0 }
  socket.onmessage = e => {
    try {
      handleChannelsStreamMessage(JSON.parse(e.data) as ChannelsStreamMessage)
    } catch { /* ignore */ }
  }
  socket.onclose = () => {
    if (channelsWs !== socket) return
    channelsStreamFailures++
    channelsStreamRetryTimer = window.setTimeout(() => {
      channelsStreamRetryTimer = null
      if (channelsWs === socket) connectChannelsStream()
    }, channelsStreamRetryDelay(channelsStreamFailures))
  }
}

function handleChannelsStreamMessage(message: ChannelsStreamMessage) {
  if (message.type === 'snapshot') {
    channels = message.channels.map(channel => applyStreamStateToChannel({
      id: channel.id,
      name: channel.name,
      video: channel.video,
      bs: channel.bs,
      running: false,
      currentTarget: null,
      force: channel.force,
      viewers: channel.viewers,
      totalComments: channel.comments,
      lastResNo: channel.lastResNo,
      program: channel.program,
      sources: channel.sources,
    }))
    applyChannelStats(message.channels)
    applyChannelPrograms(message.channels)
    // チャンネルの顔ぶれが分かるのはスナップショット（と /api/status）なので、絞り込みの選択肢もここで作り直す
    renderScheduleChannelOptions()
    renderSidebarChannelOptions()
  } else if (message.type === 'stats') {
    applyChannelStats(message.channels)
  } else if (message.type === 'programs') {
    applyChannelPrograms(message.channels)
    refreshSchedule('programs')
  }
  renderChannelList()
  updateProgramBanner()
  updateStageInfo()
  updatePostArea()
  // 切れたあとのつなぎ直しを待っている間（watchReconnectTimer）は、数秒おきに届く stats のたびにつながない
  if (selectedChannel && !manualDisconnected && !watchWs && watchReconnectTimer === null &&
    (userCookie || isSelectedAccountlessPostSource()))
    connectWatchWs(selectedChannel)
}

function applyChannelStats(stats: Array<{ video: string; force: number; viewers: number; comments: number; lastResNo: number; sources?: ChannelSource[] }>) {
  // stats にはソースの状態（待避中・待機中など）も入っているので、それで置き換える
  const sourcesByVideo = new Map<string, ChannelSource[]>()
  for (const stat of stats) {
    streamStats.set(stat.video, {
      force: stat.force,
      viewers: stat.viewers,
      comments: stat.comments,
      lastResNo: stat.lastResNo,
    })
    if (Array.isArray(stat.sources))
      sourcesByVideo.set(stat.video, stat.sources)
  }
  channels = channels.map(ch => {
    const sources = sourcesByVideo.get(ch.video)
    return applyStreamStateToChannel(sources ? { ...ch, sources } : ch)
  })
}

function applyStreamStateToChannel(channel: ChannelInfo): ChannelInfo {
  return applyStreamState(channel, streamStats.get(channel.video), streamPrograms)
}

function applyChannelPrograms(programs: Array<{ video: string; program: ProgramInfo | null }>) {
  for (const program of programs)
    streamPrograms.set(program.video, program.program)
  channels = channels.map(ch => applyStreamStateToChannel(ch))
}

// 絞り込みと検索の結果、一覧に出すチャンネルか
function isListedChannel(channel: ChannelInfo) {
  if (!sidebarChannelFilters.has(channel.video))
    return false
  const q = searchEl.value.toLowerCase()
  return channel.name.toLowerCase().includes(q) ||
    channel.video.includes(q) ||
    channel.sources.some(s => s.key.toLowerCase().includes(q))
}

function renderChannelList(force = false) {
  if (!force && updateChannelListItems())
    return
  if (!force && channelListPointerInside) {
    channelListRenderPending = true
    return
  }
  channelListRenderPending = false
  ensureSidebarChannelFiltersInitialized()
  const filtered = channels.filter(isListedChannel)
  chListEl.innerHTML = ''
  const groups = [
    { label: '地上波', items: filtered.filter(c => !c.bs) },
    { label: 'BS',    items: filtered.filter(c => c.bs) },
  ]
  for (const g of groups) {
    if (!g.items.length) continue
    const header = document.createElement('li')
    header.className = 'group-header'
    header.textContent = g.label
    chListEl.appendChild(header)
    for (const ch of g.items) {
      const sources = ch.sources
      const configuredSources = sources.filter(s => s.configured)

      if (configuredSources.length > 1) {
        const group = document.createElement('li')
        group.className = 'ch-group-label'
        group.dataset.channelVideo = ch.video
        group.dataset.configuredKeys = configuredSourceKeys(ch)
        const collapsed = collapsedChannels.has(ch.video)
        group.classList.toggle('collapsed', collapsed)
        const groupDot = document.createElement('span')
        groupDot.dataset.role = 'dot'
        groupDot.className = 'dot ' + groupStatusClass(configuredSources)
        groupDot.textContent = groupDot.classList.contains('on') ? '●' : '○'
        const groupName = document.createElement('span')
        groupName.className = 'ch-group-name ch-name-wrap'
        appendChannelNameAndProgram(groupName, ch)
        const toggle = document.createElement('span')
        toggle.className = 'ch-group-toggle' + (collapsed ? ' collapsed' : '')
        // 配下の全ソースの勢いの合計（たたんだままでも局ごとの勢いがわかるように）
        const groupForce = document.createElement('span')
        groupForce.className = 'force'
        groupForce.dataset.role = 'group-force'
        groupForce.textContent = ch.force > 0 ? String(ch.force) : ''
        group.append(groupDot, groupName, groupForce, toggle)
        group.addEventListener('click', () => {
          if (collapsedChannels.has(ch.video)) collapsedChannels.delete(ch.video)
          else collapsedChannels.add(ch.video)
          saveCollapsedChannels()
          renderChannelList(true)
        })
        chListEl.appendChild(group)
        if (!collapsed) {
          // 未設定のソースは空き行になるだけなので出さない
          for (const source of configuredSources)
            chListEl.appendChild(createSourceListItem(source, 'ch-sub grouped', ch.video))
        }
      } else {
        const source = configuredSources[0] ?? sources[0]
        const li = document.createElement('li')
        li.className = 'ch-item' +
          (source?.key === selectedChannel ? ' selected' : '') +
          (!source?.configured ? ' disabled' : '')
        li.dataset.video = source?.key ?? ch.video
        li.dataset.channelVideo = ch.video
        li.dataset.configuredKeys = configuredSourceKeys(ch)
        if (source?.key) li.dataset.sourceKey = source.key

        const dot = document.createElement('span')
        dot.dataset.role = 'dot'
        dot.className = 'dot ' + sourceStatusClass(source)
        dot.textContent = dot.classList.contains('on') || dot.classList.contains('pending') ? '●' : '○'

        const nameWrap = document.createElement('span')
        nameWrap.className = 'ch-name-wrap'
        const name = document.createElement('span')
        name.className = 'ch-name'
        name.textContent = ch.name
        nameWrap.append(name)
        appendProgramTitle(nameWrap, ch.program ?? null)
        if (source?.configured) {
          const sourceLine = document.createElement('span')
          sourceLine.className = 'ch-source-line'
          sourceLine.dataset.role = 'source-line'
          sourceLine.append(source.label)
          appendSourceTarget(sourceLine, source, true)
          nameWrap.append(sourceLine)
        }

        const forceEl = document.createElement('span')
        forceEl.className = 'force'
        forceEl.dataset.role = 'force'
        forceEl.textContent = source && source.force > 0 ? String(source.force) : ''

        li.append(dot, nameWrap, forceEl)
        if (source?.configured) li.addEventListener('click', () => selectChannel(source.key))
        chListEl.appendChild(li)
      }
    }
  }
  if (filtered.length === 0) {
    const empty = document.createElement('li')
    empty.className = 'ch-empty'
    empty.textContent = sidebarChannelFilters.size === 0
      ? '表示チャンネルが選択されていません'
      : '該当するチャンネルがありません'
    chListEl.appendChild(empty)
  }
}

function updateChannelListItems() {
  const items = chListEl.querySelectorAll<HTMLElement>('[data-channel-video]')
  if (items.length === 0) return false

  // 増えたチャンネルにはまだ行が無いので作り直す
  const shown = new Set([...items].map(el => el.dataset.channelVideo))
  if (channels.some(channel => isListedChannel(channel) && !shown.has(channel.video))) return false

  const channelsByVideo = new Map(channels.map(channel => [channel.video, channel]))
  let missing = false

  chListEl.querySelectorAll<HTMLElement>('[data-channel-video]').forEach(el => {
    const channel = channelsByVideo.get(el.dataset.channelVideo ?? '')
    if (!channel) {
      missing = true
      return
    }

    // 設定済みソースが変わったら行の構成（まとめ方・展開時の行）が変わるので作り直す
    if (el.dataset.configuredKeys != null && el.dataset.configuredKeys !== configuredSourceKeys(channel)) {
      missing = true
      return
    }

    if (el.classList.contains('ch-group-label')) {
      updateGroupListItem(el, channel)
      return
    }

    const sourceKey = el.dataset.sourceKey
    const source = sourceKey ? channel.sources.find(item => item.key === sourceKey) : undefined
    if (!source) {
      missing = true
      return
    }
    updateSourceListItem(el, source, channel.program ?? null)
  })

  return !missing
}

function configuredSourceKeys(channel: ChannelInfo) {
  return channel.sources.filter(source => source.configured).map(source => source.key).join(',')
}

function updateGroupListItem(el: HTMLElement, channel: ChannelInfo) {
  const configuredSources = channel.sources.filter(source => source.configured)
  const dot = el.querySelector<HTMLElement>('[data-role="dot"]')
  if (dot) {
    dot.className = 'dot ' + groupStatusClass(configuredSources)
    dot.textContent = dot.classList.contains('on') ? '●' : '○'
  }
  const nameWrap = el.querySelector<HTMLElement>('.ch-group-name')
  if (nameWrap)
    setProgramTitle(nameWrap, channel.program ?? null)
  const force = el.querySelector<HTMLElement>('[data-role="group-force"]')
  if (force)
    force.textContent = channel.force > 0 ? String(channel.force) : ''
}

function updateSourceListItem(el: HTMLElement, source: ChannelSource, program: ProgramInfo | null) {
  el.classList.toggle('selected', source.key === selectedChannel)
  el.classList.toggle('disabled', !source.configured)
  el.classList.toggle('official-source', source.sourceType === 'official')
  el.classList.toggle('unofficial-source', source.sourceType === 'unofficial')
  el.classList.toggle('refuge-source', source.sourceType === 'refuge')
  el.classList.toggle('local-source', source.sourceType === 'local')
  el.classList.toggle('nichan-source', source.sourceType === 'nichan')

  const dot = el.querySelector<HTMLElement>('[data-role="dot"]')
  if (dot) {
    dot.className = 'dot ' + sourceStatusClass(source)
    dot.textContent = dot.classList.contains('on') || dot.classList.contains('pending') ? '●' : '○'
  }

  const nameWrap = el.querySelector<HTMLElement>('.ch-name-wrap')
  if (nameWrap)
    setProgramTitle(nameWrap, program)

  const typeLabel = el.querySelector<HTMLElement>('.ch-type-label')
  if (typeLabel)
    typeLabel.textContent = source.configured ? source.label : ''

  const sourceLine = el.querySelector<HTMLElement>('[data-role="source-line"]')
  if (sourceLine) {
    sourceLine.textContent = ''
    sourceLine.append(source.label)
    appendSourceTarget(sourceLine, source, true)
  }

  const target = el.querySelector<HTMLElement>('.ch-sub-target')
  if (target) {
    target.textContent = ''
    appendSourceTarget(target, source)
  }

  const force = el.querySelector<HTMLElement>('[data-role="force"]')
  if (force)
    force.textContent = source.force > 0 ? String(source.force) : ''
}

function appendChannelNameAndProgram(target: HTMLElement, channel: ChannelInfo) {
  const name = document.createElement('span')
  name.className = 'ch-name'
  name.textContent = channel.name
  target.append(name)
  appendProgramTitle(target, channel.program ?? null)
}

function appendProgramTitle(target: HTMLElement, program: ProgramInfo | null) {
  const title = createProgramTitle(program)
  if (title) target.append(title)
}

function setProgramTitle(target: HTMLElement, program: ProgramInfo | null) {
  target.querySelector('.ch-program-title')?.remove()
  const title = createProgramTitle(program)
  if (!title) return
  const name = target.querySelector('.ch-name')
  if (name?.nextSibling)
    target.insertBefore(title, name.nextSibling)
  else
    target.append(title)
}

function createProgramTitle(program: ProgramInfo | null) {
  if (!program?.title) return
  const title = document.createElement('span')
  title.className = `ch-program-title ${programGenreClass(program)}`
  title.textContent = program.title
  title.title = program.genreName ? `${program.genreName}: ${program.title}` : program.title
  return title
}

function programGenreClass(program: ProgramInfo | null | undefined) {
  return genreClass(program?.genreCode)
}

function genreClass(genreCode: string | null | undefined) {
  if (!genreCode) return 'genre-unknown'
  const normalized = genreCode.toLowerCase().replace('0x', '')
  return /^[0-9a-f]$/i.test(normalized) ? `genre-${normalized}` : 'genre-unknown'
}

async function fetchScheduleDateRange() {
  try {
    const res = await fetch('/api/programs/schedule/range')
    if (!res.ok) return
    scheduleDateRange = await res.json() as ScheduleDateRange
    updateScheduleDateNav()
  } catch { /* ignore */ }
}

async function fetchSchedule(date?: string) {
  const epoch = ++scheduleFetchEpoch
  scheduleLoading = true
  scheduleRefreshQueued = false
  if (!schedule)
    scheduleStatus.textContent = '番組表データ取得中…'
  try {
    const url = date != null
      ? `/api/programs/schedule?date=${encodeURIComponent(date)}`
      : '/api/programs/schedule'
    const res = await fetch(url)
    if (!res.ok) throw new Error(await res.text())
    const next = await res.json() as ScheduleResponse
    if (epoch !== scheduleFetchEpoch) return
    if (date != null) {
      schedule = next
      scheduleSelectedDate = date
      schedulePendingDate = null
    } else if (next.loaded || !schedule) {
      schedule = next
      schedulePendingDate = null
    } else {
      schedulePendingDate = next.date
    }
    updateScheduleDateNav()
    renderSchedule()
  } catch {
    if (epoch !== scheduleFetchEpoch) return
    scheduleStatus.textContent = '取得失敗'
  } finally {
    if (epoch === scheduleFetchEpoch) {
      scheduleLoading = false
      if (scheduleRefreshQueued) refreshSchedule('programs')
    }
  }
}

function updateScheduleDateNav() {
  const currentDate = schedule?.date ?? currentBroadcastDateString()
  scheduleDateInput.value = currentDate
  if (scheduleDateRange.earliestDate)
    scheduleDateInput.min = scheduleDateRange.earliestDate
  if (scheduleDateRange.latestDate)
    scheduleDateInput.max = scheduleDateRange.latestDate
  scheduleTodayBtn.disabled = scheduleSelectedDate == null
  schedulePrevDateBtn.disabled = !!(scheduleDateRange.earliestDate && currentDate <= scheduleDateRange.earliestDate)
  scheduleNextDateBtn.disabled = !!(scheduleDateRange.latestDate && currentDate >= scheduleDateRange.latestDate)
}

function renderSchedule() {
  if (!schedule) {
    scheduleGrid.innerHTML = ''
    return
  }
  ensureScheduleChannelFiltersInitialized()

  const start = new Date(schedule.startAt).getTime()
  const end = new Date(schedule.endAt).getTime()
  const totalMinutes = Math.max(1, Math.round((end - start) / 60000))
  const EPG_ONE_MIN_PX = 2
  const EPG_MINIMUM_PX = 36
  const channelsToShow = schedule.channels.filter(ch => {
    if (!scheduleChannelFilters.has(ch.video))
      return false
    return true
  })
  const hasGenreFilter = scheduleGenreFilters.size > 0
  // 短い番組のタイトルが見えるよう、その時間帯のpx/分を引き上げる（EDCB方式の可変ピクセル密度）
  const ppm = new Array<number>(totalMinutes).fill(EPG_ONE_MIN_PX)
  for (const ch of channelsToShow) {
    for (const program of ch.programs) {
      const progStart = new Date(program.startAt).getTime()
      const progEnd = new Date(program.endAt).getTime()
      const durMin = Math.ceil((progEnd - progStart) / 60000)
      if (durMin > 0 && durMin * EPG_ONE_MIN_PX < EPG_MINIMUM_PX) {
        const need = Math.ceil(EPG_MINIMUM_PX / durMin)
        const mStart = Math.max(0, Math.floor((progStart - start) / 60000))
        const mEnd = Math.min(totalMinutes - 1, mStart + durMin - 1)
        for (let m = mStart; m <= mEnd; m++)
          ppm[m] = Math.max(ppm[m], need)
      }
    }
  }
  const cumPix = new Array<number>(totalMinutes + 1)
  cumPix[0] = 0
  for (let m = 0; m < totalMinutes; m++)
    cumPix[m + 1] = cumPix[m] + ppm[m]
  const bodyHeight = cumPix[totalMinutes]

  scheduleGrid.innerHTML = ''
  scheduleGrid.classList.toggle('schedule-filtering', hasGenreFilter)
  scheduleGrid.style.setProperty('--schedule-height', `${bodyHeight}px`)
  scheduleGrid.style.setProperty('--schedule-columns', `96px repeat(${channelsToShow.length}, minmax(138px, 170px))`)

  const corner = document.createElement('div')
  corner.className = 'schedule-corner'
  corner.textContent = '時刻'
  scheduleGrid.append(corner)

  for (const ch of channelsToShow) {
    const header = document.createElement('button')
    header.type = 'button'
    header.className = 'schedule-channel'
    header.textContent = ch.name
    header.title = `${ch.name} (${ch.video})`
    header.addEventListener('click', () => selectFirstConfiguredSource(ch.video))
    scheduleGrid.append(header)
  }

  const timeAxis = document.createElement('div')
  timeAxis.className = 'schedule-time-axis'
  for (let minute = 0; minute <= totalMinutes; minute += 60) {
    const tick = document.createElement('div')
    tick.className = 'schedule-time'
    tick.style.top = `${cumPix[minute]}px`
    tick.textContent = formatScheduleTime(new Date(start + minute * 60000))
    timeAxis.append(tick)
  }
  scheduleGrid.append(timeAxis)

  if (channelsToShow.length === 0) {
    const emptySelection = document.createElement('div')
    emptySelection.className = 'schedule-waiting'
    emptySelection.textContent = '表示チャンネルが選択されていません'
    scheduleGrid.append(emptySelection)
  }

  for (const ch of channelsToShow) {
    const column = document.createElement('div')
    column.className = 'schedule-column'
    column.dataset.video = ch.video
    if (ch.programs.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'schedule-empty'
      empty.textContent = '未取得'
      column.append(empty)
    }
    for (const program of ch.programs)
      column.append(createScheduleProgram(program, start, end, cumPix))
    scheduleGrid.append(column)
  }

  if (!schedule.loaded) {
    const waiting = document.createElement('div')
    waiting.className = 'schedule-waiting'
    waiting.textContent = scheduleSelectedDate != null ? '番組表データがありません' : '番組表データ取得待ち'
    scheduleGrid.append(waiting)
  }

  const now = Date.now()
  if (start <= now && now < end) {
    const line = document.createElement('div')
    line.className = 'schedule-now'
    const nowMin = Math.min(totalMinutes, Math.max(0, Math.floor((now - start) / 60000)))
    line.style.top = `${cumPix[nowMin]}px`
    scheduleGrid.append(line)
  }

  scheduleStatus.textContent = formatScheduleStatus()
  renderScheduleChannelOptions()
}

function formatScheduleStatus() {
  if (!schedule) return ''
  if (schedulePendingDate && schedulePendingDate !== schedule.date)
    return `放送日 ${schedule.date} / 新しい放送日 ${schedulePendingDate} の番組表を待機中`
  if (!schedule.loaded)
    return scheduleSelectedDate != null
      ? `放送日 ${schedule.date} / 番組表データなし`
      : `放送日 ${schedule.date} / 番組表データ取得待ち`
  const updated = schedule.updatedAt
    ? new Date(schedule.updatedAt).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : '-'
  return `放送日 ${schedule.date} / 番組表更新 ${updated}`
}

function currentBroadcastDateString() {
  const now = new Date()
  const date = new Date(now)
  if (now.getHours() < 5)
    date.setDate(date.getDate() - 1)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function refreshSchedule(trigger: 'clock' | 'programs') {
  if (viewMode !== 'schedule') return
  // 番組情報が増えると、選べる日付の範囲も変わる
  if (trigger === 'programs') fetchScheduleDateRange()
  // 取得中の番組更新はまとめて、日付選択の結果が確定してから再判定する。
  if (trigger === 'programs' && scheduleLoading) scheduleRefreshQueued = true
  if (shouldRefreshSchedule(schedule, scheduleSelectedDate, scheduleLoading, schedulePendingDate, trigger, Date.now()))
    fetchSchedule()
  else if (trigger === 'clock' && !scheduleLoading)
    renderSchedule()
}

function createScheduleProgram(program: ScheduleProgram, rangeStart: number, rangeEnd: number, cumPix: number[]) {
  const programStart = new Date(program.startAt).getTime()
  const programEnd = new Date(program.endAt).getTime()
  const clippedStart = Math.max(rangeStart, programStart)
  const clippedEnd = Math.min(rangeEnd, programEnd)
  const startMin = Math.max(0, Math.floor((clippedStart - rangeStart) / 60000))
  const endMin = Math.min(cumPix.length - 1, Math.ceil((clippedEnd - rangeStart) / 60000))
  const top = cumPix[startMin]
  const height = Math.max(2, cumPix[endMin] - cumPix[startMin] - 2)

  const card = document.createElement('div')
  const selectedByGenreFilter = !scheduleGenreFilters.size ||
    (program.genreCode !== null && scheduleGenreFilters.has(program.genreCode))
  card.className = `schedule-program ${genreClass(program.genreCode)}${selectedByGenreFilter ? '' : ' dimmed'}`
  card.style.top = `${top}px`
  card.style.height = `${height}px`
  card.title = `${formatScheduleTime(new Date(programStart))}-${formatScheduleTime(new Date(programEnd))} ${program.genreName ? `${program.genreName}: ` : ''}${program.title}`

  const time = document.createElement('div')
  time.className = 'schedule-program-time'
  time.textContent = `${formatScheduleTime(new Date(programStart))}-${formatScheduleTime(new Date(programEnd))}`
  const title = document.createElement('div')
  title.className = 'schedule-program-title'
  title.textContent = program.title
  card.append(time, title)
  return card
}

function formatScheduleTime(date: Date) {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function selectFirstConfiguredSource(video: string) {
  const channel = channels.find(ch => ch.video === video)
  const source = channel?.sources.find(s => s.configured) ?? channel?.sources[0]
  if (source?.configured)
    selectChannel(source.key)
}

function createSourceListItem(source: ChannelSource, className: string, channelVideo: string) {
  const li = document.createElement('li')
  li.className = className +
    ' ' + sourceClass(source) +
    (source.key === selectedChannel ? ' selected' : '') +
    (!source.configured ? ' disabled' : '')
  li.dataset.sourceKey = source.key
  li.dataset.channelVideo = channelVideo

  const dot = document.createElement('span')
  dot.dataset.role = 'dot'
  dot.className = 'dot ' + sourceStatusClass(source)
  dot.textContent = dot.classList.contains('on') || dot.classList.contains('pending') ? '●' : '○'

  const label = document.createElement('span')
  label.className = 'ch-type-label'
  label.textContent = source.configured ? source.label : ''

  const target = document.createElement('span')
  target.className = 'ch-sub-target'
  appendSourceTarget(target, source)

  const force = document.createElement('span')
  force.className = 'force'
  force.dataset.role = 'force'
  force.textContent = source.force > 0 ? String(source.force) : ''

  li.append(dot, label, target, force)
  if (source.configured) li.addEventListener('click', () => selectChannel(source.key))
  return li
}

function appendSourceTarget(target: HTMLElement, source: ChannelSource, prefixSpace = false) {
  if (!source.configured) return
  if (source.sourceType === 'nichan') {
    appendNichanTarget(target, source, prefixSpace)
    return
  }
  if (source.status === 'fallbackLocal') {
    const scheduled = source.isReserved && source.scheduledStartUtc
      ? ` ${formatJst(source.scheduledStartUtc)} 予定`
      : ''
    target.append(`${prefixSpace ? ' ' : ''}ローカル待避中${scheduled}`)
  } else if (source.status === 'retryWaiting') {
    target.append(`${prefixSpace ? ' ' : ''}取得失敗`)
    if (isNicovideoWatchTarget(source.currentTarget)) {
      target.append(' ')
      appendNicovideoLink(target, source.currentTarget)
    }
  } else if (source.isReserved && source.scheduledStartUtc) {
    target.append(`${prefixSpace ? ' ' : ''}${formatJst(source.scheduledStartUtc)} 予定`)
    if (isNicovideoWatchTarget(source.currentTarget)) {
      target.append(' ')
      appendNicovideoLink(target, source.currentTarget)
    }
  } else if (source.currentTarget && !source.isReserved) {
    if (prefixSpace) target.append(' ')
    if (isNicovideoWatchTarget(source.currentTarget))
      appendNicovideoLink(target, source.currentTarget)
    else if (source.sourceType === 'refuge')
      target.append(formatRefugeTarget(source.currentTarget))
    else
      target.append(source.currentTarget)
  }
}

// 5ch: 追跡中のスレタイ（statusText の先頭）を、そのスレへのリンクとして表示する。
// 書き込みはサーバー経由ではできないため、スレを開いて書き込んでもらう。
function appendNichanTarget(target: HTMLElement, source: ChannelSource, prefixSpace: boolean) {
  if (!source.running) return
  if (prefixSpace) target.append(' ')
  const firstThread = source.statusText?.split(' / ')[0] ?? ''
  if (source.status === 'running' && isHttpsUrl(source.currentTarget)) {
    const link = document.createElement('a')
    link.href = source.currentTarget
    link.target = '_blank'
    link.rel = 'noreferrer'
    link.textContent = firstThread || 'スレを開く'
    link.title = source.statusText ?? ''
    link.addEventListener('click', e => e.stopPropagation())
    target.appendChild(link)
  } else if (source.statusText) {
    target.append(source.statusText)
  }
}

function isNicovideoWatchTarget(target: string | null): target is string {
  return target !== null && /^(?:ch|lv)\d+$/.test(target)
}

function appendNicovideoLink(target: HTMLElement, watchTarget: string) {
  const link = document.createElement('a')
  link.href = `https://live.nicovideo.jp/watch/${watchTarget}`
  link.target = '_blank'
  link.rel = 'noreferrer'
  link.textContent = watchTarget
  link.addEventListener('click', e => e.stopPropagation())
  target.appendChild(link)
}

function formatRefugeTarget(target: string) {
  try {
    return new URL(target).hostname
  } catch {
    return target
  }
}

function sourceStatusClass(source: ChannelSource | undefined) {
  if (!source?.configured) return 'off'
  if (source.status === 'fallbackLocal') return 'pending'
  if (source.status === 'retryWaiting') return 'pending'
  if (source.sourceType === 'unofficial' && source.isReserved) return 'pending'
  return source.running ? 'on' : 'off'
}

function groupStatusClass(sources: ChannelSource[]) {
  if (sources.length === 0) return 'off'
  const connected = sources.filter(s => sourceStatusClass(s) === 'on').length
  const active = sources.filter(s => sourceStatusClass(s) !== 'off').length
  if (connected === sources.length) return 'on'
  if (active > 0) return 'pending'
  return 'off'
}

function sourceClass(source: ChannelSource) {
  if (source.sourceType === 'official') return 'official-source'
  if (source.sourceType === 'unofficial') return 'unofficial-source'
  if (source.sourceType === 'refuge') return 'refuge-source'
  if (source.sourceType === 'local') return 'local-source'
  if (source.sourceType === 'nichan') return 'nichan-source'
  return ''
}

searchEl.addEventListener('input', () => {
  sidebarSearchText = searchEl.value
  localStorage.setItem(LS_SIDEBAR_SEARCH, sidebarSearchText)
  renderChannelList(true)
})

scheduleScroll.addEventListener('mousedown', (e) => {
  if (e.button !== 0) return
  const target = e.target as HTMLElement
  if (target.closest('.schedule-channel, #schedule-settings-panel'))
    return
  scheduleDrag = {
    active: true,
    moved: false,
    startX: e.clientX,
    startY: e.clientY,
    scrollLeft: scheduleScroll.scrollLeft,
    scrollTop: scheduleScroll.scrollTop,
  }
  scheduleScroll.classList.add('dragging')
  e.preventDefault()
})
window.addEventListener('mousemove', (e) => {
  if (!scheduleDrag?.active) return
  const dx = e.clientX - scheduleDrag.startX
  const dy = e.clientY - scheduleDrag.startY
  if (Math.abs(dx) + Math.abs(dy) > 4)
    scheduleDrag.moved = true
  scheduleScroll.scrollLeft = scheduleDrag.scrollLeft - dx
  scheduleScroll.scrollTop = scheduleDrag.scrollTop - dy
})
window.addEventListener('mouseup', () => {
  if (!scheduleDrag?.active) return
  scheduleDrag = null
  scheduleScroll.classList.remove('dragging')
})

// ─── Channel / WebSocket ───────────────────────────────────────────────────────
function selectChannel(video: string) {
  setViewMode('watch')
  if (selectedChannel === video) {
    if (manualDisconnected)
      reconnectSelectedChannel()
    return
  }
  manualDisconnected = false
  connectionEpoch++
  selectedChannel = video
  commentLogQueue = []
  commentLogFlushScheduled = false
  commentList.innerHTML = ''
  resetNichanThreads()
  ws?.close()
  watchWs?.close()
  watchWs = null
  clearWatchKeepSeatTimer()
  vposBaseTime = null
  ownPosts.clear()
  overlay?.dispose()
  overlayArea.innerHTML = ''
  overlay = new CommentOverlay(overlayArea)
  overlay.opacity        = savedOpacity
  overlay.fontScale      = savedFontScale
  overlay.scrollDuration = savedScrollDuration
  overlay.scrollRange    = savedScrollRange
  overlay.maxScrollComments = savedScrollLimit
  wsState = 'connecting'
  reconnectAt = 0
  updateStageInfo()
  updateConnectionAction()
  updateProgramBanner()
  updatePostArea()
  renderChannelList(true)
  connectWs(video)
  connectWatchWs(video)
}

function connectWs(video: string) {
  manualDisconnected = false
  const epoch = connectionEpoch
  wsState = 'connecting'
  updateStageInfo()
  updateConnectionAction()
  const source = findSourceByKey(video)
  ws = new WebSocket(toWebSocketUrl(source?.source.commentUrl ?? `/comment/${video}`), 'msg.nicovideo.jp#json')
  ws.onopen = () => {
    if (selectedChannel !== video || epoch !== connectionEpoch) return
    wsState = 'connected'
    reconnectAt = 0
    updateStageInfo()
    updateConnectionAction()
    setStatus(`接続中: ${video}`)
  }
  ws.onmessage = (e) => {
    if (selectedChannel !== video || epoch !== connectionEpoch) return
    try {
      const obj = JSON.parse(e.data)
      if (obj.chat) handleChat(obj.chat as Chat)
      else if (obj.nichan_threads) handleNichanThreads(obj.nichan_threads as NichanThreadsMessage)
    } catch { /* ignore */ }
  }
  ws.onclose = (e) => {
    if (selectedChannel !== video || epoch !== connectionEpoch) return
    wsState = 'disconnected'
    reconnectAt = manualDisconnected ? 0 : Date.now() + 5000
    updateStageInfo()
    updateConnectionAction()
    setStatus(manualDisconnected ? '切断しました' : `切断 (${e.code}) — 5秒後に再接続`)
    // 待っている間に切断→再接続やチャンネルの切り替えがあれば、その接続がすでにあるので何もしない
    // （epoch を見ないと、同じチャンネルへの接続が 2 本になりコメントが二重に流れる）
    if (!manualDisconnected)
      setTimeout(() => {
        if (selectedChannel === video && epoch === connectionEpoch && !manualDisconnected) connectWs(video)
      }, 5000)
  }
  ws.onerror = () => {
    if (selectedChannel !== video || epoch !== connectionEpoch) return
    wsState = 'disconnected'
    updateStageInfo()
    updateConnectionAction()
    setStatus('接続エラー')
  }
}

let watchReconnectTimer: ReturnType<typeof setTimeout> | null = null

function clearWatchReconnectTimer() {
  if (watchReconnectTimer !== null) {
    clearTimeout(watchReconnectTimer)
    watchReconnectTimer = null
  }
}

function canPostToSelectedSource(): boolean {
  if (!selectedChannel) return false
  const found = findSourceByKey(selectedChannel)
  if (found) {
    const src = found.source
    if (!src.commentable) return false
    return !src.requiresAuth || Boolean(userCookie)
  }
  return Boolean(userCookie) || isSelectedAccountlessPostSource()
}

function connectWatchWs(video: string) {
  const epoch = connectionEpoch
  clearWatchReconnectTimer()
  const prev = watchWs
  watchWs = null
  prev?.close()
  clearWatchKeepSeatTimer()
  vposBaseTime = null
  ownPosts.clear()
  if (!selectedChannel || manualDisconnected || !canPostToSelectedSource()) return
  const source = findSourceByKey(video)
  const socket = new WebSocket(toWebSocketUrl(source?.source.watchUrl ?? `/watch/${video}`))
  watchWs = socket
  socket.onopen = () => {
    if (watchWs !== socket || selectedChannel !== video || epoch !== connectionEpoch) return
    const data: { room: { commentable: boolean }; cookie?: string } = { room: { commentable: true } }
    if (userCookie) data.cookie = userCookie
    socket.send(JSON.stringify({
      data
    }))
  }
  socket.onmessage = (e) => {
    if (watchWs !== socket || selectedChannel !== video || epoch !== connectionEpoch) return
    try {
      const obj = JSON.parse(e.data)
      if (obj.type === 'seat')
        startWatchKeepSeat(obj.data?.keepIntervalSec)
      if (obj.type === 'room' && obj.data?.vposBaseTime)
        vposBaseTime = new Date(obj.data.vposBaseTime).getTime()
      if (obj.type === 'postCommentResult') {
        const ok = obj.data?.status === undefined || obj.data?.status === 'ok'
        ownPosts.applyResult(ok, obj.data?.no, Date.now())
        setStatus(ok ? '投稿完了' : '投稿失敗: ' + (obj.data?.status ?? '不明'))
      }
      if (obj.type === 'error') {
        ownPosts.applyResult(false, undefined, Date.now())
        setStatus('投稿失敗: ' + (obj.data?.code ?? '不明'))
      }
    } catch { /* ignore */ }
  }
  socket.onclose = () => {
    if (watchWs !== socket) return
    watchWs = null
    clearWatchKeepSeatTimer()
    if (selectedChannel === video && epoch === connectionEpoch && !manualDisconnected && canPostToSelectedSource()) {
      clearWatchReconnectTimer()
      watchReconnectTimer = setTimeout(() => {
        watchReconnectTimer = null
        if (selectedChannel === video && epoch === connectionEpoch && !manualDisconnected) connectWatchWs(video)
      }, 10000)
    }
  }
}

function disconnectSelectedChannel() {
  if (!selectedChannel) return
  manualDisconnected = true
  connectionEpoch++
  reconnectAt = 0
  clearWatchReconnectTimer()
  clearWatchKeepSeatTimer()
  ws?.close()
  watchWs?.close()
  ws = null
  watchWs = null
  vposBaseTime = null
  ownPosts.clear()
  wsState = 'disconnected'
  updateStageInfo()
  updateConnectionAction()
  updatePostArea()
  setStatus('切断しました')
}

function reconnectSelectedChannel() {
  if (!selectedChannel) return
  const video = selectedChannel
  manualDisconnected = false
  connectionEpoch++
  reconnectAt = 0
  ws?.close()
  watchWs?.close()
  ws = null
  watchWs = null
  clearWatchKeepSeatTimer()
  vposBaseTime = null
  ownPosts.clear()
  wsState = 'connecting'
  updateStageInfo()
  updateConnectionAction()
  updatePostArea()
  connectWs(video)
  connectWatchWs(video)
}

function clearWatchKeepSeatTimer() {
  if (watchKeepSeatTimer === null) return
  window.clearInterval(watchKeepSeatTimer)
  watchKeepSeatTimer = null
}

function startWatchKeepSeat(keepIntervalSec: unknown) {
  const sec = typeof keepIntervalSec === 'number' && Number.isFinite(keepIntervalSec)
    ? Math.max(5, Math.min(300, keepIntervalSec))
    : 30
  clearWatchKeepSeatTimer()
  watchKeepSeatTimer = window.setInterval(() => {
    if (!watchWs || watchWs.readyState !== WebSocket.OPEN) return
    watchWs.send(JSON.stringify({ type: 'keepSeat' }))
  }, sec * 1000)
}

// ─── Comments ─────────────────────────────────────────────────────────────────
function handleChat(chat: Chat) {
  if (ngSet.has(chat.user_id)) return
  if (chat.nichan_thread && nichanHiddenThreads.has(chat.nichan_thread)) return
  const isOwn = ownPosts.takeMatch(chat, Date.now())
  overlay?.add(chat, isOwn)
  if (COMMENT_LOG_ENABLED)
    enqueueCommentLog(chat)
}

function enqueueCommentLog(chat: Chat) {
  commentLogQueue.push(chat)
  // ログに残すのは最新 COMMENT_LOG_MAX_ITEMS 件だけなので、それより古いものは待ち行列からも捨てる。
  // タブが裏にある間は requestAnimationFrame が止まり、捨てないと待ち行列が際限なく伸びる
  if (commentLogQueue.length > COMMENT_LOG_MAX_ITEMS)
    commentLogQueue.splice(0, commentLogQueue.length - COMMENT_LOG_MAX_ITEMS)
  if (commentLogFlushScheduled) return
  commentLogFlushScheduled = true
  requestAnimationFrame(flushCommentLog)
}

function flushCommentLog() {
  commentLogFlushScheduled = false
  if (commentLogQueue.length === 0) return

  const wrap = commentList.parentElement!
  const shouldStickToBottom = wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight < 60
  const fragment = document.createDocumentFragment()
  const chats = commentLogQueue.splice(0, COMMENT_LOG_FLUSH_LIMIT)

  for (const chat of chats)
    fragment.append(createCommentLogEntry(chat))

  commentList.appendChild(fragment)
  while (commentList.children.length > COMMENT_LOG_MAX_ITEMS)
    commentList.removeChild(commentList.firstChild!)

  if (shouldStickToBottom)
    wrap.scrollTop = wrap.scrollHeight

  if (commentLogQueue.length > 0) {
    commentLogFlushScheduled = true
    requestAnimationFrame(flushCommentLog)
  }
}

function createCommentLogEntry(chat: Chat) {
  const li = document.createElement('li')
  li.className = 'log-entry'
  li.dataset.uid = chat.user_id
  if (chat.nichan_thread) li.dataset.nthread = chat.nichan_thread
  const time = new Date(chat.date * 1000).toLocaleTimeString('ja-JP',
    { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  const timeEl = document.createElement('span')
  timeEl.className = 'log-time'
  timeEl.textContent = time
  const textEl = document.createElement('span')
  textEl.className = 'log-text'
  textEl.textContent = chat.content
  const ngBtn = document.createElement('button')
  ngBtn.className = 'ng-btn'
  ngBtn.textContent = 'NG'
  ngBtn.title = 'NG: ' + chat.user_id
  ngBtn.addEventListener('click', (e) => { e.stopPropagation(); addNg(chat.user_id) })
  li.append(timeEl, textEl, ngBtn)
  return li
}

// ─── 5ch thread filter ────────────────────────────────────────────────────────
function resetNichanThreads() {
  nichanThreads = null
  nichanHiddenThreads.clear()
  renderNichanThreads()
}

function handleNichanThreads(message: NichanThreadsMessage) {
  nichanThreads = message
  // 一覧から消えたスレの非表示指定は捨てる（同じ id のスレが再び選ばれたら表示に戻る）
  const ids = new Set(message.threads.map(t => t.id))
  for (const id of [...nichanHiddenThreads])
    if (!ids.has(id)) nichanHiddenThreads.delete(id)
  renderNichanThreads()
  applyNichanFilterToLog()
}

function renderNichanThreads() {
  nichanThreadsEl.innerHTML = ''
  const threads = nichanThreads?.threads ?? []
  // スレが 1 つ以下なら絞り込む意味がないので出さない
  nichanThreadsEl.hidden = threads.length < 2
  if (nichanThreadsEl.hidden) return
  for (const thread of threads) {
    const label = document.createElement('label')
    label.className = 'nichan-thread'
    if (thread.finished) label.classList.add('finished')
    label.title = thread.title + (thread.programMatch ? '（番組名に一致）' : '') + (thread.finished ? '（終了）' : '')
    const check = document.createElement('input')
    check.type = 'checkbox'
    check.checked = !nichanHiddenThreads.has(thread.id)
    check.addEventListener('change', () => {
      if (check.checked) nichanHiddenThreads.delete(thread.id)
      else nichanHiddenThreads.add(thread.id)
      applyNichanFilterToLog()
    })
    label.append(check)
    if (thread.programMatch) {
      const tag = document.createElement('span')
      tag.className = 'nichan-thread-tag'
      tag.textContent = '番組'
      label.append(tag)
    }
    const title = document.createElement('span')
    title.className = 'nichan-thread-title'
    title.textContent = thread.title
    label.append(title)
    // サーバーが組み立てた 5ch の URL だが、javascript: などが入っても開けないよう https に限る
    if (isHttpsUrl(thread.url)) {
      const link = document.createElement('a')
      link.className = 'nichan-thread-link'
      link.href = thread.url
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      link.textContent = '↗'
      link.title = 'スレを開く'
      label.append(link)
    }
    nichanThreadsEl.append(label)
  }
}

// 表示済みのコメントログにも絞り込みを反映する（流れているコメントはそのまま）
function applyNichanFilterToLog() {
  for (const li of commentList.children as HTMLCollectionOf<HTMLElement>) {
    const id = li.dataset.nthread
    li.hidden = id !== undefined && nichanHiddenThreads.has(id)
  }
}

// ─── Post comment ───────────────────────────────────────────────────────────
function updatePostArea() {
  postArea.hidden = !(selectedChannel && !manualDisconnected && canPostToSelectedSource())
}

function toWebSocketUrl(pathOrUrl: string) {
  if (pathOrUrl.startsWith('ws://') || pathOrUrl.startsWith('wss://'))
    return pathOrUrl
  const base = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`
  return new URL(pathOrUrl, base).toString()
}

function calcVpos(): number {
  if (!vposBaseTime) return 0
  return Math.max(0, Math.round((Date.now() - vposBaseTime) / 10))
}

function setCommandPart(kind: 'color' | 'position' | 'size', value: string) {
  const state = parseCommandState(postMail.value)
  state[kind] = value
  postMail.value = buildPostMail(state)
  savePostMail()
  updateCommandPaletteActive()
  postText.focus()
}

function savePostMail(rewriteInput = true) {
  savedPostMail = compactPostMail(postMail.value)
  if (rewriteInput)
    postMail.value = savedPostMail
  localStorage.setItem(LS_POST_MAIL, savedPostMail)
  updateCommandToggleState()
}

function resetPostMail() {
  postMail.value = ''
  savePostMail()
  updateCommandPaletteActive()
  postText.focus()
}

function showCommandPalette(show = true) {
  cmdPalette.hidden = !show
}

function updateCommandPaletteActive() {
  const state = parseCommandState(postMail.value)
  cmdPalette.querySelectorAll<HTMLButtonElement>('[data-command]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.command === state.color ||
      btn.dataset.command === state.position ||
      btn.dataset.command === state.size)
  })
  updateCommandToggleState()
}

function swatchForColor(command: string) {
  if (command.startsWith('#') && /^#[0-9a-f]{6}$/.test(command))
    return command
  return POST_COLORS.find(color => color.command === command)?.swatch ?? '#f5f5f5'
}

function effectiveCommandText() {
  return compactPostMail(postMail.value) || 'デフォルト'
}

function updateCommandToggleState() {
  const state = parseCommandState(postMail.value)
  const posMark = state.position === 'ue' ? '▲' : state.position === 'shita' ? '▼' : '▶'
  const custom = state.color !== 'white' || state.position !== 'naka' ||
    state.size !== 'medium' || state.font !== 'defont' || state.extras.length > 0
  cmdToggle.classList.toggle('cmd-custom', custom)
  cmdToggle.classList.toggle('cmd-small', state.size === 'small')
  cmdToggle.classList.toggle('cmd-big', state.size === 'big')
  cmdToggle.style.setProperty('--cmd-color', swatchForColor(state.color))
  cmdToggle.textContent = posMark
  cmdToggle.title = effectiveCommandText()
}

function buildCommandPalette() {
  for (const color of POST_COLORS) {
    const btn = document.createElement('button')
    btn.className = 'cmd-color'
    btn.type = 'button'
    btn.dataset.command = color.command
    btn.title = color.command
    btn.style.setProperty('--swatch', color.swatch)
    btn.textContent = color.label
    btn.addEventListener('click', () => setCommandPart('color', color.command))
    cmdColors.appendChild(btn)
  }
  for (const pos of POST_POSITIONS) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.dataset.command = pos.command
    btn.textContent = pos.label
    btn.title = pos.command
    btn.addEventListener('click', () => setCommandPart('position', pos.command))
    cmdPositions.appendChild(btn)
  }
  for (const size of POST_SIZES) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.dataset.command = size.command
    btn.textContent = size.label
    btn.title = size.command
    btn.addEventListener('click', () => setCommandPart('size', size.command))
    cmdSizes.appendChild(btn)
  }
  updateCommandPaletteActive()
}

function postComment() {
  if (!watchWs || watchWs.readyState !== WebSocket.OPEN) {
    setStatus('投稿失敗: 視聴セッション未接続'); return
  }
  const text = postText.value.trim()
  if (!text) return
  // 送信前に登録（コメントが投稿結果より先に届くことがある）
  ownPosts.record(text, Date.now())
  const m = parsePostMail(postMail.value)
  const isAnon = postAnonBtn.classList.contains('anon-on')
  const data: {
    text: string
    vpos: number
    isAnonymous: boolean
    color?: string
    size?: string
    position?: string
    font?: string
  } = { text, vpos: calcVpos(), isAnonymous: isAnon }
  if (m.color !== 'white') data.color = m.color
  if (m.size !== 'medium') data.size = m.size
  if (m.position !== 'naka') data.position = m.position
  if (m.font !== 'defont') data.font = m.font
  watchWs.send(JSON.stringify({
    type: 'postComment',
    data,
  }))
  postText.value = ''
}

postAnonBtn.addEventListener('click', () => postAnonBtn.classList.toggle('anon-on'))
postBtn.addEventListener('click', postComment)
postText.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) postComment() })
cmdToggle.addEventListener('click', (e) => {
  e.stopPropagation()
  showCommandPalette(cmdPalette.hasAttribute('hidden'))
  updateCommandPaletteActive()
})
postMail.addEventListener('focus', () => {
  showCommandPalette(true)
  updateCommandPaletteActive()
})
postMail.addEventListener('input', () => {
  savePostMail(false)
  updateCommandPaletteActive()
})
postMail.addEventListener('blur', () => {
  savePostMail(true)
  updateCommandPaletteActive()
})
postMail.addEventListener('blur', () => savePostMail())
cmdReset.addEventListener('click', resetPostMail)
document.addEventListener('pointerdown', (e) => {
  if (postArea.contains(e.target as Node)) return
  showCommandPalette(false)
})
postMail.value = compactPostMail(savedPostMail)
savePostMail()
buildCommandPalette()

// ─── Stage info ──────────────────────────────────────────────────────────────

function findSelectedSource() {
  if (!selectedChannel) return null
  const found = findSourceByKey(selectedChannel)
  return found
}

function findSourceByKey(key: string) {
  for (const channel of channels) {
    const source = channel.sources.find(s => s.key === key)
    if (source) return { channel, source }
  }
  return null
}

function isSelectedAccountlessPostSource() {
  const selected = findSelectedSource()
  return !!selected?.source.commentable && !selected.source.requiresAuth
}

function updateProgramBanner() {
  const selected = findSelectedSource()
  const program = selected?.channel.program
  if (!selectedChannel || !program?.title) {
    programBanner.className = ''
    programBanner.textContent = ''
    overlayArea.classList.remove('with-program-banner')
    return
  }

  programBanner.className = `visible ${programGenreClass(program)}`
  programBanner.textContent = program.title
  programBanner.title = program.genreName ? `${program.genreName}: ${program.title}` : program.title
  overlayArea.classList.add('with-program-banner')
}

// 1 秒ごとに呼ばれる。構成（バッジ・名前・クラス・リンク）が変わったときだけ組み直し、
// それ以外は残り秒数などの文字だけ書き換える（中のリンクがクリックの途中で差し替わらないように）。
// 名前などは textContent で入れる（innerHTML に連結しない）
let stageInfoLayoutKey = ''
let stageInfoStatusText: HTMLElement | null = null
let stageInfoScheduledText: HTMLElement | null = null

function renderStageInfoLayout(key: string, className: string, build: () => void) {
  if (stageInfoLayoutKey === key) return false
  stageInfoLayoutKey = key
  stageInfo.className = className
  stageInfo.replaceChildren()
  stageInfoStatusText = null
  stageInfoScheduledText = null
  build()
  return true
}

function updateStageInfo() {
  if (!selectedChannel) {
    renderStageInfoLayout('hint', '', () => {
      const hint = document.createElement('div')
      hint.className = 'si-hint'
      hint.textContent = '← チャンネルを選択'
      stageInfo.append(hint)
    })
    updateConnectionAction()
    return
  }

  const selected = findSelectedSource()
  const ch = selected?.channel ?? null
  const source = selected?.source ?? null

  if (wsState === 'connected') {
    if (!(source?.status === 'fallbackLocal' || source?.sourceType === 'unofficial' && (source.isReserved || source.status === 'retryWaiting'))) {
      renderStageInfoLayout('hidden', 'si-hidden', () => {})
      updateConnectionAction()
      return
    }
  }

  const typeStr   = source?.label ?? '-'
  const typeClass = source?.sourceType === 'official' ? 'si-official'
    : source?.sourceType === 'refuge' || source?.sourceType === 'local' ? 'si-refuge'
    : source?.sourceType === 'nichan' ? 'si-nichan'
    : source?.sourceType === 'unofficial' ? 'si-unofficial' : 'si-unofficial'
  const name = ch?.name ?? selectedChannel

  let statusClass = 'si-connecting'
  let statusText: string
  if (wsState === 'connected') {
    statusText = source?.status === 'fallbackLocal'
      ? 'ローカル待避中'
      : source?.sourceType === 'unofficial' && source.status === 'retryWaiting'
      ? '配信情報の取得に失敗しました'
      : source?.sourceType === 'unofficial' && source.isReserved
      ? '配信開始まで待機中'
      : '接続済み'
  } else if (wsState === 'connecting') {
    statusText = '接続中…'
  } else if (manualDisconnected) {
    statusClass = 'si-disconnected'
    statusText = '切断中'
  } else {
    statusClass = 'si-disconnected'
    const remain = Math.max(0, Math.ceil((reconnectAt - Date.now()) / 1000))
    statusText = remain > 0 ? `切断 — ${remain}秒後に再接続` : '切断'
  }

  let scheduledText: string | null = null
  if (source?.status === 'fallbackLocal') {
    if (source.isReserved && source.scheduledStartUtc) {
      const diff = new Date(source.scheduledStartUtc).getTime() - Date.now()
      scheduledText = `◇ ${formatJst(source.scheduledStartUtc)} JST 配信予定 (${formatCountdown(diff)}) / ログインなしで投稿できます`
    } else {
      scheduledText = '◇ 上流回復までログインなしで投稿できます'
    }
  } else if (source?.sourceType === 'unofficial' && source.status === 'retryWaiting') {
    scheduledText = '◇ 次の検索まで待機中'
  } else if (source?.sourceType === 'unofficial' && source.isReserved && source.scheduledStartUtc) {
    const diff = new Date(source.scheduledStartUtc).getTime() - Date.now()
    scheduledText = `◇ ${formatJst(source.scheduledStartUtc)} JST 配信予定 (${formatCountdown(diff)})`
  }
  const watchTarget = scheduledText !== null && isNicovideoWatchTarget(source?.currentTarget ?? null)
    ? source!.currentTarget!
    : null

  const layoutKey = JSON.stringify(['panel', ch ? typeClass : null, ch ? typeStr : null, name,
    statusClass, scheduledText !== null, watchTarget])
  renderStageInfoLayout(layoutKey, 'si-panel', () => {
    const nameEl = document.createElement('div')
    nameEl.className = 'si-name'
    if (ch) {
      const badge = document.createElement('span')
      badge.className = `si-badge ${typeClass}`
      badge.textContent = typeStr
      nameEl.append(badge)
    }
    nameEl.append(name)

    const statusEl = document.createElement('div')
    statusEl.className = `si-status ${statusClass}`
    stageInfoStatusText = statusEl
    stageInfo.append(nameEl, statusEl)

    if (scheduledText !== null) {
      const scheduledLine = document.createElement('div')
      scheduledLine.className = 'si-scheduled'
      const text = document.createElement('span')
      stageInfoScheduledText = text
      scheduledLine.append(text)
      if (watchTarget) {
        scheduledLine.append(' ')
        appendNicovideoLink(scheduledLine, watchTarget)
      }
      stageInfo.append(scheduledLine)
    }
  })
  if (stageInfoStatusText && stageInfoStatusText.textContent !== statusText)
    stageInfoStatusText.textContent = statusText
  if (stageInfoScheduledText && scheduledText !== null && stageInfoScheduledText.textContent !== scheduledText)
    stageInfoScheduledText.textContent = scheduledText
  updateConnectionAction()
}

function setStatus(msg: string) { statusBar.textContent = msg }

function updateConnectionAction() {
  connectionActionBtn.hidden = !selectedChannel
  if (!selectedChannel) return
  connectionActionBtn.textContent = manualDisconnected ? '再接続' : '切断'
  connectionActionBtn.title = manualDisconnected ? '選択中のチャンネルへ再接続' : '選択中のチャンネルを切断'
  connectionActionBtn.classList.toggle('is-disconnected', manualDisconnected)
}

// ─── Init ─────────────────────────────────────────────────────────────────────
applyChannelProgramGenreColorSetting()
renderSidebarChannelOptions()
renderScheduleGenreOptions()
renderScheduleChannelOptions()
fetchStatus()
connectChannelsStream()
// チャンネルとソースの状態はストリーム（snapshot / stats）で届くので、/api/status を取りに行くのは
// ストリームがつながっていない間だけにする（タブが裏にある間は取りに行かない）
function channelsStreamOpen() {
  return channelsWs !== null && channelsWs.readyState === WebSocket.OPEN
}
setInterval(() => { if (!document.hidden && !channelsStreamOpen()) fetchStatus() }, 5000)
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !channelsStreamOpen()) fetchStatus()
})
setInterval(updateStageInfo, 1000)
setInterval(() => refreshSchedule('clock'), 60000)
updateStageInfo()
updateLoginUi()
