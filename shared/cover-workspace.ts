export interface CoverExcerpt { chapterId: string; quote: string }

export interface CoverLettering {
  title: string
  author: string
  layout: 'top' | 'bottom' | 'vertical'
  style: 'regular' | 'bold'
  ink: 'light' | 'dark'
  size: number
}

export interface CoverEditArea { x: number; y: number; width: number; height: number }

export interface CoverLetteringPreview { dataUrl: string; thumbnailUrl: string }
