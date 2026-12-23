// Turning on the TV from Claude. The Android app listens on a private address while the TV sleeps;
// the MyTube server makes that address and sends "wake" to it (see api/hub.ts and WakeService.java).
import { getAccessToken } from './auth';
import { android, isTVApp } from './tv';

/** Only the TV app can do this, from the version that has the listener. */
export const canWake = () => isTVApp && !!android?.setWakeAddress;
export const wakeOn = () => canWake() && !!android!.wakeAddress?.();
/** Android lets MyTube open itself when the TV turns on ("Display over other apps"). */
export const wakeCanOpen = () => !!android?.wakeCanOpen?.();

async function call(wake: 'on' | 'off') {
  const token = await getAccessToken();
  if (!token) throw new Error('Not signed in');
  const res = await fetch('/api/remote', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ wake }),
  });
  const data = (await res.json().catch(() => ({}))) as { address?: string; error?: string };
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export async function turnWakeOn() {
  const { address } = await call('on');
  if (!address) throw new Error('No address');
  android!.setWakeAddress!(address);
  if (!wakeCanOpen()) android!.askWakePermission?.();
}

export async function turnWakeOff() {
  android!.setWakeAddress!(''); // stop listening even if the server can't be reached
  await call('off');
}
