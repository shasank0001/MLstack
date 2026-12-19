import { Notification } from 'electron';
import type { DesktopNotificationPayload } from './ipc.js';

/**
 * Show a native OS notification via Electron when supported by the Linux desktop session.
 */
export function showDesktopNotification(payload: DesktopNotificationPayload): boolean {
  if (!Notification.isSupported()) return false;
  const notification = new Notification({
    title: payload.title,
    body: payload.body,
  });
  notification.show();
  return true;
}
