/**
 * THE CALL TO EOS, the EU's EORI number check (SOAP `validateEORI`, as the service's published WSDL and schema describe it). It changes nothing
 * there. Read are the status (0 is valid, 1 is not valid) and the `eori` the result names, to see that it is the one asked. The name and address EOS can
 * answer with are neither read nor kept. A SOAP fault, another status and every reply that cannot be read are `unavailable`, never a no.
 */
import { parseXml, type XmlNode } from '@/lib/first-load/lifecycle-review/xlsx'

import { askNumberService, unavailable, type AskDeps, type NumberCheck } from './ask'
import { tidyNumber } from './tidy-number'

export const EOS_CHECK_URL = 'https://ec.europa.eu/taxation_customs/dds2/eos/validation/services/validation'

const ESCAPES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }
const escapeXml = (text: string) => text.replace(/[&<>"']/g, (char) => ESCAPES[char]!)

const envelope = (eori: string) =>
  '<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ev="http://eori.ws.eos.dds.s/">' +
  `<soapenv:Header/><soapenv:Body><ev:validateEORI><ev:eori>${escapeXml(eori)}</ev:eori></ev:validateEORI></soapenv:Body></soapenv:Envelope>`

const childrenOf = (nodes: XmlNode[], name: string) => nodes.flatMap((node) => node.children.filter((child) => child.name === name))

function readAnswer(text: string, asked: string): NumberCheck {
  const body = childrenOf([parseXml(text)], 'Body')
  if (childrenOf(body, 'Fault').length > 0) return unavailable('eos_fault')
  const results = childrenOf(childrenOf(childrenOf(body, 'validateEORIResponse'), 'return'), 'result')
  const status = childrenOf(results, 'status')
  // A reply about another number says nothing of this one.
  if (childrenOf(results, 'eori').some((node) => node.text.trim() !== '' && tidyNumber(node.text).replace(/^EL/, 'GR') !== asked)) return unavailable('unreadable')
  const said = results.length === 1 && status.length === 1 ? status[0]!.text.trim() : ''
  if (said === '0') return { state: 'valid' }
  return said === '1' ? { state: 'invalid' } : unavailable('unreadable')
}

export async function checkEosEori(eori: string, deps: AskDeps = {}): Promise<NumberCheck> {
  const reply = await askNumberService(EOS_CHECK_URL, {
    connectorName: 'EOS',
    headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: '""' },
    body: envelope(eori),
  }, deps)
  if (!reply.ok) return unavailable(reply.code)
  let answer: NumberCheck
  try {
    answer = readAnswer(reply.text, eori)
  } catch {
    answer = unavailable('unreadable')
  }
  // A SOAP fault comes with HTTP 500; any other answer beside a failing status is none.
  if (reply.status !== 200 && !(answer.state === 'unavailable' && answer.code === 'eos_fault')) return unavailable(`http_${reply.status}`)
  return answer
}
