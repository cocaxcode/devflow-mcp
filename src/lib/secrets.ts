/**
 * Secrets in project configs may be stored as references instead of plain text:
 *   "env:JIRA_TOKEN"  -> value of process.env.JIRA_TOKEN at runtime
 * Plain values keep working for backwards compatibility.
 */
export function isSecretRef(value: string): boolean {
  return /^env:[A-Za-z_][A-Za-z0-9_]*$/.test(value)
}

export function resolveSecret(value: string): string {
  if (!value.startsWith('env:')) return value
  if (!isSecretRef(value)) throw new Error('Referencia de secreto invalida; usa env:NOMBRE_VARIABLE')
  const name = value.slice(4)
  const resolved = process.env[name]
  if (!resolved) throw new Error(`La variable de entorno ${name} no esta definida (referenciada como ${value})`)
  return resolved
}
