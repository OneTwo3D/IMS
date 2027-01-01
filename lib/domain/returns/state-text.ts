/**
 * THE STATE CODES OF A RETURN CASE AND THEIR TEXTS, one wording for the RMA section, My account, FreeScout and the support
 * AI. The code is fixed; a text may change. Import-free, so a page can read it.
 * Tone as in the shop: German and Spanish informal, French formal.
 */
export const RETURN_STATE_CODES = [
  'received', 'stopping', 'send_back', 'partly_arrived', 'arrived', 'refund_preparing', 'refunded', 'refunded_send_back',
  'refunded_credit', 'not_charged', 'replaced', 'declined', 'closed',
] as const

export type ReturnStateCode = (typeof RETURN_STATE_CODES)[number]

export const RETURN_STATE_LANGUAGES = ['en', 'de', 'fr', 'es'] as const

export type ReturnStateLanguage = (typeof RETURN_STATE_LANGUAGES)[number]

/** `staff` is the label in the IMS; the four languages are what the customer reads. `{rma}`, `{amount}` and `{date}` are filled in. */
export const RETURN_STATE_TEXTS: Readonly<Record<ReturnStateCode, Readonly<Record<'staff' | ReturnStateLanguage, string>>>> = {
  received: {
    staff: 'To decide',
    en: 'We have received your request and will reply soon.',
    de: 'Wir haben deine Anfrage erhalten und melden uns bald.',
    fr: 'Nous avons bien reçu votre demande et vous répondrons bientôt.',
    es: 'Hemos recibido tu solicitud y te responderemos pronto.',
  },
  stopping: {
    staff: 'Stopping shipment',
    en: 'We are trying to stop these items before they ship.',
    de: 'Wir versuchen, den Versand dieser Artikel zu stoppen.',
    fr: "Nous essayons d'arrêter l'envoi de ces articles.",
    es: 'Estamos intentando detener el envío de estos artículos.',
  },
  send_back: {
    staff: 'Waiting for goods',
    en: 'Your return is approved. Please send the items to the address below and write {rma} on the parcel.',
    de: 'Deine Rücksendung ist genehmigt. Bitte sende die Artikel an die unten genannte Adresse und schreibe {rma} auf das Paket.',
    fr: "Votre retour est accepté. Veuillez envoyer les articles à l'adresse ci-dessous et inscrire {rma} sur le colis.",
    es: 'Tu devolución está aprobada. Envía los artículos a la dirección indicada abajo y escribe {rma} en el paquete.',
  },
  partly_arrived: {
    staff: 'Part of the goods here',
    en: 'Some of your items have arrived. We are waiting for the rest.',
    de: 'Ein Teil deiner Artikel ist angekommen. Wir warten auf den Rest.',
    fr: 'Une partie de vos articles est arrivée. Nous attendons le reste.',
    es: 'Parte de tus artículos ha llegado. Esperamos el resto.',
  },
  arrived: {
    staff: 'Goods here, refund to pay',
    en: 'Your items have arrived. We are preparing the next step.',
    de: 'Deine Artikel sind angekommen. Wir bereiten den nächsten Schritt vor.',
    fr: 'Vos articles sont arrivés. Nous préparons la suite.',
    es: 'Tus artículos han llegado. Estamos preparando el siguiente paso.',
  },
  refund_preparing: {
    staff: 'Refund to pay',
    en: 'We are preparing your refund.',
    de: 'Wir bereiten deine Erstattung vor.',
    fr: 'Nous préparons votre remboursement.',
    es: 'Estamos preparando tu reembolso.',
  },
  refunded: {
    staff: 'Refunded',
    en: 'We refunded {amount} on {date}. Your bank may need a few days to show it.',
    de: 'Wir haben am {date} {amount} erstattet. Bei deiner Bank kann es einige Tage dauern, bis der Betrag erscheint.',
    fr: "Nous avons remboursé {amount} le {date}. Votre banque peut mettre quelques jours à l'afficher.",
    es: 'Reembolsamos {amount} el {date}. Tu banco puede tardar unos días en mostrarlo.',
  },
  refunded_send_back: {
    staff: 'Refunded, goods still to come',
    en: 'We refunded {amount} on {date}. We are still waiting for your parcel.',
    de: 'Wir haben am {date} {amount} erstattet. Wir warten noch auf dein Paket.',
    fr: 'Nous avons remboursé {amount} le {date}. Nous attendons encore votre colis.',
    es: 'Reembolsamos {amount} el {date}. Aún esperamos tu paquete.',
  },
  refunded_credit: {
    staff: 'Refunded as store credit',
    en: 'We added {amount} of store credit on {date}. You can use it for your next order.',
    de: 'Wir haben dir am {date} ein Guthaben von {amount} gegeben. Du kannst es bei deiner nächsten Bestellung verwenden.',
    fr: "Nous avons ajouté un avoir de {amount} le {date}. Vous pouvez l'utiliser pour votre prochaine commande.",
    es: 'Añadimos {amount} de saldo a tu favor el {date}. Puedes usarlo en tu próximo pedido.',
  },
  not_charged: {
    staff: 'Cancelled, not charged',
    en: 'Your order was cancelled. Your payment was not taken, so there is nothing to refund.',
    de: 'Deine Bestellung wurde storniert. Deine Zahlung wurde nicht eingezogen, daher ist keine Erstattung nötig.',
    fr: "Votre commande a été annulée. Votre paiement n'a pas été débité, il n'y a donc rien à rembourser.",
    es: 'Tu pedido ha sido cancelado. No se realizó ningún cargo, por lo que no hay nada que reembolsar.',
  },
  replaced: {
    staff: 'Replaced',
    en: 'We have arranged a replacement.',
    de: 'Wir haben einen Ersatz veranlasst.',
    fr: 'Nous avons organisé un remplacement.',
    es: 'Hemos gestionado un reemplazo.',
  },
  declined: {
    staff: 'Rejected',
    en: 'We could not accept this request. Please contact us if you have questions.',
    de: 'Wir konnten diese Anfrage nicht annehmen. Bitte melde dich bei Fragen.',
    fr: "Nous n'avons pas pu accepter cette demande. Contactez-nous si vous avez des questions.",
    es: 'No hemos podido aceptar esta solicitud. Contáctanos si tienes preguntas.',
  },
  closed: {
    staff: 'Closed without refund, or withdrawn by customer',
    en: 'This request is closed.',
    de: 'Diese Anfrage ist abgeschlossen.',
    fr: 'Cette demande est clôturée.',
    es: 'Esta solicitud está cerrada.',
  },
}

