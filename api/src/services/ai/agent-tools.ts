import { draftPreferences } from './agent-scale'
import { readingTools } from './library-reading'
import { readWritingStudio, readWritingEdits, readStudioSource, saveWritingCard } from './agent-writing-studio'
import { STUDIO_KINDS, STUDIO_DEFINITIONS, type StudioEvidence } from '@shared/ai-writing-studio'
import { readAgentOutline, saveAgentOutline } from './agent-outline'
import { readStoryThreadPlans } from './agent-story-threads'
import { chapterEditHistory, chapterRevision, parseChapterEdit } from './chapter-edit'
import type { AgentActionKind, AgentDraftRead, AgentSession } from '@shared/ai-agent'
import type { Db } from '../../db/pool'
import { all, first } from '../../db/query'
import { AiError, type AiFunctionTool, type AiToolCall } from './client'
import { generationContentRevision } from './generations'
import { agentAnchor, findAgentChapter, listAgentAnalyses, readAgentChapter, readAgentAnalysis, scopedEditableChapter, searchAgentStory } from './agent-retrieval'
import { getAnalysisReferences, parseAnalysisReferenceSelections } from './analysis-reference'
import { agentDraftTitle, prepareAgentAction, publishedAgentDraftChapter, readAgentArtifact, scopedAgentDraft, type AgentApi } from './agent-actions'
import { readAgentEvents, requireAgentArtifact, trackAgentArtifact } from './agent-store'
import { createAgentMemory } from './agent-memory'
import { isAuthorQuote, prepareConversationHistory, readConversationSources } from './agent-conversation'
import { parseRewriteSuggestion, parseRewriteTaskParams } from './rewrite'
import { agentRewriteVersion, findAgentDraftVersions } from './agent-draft-versions'
import { parseAgentSourceIds } from './agent-writing'
import { getAiTask } from './tasks'
import { readChapterPlan, saveChapterPlan } from './agent-chapter-plan'
import { agentTaskParams, AGENT_READ_TOOLS } from './agent-recovery'

