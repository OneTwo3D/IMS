/**
 * The wording for a server where the app is not allowed to touch the crontab, so whoever runs the server maintains it by hand.
 * Dependency-free on purpose: the save-outcome text is reachable from client components.
 */
export const MANUAL_CRONTAB_PREFIX = "This server's crontab is maintained by hand: the app is not allowed to change it."

export const MANUAL_CRONTAB_ACTION =
  'To change which jobs run, their times or the Public App URL, ask the server administrator to edit the crontab.'

/**
 * Is this `crontab` diagnostic the refusal of access itself (a unit without the crontab grant, or a cron.deny entry)?
 * Anything else (a timeout, an I/O error, a missing binary) stays an ordinary failure.
 */
export function isCrontabAccessDenied(reason: string): boolean {
  return /crontabs\/[^\s:]*: \w+: Permission denied|not allowed to use this program \(crontab\)/.test(reason)
}

/** What a save reports. The app cannot read the crontab here, so it lists what is switched on, not what is missing. */
export function manualCrontabMessage(jobs: string[]): string {
  const list = jobs.length > 0 ? ` Jobs switched on here, to check against the crontab: ${jobs.join(', ')}.` : ''
  return `${MANUAL_CRONTAB_PREFIX} ${MANUAL_CRONTAB_ACTION}${list}`
}

export function isManualCrontabMessage(error: string): boolean {
  return error.startsWith(MANUAL_CRONTAB_PREFIX)
}
