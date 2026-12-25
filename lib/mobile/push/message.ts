/** The `data` of one FCM message (the contract with the app): every value is a string. */
export type PushMessage = {
  event: string
  deviceId: string
  type: string
  typeName: string
  title: string
  body: string
  path: string | null
  po: string | null
  at: Date
}

export function pushData(message: PushMessage, titlePrefix: string): Record<string, string> {
  return {
    event: message.event,
    device: message.deviceId,
    type: message.type,
    typeName: message.typeName,
    title: titlePrefix ? `${titlePrefix} ${message.title}` : message.title,
    body: message.body,
    ...(message.path ? { path: message.path } : {}),
    ...(message.po ? { po: message.po } : {}),
    at: message.at.toISOString(),
  }
}
