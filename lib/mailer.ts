import nodemailer from 'nodemailer'
import type SMTPTransport from 'nodemailer/lib/smtp-transport'
import { z } from 'zod'
import { getSettingValues } from '@/lib/settings-store'

export type SmtpSettings = {
  host: string
  port: number
  user: string
  pass: string
  secure: 'tls' | 'ssl' | 'none'
  fromName: string
  fromEmail: string
  replyTo: string
}

export type SmtpSettingsInput = {
  host: string
  port: string | number
  user: string
  pass: string
  secure: string
  fromName: string
  fromEmail: string
  replyTo: string
}

type EmailOptions = {
  to: string
  subject: string
  html: string
  /** The plain-text part. Unset: the message is HTML only, as it was. */
  text?: string
  attachments?: { filename: string; content: Buffer; contentType?: string; /** An image the HTML shows (`cid:`), not a file for the reader. */ cid?: string }[]
  /**
   * An explicit overall deadline for THIS send. Sets the transport's connection, greeting and socket timeouts and races the whole
   * send; at the deadline the send is aborted (an AbortController signal closes the connection). The answer is a PERMANENT "outcome unknown" failure
   * if the message may already have been accepted (DATA started), else, with singleSend, a retryable failure. Unset: no deadline, as before.
   */
  deadlineMs?: number
  /**
   * An EXTERNAL abort (the purchase-order send guard's backstop). Aborting it closes the connection exactly as the deadline does, and a send whose
   * signal is already aborted when it starts (a slow SMTP-settings read outlived the guard) sends nothing. Without it a guard that gave up could
   * still see the message delivered after it released its lock.
   */
  signal?: AbortSignal
  /**
   * The message must reach the recipient AT MOST ONCE (a purchase order). Once delivery has begun (the DATA command was issued on an
   * established connection), any failure that is not a definite server answer, and the deadline timer firing, is the terminal
   * "outcome unknown" result (`permanent` + `unknownOutcome`): the server may have accepted the message with the final response lost, so
   * it is never requeued. Failures before delivery began (DNS, refused, auth, a server answer) keep their ordinary classification.
   */
  singleSend?: boolean
}

type SendEmailResult = {
  success: boolean
  error?: string
  permanent?: boolean
  invalidRecipient?: boolean
  /** The message may or may not have been delivered; the failure is terminal and an operator must check before re-sending. */
  unknownOutcome?: boolean
  /** The mail server's id for an accepted message (nodemailer `info.messageId`), when it gave one. Recorded in the email outbox attempt history. */
  messageId?: string
}


/** Reason on a send that hit its deadline: the message may or may not have been accepted, so it is never retried automatically. */
export const SEND_DEADLINE_UNKNOWN_OUTCOME = 'Outcome unknown: the mail server did not answer before the send deadline, so the message may or may not have been delivered. Check before re-sending.'
/** The unknown outcome of a transport failure AFTER the message was handed over (the DATA reply was seen): the server's final answer was lost. */
export const SEND_FINAL_REPLY_UNKNOWN_OUTCOME = 'Outcome unknown: the connection failed after the message was handed to the mail server and before its final answer arrived, so the message may or may not have been delivered. Check before re-sending.'

function messageIdOf(info: unknown): string | undefined {
  const id = (info as { messageId?: unknown } | null | undefined)?.messageId
  return typeof id === 'string' && id !== '' ? id : undefined
}

const emailSchema = z.email()
const RESERVED_EXAMPLE_DOMAIN_PATTERN = /\bexample\.(com|org|net)\b/i

function validateEmailAddress(value: string, label: string): string {
  const parsed = emailSchema.safeParse(value.trim())
  if (!parsed.success) {
    throw new Error(`Invalid ${label} email address.`)
  }
  return parsed.data
}

