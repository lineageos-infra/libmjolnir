export type DvifInfo = {
  raw: string
  fields: Record<string, string>
  complete: boolean
}

/** Decode the framed key/value response used by Samsung's DVIF command. */
export function parseDvif(raw: string): DvifInfo | undefined {
  const fields: Record<string, string> = Object.create(null) as Record<string, string>
  const frames = raw.matchAll(/@#([\s\S]*?)(?:#@|@#)/g)
  for (const frame of frames) {
    // Some MMC devices omit the semicolon between CAPA and PRODUCT.
    const text = frame[1]!.replace(/(CAPA=[^;]*?)(PRODUCT=)/g, '$1;$2')
    for (const field of text.split(';')) {
      const separator = field.indexOf('=')
      if (separator < 1) continue
      const key = field.slice(0, separator).trim()
      if (!/^[A-Z][A-Z0-9_]*$/.test(key)) continue
      fields[key] = field.slice(separator + 1).trim()
    }
  }
  if (Object.keys(fields).length === 0) return undefined
  const hasGeneral = ['MODEL', 'VENDOR', 'FWVER', 'SALES', 'VER', 'DID', 'RAND', 'TMU_TEMP'].some(
    (key) => key in fields
  )
  const hasStorage = ['UN', 'CAPA', 'PRODUCT'].some((key) => key in fields)
  return { raw, fields, complete: hasGeneral && hasStorage }
}