type Property = { type: 'string' | 'integer' | 'array'; description?: string; enum?: string[]; maxLength?: number; minimum?: number; maximum?: number; items?: { type: 'string' }; maxItems?: number }
function tool(name: string, description: string, properties: Record<string, Property> = {}, required = Object.keys(properties)): AiFunctionTool {
  return { type: 'function', function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } } }
}
const id: Property = { type: 'string', maxLength: 160 }
const editScope: Property = { type: 'string', enum: ['edit'], description: '明确查阅或改写正式章节时使用。包含本会话在起点之后发布的章节；省略时截至续写起点。' }
const instruction: Property = { type: 'string', maxLength: 4000 }
const continuityPoints: Property = { type: 'string', maxLength: 3600, description: '最多五条 JSON 数组。每项 kind（opening/timeline/state/knowledge）、statement、sourceId（已读的 sources[].id）、quote（连续逐字原句）；knowledge 另填 person、access（seen/heard/read/uncertain）。statement 只写原句支持的已发生事项，作者拟议动作留在计划。无直接引文时省略。修改计划时省略保留已有条目，[] 清除。' }
const writingReferences = {
  sourceIds: { type: 'array', items: { type: 'string' }, maxItems: 6, description: '相关正式原文片段 sources[].id 的数组，最多六段。选择实际覆盖人物对白或行为的片段。' },
  authorEventIds: { type: 'string', maxLength: 100, description: '本次仍适用的作者消息编号（不含 #），以逗号分隔，最多六条。选择作者已确认的要求与最新更正。' },
} satisfies Record<string, Property>
const writingLength = {
  targetWords: { type: 'integer', minimum: 300, maximum: 30_000, description: '作者指定的约数。与 minimumWords 二选一。' },
  minimumWords: { type: 'integer', minimum: 1, maximum: 30_000, description: '作者指定至少多少字时填写。与 targetWords 二选一。' },
} satisfies Record<string, Property>
const rewriteLength = {
  targetWords: { ...writingLength.targetWords, minimum: 1, maximum: 12_000, description: '仅整章改写（selectedText 为空字符串）时填写目标字数；局部选段改写请省略。与 minimumWords 二选一。' },
  minimumWords: { ...writingLength.minimumWords, maximum: 12_000, description: '仅整章改写（selectedText 为空字符串）时填写最低字数；局部选段改写请省略。与 targetWords 二选一。' },
}
export const AGENT_TOOLS: AiFunctionTool[] = [
  ...readingTools,
  tool('read_writing_studio', '查阅写作工坊。省略 cardId 返回卡片目录和字段格式；传 cardId 读取完整卡片。只读，不会采纳建议。场景全文可用 read_writing_source 分段阅读。', {
    cardId: id, offset: { type: 'integer', minimum: 0, maximum: 10000 },
  }, []),
  tool('read_writing_source', '为写作工坊读取真实来源及完整来源的 revision；引用证据须使用这里的 revision 和连续原句。edit 为已采纳改动，before 为改前、content 为改后；可按 nextOffset 翻页。', {
    kind: { type: 'string', enum: ['chapter', 'draft', 'scene', 'edit'] }, sourceId: id,
    offset: { type: 'integer', minimum: 0, maximum: 1000000 },
  }, ['kind', 'sourceId']),
  tool('read_writing_edits', '查阅本书当前作者已经采纳的改稿前后对照，仅作偏好学习证据。长文用 read_writing_source(kind=edit) 回读。至少两次独立修改才能提议长期偏好。', {
    offset: { type: 'integer', minimum: 0, maximum: 10000 },
  }, []),
  tool('propose_writing_card', '按作者要求保存写作工坊建议，先 read_writing_studio 取得字段格式与版本。只创建 proposed，不直接生效。修改已有卡片须传 replaces；锁定场景不可修改。人物口吻、知情表、试读必须有真实引文，动机、行为和相处习惯须引章节原文，growth、change 须引变化前后两处不同章节原句（可同章）。推测留在对话。偏好至少有两次已采纳改动。', {
    proposal: { type: 'string', maxLength: 28000, description: 'JSON {card:{kind:scene|voice|reading|knowledge|relationship|preference,title,scope:session|book|personal,position:0,values:{字段名:字符串},evidence:[{kind:chapter|draft|scene|edit,id,revision,quote,beforeQuote?}]},replaces?:{id,revision}}。字段见 read_writing_studio。scene/reading 为 session，其他为 book；只有 preference 可选 personal。' },
  }),
  tool('read_outline', '查阅本书多章大纲及实际草稿、发布进度。大纲是作者计划，不是已发生剧情。'),
  tool('read_story_thread_plans', '查阅作者安排的星图线索及其来源。stale 表示来源已变化，需回查原文；不自动认定线索已回收。'),
  tool('propose_outline', '拟定或完善未来 3 至 5 章的大纲，不生成正文。先 read_outline，修改已有条目须保留其 id。保存后请作者核对，选择一章设为章节计划。', {
    chapters: { type: 'string', maxLength: 9000, description: 'JSON 数组，每项 title(80字)、goal(180字)、beats(1000字)；已有章节保留 id，新章不传 id。' },
    expectedRevision: { type: 'integer', minimum: 0, maximum: 2147483646 },
  }),
  tool('propose_chapter_plan', '保存本会话的章节计划卡，不生成正文、不代表作者确认。修改时传本轮资料中的当前 revision；首次为 0。待定的可选文字字段传空字符串。保存后请作者在章节计划入口确认。', {
    title: { type: 'string', maxLength: 200 }, goal: { type: 'string', maxLength: 1200 },
    beats: { type: 'string', maxLength: 4000, description: '按发生顺序分行填写主要情节。' },
    characters: { type: 'string', maxLength: 1200, description: '出场人物、动机和关系变化；不要把计划当已发生事实。' },
    ending: { type: 'string', maxLength: 1200 }, constraints: { type: 'string', maxLength: 1200 },
    targetWords: { type: 'integer', minimum: 300, maximum: 30000 },
    expectedRevision: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    continuityPoints,
  }, ['title', 'goal', 'beats', 'characters', 'ending', 'constraints', 'targetWords', 'expectedRevision']),
  tool('read_overview', '读取当前小说、冻结的续写起点和最近章节目录。需要了解作品或定位章节时使用；核对聊天中的作者决定无需先读目录。'),
  tool('find_chapter', '按页面显示章号、目录位置或章名定位正式章节，三项只填一项。结果同时返回 order（页面章号）、ordinal（第几项）和原始章名；同名或同号时进一步核对。', {
    order: { type: 'integer', minimum: -1000000, maximum: 1000000, description: '作品目录或阅读器显示的章号。例如页面的“第161章”用 order=161。' },
    ordinal: { type: 'integer', minimum: 1, maximum: 1000000, description: '目录从 1 开始的正序位置。例如目录第161项用 ordinal=161。' },
    title: { type: 'string', maxLength: 200, description: '章名或章名中明确的文字。' },
    scope: editScope,
  }, []),
  tool('search_chapters', '在起点之前的正式章节中搜索原文或标题，返回命中片段和章节 ID。只做字面检索，不代表没有其他相关内容。', {
    query: { type: 'string', maxLength: 100 },
  }),
  tool('search_story', '用 1–6 个原文关键词检索人物和情节。正文中明确写出的别名可参与检索，related 提供至多 4 个情节近义词；查找第一次出现可用 earliest。返回原文片段及回读入口。匹配词、分析报告和别名候选都不能代替对具体情节的原文核对。', {
    query: { type: 'string', maxLength: 160 },
    kind: { type: 'string', enum: ['all', 'chapter', 'analysis'] },
    chapterOffset: { type: 'integer', minimum: 0, maximum: 1000000 },
    related: { type: 'string', maxLength: 100, description: '用空格分开至多 4 个可能出现在正文里的具体动作、场景或情节近义说法，避免使用代词和时间问词。' },
    order: { type: 'string', enum: ['relevance', 'earliest'] },
  }, ['query']),
  tool(
    'read_chapter',
    '按章节 ID 分段读取原文。quote 可定位逐字引文，返回 UTF-16 的 quoteOffset 和是否重复。重复时用更长的逐字选段核对所指位置。nextOffset 非空表示还有正文。',
    { chapterId: id, offset: { type: 'integer', minimum: 0, maximum: 1000000 }, expectedRevision: id, quote: { type: 'string', maxLength: 240 }, scope: editScope },
    ['chapterId'],
  ),
  tool('list_novel_analyses', '分页查看本书小说分析报告及其可用状态。只列目录，不代表已读报告。没有报告仍可直接查阅正文，不自动发起分析。', {
    offset: { type: 'integer', minimum: 0, maximum: 1000000 },
  }, []),
  tool('read_novel_analysis', '按报告ID读取截至当前起点、来源仍有效的已完成小说分析，优先使用已保存的人工修订。报告不是原文事实。nextOffset 非空时指定 reportId、offset 和 expectedRevision 继续读取。', {
    reportId: id,
    offset: { type: 'integer', minimum: 0, maximum: 1000000 }, expectedRevision: id,
  }, ['reportId']),
  tool('list_drafts', '列出本书草稿与已发布产出，可分页。正文必须用 read_draft 读取。', { offset: { type: 'integer', minimum: 0, maximum: 10000 } }, []),
  tool('find_draft_version', '按作者引用的逐字短句查找本书草稿和本会话已有的改写建议。命中后按返回的 draftId 或 taskId 阅读指定版本；有多个不同版本时先核对。', {
    quote: { type: 'string', maxLength: 240 },
  }),
  tool('read_draft', '读取指定草稿的正文和 revision。已发布稿是发布时的快照，publishedChapter 指向正式章节；用 read_chapter（scope=edit）核对当前正文。', { draftId: id }),
  tool('list_covers', '列出本书封面候选的描述词与 ID。只提供文本材料，不代表你看到了图像。'),
  tool('inspect_cover_images', '只有作者明确提出看图或比较封面时使用。把本书一张或两张候选的实际图片送视觉模型检查，结果是视觉意见。',
    { candidateId: id, comparisonId: id, question: { type: 'string', maxLength: 800 } }, ['candidateId']),
  tool('read_task', '读取本对话生成任务的真实进度和产出。草稿标为「部分草稿」或「草稿需检查」时，告知作者具体质量提示。改写任务的 version 是应用建议后拼接的整章，按 nextOffset 继续读取；rewrite 和 chapterEdit 描述改动段，章改前后对照省略时可从 chapterEdit.startUTF16 读取建议正文。任务未完成时不反复轮询。', {
    taskId: id, offset: { type: 'integer', minimum: 0, maximum: 1000000 },
  }, ['taskId']),
  tool('read_conversation', '读取本会话 beforeId 之前最近最多 20 条原始消息。结果过长时减小 limit；用当前页最早消息 ID 向前翻页。已知编号时优先用 read_conversation_sources。', {
    beforeId: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
    limit: { type: 'integer', minimum: 1, maximum: 20 },
  }, ['beforeId']),
  tool('read_conversation_sources', '按编号直接核对本会话的 1–8 条原始消息，编号用英文逗号分隔。指定 offset 时只传一条编号，并用返回的 nextOffset 继续读取长消息。作者原话、助手建议和操作记录须分别解释。', {
    eventIds: { type: 'string', maxLength: 160 },
    offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  }, ['eventIds']),
  tool(
    'generate_draft',
    '用户要求开始生成时，启动一章续写或新写草稿。仅讨论方向时不要调用。正文不会自动发布。',
    { instruction, title: { type: 'string', maxLength: 200 }, outline: { type: 'string', maxLength: 6000 },
      ...writingReferences, ...writingLength, continuityPoints,
      sceneScale: { type: 'string', enum: ['regular', 'adult'], description: '仅在自动尺度下按作者明确要求选择。普通剧情、省略或不确定均为 regular。' },
      characters: { type: 'string', maxLength: 400, description: '本章出场的已有角色，按原书姓名填写，逗号分隔。' },
      priorDraftId: { ...id, description: '作者明确要接着写的未发布章节草稿。由 read_draft 或 read_task 取得。' },
      priorDraftRevision: { ...id, description: '该次读取返回的 revision，与 priorDraftId 同时提交。' },
      analysisReferences: { type: 'string', maxLength: 2000, description: '可选：JSON 数组 [{"reportId":"报告ID","revision":1}]，版本来自已查阅报告。[] 表示不使用报告；省略则选各主题最新可用报告。最多五份。' } },
    ['instruction'],
  ),
  tool(
    'rewrite_draft',
    '为未发布稿生成选段改写建议。selectedText 必须逐字来自 read_draft；空字符串表示整章（最多6000字）。baseRevision 必须来自该次读取。已发布稿优先用 rewrite_chapter。不会自动覆盖草稿。',
    { draftId: id, baseRevision: id, selectedText: { type: 'string', maxLength: 12000 }, instruction: { ...instruction, maxLength: 2000 },
      ...writingReferences, ...rewriteLength },
    ['draftId', 'baseRevision', 'selectedText', 'instruction'],
  ),
  tool('rewrite_chapter', '为正式原章节生成增补或改写建议。先 read_chapter 获取原文和 revision；增补时选取插入点附近的原文并在 instruction 指定插入位置。selectedText 逐字引用；只有明确改整章时才传空字符串（最多6000字）。重复段落须使用核对过的 startUTF16。不会自动写回。', {
    chapterId: id, baseRevision: id, selectedText: { type: 'string', maxLength: 12000 },
    startUTF16: { type: 'integer', minimum: 0, maximum: 1000000 }, instruction: { ...instruction, maxLength: 2000 },
    ...writingReferences, ...rewriteLength,
  }, ['chapterId', 'baseRevision', 'selectedText', 'instruction']),
  tool('refine_chapter_edit', '根据作者的后续反馈调整本会话已经生成的指定原章节建议。taskId 用 recentChapterEditSuggestions 或 read_task 确认，保留原章节、原选段和底稿版本。', {
    taskId: id, instruction: { ...instruction, maxLength: 2000 }, ...writingReferences, ...rewriteLength,
  }, ['taskId', 'instruction']),
  tool('list_chapter_edits', '查看原章节的已保存修改历史。canRestore=true 的版本可以用 restore_chapter 预览恢复。', {
    chapterId: id, offset: { type: 'integer', minimum: 0, maximum: 10000 },
  }, ['chapterId']),
  tool('refine_rewrite', '继续调整上次尚未采纳的改写建议，保留上次版本中作者未要求修改的部分。原草稿不会改变。', {
    taskId: id,
    instruction: { ...instruction, maxLength: 2000 },
    ...writingReferences, ...rewriteLength,
  }, ['taskId', 'instruction']),
  tool('generate_cover', '按用户确定的画面要求生成一张封面候选。instruction 必须是完整画面描述，会原样提交给图像服务；现有能力是重新生成，不能承诺原图局部编辑或人物完全一致。', { instruction }),
  tool('analyze_novel', '仅在作者明确要求生成或更新小说分析时创建独立后台报告，会产生模型用量。不能因查不到资料而自动分析。范围不得超过本会话起点；省略范围时从第一章到当前起点。', {
    kind: { type: 'string', enum: ['plot', 'characters', 'relationships', 'style', 'custom'] },
    startChapterId: id, endChapterId: id, question: { type: 'string', maxLength: 2000 },
  }, ['kind']),
  tool('propose_memory', '当作者明确说“记住/以后都遵循/作为本书约定”时，忠实按作者原话提出跨对话创作约定，不扩写未要求的规则。只创建待确认提议，确认后才跨会话生效；本轮作者已经提出的要求仍须遵守。不能用此工具编辑已有提议。', {
    title: { type: 'string', maxLength: 100 },
    content: { type: 'string', maxLength: 1000, description: '逐字摘取本轮作者消息中的完整原句，保留否定、条件和适用范围，不改写或扩展；可去掉冒号前的“请记住”等引导语。' },
    supersedesId: { ...id },
  }, ['title', 'content']),
  tool(
    'prepare_action',
    '创建待用户确认的操作卡。只预览，不执行。apply_rewrite 的 targetId 是改写任务 ID，publish_draft 是草稿 ID，adopt_cover 是候选 ID，restore_draft 是之前已完成操作的 ID。apply_chapter_edit 是章节改写任务 ID；restore_chapter 是章节历史 ID 或已完成章节操作 ID。',
    {
      kind: { type: 'string', enum: ['apply_rewrite', 'publish_draft', 'adopt_cover', 'restore_draft', 'apply_chapter_edit', 'restore_chapter'] },
      targetId: id,
      title: { type: 'string', maxLength: 200 },
    },
    ['kind', 'targetId'],
  ),
]

