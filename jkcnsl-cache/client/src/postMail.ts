// 投稿コマンド（色・位置・大きさ・フォント）の読み書き。DOM に依存しないので単体テストできる

export const POST_COLORS = [
  { command: 'white', label: '白', swatch: '#f5f5f5' },
  { command: 'red', label: '赤', swatch: '#f44336' },
  { command: 'pink', label: '桃', swatch: '#ff80ab' },
  { command: 'orange', label: '橙', swatch: '#ff9800' },
  { command: 'yellow', label: '黄', swatch: '#ffeb3b' },
  { command: 'green', label: '緑', swatch: '#4caf50' },
  { command: 'cyan', label: '水', swatch: '#00bcd4' },
  { command: 'blue', label: '青', swatch: '#2196f3' },
  { command: 'purple', label: '紫', swatch: '#9c27b0' },
  { command: 'black', label: '黒', swatch: '#111' },
  { command: 'niconicowhite', label: 'ニ白', swatch: '#fff' },
  { command: 'maroon', label: '濃赤', swatch: '#800000' },
  { command: 'darkblue', label: '濃青', swatch: '#0b2d7a' },
  { command: 'olive', label: 'オリーブ', swatch: '#808000' },
  { command: 'teal', label: '青緑', swatch: '#008080' },
  { command: 'navy', label: '紺', swatch: '#001f54' },
]
export const POST_POSITIONS = [
  { command: 'naka', label: 'なし' },
  { command: 'ue', label: '上' },
  { command: 'shita', label: '下' },
]
export const POST_SIZES = [
  { command: 'medium', label: '中' },
  { command: 'small', label: '小' },
  { command: 'big', label: '大' },
]
const POST_COLOR_COMMANDS = new Set(POST_COLORS.map(c => c.command))
const POST_POSITION_COMMANDS = new Set(POST_POSITIONS.map(c => c.command))
const POST_SIZE_COMMANDS = new Set(POST_SIZES.map(c => c.command))
const POST_FONT_COMMANDS = new Set(['defont', 'mincho', 'gothic'])
const POST_KNOWN_COMMANDS = new Set([
  ...POST_COLOR_COMMANDS,
  ...POST_POSITION_COMMANDS,
  ...POST_SIZE_COMMANDS,
  ...POST_FONT_COMMANDS,
])

export interface CommandState {
  color: string
  position: string
  size: string
  font: string
  extras: string[]
}

export function parseCommandState(mail: string): CommandState {
  let color = 'white'
  let position = 'naka'
  let size = 'medium'
  let font = 'defont'
  const extras: string[] = []
  for (const raw of mail.toLowerCase().split(/\s+/).filter(Boolean)) {
    if (raw.startsWith('#') && /^#[0-9a-f]{6}$/.test(raw)) { color = raw; continue }
    if (POST_COLOR_COMMANDS.has(raw)) { color = raw; continue }
    if (POST_POSITION_COMMANDS.has(raw)) { position = raw; continue }
    if (POST_SIZE_COMMANDS.has(raw)) { size = raw; continue }
    if (POST_FONT_COMMANDS.has(raw)) { font = raw; continue }
    if (!POST_KNOWN_COMMANDS.has(raw)) extras.push(raw)
  }
  return { color, position, size, font, extras }
}

export function buildPostMail(command: CommandState) {
  return [
    command.color === 'white' ? '' : command.color,
    command.position === 'naka' ? '' : command.position,
    command.size === 'medium' ? '' : command.size,
    command.font === 'defont' ? '' : command.font,
    ...command.extras,
  ]
    .filter(Boolean)
    .join(' ')
}

export function compactPostMail(mail: string) {
  return buildPostMail(parseCommandState(mail))
}

// 投稿で送るコマンド（色・大きさ・位置・フォント）
export function parsePostMail(mail: string) {
  let color = 'white', size = 'medium', position = 'naka', font = 'defont'
  for (const p of mail.toLowerCase().split(/\s+/).filter(Boolean)) {
    if (p.startsWith('#') && /^#[0-9a-f]{6}$/.test(p)) { color = p; continue }
    if (POST_COLOR_COMMANDS.has(p)) { color = p; continue }
    if (p === 'big' || p === 'small' || p === 'medium') { size = p; continue }
    if (p === 'ue' || p === 'shita' || p === 'naka')  { position = p; continue }
    if (POST_FONT_COMMANDS.has(p)) { font = p; continue }
  }
  return { color, size, position, font }
}
