import { useState } from 'react'
import { Link } from 'react-router-dom'
import { CHAPTER_INSPECTION_KINDS, type ChapterInspection, type ChapterInspectionKind } from '@shared/chapter-inspection'
import { chaptersApi } from '@/lib/api'
import { getAdminTableRowStaggerDelay } from '@/lib/admin-table-motion'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { MotionDetails } from '@/components/ui/motion'
import { DialogBody, DialogFrame } from '@/components/shared/DialogFrame'
import { ErrorState, InlineError, LoadingState } from '@/components/shared/AsyncStates'
import styles from './ChapterInspectionDialog.module.css'

const labels: Record<ChapterInspectionKind, string> = {
  'missing-number': '疑似缺号',
  'repeated-number': '疑似重号',
  'repeated-body': '正文重复',
  'short-body': '正文偏短',
}

export default function ChapterInspectionDialog({ novel, onClose }: { novel: { id: string; title: string }; onClose: () => void }) {
  const [result, setResult] = useState<ChapterInspection | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function inspect() {
    setBusy(true)
    setError('')
    try {
      setResult(await chaptersApi.inspect(novel.id))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法完成巡检')
    } finally {
      setBusy(false)
    }
  }

  return <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
    <DialogFrame size="wide">
      <DialogHeader>
        <DialogTitle>章节巡检</DialogTitle>
        <DialogDescription>《{novel.title}》 · 检查已入库的目录与正文，疑点由你核对。</DialogDescription>
      </DialogHeader>
      <DialogBody className={styles.body} aria-busy={busy}>
        {busy ? <LoadingState label="正在扫描已入库章节…" /> : result ? (
          <div className={styles.results}>
            {error && <InlineError message={`重新巡检失败，以下是上次结果。${error}`} />}
            <p role="status" className={styles.muted}>{result.scanned > 0
              ? `已检查 ${result.scanned} 章。少于 ${result.shortChapterThreshold} 字的章节会列为偏短，公告与番外可按实际情况判断。`
              : '这本书还没有入库章节。'}</p>
            {result.scanned > 0 && CHAPTER_INSPECTION_KINDS.every((kind) => result.groups[kind].count === 0) && <p>本次未发现疑点。</p>}
            {CHAPTER_INSPECTION_KINDS.map((kind) => {
              const group = result.groups[kind]
              if (!group.count) return null
              return <section key={kind} className={styles.group} aria-label={labels[kind]}>
                <h3>{labels[kind]} <span className={styles.muted}>· {group.count} 项</span></h3>
                {group.findings.map((finding, index) => (
                  <MotionDetails key={index} className={styles.row}
                    style={{ animationDelay: `${getAdminTableRowStaggerDelay(index, group.findings.length)}ms` }}>
                    <summary>{finding.detail}</summary>
                    <div className={styles.evidence}>
                      {finding.chapters.map((chapter) => <article key={chapter.id}>
                        <Link to={`/read/${encodeURIComponent(novel.id)}/${encodeURIComponent(chapter.id)}`} target="_blank" rel="noreferrer">
                          {chapter.title}
                        </Link>
                        <p className={styles.muted}>目录位置 {chapter.order} · {chapter.characters} 字</p>
                        <p>{chapter.excerpt || '没有可预览的正文'}</p>
                      </article>)}
                    </div>
                  </MotionDetails>
                ))}
                {group.count > group.findings.length && <p className={styles.muted}>展示前 {group.findings.length} 项。</p>}
              </section>
            })}
          </div>
        ) : error ? <ErrorState message={error} /> : <p className={styles.muted}>检查章名缺号、重号、重复正文和异常短章。</p>}
      </DialogBody>
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>关闭</Button>
        <Button onClick={() => void inspect()} disabled={busy}>{busy ? '正在巡检…' : result || error ? '重新巡检' : '开始巡检'}</Button>
      </DialogFooter>
    </DialogFrame>
  </Dialog>
}
