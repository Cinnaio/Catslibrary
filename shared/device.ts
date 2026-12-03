/** 识别新旧 Cat’s Library 客户端的 URLSession 默认 UA。 */
export function isCatslibraryIosApp(userAgent: string): boolean {
  return /^(?:Catslibrary|ZhiZhou)\/\S+(?:\s|$)/i.test(userAgent) && /\bCFNetwork\//i.test(userAgent) && /\bDarwin\//i.test(userAgent)
}
