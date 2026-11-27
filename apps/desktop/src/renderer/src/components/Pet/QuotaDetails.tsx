import { Fragment } from 'react';
import type { AgyQuotaView } from '@shared/pet-usage';
import type { QuotaGroup } from './quota-display';

const dateTime = new Intl.DateTimeFormat('en-US', {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});

function resetHint(at: number): string {
  const minutes = Math.max(0, Math.floor((at - Date.now()) / 60_000));
  const hours = Math.floor(minutes / 60);
  if (!minutes) return 'resets soon';
  return hours ? `resets in ${hours}h${minutes % 60}m` : `resets in ${minutes}m`;
}

export function QuotaDetails({ groups, agy }: { groups: QuotaGroup[]; agy?: AgyQuotaView }): JSX.Element | null {
  if (!groups.length) return null;
  const observed = agy?.lastReport && dateTime.format(agy.lastReport.checkedAt);
  const title = agy ? `Remaining quota · as of ${observed}` : 'Used quota';
  return (
    <div className="petoverlay__quotaGroups">
      {groups.map(g => (
        <Fragment key={g.name ?? 'quota'}>
          {g.name && <div className="petoverlay__moreHead petoverlay__quotaGroup">{g.name}</div>}
          {g.values.length > 0 && (
            <div className="petoverlay__moreRow" title={title}>
              <span>{agy ? '⏳ Left' : '⏳ Quota'}</span>
              <span className="petoverlay__quota petoverlay__quotaParts">
                {g.values.map((value, i) => <span key={i}>{i > 0 && ' · '}{value}</span>)}
              </span>
            </div>
          )}
          {g.resets.length > 0 && (
            <div className="petoverlay__moreRow petoverlay__moreRow--reset">
              <span>↻ Reset</span>
              <span className="petoverlay__quota petoverlay__resetValues">
                {g.resets.map(r => (
                  <time key={r.label + r.at} dateTime={new Date(r.at).toISOString()} title={resetHint(r.at)}>
                    {r.label && r.label + ' '}{dateTime.format(r.at)}
                  </time>
                ))}
              </span>
            </div>
          )}
        </Fragment>
      ))}
      {observed && agy?.status === 'unavailable' && <div className="petoverlay__moreNote">As of {observed} · retrying</div>}
    </div>
  );
}
