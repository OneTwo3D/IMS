/**
 * Default country of origin applied when a product has none, for customs parity with the
 * hs-code-woo plugin (which defaults origin to China). Used at product persistence and before
 * declaring an origin to a WMS so customs paperwork always carries a country (bhdm.5).
 */
import { ISO_3166_1_ALPHA2 } from '@/lib/iso-3166-1-alpha2'

export const DEFAULT_COUNTRY_OF_ORIGIN = 'CN'

// Preferred English names for common trading countries — these are preferred over the formal ones (e.g.
// "United Kingdom" over "UK", "South Korea" over "Korea, South") for a nicer dropdown.
const CURATED_COUNTRY_NAMES: Record<string, string> = {
  GB: 'United Kingdom', US: 'United States', CN: 'China', DE: 'Germany', FR: 'France',
  IT: 'Italy', ES: 'Spain', NL: 'Netherlands', BE: 'Belgium', IE: 'Ireland',
  PL: 'Poland', CZ: 'Czech Republic', AT: 'Austria', SE: 'Sweden', DK: 'Denmark',
  NO: 'Norway', FI: 'Finland', PT: 'Portugal', CH: 'Switzerland', JP: 'Japan',
  KR: 'South Korea', TW: 'Taiwan', IN: 'India', VN: 'Vietnam', TH: 'Thailand',
  MY: 'Malaysia', ID: 'Indonesia', PH: 'Philippines', BD: 'Bangladesh', PK: 'Pakistan',
  TR: 'Turkey', MX: 'Mexico', BR: 'Brazil', CA: 'Canada', AU: 'Australia',
  NZ: 'New Zealand', ZA: 'South Africa', AE: 'United Arab Emirates', SA: 'Saudi Arabia',
  IL: 'Israel', EG: 'Egypt', RO: 'Romania', HU: 'Hungary', SK: 'Slovakia',
  BG: 'Bulgaria', HR: 'Croatia', SI: 'Slovenia', LT: 'Lithuania', LV: 'Latvia',
  EE: 'Estonia', GR: 'Greece', CY: 'Cyprus', MT: 'Malta', LU: 'Luxembourg',
  IS: 'Iceland', LI: 'Liechtenstein', HK: 'Hong Kong', SG: 'Singapore',
  RU: 'Russia', UA: 'Ukraine', RS: 'Serbia', BA: 'Bosnia and Herzegovina',
  MK: 'North Macedonia', AL: 'Albania', ME: 'Montenegro', XK: 'Kosovo',
  AR: 'Argentina', CL: 'Chile', CO: 'Colombia', PE: 'Peru', EC: 'Ecuador',
  UY: 'Uruguay', PY: 'Paraguay', BO: 'Bolivia', VE: 'Venezuela', CR: 'Costa Rica',
  PA: 'Panama', DO: 'Dominican Republic', GT: 'Guatemala', CU: 'Cuba', JM: 'Jamaica',
  NG: 'Nigeria', KE: 'Kenya', GH: 'Ghana', TZ: 'Tanzania', ET: 'Ethiopia',
  MA: 'Morocco', TN: 'Tunisia', DZ: 'Algeria', LY: 'Libya', CM: 'Cameroon',
  CI: "Côte d'Ivoire", SN: 'Senegal', UG: 'Uganda', MZ: 'Mozambique',
  QA: 'Qatar', KW: 'Kuwait', BH: 'Bahrain', OM: 'Oman', JO: 'Jordan', LB: 'Lebanon',
  IQ: 'Iraq', IR: 'Iran', AF: 'Afghanistan', MM: 'Myanmar', KH: 'Cambodia',
  LA: 'Laos', NP: 'Nepal', LK: 'Sri Lanka', MN: 'Mongolia', KZ: 'Kazakhstan',
  UZ: 'Uzbekistan', GE: 'Georgia', AM: 'Armenia', AZ: 'Azerbaijan',
}

