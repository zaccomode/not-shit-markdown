/** The language named at the start of a code block's info string, such as `ts` in "ts title=example". */
export function fenceLanguage(info: unknown): string {
  return typeof info === 'string' ? (/^[\s{.]*([^\s,{}]+)/.exec(info)?.[1] ?? '') : ''
}

/** An info string with its language replaced and anything after it kept, or null when nothing is left. */
export function withFenceLanguage(info: unknown, language: string | null): string | null {
  if (!language) {
    // Without a language, whatever follows would be read as one.
    return null
  }
  const current = fenceLanguage(info)
  return current && typeof info === 'string' ? info.replace(current, () => language) : language
}