/** The provider selected a known tool with a usable call ID, but must correct its arguments. */
export class AgentToolArgumentError extends AiError {
  constructor(message: string) {
    super('invalid', message, 422)
  }
}

/** Provider schemas are hints. Every tool name and argument is checked again on the server. */
export function validateAgentCall(call: AiToolCall): Record<string, string | number> {
  if (
    !call ||
    call.type !== 'function' ||
    typeof call.id !== 'string' ||
    !call.id ||
    call.id.length > 200 ||
    !call.function ||
    typeof call.function.arguments !== 'string' ||
    call.function.arguments.length > 30000
  )
    throw new AiError('invalid', '模型返回了无效的工具调用', 422)
  const definition = AGENT_TOOLS.find((t) => t.function.name === call.function.name)
  if (!definition) throw new AiError('invalid', '模型请求了未开放的工具', 422)
  let value: unknown
  try {
    value = JSON.parse(call.function.arguments)
  } catch {
    throw new AgentToolArgumentError('工具参数不是有效 JSON')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AgentToolArgumentError('工具参数必须是对象')
  const args = value as Record<string, unknown>
  const schema = definition.function.parameters as { properties: Record<string, Property>; required: string[] }
  for (const name of schema.required) if (!Object.hasOwn(args, name)) throw new AgentToolArgumentError(`工具缺少参数 ${name}`)
  for (const [name, v] of Object.entries(args)) {
    const p = Object.hasOwn(schema.properties, name) ? schema.properties[name] : undefined
    if (!p) throw new AgentToolArgumentError(`工具不接受参数 ${name.slice(0, 80)}`)
    if (p.type === 'array') {
      try { args[name] = parseAgentSourceIds(v).join(',') }
      catch (error) {
        if (!(error instanceof AiError)) throw error
        throw new AgentToolArgumentError(error.message)
      }
      continue
    }
    if (p.type === 'string' && (typeof v !== 'string' || v.length > (p.maxLength ?? 8000) || (p.enum && !p.enum.includes(v))))
      throw new AgentToolArgumentError(`工具参数 ${name} 无效，请按声明提供字符串`)
    if (p.type === 'integer' && (typeof v !== 'number' || !Number.isSafeInteger(v) || v < (p.minimum ?? 0) || v > (p.maximum ?? 10000)))
      throw new AgentToolArgumentError(`工具参数 ${name} 无效，请填写 ${p.minimum ?? 0} 至 ${p.maximum ?? 10000} 之间的整数`)
  }
  return args as Record<string, string | number>
}

export const AGENT_TOOL_LABELS: Record<string, string> = {
  find_books: '查找参考作品', read_book: '查阅外书片段', search_library: '检索外书相似片段',
  read_writing_studio: '查阅写作工坊',
  read_writing_source: '核对写作资料来源',
  read_writing_edits: '查阅已采纳的改稿',
  propose_writing_card: '整理写作工坊建议',
  read_overview: '读取小说和章节目录',
  find_chapter: '定位原章节',
  search_chapters: '检索章节依据',
  search_story: '检索人物与情节依据',
  read_chapter: '阅读章节原文',
  list_novel_analyses: '查看小说分析目录',
  read_novel_analysis: '查阅小说分析',
  list_drafts: '查找草稿',
  find_draft_version: '定位草稿版本',
  read_draft: '读取草稿',
  list_covers: '查看封面候选',
  inspect_cover_images: '查看封面实际图片',
  read_task: '读取任务结果',
  read_conversation: '查阅早前对话',
  read_conversation_sources: '核对作者原话',
  propose_chapter_plan: '整理章节计划',
  read_outline: '查看大纲与写作进度',
  read_story_thread_plans: '查看线索安排',
  propose_outline: '整理多章大纲',
  generate_draft: '生成章节草稿',
  rewrite_chapter: '生成原章节改写建议',
  refine_chapter_edit: '调整原章节建议',
  list_chapter_edits: '查看章节修改历史',
  rewrite_draft: '生成改写建议',
  refine_rewrite: '调整上一版改写建议',
  generate_cover: '生成封面候选',
  analyze_novel: '生成小说分析报告',
  propose_memory: '提出创作记忆',
  prepare_action: '准备采纳预览',
}
export const AGENT_GENERATION_TOOLS = new Set(['generate_draft', 'rewrite_chapter', 'refine_chapter_edit', 'rewrite_draft', 'refine_rewrite', 'generate_cover', 'inspect_cover_images', 'analyze_novel'])

export const targetedTools = new Set(['rewrite_draft', 'rewrite_chapter', 'refine_rewrite', 'refine_chapter_edit'])

function checkRewriteTarget(target: import('@shared/ai-agent').AgentReferenceTarget | undefined, kind: string, id: string, revision: string, quote: string) {
  if (target && (target.kind !== kind || target.id !== id || target.revision !== revision || (target.quote && target.quote !== quote)))
    throw new AiError('conflict', '本轮只能改写作者指定的章节版本或选段', 409)
}

export async function executeAgentTool(
  db: Db,
  session: AgentSession,
  name: string,
  a: Record<string, string | number>,
  operationId: string,
  api: AgentApi,
  userId = '',
  currentTaskId = '',
  focus?: { read: AgentDraftRead; authorEventId: number },
): Promise<Record<string, unknown>> {
  const currentTurn = currentTaskId && !AGENT_READ_TOOLS.has(name) ? agentTaskParams(await getAiTask(db, currentTaskId)) : undefined
  if (currentTurn?.referenceSelection?.reviewOnly) throw new AiError('conflict', '本轮只读审阅', 409)
  if (currentTurn?.referenceSelection?.target && !targetedTools.has(name)) throw new AiError('conflict', '本轮只处理已指定的正文', 409)
  if (name === 'read_writing_studio') {
    const state = await readWritingStudio(db, userId, session.id)
    if (a.cardId) {
      const card = state.cards.find(c => c.id === a.cardId)
      if (!card) throw new AiError('invalid', '卡片不存在或不在当前范围', 404)
      return { card }
    }
    const offset = Number(a.offset || 0)
    return { cards: state.cards.slice(offset, offset + 30).map(({ id, kind, title, status, revision, scope, locked, replaces, stale, position }) => ({ id, kind, title, status, revision, scope, locked, replaces, stale, position })),
      nextOffset: state.cards.length > offset + 30 ? offset + 30 : null, contextOmitted: state.contextOmitted,
      definitions: Object.fromEntries(STUDIO_KINDS.map(kind => [kind, { fields: STUDIO_DEFINITIONS[kind].fields, description: STUDIO_DEFINITIONS[kind].description }])) }
  }
  if (name === 'read_writing_source') return readStudioSource(db, userId, session.id, a.kind as StudioEvidence['kind'], String(a.sourceId), Number(a.offset || 0))
  if (name === 'read_writing_edits') return readWritingEdits(db, userId, session.id, Number(a.offset || 0))
  if (name === 'propose_writing_card') {
    if (!currentTaskId || !operationId) throw new AiError('invalid', '写作建议需要当前作者轮次', 422)
    let input: unknown
    try { input = JSON.parse(String(a.proposal)) } catch { throw new AiError('invalid', '请提供完整的写作建议 JSON', 422) }
    const card = await saveWritingCard(db, userId, session.id, input, { taskId: currentTaskId, operationId })
    return { card: { id: card.id, title: card.title, status: card.status, revision: card.revision }, message: '建议已保存在写作工坊，尚未采纳。请作者在工坊中查看、修改或采纳。' }
  }
  if (name === 'read_outline') return { outline: await readAgentOutline(db, userId, session.id) }
  if (name === 'read_story_thread_plans') {
    const state = await readStoryThreadPlans(db, userId, session.id)
    return { plans: state.plans.map(plan => ({ id: plan.id, title: plan.thread.title, disposition: plan.disposition,
      note: plan.note, stale: plan.stale, certainty: plan.thread.certainty,
      targetChapterNumber: plan.targetChapterNumber, targetStage: plan.targetStage, reminder: plan.reminder,
      progress: plan.progress, hiddenProgressCount: plan.hiddenProgressCount,
      sourceChapterIds: [...new Set(plan.thread.evidence.flatMap(evidence => evidence.chapterIds))] })),
      message: '这些是作者安排和报告线索。需要判断具体情节时按来源回读正文，不能自动认定已回收。' }
  }
  if (name === 'propose_outline') {
    if (!currentTaskId || !operationId) throw new AiError('invalid', '大纲提议需要当前作者轮次', 422)
    let chapters: unknown
    try { chapters = JSON.parse(String(a.chapters)) } catch { throw new AiError('invalid', '大纲须为完整 JSON 数组', 422) }
    return { outline: await saveAgentOutline(db, userId, session.id, { chapters, expectedRevision: a.expectedRevision }, { taskId: currentTaskId, operationId }),
      message: '大纲已保存为待核对安排，请作者打开多章大纲，选定一章并另行确认写作。' }
  }
  if (name === 'propose_chapter_plan') {
    if (!currentTaskId || !operationId) throw new AiError('invalid', '章节计划需要当前作者轮次', 422)
    return { plan: await saveChapterPlan(db, userId, session.id, a, a.expectedRevision, { taskId: currentTaskId, operationId, continuityPoints: a.continuityPoints }),
      message: '计划已保存，尚未确认。请作者打开章节计划，核对后确认计划并写作。' }
  }
  if (name === 'read_overview') {
    const novel = await first<{ title: string; author: string; description: string }>(db, 'SELECT title,author,description FROM novels WHERE id=$1', [
      session.novelId,
    ])
    const anchor = await agentAnchor(db, session)
    const chapters = anchor ? await all(
      db,
      'SELECT id,title,sort_order AS "sortOrder" FROM chapters WHERE novel_id=$1 AND (sort_order,id)<=($2,$3) ORDER BY sort_order DESC,id DESC LIMIT 25',
      [session.novelId, anchor.order, anchor.id],
    ) : []
    const sources = anchor ? (await readAgentChapter(db, session, anchor.id)).sources : []
    return {
      novel: { ...novel, description: novel?.description?.slice(0, 6000) },
      afterChapterId: session.afterChapterId,
      chapters,
      sources,
      scope: '目录只覆盖最近 25 章，附起点章开头片段。不能据此断言全部正文事实；具体人物或情节先用 search_story 定位，再按需要 read_chapter。草稿另行读取。',
    }
  }
  if (name === 'find_chapter')
    return findAgentChapter(db, session, a.ordinal as number | undefined, String(a.title || ''), a.order as number | undefined, a.scope === 'edit')
  if (name === 'search_chapters') {
    const result = await searchAgentStory(db, session, String(a.query), 'chapter', 0, true)
    return {
      ...result,
      matches: result.sources.map(source => ({ id: source.chapterId, title: source.title, offset: source.offset, excerpt: source.excerpt, revision: source.revision })),
      limited: true,
    }
  }
  if (name === 'search_story') return searchAgentStory(db, session, String(a.query), a.kind as 'all' | 'chapter' | 'analysis' | undefined,
    Number(a.chapterOffset || 0), false, { related: typeof a.related === 'string' ? a.related : undefined, order: a.order === 'earliest' ? 'earliest' : undefined })
  if (name === 'read_chapter')
    return readAgentChapter(db, session, String(a.chapterId), Number(a.offset || 0), String(a.expectedRevision || ''), String(a.quote || '').trim(), a.scope === 'edit')
  if (name === 'list_novel_analyses') return listAgentAnalyses(db, session, Number(a.offset || 0))
  if (name === 'read_novel_analysis') return readAgentAnalysis(db, session, String(a.reportId), Number(a.offset || 0), String(a.expectedRevision || ''))
  if (name === 'list_drafts')
    return {
      drafts: await all(
        db,
        "SELECT id,kind,status,LEFT(result,140) AS excerpt FROM ai_generations WHERE novel_id=$1 AND deleted_at=0 AND kind IN ('continue','write_chapter','write_outline') ORDER BY created_at DESC,id DESC LIMIT 20 OFFSET $2",
        [session.novelId, Number(a.offset || 0)],
      ),
    }
  if (name === 'read_draft') {
    const draft = await scopedAgentDraft(db, session, String(a.draftId))
    const title = agentDraftTitle(draft)
    const revision = generationContentRevision(draft.result)
    const draftReads: AgentDraftRead[] = [{ kind: 'draft', title, draftId: draft.id, revision }]
    return { id: draft.id, title, status: draft.status, content: draft.result, revision, draftReads,
      publishedChapter: await publishedAgentDraftChapter(db, draft) }
  }
  if (name === 'find_draft_version') return {
    versions: (await findAgentDraftVersions(db, session, String(a.quote))).map(({ read, excerpt }) => ({ ...read, excerpt })),
  }
  if (name === 'list_covers')
    return {
      candidates: await all(db, 'SELECT id,prompt,task_id AS "taskId" FROM ai_cover_candidates WHERE novel_id=$1 ORDER BY created_at DESC LIMIT 20', [
        session.novelId,
      ]),
    }
  if (name === 'inspect_cover_images') {
    const task = currentTaskId ? await getAiTask(db, currentTaskId) : undefined
    const preset = agentTaskParams(task).providerPresetId
    return api('/api/ai/cover/inspect', 'POST', { novelId: session.novelId, operationId,
      candidateIds: [a.candidateId, ...(a.comparisonId ? [a.comparisonId] : [])], question: a.question, ...(preset ? { providerPresetId: preset } : {}) })
  }
  if (name === 'list_chapter_edits') return chapterEditHistory(db, session, String(a.chapterId), Number(a.offset || 0))
  if (name === 'read_task') {
    const artifact = await readAgentArtifact(db, session, String(a.taskId))
    const draftReads: AgentDraftRead[] = artifact.drafts.map(draft => ({
      kind: 'draft', title: draft.title, draftId: draft.id, revision: draft.revision, taskId: artifact.task.id,
    }))
    if (artifact.chapterEdit) {
      const task = await requireAgentArtifact(db, session.id, artifact.task.id)
      const edit = parseChapterEdit(task.params || '{}', task.result)
      if (!edit) throw new AiError('invalid', '无法读取章节建议', 422)
      const full = edit.params.baseContent.slice(0, edit.params.startUTF16) + edit.suggestion + edit.params.baseContent.slice(edit.params.endUTF16)
      const offset = Number(a.offset || 0)
      if (offset > full.length) throw new AiError('invalid', '读取位置超出章节建议长度', 422)
      let end = Math.min(full.length, offset + 12000)
      if (end < full.length && /[\uDC00-\uDFFF]/u.test(full[end]!)) end--
      const { before, after, ...change } = artifact.chapterEdit
      return { ...artifact, task: { ...artifact.task, result: '' },
        chapterEdit: { ...change, startUTF16: edit.params.startUTF16, endUTF16: edit.params.endUTF16,
          ...(before.length + after.length <= 6000 ? { before, after } : {}) },
        version: { content: full.slice(offset, end), offset, nextOffset: end < full.length ? end : null } }
    }
    if (artifact.rewrite) {
      const rewrite = artifact.rewrite
      const task = await getAiTask(db, artifact.task.id)
      const params = parseRewriteTaskParams(JSON.parse(task?.params || '{}'))
      if (!params) throw new AiError('invalid', '无法读取改写版本', 422)
      const full = agentRewriteVersion(params, rewrite.after)
      const offset = Number(a.offset || 0)
      if (offset > full.content.length) throw new AiError('invalid', '读取位置超出改写版本长度', 422)
      let end = Math.min(offset + 12000, full.content.length)
      if (end < full.content.length && /[\uDC00-\uDFFF]/u.test(full.content[end]!)) end--
      const version = { revision: full.revision, content: full.content.slice(offset, end), offset,
        nextOffset: end < full.content.length ? end : null }
      const draft = await scopedAgentDraft(db, session, rewrite.draftId).catch(error => {
        if (error instanceof AiError && error.status === 404) return undefined
        throw error
      })
      draftReads.push({ kind: 'rewrite', title: draft ? agentDraftTitle(draft) : '章节', draftId: rewrite.draftId,
        revision: full.revision, taskId: artifact.task.id, createdAt: task?.createdAt, truncated: offset > 0 || version.nextOffset !== null })
      const { before, after, ...change } = rewrite
      return { ...artifact, task: { ...artifact.task, result: '' }, version, draftReads,
        rewrite: { ...change, ...(before.length + after.length <= 6000 ? { before, after } : {}) } }
    }
    return { ...artifact, draftReads }
  }
  if (name === 'read_conversation') {
    const page = await readAgentEvents(db, session.id, Number(a.beforeId), Number(a.limit || 20))
    page.events.forEach(prepareConversationHistory)
    return page
  }
  if (name === 'read_conversation_sources') {
    const raw = String(a.eventIds)
    if (!/^\d+(?:\s*,\s*\d+){0,7}$/.test(raw)) throw new AiError('invalid', '请提供逗号分隔的 1–8 个消息编号', 422)
    return readConversationSources(db, session, userId, raw.split(',').map(Number), a.offset === undefined ? undefined : Number(a.offset))
  }
  if (name === 'propose_memory') {
    const source = await first<{ id: number; content: string }>(db, "SELECT id,content FROM ai_agent_events WHERE session_id=$1 AND task_id=$2 AND role='user' ORDER BY id DESC LIMIT 1", [session.id, currentTaskId])
    if (!source) throw new AiError('invalid', '没有找到可引用的作者消息', 422)
    if (!isAuthorQuote(source.content, String(a.content))) throw new AiError('invalid', '记忆提议须逐字保留本轮作者的完整原句，包括否定与条件；请勿扩写。作者可在确认面板编辑。', 422)
    return { memory: await createAgentMemory(db, userId, session, {
      title: a.title,
      content: a.content,
      sourceEventId: Number(source.id),
      supersedesId: a.supersedesId ? String(a.supersedesId) : undefined,
    }, true) }
  }
  if (name === 'prepare_action') return { action: await prepareAgentAction(db, session, a.kind as AgentActionKind, String(a.targetId), String(a.title || '')) }
  if (currentTurn?.planningOnly || (currentTurn?.chapterPlanProposed && AGENT_GENERATION_TOOLS.has(name)))
    throw new AiError('conflict', '本轮只拟定计划，请作者确认计划后再写作', 409)
  const agentWriting = {
    sessionId: session.id,
    authorTaskId: currentTaskId,
    authorEventIds: a.authorEventIds,
    sourceIds: a.sourceIds,
    focusAuthorEventId: focus?.authorEventId,
    targetWords: a.targetWords,
    minimumWords: a.minimumWords,
  }
  const draftForRewrite = name === 'rewrite_draft' ? await scopedAgentDraft(db, session, String(a.draftId)) : undefined
  const publishedDraft = draftForRewrite?.status === 'published' ? draftForRewrite : undefined
  const focusedRewriteTask = name === 'rewrite_draft' && focus?.read.kind === 'rewrite' && a.draftId === focus.read.draftId
    ? focus.read.taskId : undefined
  let receipt: Record<string, unknown>
  if (name === 'rewrite_chapter' || name === 'refine_chapter_edit' || publishedDraft) {
    let chapterId = publishedDraft?.chapter_id || String(a.chapterId || '')
    let revision = String(a.baseRevision || '')
    let selectedText = String(a.selectedText || '')
    let start = a.startUTF16 === undefined ? undefined : Number(a.startUTF16)
    let previousTaskId: string | undefined
    if (name === 'refine_chapter_edit') {
      const previous = await requireAgentArtifact(db, session.id, String(a.taskId))
      const edit = parseChapterEdit(previous.params || '{}', previous.result)
      if (previous.kind !== 'chapter_edit' || previous.status !== 'completed' || !edit) throw new AiError('invalid', '章节建议尚未完成', 409)
      chapterId = edit.params.chapterId
      revision = edit.params.baseRevision
      selectedText = edit.params.selectedText
      start = edit.params.startUTF16
      previousTaskId = previous.id
    }
    const chapter = await scopedEditableChapter(db, session, chapterId)
    const currentRevision = chapterRevision(session, chapter)
    if (publishedDraft) {
      // Reuse a selection from the draft only when that exact version is still the live chapter.
      if (focusedRewriteTask || generationContentRevision(publishedDraft.result) !== revision || chapter.content !== publishedDraft.result)
        throw new AiError('conflict', `「${chapter.title}」已发布。请用 read_chapter（chapterId=${chapter.id}，scope=edit）读取正式正文，再用 rewrite_chapter 改写原章节。`, 409)
      revision = currentRevision
    }
    if (currentRevision !== revision) throw new AiError('conflict', '章节已变化，请重新读取', 409)
    selectedText ||= chapter.content
    if (start === undefined) {
      start = chapter.content.indexOf(selectedText)
      if (start < 0 || chapter.content.indexOf(selectedText, start + 1) >= 0) throw new AiError('invalid', '选段必须唯一匹配，或指定准确的 startUTF16', 422)
    }
    checkRewriteTarget(currentTurn?.referenceSelection?.target, 'chapter', chapterId, revision, selectedText)
    receipt = await api('/api/ai/writing/chapter-edits', 'POST', { sessionId: session.id, chapterId, baseRevision: revision,
      startUTF16: start, endUTF16: start + selectedText.length, selectedText, instruction: a.instruction,
      previousTaskId, agentWriting, clientRequestId: operationId })
    receipt = { ...receipt, chapterId }
  } else if (name === 'generate_draft') {
    const confirmedPlan = currentTurn?.chapterPlan
    if (!confirmedPlan && userId && await readChapterPlan(db, userId, session.id))
      throw new AiError('conflict', '本会话有章节计划，请作者在章节计划入口确认后写作', 409)
    if (confirmedPlan) {
      agentWriting.targetWords = confirmedPlan.targetWords
      agentWriting.minimumWords = undefined
    }
    if (!String(a.instruction).trim()) throw new AiError('invalid', '请先确定本章创作要求', 422)
    let selection: unknown
    try { selection = a.analysisReferences === undefined ? undefined : JSON.parse(String(a.analysisReferences)) }
    catch { throw new AiError('invalid', '分析参考需为包含报告及版本的 JSON 数组', 422) }
    const references = await getAnalysisReferences(db, session.novelId, session.afterChapterId, parseAnalysisReferenceSelections(selection))
    receipt = await api(`/api/ai/writing/${session.afterChapterId ? 'continue' : 'chapter'}`, 'POST', {
      novelId: session.novelId,
      title: confirmedPlan?.title || a.title || session.novelTitle,
      instruction: a.instruction,
      outline: confirmedPlan?.beats || a.outline || '',
      chapterCount: 1,
      afterChapterId: session.afterChapterId || null,
      contentPreferences: draftPreferences(session.contentPreferences, a.sceneScale),
      analysisReferences: references.reports.map(report => ({ reportId: report.id, revision: report.revision })),
      ...(a.characters ? { writingBrief: { version: 1, characters: String(a.characters).split(/[,，、]/u).map(name => name.trim()).filter(Boolean) } } : {}),
      agentWriting: { ...agentWriting, priorDraftId: a.priorDraftId, priorDraftRevision: a.priorDraftRevision, continuityPoints: a.continuityPoints },
      operationId: confirmedPlan ? currentTaskId + '_chapter_plan_' + confirmedPlan.revision : operationId,
    })
  } else if (draftForRewrite && !focusedRewriteTask) {
    const draft = draftForRewrite
    if (draft.status !== 'draft' || !['continue', 'write_chapter'].includes(draft.kind)) throw new AiError('conflict', '只能改写未发布的章节草稿', 409)
    if (generationContentRevision(draft.result) !== a.baseRevision) throw new AiError('conflict', '草稿已变化，请重新读取后改写', 409)
    const selectedText = String(a.selectedText) || draft.result
    checkRewriteTarget(currentTurn?.referenceSelection?.target, 'draft', draft.id, String(a.baseRevision), selectedText)
    const start = draft.result.indexOf(selectedText)
    if (start < 0 || draft.result.indexOf(selectedText, start + 1) >= 0) throw new AiError('invalid', '选段必须在当前草稿中唯一匹配，请提供更完整的原文', 422)
    receipt = await api(`/api/ai/writing/drafts/${encodeURIComponent(draft.id)}/rewrite`, 'POST', {
      baseRevision: a.baseRevision,
      startUTF16: start,
      endUTF16: start + selectedText.length,
      selectedText,
      mode: 'custom',
      instruction: a.instruction,
      agentWriting,
      clientRequestId: operationId,
    })
  } else if (name === 'refine_rewrite' || focusedRewriteTask) {
    const previous = await requireAgentArtifact(db, session.id, focusedRewriteTask || String(a.taskId))
    const params = parseRewriteTaskParams(JSON.parse(previous.params || '{}'))
    const suggestion = params ? parseRewriteSuggestion(previous.result, params) : undefined
    if (previous.kind !== 'rewrite_selection' || previous.status !== 'completed' || !params || !suggestion)
      throw new AiError('invalid', '上次改写尚未完成或结果无效', 409)
    if (focus?.read.kind === 'rewrite' && focus.read.draftId === params.draftId && focus.read.taskId !== previous.id)
      throw new AiError('conflict', '请选择作者引文所在的改写建议版本', 409)
    const draft = await scopedAgentDraft(db, session, params.draftId)
    if (draft.status !== 'draft' || generationContentRevision(draft.result) !== params.baseRevision)
      throw new AiError('conflict', '草稿已经变化，请读取当前正文后重新改写', 409)
    checkRewriteTarget(currentTurn?.referenceSelection?.target, 'draft', draft.id, params.baseRevision, params.selectedText)
    receipt = await api(`/api/ai/writing/drafts/${encodeURIComponent(draft.id)}/rewrite`, 'POST', {
      baseRevision: params.baseRevision,
      startUTF16: params.startUTF16,
      endUTF16: params.endUTF16,
      selectedText: params.selectedText,
      mode: 'custom',
      instruction: a.instruction,
      previousTaskId: previous.id,
      agentWriting,
      clientRequestId: operationId,
    })
  } else if (name === 'generate_cover') {
    if (!String(a.instruction).trim()) throw new AiError('invalid', '请先确定封面画面要求', 422)
    receipt = await api('/api/ai/cover/generate', 'POST', { novelId: session.novelId, prompt: a.instruction, promptMode: 'exact', operationId })
  } else if (name === 'analyze_novel') {
    if (!session.afterChapterId) throw new AiError('invalid', '当前对话起点没有正式章节，请发布后新建对话再更新分析', 422)
    const anchor = (await agentAnchor(db, session))!
    const firstChapter = await first<{ id: string }>(db, 'SELECT id FROM chapters WHERE novel_id=$1 AND (sort_order,id)<=($2,$3) ORDER BY sort_order,id LIMIT 1',
      [session.novelId, anchor.order, anchor.id])
    const startChapterId = String(a.startChapterId || firstChapter?.id || '')
    const endChapterId = String(a.endChapterId || session.afterChapterId)
    await readAgentChapter(db, session, startChapterId)
    await readAgentChapter(db, session, endChapterId)
    receipt = await api(`/api/ai/analysis/${encodeURIComponent(session.novelId)}`, 'POST', {
      request: { kind: a.kind, startChapterId, endChapterId, question: String(a.question || '') },
      requestId: operationId,
    })
  } else throw new AiError('invalid', '未开放的工具', 422)
  const taskId = String(receipt.taskId || '')
  if (!taskId) throw new AiError('upstream', '生成接口未返回任务标识，请在任务中心检查后再继续', 502)
  await trackAgentArtifact(db, session.id, taskId)
  return { taskId, ...(typeof receipt.reportId === 'string' ? { reportId: receipt.reportId } : {}),
    ...(typeof receipt.chapterId === 'string' ? { chapterId: receipt.chapterId, actionKind: 'apply_chapter_edit' } : {}),
    status: 'submitted', message: '任务已提交，尚未生成完成。可以在产出区查看进度；结果不会自动采纳。' }
}
