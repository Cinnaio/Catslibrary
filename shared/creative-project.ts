export const CREATIVE_PROJECT_MAX_BYTES = 48 * 1024 * 1024
export const CREATIVE_PROJECT_EXTENSION = '.catproject.json'

export interface CreativeProjectPreview {
  title: string
  author: string
  digest: string
  counts: { chapters: number; outline: number; drafts: number; branches: number; cards: number; agreements: number; covers: number }
}

export interface CreativeProjectImportResult {
  novelId: string
  title: string
}
