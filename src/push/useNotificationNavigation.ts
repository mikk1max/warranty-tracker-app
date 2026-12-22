import { useEffect } from 'react';
import * as Notifications from 'expo-notifications';
import { router } from 'expo-router';

function open(response: Notifications.NotificationResponse | null | undefined) {
  const id = response?.notification?.request?.content?.data?.product_id;
  if (id === undefined || id === null || id === '') return;
  router.push(`/products/${String(id)}` as never);
}

export function useNotificationNavigation(): void {
  useEffect(() => {
    let active = true;
    const sub = Notifications.addNotificationResponseReceivedListener(open);
    void Notifications.getLastNotificationResponseAsync()
      .then((r) => {
        if (active) open(r);
      })
      .catch(() => undefined);
    return () => {
      active = false;
      sub.remove();
    };
  }, []);
}