// Every other assigned code. The names are written out rather than read from Intl.DisplayNames because the server's
// ICU data and a browser's disagree on some of them (e.g. "Falkland Islands" vs "Falkland Islands (Islas Malvinas)"),
// which made the server-rendered <option> text differ from the browser's and broke hydration of every country list.
const OTHER_COUNTRY_NAMES: Record<string, string> = {
  AD: 'Andorra', AG: 'Antigua & Barbuda', AI: 'Anguilla', AO: 'Angola', AQ: 'Antarctica', AS: 'American Samoa',
  AW: 'Aruba', AX: 'Åland Islands', BB: 'Barbados', BF: 'Burkina Faso', BI: 'Burundi', BJ: 'Benin',
  BL: 'St. Barthélemy', BM: 'Bermuda', BN: 'Brunei', BQ: 'Caribbean Netherlands', BS: 'Bahamas', BT: 'Bhutan',
  BV: 'Bouvet Island', BW: 'Botswana', BY: 'Belarus', BZ: 'Belize', CC: 'Cocos (Keeling) Islands',
  CD: 'Congo - Kinshasa', CF: 'Central African Republic', CG: 'Congo - Brazzaville', CK: 'Cook Islands',
  CV: 'Cape Verde', CW: 'Curaçao', CX: 'Christmas Island', DJ: 'Djibouti', DM: 'Dominica', EH: 'Western Sahara',
  ER: 'Eritrea', FJ: 'Fiji', FK: 'Falkland Islands', FM: 'Micronesia', FO: 'Faroe Islands', GA: 'Gabon',
  GD: 'Grenada', GF: 'French Guiana', GG: 'Guernsey', GI: 'Gibraltar', GL: 'Greenland', GM: 'Gambia', GN: 'Guinea',
  GP: 'Guadeloupe', GQ: 'Equatorial Guinea', GS: 'South Georgia & South Sandwich Islands', GU: 'Guam',
  GW: 'Guinea-Bissau', GY: 'Guyana', HM: 'Heard & McDonald Islands', HN: 'Honduras', HT: 'Haiti',
  IM: 'Isle of Man', IO: 'British Indian Ocean Territory', JE: 'Jersey', KG: 'Kyrgyzstan', KI: 'Kiribati',
  KM: 'Comoros', KN: 'St. Kitts & Nevis', KP: 'North Korea', KY: 'Cayman Islands', LC: 'St. Lucia', LR: 'Liberia',
  LS: 'Lesotho', MC: 'Monaco', MD: 'Moldova', MF: 'St. Martin', MG: 'Madagascar', MH: 'Marshall Islands',
  ML: 'Mali', MO: 'Macao SAR China', MP: 'Northern Mariana Islands', MQ: 'Martinique', MR: 'Mauritania',
  MS: 'Montserrat', MU: 'Mauritius', MV: 'Maldives', MW: 'Malawi', NA: 'Namibia', NC: 'New Caledonia', NE: 'Niger',
  NF: 'Norfolk Island', NI: 'Nicaragua', NR: 'Nauru', NU: 'Niue', PF: 'French Polynesia', PG: 'Papua New Guinea',
  PM: 'St. Pierre & Miquelon', PN: 'Pitcairn Islands', PR: 'Puerto Rico', PS: 'Palestinian Territories',
  PW: 'Palau', RE: 'Réunion', RW: 'Rwanda', SB: 'Solomon Islands', SC: 'Seychelles', SD: 'Sudan', SH: 'St. Helena',
  SJ: 'Svalbard & Jan Mayen', SL: 'Sierra Leone', SM: 'San Marino', SO: 'Somalia', SR: 'Suriname',
  SS: 'South Sudan', ST: 'São Tomé & Príncipe', SV: 'El Salvador', SX: 'Sint Maarten', SY: 'Syria', SZ: 'Eswatini',
  TC: 'Turks & Caicos Islands', TD: 'Chad', TF: 'French Southern Territories', TG: 'Togo', TJ: 'Tajikistan',
  TK: 'Tokelau', TL: 'Timor-Leste', TM: 'Turkmenistan', TO: 'Tonga', TT: 'Trinidad & Tobago', TV: 'Tuvalu',
  UM: 'U.S. Outlying Islands', VA: 'Vatican City', VC: 'St. Vincent & Grenadines', VG: 'British Virgin Islands',
  VI: 'U.S. Virgin Islands', VU: 'Vanuatu', WF: 'Wallis & Futuna', WS: 'Samoa', YE: 'Yemen', YT: 'Mayotte',
  ZM: 'Zambia', ZW: 'Zimbabwe',
}

/**
 * ISO 3166-1 alpha-2 country codes → English names, COMPLETE (bhdm.7). Built from the authoritative assigned-
 * code set so every valid origin is recognised, editable in the product form, and displayable — not just the
 * curated trading-country subset (which caused imported valid origins to be discarded or silently erased on the
 * next product edit). Curated names above win; a code with no name at all falls back to the code.
 */
const COUNTRIES: Record<string, string> = (() => {
  const out: Record<string, string> = {}
  for (const code of ISO_3166_1_ALPHA2) {
    out[code] = CURATED_COUNTRY_NAMES[code] ?? OTHER_COUNTRY_NAMES[code] ?? code
  }
  return out
})()

