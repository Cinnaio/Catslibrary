export const noteKinds = ['人物', '世界观', '故事背景', '情节', '项目记忆', '临时试写', '参考'] as const
export const noteStates = ['待讨论', '已确定', '备选', '已否决'] as const
export type Workspace = { id: string; title: string }
export type NotebookData = {
  kind: (typeof noteKinds)[number]
  state: (typeof noteStates)[number]
  title: string
  content: string
  avoid: string
  scope: string
  expiresAt: number
  source?: { novelId: string; chapterId: string; revision: string; label: string }
}
export type NotebookEntry = {
  id: string
  revision: number
  data: NotebookData
  updatedAt: number
  usage: '项目' | '对话' | '停用'
  warning: string
}
export type Notebook = { workspaceId: string | null; workspaces: Workspace[]; entries: NotebookEntry[] }
