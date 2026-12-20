import { useEffect, useState } from 'react';
import { useLocale } from '../../i18n/locale';
import { useConnection } from '../../session/connection-manager';
import { alternativeLogin } from '../../storage/logins';
import { loginId, type SavedRuntimeProfile } from '../../storage/profiles';
import { Button } from '../../ui/Button';

export function SwitchLoginButton({ compact = false }: { compact?: boolean }) {
  const { t } = useLocale();
  const { activeProfile, profiles, switchProfile } = useConnection();
  const [target, setTarget] = useState<SavedRuntimeProfile | null>(null);
  useEffect(() => {
    let active = true;
    setTarget(null);
    if (activeProfile) {
      // If secure storage is unavailable, leave retry and manual selection available.
      void alternativeLogin(activeProfile, profiles).then(
        (other) => {
          if (active) setTarget(other);
        },
        () => {
          if (active) setTarget(null);
        },
      );
    }
    return () => {
      active = false;
    };
  }, [activeProfile, profiles]);
  if (
    !target ||
    !activeProfile ||
    target.profileId !== activeProfile.profileId ||
    !profiles.includes(target) ||
    loginId(target) === loginId(activeProfile)
  )
    return null;
  return (
    <Button
      label={t(target.transportKind === 'hub' ? 'connect.switchHub' : 'connect.switchDirect')}
      size={compact ? 'pill-sm' : 'md'}
      variant={compact ? 'ghost' : 'primary'}
      style={{ marginTop: compact ? 0 : 16 }}
      onPress={() => void switchProfile(loginId(target))}
    />
  );
}
