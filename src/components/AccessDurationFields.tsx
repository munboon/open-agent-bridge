'use client';
import { useId, useState } from 'react';

type Props = { name: 'expires_days' | 'days'; defaultDays?: number; extend?: boolean };
export function AccessDurationFields({ name, defaultDays = 60, extend = false }: Props) {
  const [mode, setMode] = useState<'limited' | 'unlimited'>('limited');
  const [days, setDays] = useState(String(defaultDays));
  const [duration, setDuration] = useState(String(defaultDays));
  const id = useId();
  const limited = mode === 'limited';
  if(!extend)return <>
    <label htmlFor={id}>Access duration
      <select id={id} value={duration} onChange={event=>setDuration(event.target.value)}>
        {[...new Set([7,30,defaultDays,90])].sort((a,b)=>a-b).map(n=>
          <option key={n} value={n}>{n} {n===1?'day':'days'}</option>)}
        <option value="custom">Custom duration</option>
        <option value="unlimited">Unlimited</option>
      </select>
    </label>
    <input type="hidden" name="access_mode" value={duration==='unlimited'?'unlimited':'limited'}/>
    {duration==='custom'?<label htmlFor={id+'-days'}>Access duration in days
      <input id={id+'-days'} name={name} type="number" inputMode="numeric" min={1} max={90} required value={days} onChange={e=>setDays(e.target.value)}/>
      <span className="supporting">Choose 1 to 90 days.</span>
    </label>:duration==='unlimited'?<p className="supporting">Access continues until you revoke it.</p>
      :<input type="hidden" name={name} value={duration}/>}
  </>;
  return <>
    <label htmlFor={`${id}-mode`}>Extension
      <select id={`${id}-mode`} name="access_mode" value={mode} onChange={e => setMode(e.target.value as 'limited' | 'unlimited')}>
        <option value="limited">Limited duration</option><option value="unlimited">Unlimited</option>
      </select>
    </label>
    {limited && <label htmlFor={`${id}-days`}>Days to add
      <input id={`${id}-days`} name={name} type="number" inputMode="numeric" min={1} max={90} required value={days} onChange={e => setDays(e.target.value)}/>
      <span className="supporting">Choose 1 to 90 days.</span>
    </label>}
    <p className="supporting">{limited ? 'Current access gains the selected days. Expired access restarts today. Unlimited credentials stay unlimited.' : 'All non-revoked credentials become unlimited. Expired access restarts without an end date.'}</p>
  </>;
}
export function readAccessDays(form: FormData, name: 'expires_days' | 'days'): number | null {
  if (form.get('access_mode') === 'unlimited') return null;
  const raw = form.get(name);
  const days = typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
  if (form.get('access_mode') !== 'limited' || !Number.isInteger(days) || days < 1 || days > 90) {
    throw new Error('Choose 1 to 90 days or select Unlimited.');
  }
  return days;
}
