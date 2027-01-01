/**
 * INVENTED DATA for the sample emails and documents: no customer, no order and no registration number here is real. Numbers that look like a
 * registration (VAT, IOSS, VOEC, company) are zeros and marked "(example)".
 */
import type { CustomerDocumentInput, DocumentLine } from '@/lib/domain/customer-documents/model'
import { Prisma } from '@/app/generated/prisma/client'
import type { EmailData, EmailKind } from '@/lib/domain/shop-emails/templates'
import type { EmailShop } from '@/lib/domain/shop-emails/render'
import type { ShopLanguage } from '@/lib/domain/shop-emails/locale'

export const SAMPLE_SHOP: EmailShop = {
  name: 'onetwo3D',
  legalFooter: [
    'onetwo3D Example Ltd, 1 Example Street, Exampletown EX1 1EX, United Kingdom',
    'Company no. 00000000 (example), VAT no. GB 000 0000 00 (example)',
  ],
  allowedLinkHosts: ['shop.example', 'track.example'],
}

/** Product names as a shop in that language would word them (an order line keeps the customer's wording). */
const PRODUCTS: Record<ShopLanguage, [string, string, string]> = {
  en: ['PLA filament, signal red, 1.75 mm, 1 kg spool', 'Hardened steel nozzle, 0.4 mm', 'Enclosure kit for core XY printers with activated carbon filter, LED lighting and magnetic front door'],
  de: ['PLA-Filament, Signalrot, 1,75 mm, 1-kg-Spule', 'Düse aus gehärtetem Stahl, 0,4 mm', 'Gehäusebausatz für CoreXY-Drucker mit Aktivkohlefilter, LED-Beleuchtung und magnetischer Fronttür'],
  fr: ['Filament PLA, rouge signalisation, 1,75 mm, bobine de 1 kg', 'Buse en acier trempé, 0,4 mm', 'Kit de caisson pour imprimantes CoreXY avec filtre à charbon actif, éclairage LED et porte avant magnétique'],
  es: ['Filamento PLA, rojo señal, 1,75 mm, bobina de 1 kg', 'Boquilla de acero endurecido, 0,4 mm', 'Kit de cerramiento para impresoras CoreXY con filtro de carbón activo, iluminación LED y puerta frontal magnética'],
}

const NAMES: Record<ShopLanguage, string> = { en: 'Alex Example', de: 'Kim Müller-Beispiel', fr: 'Camille Exemple', es: 'Lucía Muñoz Ejemplo' }

export function sampleEmails(language: ShopLanguage): { [Kind in EmailKind]: EmailData<Kind> } {
  const [filament, nozzle, kit] = PRODUCTS[language]
  const base = { customerName: NAMES[language], orderNumber: 'EX-10042', orderUrl: 'https://shop.example/account/orders/EX-10042' }
  const parcel = { carrier: 'DPD', number: '00000000000000', url: 'https://track.example/parcels/00000000000000' }
  const items = [{ name: filament, quantity: '2' }, { name: nozzle, quantity: '1' }, { name: kit, quantity: '1' }]
  return {
    'order-confirmation': {
      ...base, currency: 'EUR', items,
      totals: { goods: '1234.50', discount: '12.35', delivery: '9.90', total: '1232.05', vatIncluded: '205.34' },
      deliveryAddress: [NAMES[language], '12 Sample Road', '00000 Sampletown'], deliveryCountry: 'DE', pdfAttached: true,
    },
    dispatched: { ...base, items, tracking: [parcel] },
    'part-shipment': { ...base, items: items.slice(0, 2), tracking: [parcel] },
    delivered: base,
    refund: { ...base, currency: 'EUR', amount: '24.90', items: [{ name: nozzle, quantity: '1' }], paidTo: 'PayPal', attachedCreditNoteNumber: 'CN-EXAMPLE-0007' },
    invoice: { ...base, invoiceNumber: 'INV-EXAMPLE-0042', invoiceDate: '2027-01-01', currency: 'EUR', total: '1232.05', paid: true },
    quotation: { ...base, orderUrl: null, currency: 'EUR', total: '1232.05', validUntil: '2027-01-31' },
  }
}