// An explicit locale: the default one is the runtime's, so the server and a browser could order the list differently.
const NAME_COLLATOR = new Intl.Collator('en')

/** All country entries sorted alphabetically by name. */
export const COUNTRY_LIST: { code: string; name: string }[] = Object.entries(COUNTRIES)
  .map(([code, name]) => ({ code, name }))
  .sort((a, b) => NAME_COLLATOR.compare(a.name, b.name))

/** Get country name from ISO code, or return the code itself if not found. */
export function countryName(code: string | null | undefined): string {
  if (!code) return ''
  return COUNTRIES[code.toUpperCase()] ?? code
}

/** Format any stored country value for display, preferring the full country name. */
export function formatCountryDisplay(input: string | null | undefined): string {
  if (!input) return ''
  const iso = toIsoCountryCode(input)
  if (iso) return countryName(iso)
  return input.trim()
}

/**
 * The country the WMS/customs push falls back to when a product's origin is UNSET — it mirrors the
 * `countryOfOrigin ?? DEFAULT_COUNTRY_OF_ORIGIN` fallback in the product sync. Rendered in the UI (o3d-vj5,
 * option a: display-time resolution) so an unset origin DISPLAYS the same value that is actually SENT,
 * without persisting a fallback (which would be indistinguishable from a real origin — the provenance
 * problem bhdm.7 avoided). e.g. "China (CN)".
 */
export function defaultCountryOfOriginLabel(): string {
  return `${countryName(DEFAULT_COUNTRY_OF_ORIGIN)} (${DEFAULT_COUNTRY_OF_ORIGIN})`
}

/** Convert ISO-2 country code to emoji flag (Regional Indicator Symbol pairs). */
export function countryFlag(code: string | null | undefined): string {
  if (!code || code.length !== 2) return ''
  const upper = code.toUpperCase()
  return String.fromCodePoint(
    upper.charCodeAt(0) - 0x41 + 0x1F1E6,
    upper.charCodeAt(1) - 0x41 + 0x1F1E6,
  )
}

/** Common aliases & historic spellings → ISO-2 */
const COUNTRY_ALIASES: Record<string, string> = {
  'uk': 'GB',
  'great britain': 'GB',
  'britain': 'GB',
  'england': 'GB',
  'scotland': 'GB',
  'wales': 'GB',
  'northern ireland': 'GB',
  'u.s.': 'US',
  'u.s.a.': 'US',
  'usa': 'US',
  'america': 'US',
  'united states of america': 'US',
  'holland': 'NL',
  'the netherlands': 'NL',
  'south korea': 'KR',
  'korea': 'KR',
  'russia': 'RU',
  'czech republic': 'CZ',
  'czechia': 'CZ',
  'uae': 'AE',
  'hong kong sar': 'HK',
  'macao': 'MO',
  'macau': 'MO',
  'macao sar': 'MO',
  'macau sar': 'MO',
  'palestine': 'PS',
  'state of palestine': 'PS',
  'türkiye': 'TR',
  'turkiye': 'TR',
  // "TÜRKİYE" in capitals: the dotted capital İ lower-cases to "i" plus a combining dot
  't\u00fcrki\u0307ye': 'TR',
}

// Build a reverse lookup once (lower-cased country name → ISO-2 code)
const NAME_TO_CODE: Record<string, string> = (() => {
  const m: Record<string, string> = { ...COUNTRY_ALIASES }
  for (const [code, name] of Object.entries(COUNTRIES)) {
    m[name.toLowerCase()] = code
  }
  return m
})()

/**
 * Normalize any user-supplied country value to an ISO-2 code (upper-case),
 * or return null if the value can't be recognised.
 *
 * Accepts:
 *  - ISO-2 codes ("GB", "gb")
 *  - Full English names ("United Kingdom")
 *  - Common aliases ("UK", "USA", "Holland")
 */
export function toIsoCountryCode(input: string | null | undefined): string | null {
  if (!input) return null
  const trimmed = input.trim()
  if (!trimmed) return null
  // Already an ISO-2 code?
  if (trimmed.length === 2 && COUNTRIES[trimmed.toUpperCase()]) {
    return trimmed.toUpperCase()
  }
  // NFC: a file written on a Mac can hold "ü" as "u" plus a combining mark
  const lower = trimmed.normalize('NFC').toLowerCase()
  return NAME_TO_CODE[lower] ?? null
}
