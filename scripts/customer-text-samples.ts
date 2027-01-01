#!/usr/bin/env tsx
/**
 * Writes one folder of SAMPLE customer emails (HTML and text) and invoice / credit note PDFs in every language, with an index.html listing them,
 * for the owner and the accountant to read. Invented data only; no database, no settings, nothing is sent.
 *
 *   tsx scripts/customer-text-samples.ts --out <folder outside the repository>
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { renderCustomerDocumentPdf } from '@/lib/domain/customer-documents/render'
import { VAT_WORDING, VAT_WORDING_APPROVED } from '@/lib/domain/customer-documents/vat-wording'
import { escapeEmailHtml } from '@/lib/domain/shop-emails/layout'
import { SHOP_LANGUAGES } from '@/lib/domain/shop-emails/locale'
import { renderShopEmail } from '@/lib/domain/shop-emails/render'
import { EMAIL_TEMPLATES, type EmailKind } from '@/lib/domain/shop-emails/templates'
import { SAMPLE_DOCUMENT_CASES, SAMPLE_SHOP, sampleDocument, sampleEmails } from './lib/customer-text-sample-data'

async function main() {
  const at = process.argv.indexOf('--out')
  const given = at >= 0 ? process.argv[at + 1] : undefined
  if (!given) throw new Error('Usage: tsx scripts/customer-text-samples.ts --out <folder outside the repository>')
  const out = path.resolve(given)
  const fromRepo = path.relative(process.cwd(), out)
  if (!fromRepo.startsWith('..') && !path.isAbsolute(fromRepo)) throw new Error('The samples are not written into the repository')

  const kinds = Object.keys(EMAIL_TEMPLATES) as EmailKind[]
  const rows: string[] = []
  const write = (file: string, content: string | Buffer) => {
    mkdirSync(path.dirname(path.join(out, file)), { recursive: true })
    writeFileSync(path.join(out, file), content)
  }
  const link = (file: string, label: string) => `<a href="${file}">${escapeEmailHtml(label)}</a>`

  for (const language of SHOP_LANGUAGES) {
    rows.push(`<h2>${language}</h2><h3>Emails</h3><ul>`)
    const data = sampleEmails(language)
    for (const kind of kinds) {
      const email = renderShopEmail(kind, language, data[kind], SAMPLE_SHOP)
      write(`emails/${language}/${kind}.html`, email.html)
      write(`emails/${language}/${kind}.txt`, `Subject: ${email.subject}\n\n${email.text}`)
      rows.push(`<li>${kind}: ${link(`emails/${language}/${kind}.html`, email.subject)} (${link(`emails/${language}/${kind}.txt`, 'plain text')})</li>`)
    }
    rows.push('</ul><h3>Documents</h3><ul>')
    for (const name of SAMPLE_DOCUMENT_CASES) {
      const input = sampleDocument(name, language)
      write(`pdf/${language}/${name}.pdf`, await renderCustomerDocumentPdf(input))
      const note = input.vatCase === 'uk' ? '' : ' <strong>(VAT sentence not approved)</strong>'
      rows.push(`<li>${link(`pdf/${language}/${name}.pdf`, name)}${note}</li>`)
    }
    rows.push('</ul>')
  }

  const wording = Object.entries(VAT_WORDING).map(([vatCase, entry]) => `<h3>${vatCase}</h3>
<table>${SHOP_LANGUAGES.map((language) => `<tr><th>${language}</th><td>${escapeEmailHtml(entry.text[language])}</td></tr>`).join('')}</table>
<p>Source: ${entry.sources.map((source) => escapeEmailHtml(source)).join('; ')}</p>`).join('\n')

  write('index.html', `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Customer text samples</title>
<style>body{font-family:sans-serif;max-width:900px;margin:24px auto;padding:0 12px}th{text-align:left;vertical-align:top;padding-right:8px}.warn{border:2px solid #b91c1c;padding:12px}</style></head>
<body>
<h1>Customer emails and documents: samples</h1>
<p>Invented data. Nothing here was sent to anyone and no number is a real registration.</p>
<p class="warn"><strong>VAT sentences: ${VAT_WORDING_APPROVED ? 'approved' : 'PROPOSALS, NOT APPROVED by the accountant'}.</strong> See the list at the end.</p>
${rows.join('\n')}
<h2>Proposed VAT sentences (${VAT_WORDING_APPROVED ? 'approved' : 'not approved'})</h2>
${wording}
</body></html>
`)
  console.log(`Samples written to ${out}`)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
