const fullSha = /^[0-9a-f]{40}$/

export function coreAncestryArgs(current, target, transitionText) {
  let ancestor = current
  if (transitionText !== undefined) {
    let transition
    try {
      transition = JSON.parse(transitionText)
    } catch {
      throw new Error('缺少有效的核心历史切换授权记录')
    }
    const { from, base, to } = transition ?? {}
    if (![from, base, to].every(value => typeof value === 'string' && fullSha.test(value)) || from === base || from === to) {
      throw new Error('核心历史切换记录必须包含有效的旧版本、新历史基线和目标版本')
    }
    if (current !== from || target !== to) throw new Error('核心历史切换记录与线上版本或构建目标不符')
    ancestor = base
  }
  return ancestor ? ['--no-replace-objects', 'merge-base', '--is-ancestor', ancestor, target] : null
}
