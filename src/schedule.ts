import cron from 'node-cron'

// node-cron 3 checks the clock about once a second and drifts, so now and then it skips a whole second; if that is
// the :00 of a run, the run is lost silently. A 3-second window cannot be skipped by drift, and only the first hit
// in a minute starts the job.
export function schedule(pattern: string, job: () => void, options?: cron.ScheduleOptions): cron.ScheduledTask {
  let lastMinute = 0
  return cron.schedule(`0-2 ${pattern}`, () => {
    const minute = Math.floor(Date.now() / 60_000)
    if (minute === lastMinute) return
    lastMinute = minute
    job()
  }, options)
}
