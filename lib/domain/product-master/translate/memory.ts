import { randomUUID } from 'node:crypto'

import { db } from '@/lib/db'
import { canonicalJson, sha256Hex } from '@/lib/first-load/snapshot'
import { SOURCE_LOCALE } from '../copy/types'
import { STYLE_VERSION, type TargetLocale } from './glossary'
import { tokenFailures } from './mask'

/**
 * THE TRANSLATION MEMORY (the shop's translation plugin, TranslationMemory.php): identical masked text is never paid for twice. The key holds the language's style version, so that a change of
 * style, words or instruction is not answered from old texts. An entry is checked against its source when it is read; a damaged one is a miss. Only segments that passed the token check
 * and had no finding are written.
 */
export const memoryKey = (locale: TargetLocale, maskedSource: string): string => sha256Hex(canonicalJson([STYLE_VERSION[locale], maskedSource]))

/** The remembered translation of each of these masked segments that has a sound one. */
export async function readMemory(locale: TargetLocale, segments: readonly { masked: string; html: boolean }[]): Promise<Map<string, string>> {
  const rows = await db.translationMemoryEntry.findMany({
    where: { sourceLocale: SOURCE_LOCALE, targetLocale: locale, maskedSourceSha256: { in: segments.map((segment) => memoryKey(locale, segment.masked)) } },
    select: { maskedSourceSha256: true, maskedTarget: true },
  })
  const stored = new Map(rows.map((row) => [row.maskedSourceSha256, row.maskedTarget]))
  const found = new Map<string, string>()
  for (const { masked, html } of segments) {
    const target = stored.get(memoryKey(locale, masked))
    if (target !== undefined && target.trim() !== '' && tokenFailures(masked, target, html).length === 0) found.set(masked, target)
  }
  return found
}

/** One statement per entry that replaces what is there: two runs writing the same entry both succeed, and a damaged or redrafted one is overwritten. */
export async function writeMemory(locale: TargetLocale, entries: readonly { masked: string; target: string }[]): Promise<void> {
  for (const { masked, target } of entries) {
    await db.$executeRaw`
      INSERT INTO "translation_memory_entries" ("id", "sourceLocale", "targetLocale", "maskedSourceSha256", "maskedTarget")
      VALUES (${randomUUID()}, ${SOURCE_LOCALE}, ${locale}, ${memoryKey(locale, masked)}, ${target})
      ON CONFLICT ("sourceLocale", "targetLocale", "maskedSourceSha256") DO UPDATE SET "maskedTarget" = EXCLUDED."maskedTarget"`
  }
}
