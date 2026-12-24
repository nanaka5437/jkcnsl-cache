import { describe, expect, it } from 'vitest'
import { buildPostMail, compactPostMail, parseCommandState, parsePostMail } from './postMail'

describe('parseCommandState', () => {
  it('空なら既定値', () => {
    expect(parseCommandState('')).toEqual({ color: 'white', position: 'naka', size: 'medium', font: 'defont', extras: [] })
  })
  it('色・位置・大きさを読み、未知のコマンドは extras に残す', () => {
    expect(parseCommandState('RED ue big 184 foo')).toEqual({
      color: 'red', position: 'ue', size: 'big', font: 'defont', extras: ['184', 'foo'],
    })
  })
  it('フォントは extras に入れない', () => {
    expect(parseCommandState('mincho')).toEqual({ color: 'white', position: 'naka', size: 'medium', font: 'mincho', extras: [] })
    expect(parseCommandState('gothic red').font).toBe('gothic')
  })
  it('#rrggbb の色を受け付け、形式違いは extras に回す', () => {
    expect(parseCommandState('#a1B2c3').color).toBe('#a1b2c3')
    expect(parseCommandState('#12345').extras).toEqual(['#12345'])
  })
  it('後に書いた指定が勝つ', () => {
    expect(parseCommandState('red blue shita ue').color).toBe('blue')
    expect(parseCommandState('red blue shita ue').position).toBe('ue')
  })
})

describe('buildPostMail / compactPostMail', () => {
  it('既定値は省いて並べる', () => {
    expect(buildPostMail({ color: 'white', position: 'naka', size: 'medium', font: 'defont', extras: [] })).toBe('')
    expect(buildPostMail({ color: 'red', position: 'shita', size: 'small', font: 'defont', extras: ['184'] }))
      .toBe('red shita small 184')
  })
  it('compact は順序をそろえ、既定値を省く', () => {
    expect(compactPostMail('white naka medium defont')).toBe('')
    expect(compactPostMail('big  184 RED ue')).toBe('red ue big 184')
    expect(compactPostMail('184 mincho big')).toBe('big mincho 184')
  })
})

describe('parsePostMail', () => {
  it('投稿で送る色・大きさ・位置・フォントを読む', () => {
    expect(parsePostMail('red shita big')).toEqual({ color: 'red', size: 'big', position: 'shita', font: 'defont' })
    expect(parsePostMail('#00ff00 small ue')).toEqual({ color: '#00ff00', size: 'small', position: 'ue', font: 'defont' })
    expect(parsePostMail('184')).toEqual({ color: 'white', size: 'medium', position: 'naka', font: 'defont' })
    expect(parsePostMail('Mincho')).toEqual({ color: 'white', size: 'medium', position: 'naka', font: 'mincho' })
    expect(parsePostMail('gothic blue')).toEqual({ color: 'blue', size: 'medium', position: 'naka', font: 'gothic' })
  })
})
