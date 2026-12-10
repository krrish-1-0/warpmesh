import { useEffect, useRef, useState } from 'react';

interface WakeLockSentinelLike {
  released: boolean;
  release(): Promise<void>;
  addEventListener?(type: 'release', listener: () => void): void;
  removeEventListener?(type: 'release', listener: () => void): void;
}

type NavigatorWithWakeLock = Omit<Navigator, 'wakeLock'> & {
  wakeLock?: {
    request(type: 'screen'): Promise<WakeLockSentinelLike>;
  };
};

export interface UseWakeLockResult {
  wakeLockActive: boolean;
  supported: boolean;
}

/**
 * Acquires Screen Wake Lock and attaches a `beforeunload` warning while
 * `active` is true (e.g., during multi-hour terabyte transfers).
 */
export function useWakeLock(active: boolean): UseWakeLockResult {
  const supported =
    typeof navigator !== 'undefined' &&
    'wakeLock' in navigator &&
    typeof (navigator as NavigatorWithWakeLock).wakeLock?.request === 'function';

  const [wakeLockActive, setWakeLockActive] = useState(false);
  const sentinelRef = useRef<WakeLockSentinelLike | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;

  // Manage Screen Wake Lock lifecycle
  useEffect(() => {
    if (!supported) {
      setWakeLockActive(false);
      return;
    }

    let cancelled = false;
    let acquiring = false;

    const handleSentinelRelease = (): void => {
      sentinelRef.current = null;
      if (!cancelled) {
        setWakeLockActive(false);
      }
    };

    const releaseLock = async (): Promise<void> => {
      const current = sentinelRef.current;
      sentinelRef.current = null;
      if (current) {
        current.removeEventListener?.('release', handleSentinelRelease);
        if (!current.released) {
          try {
            await current.release();
          } catch {
            // Ignore release errors when browser already released the lock
          }
        }
      }
      if (!cancelled) {
        setWakeLockActive(false);
      }
    };

    const acquireLock = async (): Promise<void> => {
      if (!activeRef.current || cancelled || acquiring) return;
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
        return;
      }
      if (sentinelRef.current && !sentinelRef.current.released) {
        setWakeLockActive(true);
        return;
      }
      acquiring = true;
      try {
        const wakeLockApi = (navigator as NavigatorWithWakeLock).wakeLock;
        if (!wakeLockApi) return;
        const sentinel = await wakeLockApi.request('screen');
        if (cancelled || !activeRef.current || (sentinelRef.current && !sentinelRef.current.released)) {
          await sentinel.release().catch(() => {});
          return;
        }
        sentinelRef.current = sentinel;
        sentinel.addEventListener?.('release', handleSentinelRelease);
        setWakeLockActive(true);
      } catch {
        if (!cancelled) {
          setWakeLockActive(false);
        }
      } finally {
        acquiring = false;
      }
    };

    const handleVisibilityChange = (): void => {
      if (document.visibilityState === 'visible' && activeRef.current) {
        void acquireLock();
      }
    };

    if (active) {
      void acquireLock();
      document.addEventListener('visibilitychange', handleVisibilityChange);
    } else {
      void releaseLock();
    }

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      void releaseLock();
    };
  }, [active, supported]);

  // Warn before closing or reloading tab while transfers are active
  useEffect(() => {
    if (!active) return;

    const handleBeforeUnload = (event: BeforeUnloadEvent): string => {
      event.preventDefault();
      event.returnValue = '';
      return '';
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [active]);

  return { wakeLockActive, supported };
}
