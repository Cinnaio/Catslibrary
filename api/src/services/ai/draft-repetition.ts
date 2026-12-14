import type { WritingQualityWarning } from '@shared/ai-writing-quality'
import { recurringReaction } from './narration-repetition'

const dialogue = /“[^“”]*”|「[^「」]*」|『[^『』]*』|"[^"]*"/gu
const seed = 64
const stride = 16

// Keep punctuation and ignore layout. A rolling fingerprint locates candidates;
// only a character-for-character match can produce a replay notice.
export function replayedPassage(text: string) {
  if (text.length < 160) return
  const compact = text.replace(/\s/gu, '')
  const chars = Array.from(compact)
  const prose = Array.from(compact.replace(dialogue, s => ' '.repeat(Array.from(s).length)))
  const starts = new Map<number, number>()
  let hash = 0, factor = 1, narrative = 0
  for (let i = 0; i < seed; i++) factor = Math.imul(factor, 31)
  for (let i = 0; i < chars.length; i++) {
    hash = (Math.imul(hash, 31) + chars[i]!.codePointAt(0)!) | 0
    if (prose[i] !== ' ') narrative++
    if (i >= seed) {
      hash = (hash - Math.imul(factor, chars[i - seed]!.codePointAt(0)!)) | 0
      if (prose[i - seed] !== ' ') narrative--
    }
    const start = i + 1 - seed
    if (start < 0 || narrative < 16) continue
    const first = starts.get(hash)
    if (first === undefined) {
      if (start % stride === 0 && new Set(chars.slice(start, i + 1)).size >= 12) starts.set(hash, start)
      continue
    }
    const gap = start - first
    if (gap < 80) continue
    let length = 0
    while (length < gap && start + length < chars.length && chars[first + length] === chars[start + length]) length++
    if (length < seed) continue
    let left = first
    while (left > 0 && length < gap && chars[left - 1] === chars[left - 1 + gap]) { left--; length++ }
    if (length >= 80) return { first: left + 1, second: left + gap + 1, length, opening: chars.slice(left, left + 16).join('') }
  }
}

function similarParagraphs(prose: string) {
  const recent: { pairs: Set<string>; opening: string }[] = []
  for (const paragraph of prose.split(/\r?\n/u)) {
    const line = Array.from(paragraph.replace(/[\s\p{P}]/gu, ''))
    if (line.length < 48 || line.length > 600) continue
    const pairs = new Set<string>()
    for (let i = 1; i < line.length; i++) pairs.add(line[i - 1]! + line[i]!)
    if (pairs.size < 32) continue
    const opening = Array.from(paragraph.trim()).slice(0, 20).join('')
    for (const prior of recent) {
      // Sørensen–Dice similarity of adjacent character pairs.
      const threshold = Math.ceil(0.4 * (pairs.size + prior.pairs.size))
      if (Math.min(pairs.size, prior.pairs.size) < threshold) continue
      let shared = 0
      for (const pair of pairs) if (prior.pairs.has(pair) && ++shared >= threshold)
        return [prior.opening, opening]
    }
    recent.push({ pairs, opening })
    if (recent.length > 48) recent.shift()
  }
}

export function draftRepetitionWarning(text: string): WritingQualityWarning | undefined {
  const replay = replayedPassage(text)
  if (replay) return { code: 'passage_replay', source: 'current',
    message: '从第 ' + replay.first + ' 和第 ' + replay.second + ' 个非空白字符起，有 ' + replay.length +
      ' 个字符相同，开头为「' + replay.opening + '…」。请核对是否重复粘贴或接写。' }
  const similar = similarParagraphs(text.replace(dialogue, '\n'))
  if (similar) return { code: 'similar_narration', source: 'current',
    message: '“' + similar[0] + '…”与“' + similar[1] + '…”两段叙述高度相似，请核对后一次有无新进展。' }
  const reaction = recurringReaction(text)
  if (reaction) return { code: 'similar_narration', source: 'current',
    message: '本章多次写到“' + reaction.pattern + '”，如“' + reaction.first + '”和“' + reaction.other + '”。请核对是刻意呼应还是反复表达同一种反应。' }
}
