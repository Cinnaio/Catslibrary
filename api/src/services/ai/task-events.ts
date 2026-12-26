import type { AiTask } from './tasks'

type Listener = (patch: Partial<AiTask>) => void
const listeners = new Map<string, Set<Listener>>()

// Library excerpts must not outlive the running task in generic task history.
// Keep just the latest cumulative snapshot for a reconnect to this worker.
const liveLibrary = new Map<string, string>()

export function librarySnapshot(task: AiTask): AiTask {
  const result = liveLibrary.get(task.id)
  return result && task.status === 'running' ? { ...task, result } : task
}

export function publishLibraryPreview(id: string, result: string) {
  if (result) liveLibrary.set(id, result)
  else if (!liveLibrary.delete(id)) return
  publishAiTask(id, { result })
}

export function publishAiTask(id: string, patch: Partial<AiTask>) {
  if (patch.status && ['completed', 'cancelled', 'failed'].includes(patch.status)) liveLibrary.delete(id)
  for (const listener of listeners.get(id) || []) {
    try {
      listener(patch)
    } catch {
      /* A disconnected observer must not fail generation. */
    }
  }
}

export function subscribeAiTask(id: string, listener: Listener): () => void {
  let group = listeners.get(id)
  if (!group) listeners.set(id, (group = new Set()))
  group.add(listener)
  return () => {
    group.delete(listener)
    if (!group.size) listeners.delete(id)
  }
}
