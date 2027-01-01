/**
 * THE VAT SENTENCES OF A CUSTOMER DOCUMENT, ALL IN ONE PLACE.
 *
 * APPROVED by the owner on 1 January 2027 after a check against official sources. The document prints the sentence in the order's language with
 * the English beneath it. `source` is the official text each one rests on. A changed sentence needs a new approval.
 */
import type { ShopLanguage } from '@/lib/domain/shop-emails/locale'

export const VAT_WORDING_APPROVED = true

export const VAT_CASES = ['uk', 'eu-ioss', 'eu-ddp', 'no-voec', 'eu-business', 'export', 'reverse-charge'] as const
export type VatCase = (typeof VAT_CASES)[number]

export type VatWording = {
  text: Readonly<Record<ShopLanguage, string>>
  /** What a CREDIT NOTE prints instead, where the invoice sentence speaks of the delivery still to come. */
  creditNote?: Readonly<Record<ShopLanguage, string>>
  sources: readonly string[]
}

const EXPORT_WORDING: VatWording = {
  text: {
    en: 'Zero-rated export of goods from the United Kingdom: no UK VAT is charged. Any import VAT and duties in the country of destination are payable by the recipient.',
    de: 'Ausfuhrlieferung aus dem Vereinigten Königreich zum Nullsatz: Es wird keine britische Mehrwertsteuer berechnet. Einfuhrumsatzsteuer und Zölle im Bestimmungsland trägt der Empfänger.',
    fr: 'Exportation de biens depuis le Royaume-Uni au taux zéro : aucune TVA britannique n\'est facturée. La TVA à l\'importation et les droits de douane du pays de destination sont à la charge du destinataire.',
    es: 'Exportación de bienes desde el Reino Unido a tipo cero: no se repercute IVA británico. El IVA de importación y los aranceles del país de destino corren a cargo del destinatario.',
  },
  sources: [
    'https://www.gov.uk/guidance/vat-on-goods-exported-from-the-uk-notice-703',
    'https://www.gov.uk/guidance/vat-guide-notice-700 (16.5: a zero-rated item shows that no VAT is payable)',
    'https://www.gov.uk/guidance/customs-valuation/incoterms (who clears and pays at import)',
  ],
}

/** A UK supply carries no sentence: rate and amount are on the document. */
export const VAT_WORDING: Readonly<Record<Exclude<VatCase, 'uk'>, VatWording>> = {
  'eu-ioss': {
    text: {
      en: 'VAT was charged at the time of sale and is declared under the Import One-Stop Shop (IOSS). No import VAT is due on delivery.',
      de: 'Die Mehrwertsteuer wurde beim Kauf berechnet und wird über den Import-One-Stop-Shop (IOSS) erklärt. Bei der Zustellung fällt keine Einfuhrumsatzsteuer an.',
      fr: 'La TVA a été facturée au moment de la vente et est déclarée au titre du guichet unique à l\'importation (IOSS). Aucune TVA à l\'importation n\'est due à la livraison.',
      es: 'El IVA se cobró en el momento de la venta y se declara a través de la ventanilla única de importación (IOSS). No se debe pagar IVA de importación a la entrega.',
    },
    creditNote: {
      en: 'VAT was charged at the time of sale and is declared under the Import One-Stop Shop (IOSS).',
      de: 'Die Mehrwertsteuer wurde beim Kauf berechnet und wird über den Import-One-Stop-Shop (IOSS) erklärt.',
      fr: 'La TVA a été facturée au moment de la vente et est déclarée au titre du guichet unique à l\'importation (IOSS).',
      es: 'El IVA se cobró en el momento de la venta y se declara a través de la ventanilla única de importación (IOSS).',
    },
    sources: ['https://eur-lex.europa.eu/eli/dir/2017/2455/oj (Directive 2006/112/EC, Article 143(1)(ca) and Title XII Chapter 6 Section 4)'],
  },
  'eu-ddp': {
    text: {
      en: 'Delivered duty paid (DDP): we pay the import duties and import VAT. Nothing more is due on delivery.',
      de: 'Geliefert verzollt (DDP): Wir übernehmen Zölle und Einfuhrumsatzsteuer. Bei der Zustellung ist nichts nachzuzahlen.',
      fr: 'Rendu droits acquittés (DDP) : nous payons les droits de douane et la TVA à l\'importation. Rien de plus n\'est dû à la livraison.',
      es: 'Entrega con derechos pagados (DDP): nosotros pagamos los aranceles y el IVA de importación. No hay que pagar nada más a la entrega.',
    },
    creditNote: {
      en: 'The goods were sold delivered duty paid (DDP).',
      de: 'Die Waren wurden mit der Lieferbedingung „geliefert verzollt“ (DDP) verkauft.',
      fr: 'Les marchandises ont été vendues aux conditions « rendu droits acquittés » (DDP).',
      es: 'Los bienes se vendieron en condiciones «entrega con derechos pagados» (DDP).',
    },
    sources: ['https://www.gov.uk/guidance/customs-valuation/incoterms (DDP: the seller clears the goods and pays the duties; import VAT is not named there)'],
  },
  'no-voec': {
    text: {
      en: 'Norwegian VAT was charged at the time of sale under the VOEC scheme (VAT On E-Commerce). It is not to be charged again on delivery.',
      de: 'Die norwegische Mehrwertsteuer wurde beim Kauf im Rahmen des VOEC-Verfahrens (VAT On E-Commerce) berechnet. Bei der Zustellung darf sie nicht erneut erhoben werden.',
      fr: 'La TVA norvégienne a été facturée au moment de la vente dans le cadre du régime VOEC (VAT On E-Commerce). Elle ne doit pas être perçue de nouveau à la livraison.',
      es: 'El IVA noruego se cobró en el momento de la venta conforme al régimen VOEC (VAT On E-Commerce). No debe cobrarse de nuevo a la entrega.',
    },
    creditNote: {
      en: 'Norwegian VAT was charged at the time of sale under the VOEC scheme (VAT On E-Commerce).',
      de: 'Die norwegische Mehrwertsteuer wurde beim Kauf im Rahmen des VOEC-Verfahrens (VAT On E-Commerce) berechnet.',
      fr: 'La TVA norvégienne a été facturée au moment de la vente dans le cadre du régime VOEC (VAT On E-Commerce).',
      es: 'El IVA noruego se cobró en el momento de la venta conforme al régimen VOEC (VAT On E-Commerce).',
    },
    sources: ['https://www.skatteetaten.no/en/business-and-organisation/vat-and-duties/vat/foreign/e-commerce-voec/sending-goods-under-the-voec-scheme/'],
  },
  'eu-business': EXPORT_WORDING,
  export: EXPORT_WORDING,
  /** For a document whose lines are reverse-charged. The words of the mention are the Directive's own in each language. */
  'reverse-charge': {
    text: {
      en: 'Reverse charge: the customer is liable for the VAT.',
      de: 'Steuerschuldnerschaft des Leistungsempfängers.',
      fr: 'Autoliquidation.',
      es: 'Inversión del sujeto pasivo.',
    },
    sources: ['https://eur-lex.europa.eu/eli/dir/2010/45/oj (Directive 2006/112/EC, Article 226(11a), the mention in each language version)'],
  },
}
