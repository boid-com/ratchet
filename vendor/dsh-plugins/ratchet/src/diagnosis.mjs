/** Evidence classifications used for recovery, not verdicts about correctness. */
export function diagnoseFailure(text = '', { outcome = '', killReason = '' } = {}) {
  const body = String(text)
  if (/permission denied|not allowed|authorization|approval required/i.test(body)) return { family: 'authorization', recoverable: false }
  if (/MemoryError|out of memory|oom-kill|memory limit/i.test(body)) return { family: 'resource', recoverable: true }
  if (/cannot open display|no display|Dummy renderer|DISPLAY.*missing/i.test(body)) return { family: 'capability', recoverable: true }
  if (/Invalid access to property|nonexistent function|not found in base|SCRIPT ERROR.*Parse Error/i.test(body)) return { family: 'api-or-harness', recoverable: true }
  if (/not found|ENOENT|command not found/i.test(body)) return { family: 'environment', recoverable: true }
  if (/SCRIPT ERROR|SHADER ERROR|assertion.*fail|CHECK-FAILED/i.test(body)) return { family: 'behavior', recoverable: true }
  if (['stall', 'loop', 'error-loop', 'timeout'].includes(killReason)) return { family: 'ineffective-approach', recoverable: true }
  if (outcome === 'infra') return { family: 'environment', recoverable: true }
  return { family: 'unknown', recoverable: false }
}
export function diagnosticSignature(text) {
  const line = String(text).split('\n').find((s) => /SCRIPT ERROR|SHADER ERROR|MemoryError|CHECK-FAILED|Invalid access to property/.test(s))
  return line ? line.replace(/\b\d+(?:\.\d+)?\b/g, '#').replace(/\s+/g, ' ').trim().slice(0, 300) : null
}
