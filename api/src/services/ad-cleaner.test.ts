import { describe, it, expect } from 'vitest'
import { removeAdPatterns } from '@shared/ad-cleaner'

describe('shared ad-cleaner', () => {
  it('清洗 LEGACY_SOURCE 域名与同形字变体', () => {
    expect(removeAdPatterns('正文开始 legacySource.com 继续正文').trim()).toBe('正文开始继续正文')
    expect(removeAdPatterns('免费精彩在线：「legacySourcehome」这是正文').trim()).toBe('这是正文')
    expect(removeAdPatterns('24.那么远ρó18ρóг.ｃóм').trim()).toBe('24.那么远')
  })

  it('清洗加空格的域名', () => {
    expect(removeAdPatterns('他说道。y u w a n g k o n g j i a n . c o m 第二段。').trim()).toBe('他说道。第二段。')
    expect(removeAdPatterns('64.那很上火了 dao han g.w ork').trim()).toBe('64.那很上火了')
  })

  it('清洗首发标记', () => {
    expect(removeAdPatterns('首-发：那么远').trim()).toBe('那么远')
  })

  it('保留普通文本', () => {
    const text = '普通文本，不含广告。'
    expect(removeAdPatterns(text)).toBe(text)
  })

  it('清理空括号与孤悬括号', () => {
    expect(removeAdPatterns('（）空括号（ ，、 ）也清理')).not.toMatch(/[（(]\s*[）)]/)
  })

  it('空/undefined 输入返回空串', () => {
    expect(removeAdPatterns('')).toBe('')
    expect(removeAdPatterns(null)).toBe('')
    expect(removeAdPatterns(undefined)).toBe('')
  })
})
