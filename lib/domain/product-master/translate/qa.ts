import type { CopyFields } from '../copy/types'
import { GLOSSARY_TERMS, type TargetLocale } from './glossary'
import { attributeTexts, decodeEntities, maskForTranslation, type MaskWords } from './mask'

/**
 * THE CHECKS OF A MACHINE TRANSLATION (the shop's translation plugin, QA.php). Each finding is something a person should look at before approving; none approves or refuses anything.
 * They cannot see whether the meaning is right.
 */
export type { TargetLocale }
export const QA_CODES = [
  'placeholder_lost', 'placeholder_invented', 'empty', 'unchanged_from_source', 'length_ratio', 'address_form', 'html_changed', 'glossary_term', 'number_changed', 'too_long',
] as const
export type QaCode = (typeof QA_CODES)[number]
export type QaField = 'name' | 'shortDescription' | 'description' | 'specs' | 'seo.titleOverride' | 'seo.description' | 'alt' | 'title'
/** `row`: of a specification, counted from 1. `mediaId`: of a proposed picture text (`alt`) or download title (`title`). */
export type QaFinding = { field: QaField; row?: number; mediaId?: string; code: QaCode; detail: string }
export type Problem = { code: QaCode; detail: string }

/** What a reader reads of a text: markup, names, SKUs, addresses and numbers with units are left out; picture texts are read too. */
function visible(text: string, glossary: MaskWords): string {
  const shown = [text, ...attributeTexts(text)].map((part) => maskForTranslation(part, glossary).text).join(' ')
  return decodeEntities(shown.replace(/⟦\d+⟧/g, ' ')).replace(/\s+/g, ' ').trim()
}

/**
 * The numbers without a unit, as a sorted list. "3D" is a name (it may be added or dropped, also glued to a word), but the "3 D" of "M3 DIN912" is not. Thousands are grouped by 1 to 3
 * digits not starting with 0 and groups of exactly three, so that "50.000" and "50,000" read alike and "0,075" stays a decimal; a decimal comma reads as a point.
 */
function numbers(text: string): string[] {
  const plain = text
    .replace(/(?<![\d.,])3[\s-]?D(?:s\b)?(?![\p{L}\d])/giu, ' ')
    .replace(/(?<![\w.,])([1-9]\d{0,2})((?:[.,\u202f\u00a0 ]\d{3})+)(?!\d)/gu, (_, first: string, groups: string) => first + groups.replace(/\D/g, ''))
    .replace(/(?<=\d)[.,](?=\d)/g, '.')
  return (plain.match(/\d+(?:\.\d+)?/g) ?? []).sort()
}

const literal = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** The word, where each part of it may carry up to three further letters (plurals, cases). No border in front: German builds compounds ("Messingdüse"). */
const inflected = (word: string): RegExp => new RegExp(word.split(/\s+/).map((part) => `${literal(part)}\\p{L}{0,3}`).join('\\s+'), 'iu')

const word = (list: string, flags = 'u'): RegExp => new RegExp(`(?<![\\p{L}\\p{N}'’-])(?:${list})(?![\\p{L}\\p{N}-])`, flags)

/**
 * THE FORM OF ADDRESS (R321: German "du", French "vous", Spanish "tú"). What is flagged, and what cannot be told:
 *
 * German: "Ihr…", "Ihnen" and every "Sie" inside a sentence are flagged. A "Sie" that begins a sentence may be "she", "it" or "they": it is flagged where the next word is "sind" or ends in -n, as
 * the formal and plural verb does ("Sie können", and "Sie sind"), so "they are" is flagged too, and formal address with any other next word is missed.
 *
 * Spanish: "usted", "ustedes", "Ud." and "Vd." are flagged, a sentence that begins with a usual formal command, and "su"/"sus" where the English says "you" and the translation has no
 * informal word: "su" is also "his", "its" and "their", which cannot be told apart. Other formal verb forms are not seen.
 *
 * French: "tu", "toi", "te", "ton", "ta", "tes" and "t'" are flagged ("ton" is also a shade of colour). Informal commands ("monte", "vérifie") are not seen.
 */
