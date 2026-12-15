import type { NotebookData } from './library-notebook'
export type LaunchOption = { id: string; revision: number; title: string; kind: NotebookData['kind']; versions: number[] }
export type LaunchCatalog = { options: LaunchOption[]; books: { token: string; title: string }[] }
export type LaunchPreview = {
  token: string
  title: string
  author: string
  description: string
  rating: string
  visibility: 'admin'
  brief: string
  warnings: string[]
  items: { destination: string; title: string; content: string; revision: number; usage: string }[]
}
