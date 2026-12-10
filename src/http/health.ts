/**
 * `/healthz` turns 503 once the last successful backup is older than this
 * (spec §5): a nightly run may be up to 12 hours late and still pass, but one
 * missed night turns it 503 before the next run is due.
 */
export const BACKUP_MAX_AGE_MS = 36 * 60 * 60 * 1000;

/**
 * How far ahead of `now` a stamp may sit and still count. The job writes it on
 * this host, so anything further ahead than a clock step is a bad write.
 */
export const BACKUP_MAX_FUTURE_MS = 5 * 60 * 1000;

export type BackupStatus = "fresh" | "stale" | "missing" | "unreadable";

/**
 * `stamp` is the backup job's success file — one ISO-8601 instant, written only
 * after the encrypted dump is uploaded — or null when the file is absent.
 */
export const backupStatus = (stamp: string | null, now: Date): BackupStatus => {
  if (stamp === null) {
    return "missing";
  }
  const age = now.getTime() - Date.parse(stamp.trim());
  // A NaN age is an unparsable stamp; a negative one beyond the clock-step
  // allowance would otherwise read as fresh forever.
  if (Number.isNaN(age) || age < -BACKUP_MAX_FUTURE_MS) {
    return "unreadable";
  }
  return age > BACKUP_MAX_AGE_MS ? "stale" : "fresh";
};