type LineSpec = { kind?: DocumentLine['kind']; description?: string; sku?: string; quantity: string; unitPrice: string }

/** Goods and delivery at 0% with the import VAT and duty paid for the buyer as a charge of its own (DDP). */
function withImportCharges(specs: LineSpec[], charge: string, fees: [name: string, amount: string][] = []): ReturnType<typeof figures> {
  const base = figures(specs, '0')
  const untaxed = (kind: DocumentLine['kind'], figure: string, description?: string): DocumentLine => {
    const amount = new Prisma.Decimal(figure).toFixed(2)
    return { kind, description, quantity: null, unitPrice: null, vatRate: null, net: amount, vat: '0.00', gross: amount }
  }
  const added = [...fees.map(([name, amount]) => ({ ...untaxed('import-fee', amount, name), feeKind: 'duty_fee' as const })), untaxed('import-charges', charge)]
  const net = added.reduce((total, line) => total.add(line.net), new Prisma.Decimal(base.totals.net)).toFixed(2)
  return {
    lines: [...base.lines, ...added],
    totals: { net, vat: '0.00', gross: net },
  }
}

/** Lines and totals at one VAT rate, worked out in Decimal, so that every sample adds up. */
function figures(specs: LineSpec[], rate: string): { lines: DocumentLine[]; totals: { net: string; vat: string; gross: string } } {
  let net = new Prisma.Decimal(0)
  let vat = new Prisma.Decimal(0)
  const lines = specs.map((spec): DocumentLine => {
    const lineNet = new Prisma.Decimal(spec.unitPrice).mul(spec.quantity).toDecimalPlaces(2)
    const lineVat = lineNet.mul(rate).toDecimalPlaces(2)
    net = net.add(lineNet)
    vat = vat.add(lineVat)
    const priced = spec.kind !== 'delivery' && spec.kind !== 'discount'
    return {
      kind: spec.kind, description: spec.description, sku: spec.sku,
      quantity: priced ? spec.quantity : null, unitPrice: priced ? spec.unitPrice : null,
      vatRate: rate, net: lineNet.toFixed(2), vat: lineVat.toFixed(2), gross: lineNet.add(lineVat).toFixed(2),
    }
  })
  return { lines, totals: { net: net.toFixed(2), vat: vat.toFixed(2), gross: net.add(vat).toFixed(2) } }
}

export const SAMPLE_DOCUMENT_CASES = [
  'invoice-uk', 'invoice-eu-ioss', 'invoice-eu-ioss-gbp', 'invoice-eu-ddp', 'invoice-norway-voec', 'invoice-eu-business',
  'invoice-export', 'credit-note-part', 'credit-note-eu-ioss', 'credit-note-eu-ddp',
] as const
export type SampleDocumentCase = (typeof SAMPLE_DOCUMENT_CASES)[number]

