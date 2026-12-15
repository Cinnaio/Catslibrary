import { expect, it } from 'vitest'
import { narrativePatterns } from './narrative-patterns'

it.each([
  ['连续动作', '她站起身，走到门口，打开门。'],
  ['连续短问答', '“回来了？”\n“嗯。”\n“吃了？”\n“吃了。”'],
  ['相邻句点明同一感受', '她难受极了。她心里实在难受。'],
  ['相近的比喻或释义', '锁意味着结束。门也象征着告别。'],
  ['反复反应', '他收回视线。她避开了目光。他又移开了视线。'],
  ['结尾连续预告', '谁也没想到明天会下雪。殊不知故事才刚开头。'],
])('locates %s without rewriting source spans', (pattern, draft) => {
  const hits = narrativePatterns(draft)
  expect(hits.map(h => h.pattern)).toEqual([pattern])
  for (const quote of hits[0]!.excerpts) expect(draft).toContain(quote)
})

it.each([
  '“他站起来，打开门，走到院子里。她难受极了。她心里难受。”',
  '她收起一副，把空椅子推回桌下。',
  '“几时回来的？”\n“昨儿。”\n她捡起一只鞋。\n“你娘知道？”\n“劳您先瞒着。”',
  '我舍不得妹妹走。她已经买好了车票。我也舍不得家。',
  '她收回视线。过了一会儿，她又移开了目光。',
  '旧钥匙仿佛一根鱼刺。她把它揣进兜里。',
  '谁也没想到，家里还有人在等他。',
  '没想到今天下雨。殊不知还有雪。' + '她进了屋。'.repeat(60),
])('skips isolated signals and quoted narration: %s', draft => {
  expect(narrativePatterns(draft)).toEqual([])
})

it('locates the exchange inside the ticket passage without singling out the alarm ending', () => {
  const exchange = ['“几点的车？”', '“六点四十。”', '“那我明早五点叫你。”']
  const draft = ['“车票我买好了。”', '乔安已经数到了第七张。她把那几张钱理齐，重新塞回抽屉。',
    ...exchange, '妹妹正低头往行李箱里塞袜子，闻言笑了一声。', '“姐，我定了闹钟的。”',
    '乔安说了声好。', '临睡前，她还是把自己的闹钟拨到了四点五十。'].join('\n\n')
  expect(narrativePatterns(draft)).toEqual([{ pattern: '连续短问答', excerpts: exchange }])
})

it('bounds repeated cues without labelling an intentional exchange as a defect', () => {
  const draft = '“你裤子呢？”\n“穿着呢。”\n“我问你换的呢？”\n“也是穿着呢。”\n'.repeat(500)
  expect(narrativePatterns(draft)).toEqual([{ pattern: '连续短问答',
    excerpts: ['“你裤子呢？”', '“穿着呢。”', '“我问你换的呢？”', '“也是穿着呢。”'] }])
})
