import { useEffect, useState } from 'react';
import type { Host } from './hub-e2ee';
import { watchHost, type Status } from './availability';
import { useCopy } from './ui/index';
import { detectDeviceInfo } from './device-info';
export function StatusPill({ host, sync }: { host: Host; sync?: string }) {
  const t = useCopy();
  const [probe, setProbe] = useState<Status>('connecting');
  useEffect(() => watchHost(host, setProbe), [host]);
  const state =
    sync === 'unauthorized'
      ? 'disconnected'
      : probe === 'offline' || probe === 'disconnected'
        ? probe
        : sync === 'connected'
          ? 'online'
          : (sync ?? probe);
  const label =
    state === 'online'
      ? t('在线', 'Online') + ' · ' + (host.directUrl ? 'Direct E2EE' : 'Hub E2EE')
      : state === 'offline'
        ? t('主机离线', 'Host Offline')
        : state === 'connecting'
          ? t('连接中', 'Connecting')
          : state === 'reconnecting'
            ? t('重连中', 'Reconnecting')
            : t('已断开', 'Disconnected');
  return (
    <span role="status" className={'status-pill ' + state}>
      {label}
    </span>
  );
}
export function DeviceField({ name, setName }: { name: string; setName: (s: string) => void }) {
  const t = useCopy();
  return (
    <div className="device-field">
      <label htmlFor="device-name">{t('本机名称', 'This Device Name')}</label>
      <input
        id="device-name"
        maxLength={64}
        value={name}
        onChange={(e) => setName(e.target.value)}
      />
      <small>
        {t('设备型号', 'Device model')} · {detectDeviceInfo().deviceModel}
      </small>
    </div>
  );
}