/** The texts that point at a return address, worded for a case that has none to show. */
export const RETURN_STATE_TEXTS_WITHOUT_ADDRESS: Readonly<Partial<Record<ReturnStateCode, Readonly<Record<ReturnStateLanguage, string>>>>> = {
  send_back: {
    en: 'Your return is approved. Please contact us for the return address and write {rma} on the parcel.',
    de: 'Deine Rücksendung ist genehmigt. Bitte erfrage bei uns die Rücksendeadresse und schreibe {rma} auf das Paket.',
    fr: "Votre retour est accepté. Veuillez nous contacter pour obtenir l'adresse de retour et inscrire {rma} sur le colis.",
    es: 'Tu devolución está aprobada. Ponte en contacto con nosotros para obtener la dirección de devolución y escribe {rma} en el paquete.',
  },
}

export function returnStateLanguage(language: string): ReturnStateLanguage {
  const short = language.slice(0, 2).toLowerCase()
  return (RETURN_STATE_LANGUAGES as readonly string[]).includes(short) ? (short as ReturnStateLanguage) : 'en'
}

/** The customer text of a state. Null when a placeholder it needs has no value: a half-filled sentence is never shown. */
export function returnStateText(
  code: ReturnStateCode,
  language: ReturnStateLanguage,
  values: { rma?: string; amount?: string | null; date?: string | null } = {},
  options: { hasReturnAddress?: boolean } = {},
): string | null {
  let missing = false
  const template = (options.hasReturnAddress === false ? RETURN_STATE_TEXTS_WITHOUT_ADDRESS[code]?.[language] : undefined) ?? RETURN_STATE_TEXTS[code][language]
  const filled = template.replace(/\{(rma|amount|date)\}/g, (_whole, name: 'rma' | 'amount' | 'date') => {
    const value = values[name]
    if (!value) missing = true
    return value ?? ''
  })
  return missing ? null : filled
}
