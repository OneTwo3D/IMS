import { MANUAL_CRONTAB_ACTION, MANUAL_CRONTAB_PREFIX } from '@/lib/ops/manual-crontab'

/** Shown on the Scheduler tab when the app is not allowed to touch the crontab. */
export function ManualCrontabNotice({ jobs }: { jobs: string[] }) {
  return (
    <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950" role="status">
      <p>{MANUAL_CRONTAB_PREFIX} {MANUAL_CRONTAB_ACTION}</p>
      {jobs.length > 0 && (
        <>
          <p className="mt-2">Jobs switched on here, to check against the crontab:</p>
          <ul className="mt-1 list-disc pl-5">
            {jobs.map((job) => <li key={job}>{job}</li>)}
          </ul>
        </>
      )}
    </div>
  )
}