function sanitizeDisplayName(value: string): string {
  return value.replace(/[\r\n"]/g, ' ').replace(/\s+/g, ' ').trim()
}

function normalizeMailError(message: string): string {
  if (
    /domains starting with ["']?example\.com["']? is not allowed/i.test(message)
    || RESERVED_EXAMPLE_DOMAIN_PATTERN.test(message)
  ) {
    return 'Reserved example domains like example.com, example.org, and example.net cannot receive mail. Use a real mailbox address.'
  }

  return message
}

function normalizeSmtpSettings(input: SmtpSettingsInput): SmtpSettings {
  const host = input.host.trim()
  if (!host) {
    throw new Error('SMTP host is required.')
  }

  const portValue = typeof input.port === 'number' ? input.port : Number.parseInt(input.port.trim(), 10)
  if (!Number.isInteger(portValue) || portValue < 1 || portValue > 65535) {
    throw new Error('SMTP port must be a valid port number.')
  }

  const secure = input.secure.trim().toLowerCase()
  if (secure !== 'tls' && secure !== 'ssl' && secure !== 'none') {
    throw new Error('SMTP security must be TLS, SSL, or None.')
  }

  return {
    host,
    port: portValue,
    user: input.user.trim(),
    pass: input.pass,
    secure,
    fromName: input.fromName.trim(),
    fromEmail: input.fromEmail.trim(),
    replyTo: input.replyTo.trim(),
  }
}

async function getSmtpSettings(): Promise<SmtpSettingsInput> {
  const keys = ['email_smtp_host', 'email_smtp_port', 'email_smtp_user', 'email_smtp_pass', 'email_smtp_secure', 'email_from_name', 'email_from_email', 'email_reply_to']
  const map = await getSettingValues(keys)
  return {
    host: map.get('email_smtp_host') ?? '',
    port: map.get('email_smtp_port') ?? '587',
    user: map.get('email_smtp_user') ?? '',
    pass: map.get('email_smtp_pass') ?? '',
    secure: map.get('email_smtp_secure') ?? 'tls',
    fromName: map.get('email_from_name') ?? '',
    fromEmail: map.get('email_from_email') ?? '',
    replyTo: map.get('email_reply_to') ?? '',
  }
}

const SEND_DEADLINE_BEFORE_DATA = 'The send deadline passed before the message was handed to the mail server (no connection, greeting or DATA); nothing was sent, so it will be retried.'

function classifySendFailure(e: unknown, unknownOutcome: false | 'deadline' | 'lost-reply'): SendEmailResult {
  if (unknownOutcome) return { success: false, permanent: true, unknownOutcome: true, error: unknownOutcome === 'deadline' ? SEND_DEADLINE_UNKNOWN_OUTCOME : SEND_FINAL_REPLY_UNKNOWN_OUTCOME }
  const error = e as { code?: string; responseCode?: number }
  const message = normalizeMailError(String(e))
  const responseCode = typeof error.responseCode === 'number' ? error.responseCode : null
  // A 4xx reply is a TEMPORARY refusal (greylisting, a closing server, a busy mailbox) whatever its code or text says: the server did not take the
  // message, so it is retried and the address is never treated as invalid. Decided before the checks below, which nodemailer's EENVELOPE would match.
  if (responseCode !== null && responseCode >= 400 && responseCode < 500) return { success: false, error: message, permanent: false, invalidRecipient: false }
  const code = error.code ?? ''
  const invalidRecipient =
    responseCode === 550
    || responseCode === 551
    || responseCode === 553
    || responseCode === 554
    || code === 'EENVELOPE'
    || /recipient|mailbox unavailable|user unknown|no such user|invalid recipient/i.test(message)
  const permanent =
    invalidRecipient
    || (responseCode !== null && responseCode >= 500 && responseCode < 600)
  return { success: false, error: message, permanent, invalidRecipient }
}

export async function sendEmailWithSmtpSettings(
  smtpInput: SmtpSettingsInput,
  opts: EmailOptions,
): Promise<SendEmailResult> {
  let unknownOutcomeProbe: ((e: unknown) => boolean) | undefined
  let forwardAbort: (() => void) | undefined
  try {
    const smtp = normalizeSmtpSettings(smtpInput)
    if (!smtp.fromEmail) {
      return { success: false, error: 'From email is required.' }
    }

    const fromEmail = validateEmailAddress(smtp.fromEmail, 'from')
    const toEmail = validateEmailAddress(opts.to, 'to')
    const replyToEmail = smtp.replyTo ? validateEmailAddress(smtp.replyTo, 'reply-to') : undefined
    const fromName = sanitizeDisplayName(smtp.fromName)

    const deadlineMs = opts.deadlineMs
    if (opts.signal?.aborted) return { success: false, permanent: false, error: SEND_DEADLINE_BEFORE_DATA }
    // singleSend: watch the transaction log for the server's reply to DATA (after which the message streams; a failure between the DATA command and that reply sent nothing). The log entry is read for that one
    // fact and discarded; nothing it carries (addresses, credentials) is kept.
    // Replies are matched to commands IN ORDER, as nodemailer's own _responseActions queue does, starting at MAIL FROM: with PIPELINING nodemailer writes MAIL FROM / RCPT TO / DATA before any
    // reply arrives, without it one at a time, and either way the Nth server line answers the Nth command. The reply that answers DATA starts the DATA phase when it is 2xx or 3xx, the test
    // nodemailer's _actionDATA applies (some servers answer 250, emailjs#24). No PIPELINING detection is needed. Pinned by the nodemailer-version test.
    const pendingReplies: Array<'MAIL' | 'RCPT' | 'DATA'> = []
    let tracking = false
    let dataStarted = false
    if (opts.singleSend) {
      unknownOutcomeProbe = (e) => {
        const responseCode = (e as { responseCode?: unknown } | null)?.responseCode
        // Only an explicit 4xx/5xx is a definite failure answer (ordinary classification). A 2xx/3xx code on a transport error is a PARTIAL final
        // reply (nodemailer attaches the half-read response to 'Connection closed unexpectedly'): the server may have accepted the message.
        if (typeof responseCode === 'number' && responseCode >= 400 && responseCode < 600) return false
        // Classified by the OBSERVED phase: no DATA seen means nothing was handed over, so a rejection is retryable however late it comes.
        // (The deadline TIMER below is terminal only once DATA has started: before that nothing was handed over, so it is retryable.)
        return dataStarted
      }
    }
    const noop = () => undefined
    // One AbortController per send: at the deadline ac.abort() makes nodemailer close the connection (SMTPTransport.send finish -> connection.close()) and refuse any
    // connect/DNS result that arrives later, so the old send cannot deliver once the retryable answer is given.
    const ac = new AbortController()
    const transportOptions: SMTPTransport.Options = {
      ...(opts.singleSend ? {
        transactionLog: true,
        logger: {
          debug: (entry: { tnx?: string } | undefined, message?: unknown): void => {
            if (typeof message !== 'string') return
            if (dataStarted) return
            if (entry?.tnx === 'client') {
              const command = message.trim().toUpperCase()
              if (command.startsWith('MAIL FROM')) { tracking = true; pendingReplies.push('MAIL') }
              else if (tracking && command.startsWith('RCPT TO')) pendingReplies.push('RCPT')
              else if (tracking && command === 'DATA') pendingReplies.push('DATA')
            } else if (entry?.tnx === 'server' && tracking) {
              const answered = pendingReplies.shift()
              if (answered === 'DATA') {
                if (/^[23]/.test(message.trim())) dataStarted = true
                tracking = false
                pendingReplies.length = 0
              }
            }
          },
          level: noop, trace: noop, info: noop, warn: noop, error: noop, fatal: noop,
        },
      } : {}),
      // socketCloseTimeout 0 (nodemailer 10.6 smtp-connection): close() DESTROYS the socket instead of ending it and waiting up to 5 s, so an abort cannot let bytes already buffered finish after the answer was given.
      // The connect and greeting phases are bounded at HALF the send deadline so the transport's own timeouts normally settle the send first.
      ...(deadlineMs ? { connectionTimeout: Math.max(1, Math.floor(deadlineMs / 2)), greetingTimeout: Math.max(1, Math.floor(deadlineMs / 2)), socketTimeout: deadlineMs, socketCloseTimeout: 0 } : {}),
      host: smtp.host,
      port: smtp.port,
      secure: smtp.secure === 'ssl',
      auth: smtp.user ? { user: smtp.user, pass: smtp.pass } : undefined,
      tls: smtp.secure === 'tls' ? { rejectUnauthorized: true } : undefined,
    }
    const transport = nodemailer.createTransport(transportOptions)
    if (opts.signal) {
      forwardAbort = () => { ac.abort(); transport.close() }
      opts.signal.addEventListener('abort', forwardAbort, { once: true })
    }

    const sending = transport.sendMail({
      ...(deadlineMs || opts.signal ? { signal: ac.signal } : {}),
      from: fromName ? { name: fromName, address: fromEmail } : fromEmail,
      replyTo: replyToEmail,
      to: toEmail,
      subject: opts.subject,
      html: opts.html,
      ...(opts.text === undefined ? {} : { text: opts.text }),
      attachments: opts.attachments?.map((a) => ({
        filename: a.filename,
        content: a.content,
        contentType: a.contentType ?? 'application/pdf',
        ...(a.cid ? { cid: a.cid, contentDisposition: 'inline' as const } : {}),
      })),
    })
    let acceptedMessageId: string | undefined
    if (deadlineMs) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const outcome = await Promise.race([
        sending.then((info) => { acceptedMessageId = messageIdOf(info); return 'sent' as const }),
        new Promise<'deadline'>((resolve) => { timer = setTimeout(() => resolve('deadline'), deadlineMs) }),
      ]).finally(() => { if (timer) clearTimeout(timer) })
      if (outcome === 'deadline') {
        sending.catch(() => undefined)
        // Abort the send BEFORE answering (synchronously, so nothing interleaves with the dataStarted read below): nodemailer closes the connection, so from here the
        // background send cannot deliver, which is what makes the pre-DATA answer below safe to retry and keeps a PO send inside its send lock.
        ac.abort()
        transport.close()
        // Before DATA nothing was handed over (no connection, greeting or DATA command): an ordinary retryable failure, not an unknown outcome.
        if (opts.singleSend && !dataStarted) return { success: false, permanent: false, error: SEND_DEADLINE_BEFORE_DATA }
        return classifySendFailure(null, 'deadline')
      }
    } else {
      acceptedMessageId = messageIdOf(await sending)
    }

    return acceptedMessageId ? { success: true, messageId: acceptedMessageId } : { success: true }
  } catch (e) {
    if (unknownOutcomeProbe?.(e)) {
      // A transport timeout after DATA is the deadline in another form; any other failure after DATA is a lost final reply.
      return classifySendFailure(e, (e as { code?: string } | null)?.code === 'ETIMEDOUT' ? 'deadline' : 'lost-reply')
    }
    return classifySendFailure(e, false)
  } finally {
    if (forwardAbort) opts.signal?.removeEventListener('abort', forwardAbort)
  }
}

export async function sendEmail(opts: EmailOptions): Promise<SendEmailResult> {
  try {
    const smtp = await getSmtpSettings()
    if (!smtp.host || !smtp.fromEmail) {
      return { success: false, error: 'SMTP not configured. Go to Settings → Company → Email/SMTP.' }
    }
    return await sendEmailWithSmtpSettings(smtp, opts)
  } catch (e) {
    return classifySendFailure(e, false)
  }
}