export function sampleDocument(name: SampleDocumentCase, language: ShopLanguage): CustomerDocumentInput {
  const [filament, nozzle, kit] = PRODUCTS[language]
  const goods = (filamentPrice: string, nozzlePrice: string): LineSpec[] => [
    { description: filament, sku: 'PLA-RED-175-1000', quantity: '2', unitPrice: filamentPrice },
    { description: nozzle, sku: 'NOZ-HS-040', quantity: '1', unitPrice: nozzlePrice },
  ]
  const delivery = (price: string): LineSpec => ({ kind: 'delivery', quantity: '1', unitPrice: price })
  const seller: CustomerDocumentInput['seller'] = {
    name: 'onetwo3D Example Ltd',
    addressLines: ['1 Example Street', 'Exampletown EX1 1EX'],
    country: 'GB',
    vatNumber: 'GB 000 0000 00 (example)',
    companyNumber: '00000000 (example)',
    email: 'sales@shop.example',
    footerLines: SAMPLE_SHOP.legalFooter,
  }
  const buyer = (country: string, extra: Partial<CustomerDocumentInput['buyer']> = {}) => ({
    name: NAMES[language], addressLines: ['12 Sample Road', '00000 Sampletown'], country, ...extra,
  })
  const base = {
    kind: 'invoice' as const, language, orderNumber: 'EX-10042', number: 'INV-EXAMPLE-0042',
    issueDate: '2027-01-01', supplyDate: '2026-12-31', paid: true, seller,
  }

  switch (name) {
    case 'invoice-uk':
      return {
        ...base, vatCase: 'uk', currency: 'GBP', buyer: buyer('GB'),
        ...figures([
          ...goods('18.25', '12.50'),
          { description: kit, sku: 'KIT-ENCLOSURE-COREXY-350-CARBON-LED-MAGNETIC', quantity: '1', unitPrice: '1049.00' },
          delivery('6.50'),
          { kind: 'discount', quantity: '1', unitPrice: '-10.00' },
        ], '0.2'),
      }
    case 'invoice-eu-ioss':
      return { ...base, vatCase: 'eu-ioss', currency: 'EUR', buyer: buyer('DE'), delivery: buyer('DE', { addressLines: ['Packstation 000', '00000 Sampletown'] }), ...figures([...goods('21.00', '14.40'), delivery('8.90')], '0.19') }
    case 'invoice-eu-ioss-gbp':
      // The shop recorded 1 GBP = 1.17 EUR at the sale: goods of 48.90 GBP are 57.21 EUR.
      return { ...base, vatCase: 'eu-ioss', currency: 'GBP', buyer: buyer('DE'), goodsValueEur: '57.21', ...figures([...goods('18.20', '12.50'), delivery('7.60')], '0.19') }
    case 'invoice-eu-ddp':
      return { ...base, vatCase: 'eu-ddp', currency: 'EUR', buyer: buyer('FR'), ...withImportCharges([{ description: kit, sku: 'KIT-ENCL-350', quantity: '1', unitPrice: '1190.00' }, delivery('24.00')], '242.80', [['Import Duty', '32.50']]) }
    case 'invoice-norway-voec':
      return { ...base, vatCase: 'no-voec', currency: 'NOK', buyer: buyer('NO'), ...figures([...goods('249.00', '169.00'), delivery('129.00')], '0.25') }
    case 'invoice-eu-business':
      return { ...base, vatCase: 'eu-business', currency: 'EUR', paid: false, dueDate: '2027-01-31', buyer: { ...buyer('ES', { vatNumber: 'ES X0000000X (example)' }), name: 'Example Ingeniería S.L.' }, ...figures([{ description: kit, sku: 'KIT-ENCL-350', quantity: '12', unitPrice: '1190.00' }, delivery('180.00')], '0') }
    case 'invoice-export':
      return { ...base, vatCase: 'export', currency: 'USD', buyer: buyer('US'), ...figures([...goods('23.10', '15.80'), delivery('32.00')], '0') }
    case 'credit-note-part':
      return {
        ...base, kind: 'credit-note', vatCase: 'uk', currency: 'GBP', number: 'CN-EXAMPLE-0007', creditsInvoiceNumber: 'INV-EXAMPLE-0042',
        buyer: buyer('GB'), supplyDate: null,
        ...figures([{ description: nozzle, sku: 'NOZ-HS-040', quantity: '1', unitPrice: '12.50' }], '0.2'),
      }
    case 'credit-note-eu-ioss':
      return {
        ...base, kind: 'credit-note', vatCase: 'eu-ioss', currency: 'EUR', number: 'CN-EXAMPLE-0008', creditsInvoiceNumber: 'INV-EXAMPLE-0042',
        buyer: buyer('DE'), supplyDate: null,
        ...figures([{ description: nozzle, sku: 'NOZ-HS-040', quantity: '1', unitPrice: '14.40' }], '0.19'),
      }
    case 'credit-note-eu-ddp':
      return {
        ...base, kind: 'credit-note', vatCase: 'eu-ddp', currency: 'EUR', number: 'CN-EXAMPLE-0009', creditsInvoiceNumber: 'INV-EXAMPLE-0042',
        buyer: buyer('FR'), supplyDate: null,
        ...withImportCharges([{ description: kit, sku: 'KIT-ENCL-350', quantity: '1', unitPrice: '1190.00' }], '238.00'),
      }
  }
}
