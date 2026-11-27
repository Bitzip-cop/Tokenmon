import type { AgyQuotaBucket, AgyQuotaView } from '@shared/pet-usage';

const dateTime = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});
const percent = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 });
const amount = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

function remaining(bucket: AgyQuotaBucket, now: number): string {
  if (bucket.disabled) return 'Disabled';
  if (bucket.reset_time && Date.parse(bucket.reset_time) <= now) return 'Refreshing';
  if (bucket.remaining_fraction !== null) return percent.format(bucket.remaining_fraction);
  if (bucket.remaining_amount !== null) return amount.format(bucket.remaining_amount);
  return '—';
}

export function AgyQuota({ view }: { view?: AgyQuotaView }): JSX.Element {
  const report = view?.lastReport;
  const now = Date.now();
  return (
    <section className="agyquota" aria-label="Antigravity account quota">
      <div className="agyquota__header">
        <strong>Quota remaining</strong><span>Resets (local)</span>
      </div>
      {report?.groups.length ? (
        <div className="agyquota__groups">
          {report.groups.map(group => (
            <div key={group.name}>
              <div className="agyquota__group">{group.name}</div>
              {group.buckets.map(bucket => (
                <div className="agyquota__bucket" key={bucket.id} title={bucket.name}>
                  <span>{bucket.window || bucket.name}</span>
                  <span>{remaining(bucket, now)}</span>
                  <time dateTime={bucket.reset_time ?? undefined} title={bucket.reset_time ? new Date(bucket.reset_time).toLocaleString() : 'No reset time reported'}>
                    {bucket.reset_time ? dateTime.format(Date.parse(bucket.reset_time)) : '—'}
                  </time>
                </div>
              ))}
            </div>
          ))}
        </div>
      ) : (
        <div>{view?.status === 'unavailable' ? 'Quota unavailable · retrying' : report ? 'No quota windows reported' : 'Checking quota…'}</div>
      )}
      {report && <div className="petoverlay__moreNote">As of {dateTime.format(report.checkedAt)}{view?.status === 'unavailable' && ' · retrying'}</div>}
    </section>
  );
}
