// 构建完成后的浏览器通知。
import { computed, ref } from 'vue';

export type NotifyPermission = 'unsupported' | 'default' | 'granted' | 'denied';

const STORAGE_KEY = 'fwgen.notify';

interface NotificationCtor {
  new (title: string, options?: { body?: string; tag?: string }): { onclick: (() => void) | null; close(): void };
  permission: string;
  requestPermission(): Promise<string>;
}

function ctor(): NotificationCtor | undefined {
  const scope = globalThis as { Notification?: NotificationCtor; isSecureContext?: boolean };
  // 通知只在安全上下文（HTTPS 或 localhost）里可用。
  if (!scope.Notification || scope.isSecureContext === false) return undefined;
  return scope.Notification;
}

export function readPermission(): NotifyPermission {
  const permission = ctor()?.permission;
  return permission === 'granted' || permission === 'denied' || permission === 'default' ? permission : 'unsupported';
}

function storedWish(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

/** 浏览器给本站的通知权限。 */
export const notifyPermission = ref<NotifyPermission>(readPermission());
/** 用户是否打开了「完成后通知我」。 */
export const notifyWanted = ref(storedWish());
/** 开关实际是否生效。 */
export const notifyActive = computed(() => notifyWanted.value && notifyPermission.value === 'granted');

export function refreshPermission(): void {
  notifyPermission.value = readPermission();
}

function remember(on: boolean): void {
  notifyWanted.value = on;
  try {
    if (on) localStorage.setItem(STORAGE_KEY, '1');
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // 记不住也不影响本次使用。
  }
}

/** 打开或关闭通知。只有在这里（用户点了开关）才会向浏览器申请权限。 */
export async function setNotify(on: boolean): Promise<void> {
  if (!on) {
    remember(false);
    return;
  }
  const Notification = ctor();
  if (!Notification) {
    refreshPermission();
    return;
  }
  if (Notification.permission === 'default') {
    try {
      await Notification.requestPermission();
    } catch {
      // 当作没有授权。
    }
  }
  refreshPermission();
  remember(notifyPermission.value === 'granted');
}

export interface NotifyContext {
  wanted: boolean;
  permission: NotifyPermission;
  /** 页面是否可见（没有被切到后台标签页或最小化）。 */
  visible: boolean;
  /** 窗口是否有焦点。 */
  focused: boolean;
}

/** 用户正看着页面时不弹通知。 */
export function shouldNotify(context: NotifyContext): boolean {
  if (!context.wanted || context.permission !== 'granted') return false;
  return !(context.visible && context.focused);
}

function pageContext(): Pick<NotifyContext, 'visible' | 'focused'> {
  const doc = (globalThis as { document?: { visibilityState?: string; hasFocus?: () => boolean } }).document;
  return {
    visible: doc?.visibilityState === undefined || doc.visibilityState === 'visible',
    focused: doc?.hasFocus ? doc.hasFocus() : true,
  };
}

/** 构建结束时调用；返回是否真的弹了通知。 */
export function notifyFinished(title: string, body: string): boolean {
  refreshPermission();
  const Notification = ctor();
  if (!Notification) return false;
  if (!shouldNotify({ wanted: notifyWanted.value, permission: notifyPermission.value, ...pageContext() })) {
    return false;
  }
  try {
    const notification = new Notification(title, { body, tag: 'fwgen-build' });
    notification.onclick = () => {
      (globalThis as { focus?: () => void }).focus?.();
      notification.close();
    };
    return true;
  } catch {
    // 个别浏览器（如 Android Chrome）不允许页面直接 new Notification。
    return false;
  }
}