const FORMAL: Readonly<Record<TargetLocale, (target: string, source: string) => string | null>> = {
  de: (target) => {
    const polite = target.match(word('Ihr(?:e|em|en|er|es)?|Ihnen'))
    if (polite) return polite[0]
    for (const match of target.matchAll(new RegExp(`${word('Sie').source}(\\s+\\p{L}+)?`, 'gu'))) {
      const beginsSentence = /(^|[.!?…:]["'“”„»«)]*)\s*$/u.test(target.slice(0, match.index))
      if (!beginsSentence || /(n|\ssind)$/u.test(match[1] ?? '')) return match[0]
    }
    return null
  },
  es: (target, source) => {
    const formal = target.match(word('usted(?:es)?|Uds?\\.|Vds?\\.', 'iu'))
    if (formal) return formal[0]
    const command = target.match(/(?:^|[.!?¡¿:]\s*)(Compruebe|Consulte|Instale|Utilice|Use|Conecte|Seleccione|Asegúrese|Tenga|Haga|Siga|Elija|Monte|Coloque|Descargue|Disfrute)(?![\p{L}])/u)
    if (command) return command[1]!
    const possessive = target.match(word('sus?', 'iu'))
    return possessive && word('you|your|yours', 'iu').test(source) && !word('tú|tu|tus|te|ti|contigo', 'iu').test(target) ? possessive[0] : null
  },
  // "tu", "toi" and "te" also behind a hyphen ("Peux-tu", "Assure-toi").
  fr: (target) => (target.match(/(?<![\p{L}\p{N}'’])(?:tu|toi|te|Tu|Toi|Te)(?![\p{L}\p{N}-])/u) ?? target.match(word('ton|ta|tes|Ton|Ta|Tes')) ?? target.match(/(?<![\p{L}\p{N}-])[tT]['’](?=\p{L})/u))?.[0] ?? null,
}

/** Short texts are often the same in both languages ("Hotend", "Filament"): only prose of this length is judged. */
const PROSE = 40

export function checkText({ source, target, locale, glossary, max }: { source: string; target: string; locale: TargetLocale; glossary: MaskWords; max?: number }): Problem[] {
  const problems: Problem[] = []
  const add = (code: QaCode, detail: string) => problems.push({ code, detail })
  if (source.trim() !== '' && target.trim() === '') return [{ code: 'empty', detail: 'There is no translation.' }]
  if (max !== undefined && target.length > max) add('too_long', `The translation is ${target.length} characters long; the field takes ${max}.`)
  const from = visible(source, glossary)
  const to = visible(target, glossary)
  if (from.length >= PROSE && from === to) add('unchanged_from_source', 'The text is the same as the English one.')
  if (from.length >= PROSE && (to.length < from.length * 0.4 || to.length > from.length * 2.6)) add('length_ratio', 'The translation is much shorter or much longer than the English text.')
  const expected = numbers(from)
  const found = numbers(to)
  if (expected.join(' ') !== found.join(' ')) add('number_changed', `The numbers differ. English: ${expected.join(', ') || 'none'}. Translation: ${found.join(', ') || 'none'}.`)
  for (const [english, ordered] of Object.entries(GLOSSARY_TERMS)) {
    // The term only as a word of its own: "Voron3D printer Discord" does not hold "3D printer".
    if (new RegExp(`(?<![\\p{L}\\p{N}])${literal(english)}`, 'iu').test(from) && !inflected(ordered[locale]).test(to)) add('glossary_term', `"${english}" should be "${ordered[locale]}".`)
  }
  const address = FORMAL[locale](to, from)
  if (address) add('address_form', `"${address}" may be the wrong form of address.`)
  return problems
}

/** The names and attributes of the tags, apart from the texts of `alt` and `title`, in no order. */
function markupOf(html: string): string {
  // wms-connector-boundary-ok: 2026-12-31: the tags of the description being compared
  return (html.match(/<\/?[a-zA-Z][^<>]*>/g) ?? []).map((tag) => tag.replace(/(\s(?:alt|title)=)"[^"]*"/g, '$1""')).sort().join('')
}

/** The link targets of a description, in the order they stand. */
const links = (html: string): string[] => [...html.matchAll(/<a\s[^<>]*?href="([^"]*)"/gi)].map((match) => match[1]!)
/** The same links, but not in the same order: languages may rightly reorder, so this refuses nothing. */
export function linksReordered(source: string, target: string): boolean {
  const [from, to] = [links(source), links(target)]
  return from.join(' ') !== to.join(' ') && [...from].sort().join(' ') === [...to].sort().join(' ')
}

/** Every finding of a translation of the whole copy, by field. A field the English copy leaves empty is not judged. */
export function checkTranslation(source: CopyFields, target: CopyFields, locale: TargetLocale, glossary: MaskWords): QaFinding[] {
  const findings: QaFinding[] = []
  const check = (field: QaField, from: string | null, to: string | null, row?: number, part?: string) => {
    if (!from) return
    const problems = checkText({ source: from, target: to ?? '', locale, glossary })
    if ((field === 'description' || field === 'shortDescription') && to !== null && markupOf(from) !== markupOf(to)) problems.push({ code: 'html_changed', detail: 'The markup differs from the English text.' })
    else if (to !== null && linksReordered(from, to)) problems.push({ code: 'html_changed', detail: 'The links are in another order than in English. Check that each goes with its words.' })
    for (const problem of problems) findings.push({ field, ...(row === undefined ? {} : { row }), ...problem, ...(part ? { detail: `${part}: ${problem.detail}` } : {}) })
  }
  check('name', source.name, target.name)
  check('shortDescription', source.shortDescription, target.shortDescription)
  check('description', source.description, target.description)
  source.specs.forEach((row, index) => {
    check('specs', row.label, target.specs[index]?.label ?? null, index + 1, 'Label')
    check('specs', row.value, target.specs[index]?.value ?? null, index + 1, 'Value')
  })
  check('seo.titleOverride', source.seo.titleOverride, target.seo.titleOverride)
  check('seo.description', source.seo.description, target.seo.description)
  return findings
}
