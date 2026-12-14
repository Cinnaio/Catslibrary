export type WritingQualityCode = 'minimum_length' | 'short_chapter' | 'long_chapter' | 'output_limit' | 'upstream_incomplete' | 'chapter_boundary' | 'title_format' | 'repeated_opening' | 'repeated_phrase' | 'writing_process' | 'event_unconfirmed' | 'ending_overrun' | 'passage_replay' | 'similar_narration'
export interface WritingQualityWarning {
  code: WritingQualityCode
  source: 'current' | 'generation'
  message: string
}
export interface WritingQualityReport {
  warnings: WritingQualityWarning[]
  bodyCharacters: number
  targetWords: number
  minimumWords?: number
  finishReason: string
  editedSinceGeneration: boolean
}
export interface WritingQualityInput {
  text: string
  targetWords?: number
  minimumWords?: number
  finishReason?: string
  upstreamIncomplete?: boolean
  titleNeedsReview?: boolean
  repeatedOpening?: boolean
  repeatedPhrase?: string
  largeBoundaryTruncation?: boolean
  editedSinceGeneration?: boolean
}

/** These are review hints, not a judgement of narrative quality or a publication gate. */
export function assessWritingQuality(input: WritingQualityInput): WritingQualityReport {
  const bodyCharacters = Array.from(input.text.replace(/\s/gu, '')).length
  const targetWords = Number.isFinite(input.targetWords) ? Math.max(0, Number(input.targetWords)) : 0
  const finishReason = String(input.finishReason || '').toLowerCase()
  const editedSinceGeneration = !!input.editedSinceGeneration
  const warnings: WritingQualityWarning[] = []
  if (input.minimumWords && bodyCharacters < input.minimumWords)
    warnings.push({ code: 'minimum_length', source: 'current', message: `正文 ${bodyCharacters} 字，低于要求的至少 ${input.minimumWords} 字。` })
  else if (targetWords > 0 && bodyCharacters < targetWords * 0.6)
    warnings.push({ code: 'short_chapter', source: 'current', message: `正文约 ${bodyCharacters} 字，不足目标 ${targetWords} 字的六成，请检查内容是否完整。` })
  if (targetWords > 0 && bodyCharacters > targetWords * 1.3)
    warnings.push({ code: 'long_chapter', source: 'current', message: `正文约 ${bodyCharacters} 字，超过目标 ${targetWords} 字的三成，可按目标篇幅精简；原稿保留，不自动截断。` })
  if (finishReason === 'length' || finishReason === 'max_tokens')
    warnings.push({ code: 'output_limit', source: 'generation', message: '原始生成达到上游输出上限，结尾可能不完整；原文已保留，请检查。' })
  else if (input.upstreamIncomplete || ['content_filter', 'safety', 'refusal'].includes(finishReason))
    warnings.push({ code: 'upstream_incomplete', source: 'generation', message: '上游标记原始输出未完整返回，请检查已保留的正文。' })
  if (input.largeBoundaryTruncation)
    warnings.push({ code: 'chapter_boundary', source: 'generation', message: '原始生成按疑似后续章节边界裁剪过较多内容；截断前原文已留存，请检查分章位置。' })
  if (!editedSinceGeneration && input.titleNeedsReview)
    warnings.push({ code: 'title_format', source: 'current', message: '正文首行可能残留标题，请核对标题与正文；系统保留了原文。' })
  if (!editedSinceGeneration && input.repeatedOpening)
    warnings.push({ code: 'repeated_opening', source: 'current', message: '开头与前章片段高度重复，请检查是否重复开场或回到了旧场景。' })
  if (!editedSinceGeneration && !input.repeatedOpening && input.repeatedPhrase && input.text.includes(input.repeatedPhrase))
    warnings.push({ code: 'repeated_phrase', source: 'current', message: '“' + input.repeatedPhrase + '”在本章和前文中合计出现至少三次。请检查是否有意复现。' })
  if (containsWritingProcess(input.text))
    warnings.push({ code: 'writing_process', source: 'current', message: '草稿疑似混入构思、写作说明或重复试写。已保留返回内容，请核对正文。' })
  return { warnings, bodyCharacters, targetWords, ...(input.minimumWords ? { minimumWords: input.minimumWords } : {}), finishReason, editedSinceGeneration }
}

/** Look for separate editing-process paragraphs, with corroboration from another marker. */
export function containsWritingProcess(text: string): boolean {
  const markers = [
    /^(?:让我|讓我)(?:仔[细細](?:分析|[阅閱讀读看]+)(?:一下)?(?:任[务務]|指令)|重新(?:组织|組織|安排(?:一下)?[结結][构構])|(?:先)?[写寫](?:完整|正文)|逐段[数數])[^。！？\n]{0,26}[。！：:]?$/mu,
    /^(?:[關关][鍵键]要求|事件[顺順]序|人物口吻|[输輸]出格式)[:：]/mu,
    /^(?:正文草稿|草稿如下|先打[个個]草稿|[写寫]作思路|[写寫]作分析|(?:让我|讓我)(?:(?:[来來])?[数數]一下|再改改|修改一下)[^\n]{0,34})[:：。…]?$/mu,
    /^1[.、]\s*(?:从第[一二三四五六七八九十百〇零\d]+[回章].{3,60}(?:开始|接续)|紧接.{3,40}(?:[回章]末|结尾)|(?:第三|第一)人[称稱]).*\n2[.、]\s*(?:[视視][角點]|人物口吻|输出格式)[:：]/mu,
  ]
  const lines = text.replace(/^[\t 　]+/gmu, '')
  return markers.filter(marker => marker.test(lines)).length >= 2
}

export function writingDeliveryLabel(quality?: Pick<WritingQualityReport, 'warnings' | 'editedSinceGeneration'>): string | undefined {
  if (!quality) return
  if (!quality.editedSinceGeneration && quality.warnings.some(({ code }) => code === 'output_limit' || code === 'upstream_incomplete'))
    return '部分草稿'
  if (quality.warnings.some(({ code }) => code === 'writing_process')) return '草稿需检查'
}

export function detectRepeatedOpening(text: string, previous: string): boolean {
  const normalize = (value: string) => value.replace(/[\s\p{P}]/gu, '')
  const opening = normalize(text).slice(0, 120)
  const context = normalize(previous).slice(-6000)
  if (opening.length < 40) return false
  // A long exact overlap is actionable; common short dialogue cannot trigger this.
  for (let index = 0; index <= Math.min(40, opening.length - 40); index += 1) if (context.includes(opening.slice(index, index + 40))) return true
  return false
}
