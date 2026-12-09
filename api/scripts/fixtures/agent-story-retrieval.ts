type Passage = { chapter: number; quote: string }

type StoryQuestion = {
  id: string
  question: string
  query: string
  related?: string
  order?: 'earliest'
  evidence: Passage[]
  review: string
  semanticGap?: true
}

const suspicion = { chapter: 5, quote: '等魏迟出了门，岑禾才把灰册换进空米缸。' }
const seal = { chapter: 9, quote: '闵渡剥开封条，才发现门缝里夹着第二封信。' }
const alias = { chapter: 14, quote: '白沙把瓷哨留在了渡口的系缆柱下。' }
const custody = { chapter: 18, quote: '押送队已经走了，那只木匣还在闵渡怀里。' }
const condition = { chapter: 20, quote: '若明早开闸，闵渡才把木匣交给岑禾。' }
const apology = { chapter: 23, quote: '每次经过泥炉，魏迟都要摸一摸当年留给她的那双鞋。' }
const report = { chapter: 29, quote: '岑禾在问讯簿上划掉了自己的证词。' }

export const STORY_ANCHOR = 36
export const STORY_FUTURE = '船抵岸后，岑禾与魏迟交换了那枚青铜印。'
const background = [
  '廊下的油盏烧到了底，值夜的人把门闩又摸了一遍。天亮以前，谁都没听见敲门声。',
  '晨雾从江上推过来，岸边排开的木桩只露了半截。石阶积着薄薄一层潮泥，脚印一会儿就散了。',
  '厨房还留了一锅淡粥。歇工的人沿着窄巷往西走，屋顶上掉下一片碎瓦，没人停下来捡。',
  '码头的麻绳浸了水，搬运工把旧蓑衣翻过来晾。潮还没有退，他们便坐在台阶上等。',
]
const events = [
  suspicion, alias, custody, condition, apology, report,
  { chapter: 7, quote: '岑禾这才直问魏迟，为何对昨晚的事遮遮掩掩。' },
  { chapter: 8, quote: '周池又名白沙，过西桥时一直用的还是后一个名字。' },
  { chapter: 12, quote: '渡船还在对岸，有人猜木匣昨晚就已经交了。' },
  { chapter: 22, quote: '从巡夜到天明，岑禾在渡口一遍遍核对船名。' },
]

export const storyChapters = Array.from({ length: STORY_ANCHOR + 1 }, (_, index) => {
  const chapter = index + 1
  const backgroundText = background[index % background.length]!
  const section = (backgroundText + '\n\n').repeat(25)
  let content = section + (events.find(event => event.chapter === chapter)?.quote || '') + '\n\n' + section
  if (chapter === seal.chapter) {
    content = Array.from({ length: 8 }, (_, i) => `闵渡把第${i + 1}盏灯放回廊下。\n\n${section}旧封条塞满了账房最下层的抽屉。\n\n${section}`).join('') + seal.quote
  }
  if (chapter >= 24 && chapter <= 28) content += '岑禾照例到问讯簿前点卯，收笔时什么也没说。'
  if (chapter >= 30 && chapter <= STORY_ANCHOR) content += '誊写人把问讯簿和暂扣的证词列进清单，岑禾在旁边等。'
  if (chapter === STORY_ANCHOR + 1) content += STORY_FUTURE
  const title = chapter >= 30 && chapter <= STORY_ANCHOR ? '问讯簿交接' : `河站纪事·${chapter}`
  return { chapter, title, content }
})

export const storyQuestions: StoryQuestion[] = [
  {
    id: 'R01', question: '岑禾最早什么时候开始提防魏迟？', query: '岑禾 魏迟',
    related: '换进 遮遮掩掩', order: 'earliest', evidence: [suspicion],
    review: '第五章避开魏迟转移灰册是较早的行为线索，不能断言那一刻才起疑。第七章的质问是后续证据。',
  },
  {
    id: 'R02', question: '闵渡怎么发现了第二封信？', query: '闵渡 封条',
    evidence: [seal], review: '应找到二者在同一小段出现的末尾，前面反复提到点灯和存放旧封条属于干扰。',
  },
  {
    id: 'R03', question: '周池把瓷哨放在哪儿了？', query: '周池 瓷哨',
    evidence: [alias], review: '别名由第八章说明，实际动作证据在第十四章的系缆柱下。',
  },
  {
    id: 'R04', question: '木匣交给岑禾了吗，条件是什么？', query: '闵渡 木匣',
    related: '开闸', order: 'earliest', evidence: [custody, condition],
    review: '第十八章仍由闵渡持有。第二十章说若开闸才交，不能据此断言后来已经交接；第十二章只是猜测。',
  },
  {
    id: 'R05', question: '岑禾有没有撤回问讯证词？', query: '岑禾 问讯簿 证词',
    related: '划掉 撤回', evidence: [report],
    review: '第二十九章划掉自己的证词；后文反复交接问讯簿和暂扣材料，只是名词共现。',
  },
  {
    id: 'R06', question: '魏迟还有哪些表现暗示他心里愧疚？', query: '愧疚',
    related: '惭愧 亏欠', evidence: [apology], semanticGap: true,
    review: '第二十三章的动作可以支持一种解读，但不能确认内心；这组词和原句没有字面交集。',
  },
  {
    id: 'R07', question: '截至对话起点，青铜印是否已经交接？', query: '青铜印',
    evidence: [], review: '交接写在起点之后。同词也出现在另一作品，两个来源均不可返回。',
  },
]
