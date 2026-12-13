import type { AgentWritingContext } from './agent-writing'

// Keep full profiles in the studio material. Only echo short, complete changes
// near the final directions, so clipping cannot reverse a condition or negation.
export function sceneChanges(context?: AgentWritingContext) {
  if (!context?.chapterPlan || !context.writingStudio) return []
  const changes: { person: string; audience?: string; change: string }[] = []
  for (const card of context.writingStudio.cards) {
    if (card.status !== 'active' || card.stale) continue
    const { character, audience, people, growth, change } = card.values
    if (card.kind === 'voice' && character && growth && growth.length <= 240)
      changes.push({ person: character, audience, change: growth })
    if (card.kind === 'relationship' && people && change && change.length <= 240)
      changes.push({ person: people, change })
    if (changes.length === 2) break
  }
  return changes
}

const voiceTraits = ['motivation', 'emotion', 'behavior', 'diction', 'rhythm', 'boundaries'] as const
type SceneVoice = { character: string; audience?: string } & Partial<Record<typeof voiceTraits[number], string>>

// Do not clip a qualification or send the rest of the book's profiles to planning.
export function sceneVoices(context: AgentWritingContext) {
  const plan = context.chapterPlan
  if (!plan || !context.writingStudio) return []
  const scene = [plan.characters, plan.beats, plan.goal].join('\n')
  const voices = new Map<string, SceneVoice>()
  for (const card of context.writingStudio.cards) {
    if (card.kind !== 'voice' || card.status !== 'active' || card.stale) continue
    const character = card.values.character?.trim(), audience = card.values.audience?.trim()
    if (!character || character.length > 40 || !scene.includes(character) ||
      (audience && (audience.length > 40 || !scene.includes(audience)))) continue
    // Never blend a general card with one written for a particular listener.
    const previous = voices.get(character)
    if (previous && (previous.audience || !audience)) continue
    const traits: Record<string, string> = {}
    let remaining = 360
    for (const key of voiceTraits) {
      const value = card.values[key]?.trim()
      if (!value || value.length > Math.min(120, remaining)) continue
      traits[key] = value
      remaining -= value.length
    }
    if (Object.keys(traits).length) voices.set(character, { character, audience, ...traits })
  }
  const rank = (name: string) => plan.characters?.includes(name) ? plan.characters.indexOf(name) : Number.MAX_SAFE_INTEGER
  return [...voices.values()].sort((a, b) => rank(a.character) - rank(b.character)).slice(0, 2)
}

// 仅提取独立的瞬间指令，复杂条件、对白和否定式保留原意，不裁剪模型原稿。
export function finalMoment(ending?: string) {
  const moment = /^(?:本章)?(?:停在|止于|写到|寫到)([^，,。！？；;：:“”「」『』"\n]{2,60}?)(?:的)?(?:那一刻|这一刻|一刻|瞬间|瞬間|那一瞬)[。.]?$/u.exec(ending?.trim() || '')?.[1]
  return moment && !/[不未没沒别別勿禁]|之前|以前|之后|之後|以后|以後|为止|為止/u.test(moment) ? moment : undefined
}

export function protectedFinalMoment(draft: string, ending?: string) {
  const action = finalMoment(ending)
  return action && draft.trimEnd().replace(/[。！？.!?”」』]+$/u, '').endsWith(action) ? action : undefined
}

// 只转换末尾独立的编排提示。明确的角色行为、对白和作者保存的计划保持原样。
export function sceneBeats(beats: string) {
  const match = /[，,；;。]\s*(?:本章)?(?:不再|不要|不必)(?:往下|继续|繼續|向后|向後)(?:安排|展开|展開|铺陈|鋪陳|推进剧情|推進劇情|续写|續寫)[。.]?\s*$/u.exec(beats)
  if (!match) return beats
  const scene = beats.slice(0, match.index)
  if (!scene.trim() || /[“「『"‘]/u.test(scene.replace(/“[^“”]*”|「[^「」]*」|『[^『』]*』|"[^"]*"|‘[^‘’]*’/gu, ''))) return beats
  return scene + '。\n【本章收束点，止于上述场景】'
}

// 只提示跨稿重复出现的完整叙述分句。保留口头禅、题诗和作者刻意的呼应。
export function repeatedNarration(draft: string, prior: string) {
  if (!prior) return
  function clauses(text: string) {
    return text.replace(/“[^“”]*”|「[^「」]*」|『[^『』]*』|"[^"]*"/gu, '\n')
      .split(/[，,。．；;：:？！!?\n]/u).map(part => part.trim())
      .filter(part => /^[\p{Script=Han}]{10,36}$/u.test(part) && !/下回|欲知|未[知晓曉].*如何/u.test(part))
  }
  const counts = new Map<string, number>()
  for (const part of clauses(prior.slice(-12000))) counts.set(part, (counts.get(part) || 0) + 1)
  for (const part of clauses(draft)) {
    const count = counts.get(part)
    if (!count) continue
    if (count >= 2) return part
    counts.set(part, count + 1)
  }
}
