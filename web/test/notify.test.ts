import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installStorage } from './helpers';

type Notify = typeof import('../src/notify');

interface Shown {
  title: string;
  body?: string;
}

/** 装一个假的 Notification，记录弹出的通知和权限申请次数。 */
function installNotification(permission: string, answer = permission) {
  const shown: Shown[] = [];
  const stats = { requests: 0 };
  class FakeNotification {
    static permission = permission;
    static requestPermission(): Promise<string> {
      stats.requests++;
      FakeNotification.permission = answer;
      return Promise.resolve(answer);
    }
    onclick: (() => void) | null = null;
    constructor(title: string, options?: { body?: string }) {
      shown.push({ title, body: options?.body });
    }
    close(): void {}
  }
  vi.stubGlobal('Notification', FakeNotification);
  return { shown, stats };
}

function installPage(visibilityState: string, focused: boolean): void {
  vi.stubGlobal('document', { visibilityState, hasFocus: () => focused });
}

async function load(): Promise<Notify> {
  vi.resetModules();
  return import('../src/notify');
}

let storage: Map<string, string>;

beforeEach(() => {
  storage = installStorage();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('shouldNotify', () => {
  it('needs the switch, the permission, and a page that is not in front', async () => {
    const { shouldNotify } = await load();
    const base = { wanted: true, permission: 'granted' as const, visible: false, focused: false };
    expect(shouldNotify(base)).toBe(true);
    // 标签页可见但窗口没有焦点（被别的窗口挡住）也算不在前台。
    expect(shouldNotify({ ...base, visible: true, focused: false })).toBe(true);
    expect(shouldNotify({ ...base, visible: true, focused: true })).toBe(false);
    expect(shouldNotify({ ...base, wanted: false })).toBe(false);
    expect(shouldNotify({ ...base, permission: 'default' })).toBe(false);
    expect(shouldNotify({ ...base, permission: 'denied' })).toBe(false);
    expect(shouldNotify({ ...base, permission: 'unsupported' })).toBe(false);
  });
});

describe('permission', () => {
  it('reports unsupported without the Notification API or outside a secure context', async () => {
    expect((await load()).notifyPermission.value).toBe('unsupported');
    installNotification('granted');
    vi.stubGlobal('isSecureContext', false);
    expect((await load()).notifyPermission.value).toBe('unsupported');
  });

  it('does not ask for permission until the switch is turned on', async () => {
    const { stats } = installNotification('default', 'granted');
    const notify = await load();
    expect(notify.notifyPermission.value).toBe('default');
    expect(notify.notifyActive.value).toBe(false);
    notify.notifyFinished('done', '');
    expect(stats.requests).toBe(0);

    await notify.setNotify(true);
    expect(stats.requests).toBe(1);
    expect(notify.notifyActive.value).toBe(true);
    expect(storage.get('fwgen.notify')).toBe('1');

    // 已经授权过就不再询问。
    await notify.setNotify(true);
    expect(stats.requests).toBe(1);
  });

  it('stays off when the user refuses', async () => {
    const { stats } = installNotification('default', 'denied');
    const notify = await load();
    await notify.setNotify(true);
    expect(stats.requests).toBe(1);
    expect(notify.notifyPermission.value).toBe('denied');
    expect(notify.notifyActive.value).toBe(false);
    expect(storage.has('fwgen.notify')).toBe(false);
  });

  it('remembers the choice, and turning it off forgets it', async () => {
    installNotification('granted');
    storage.set('fwgen.notify', '1');
    const notify = await load();
    expect(notify.notifyActive.value).toBe(true);
    await notify.setNotify(false);
    expect(notify.notifyActive.value).toBe(false);
    expect(storage.has('fwgen.notify')).toBe(false);
  });

  it('is inactive when the remembered choice outlived the permission', async () => {
    installNotification('denied');
    storage.set('fwgen.notify', '1');
    expect((await load()).notifyActive.value).toBe(false);
  });
});

describe('notifyFinished', () => {
  it('shows a notification only while the page is in the background', async () => {
    const { shown } = installNotification('granted');
    storage.set('fwgen.notify', '1');
    installPage('visible', true);
    const notify = await load();
    expect(notify.notifyFinished('done', 'Generic x86/64')).toBe(false);
    expect(shown).toEqual([]);

    installPage('hidden', false);
    expect(notify.notifyFinished('done', 'Generic x86/64')).toBe(true);
    expect(shown).toEqual([{ title: 'done', body: 'Generic x86/64' }]);
  });

  it('stays quiet when the switch is off', async () => {
    const { shown } = installNotification('granted');
    installPage('hidden', false);
    const notify = await load();
    expect(notify.notifyFinished('done', '')).toBe(false);
    expect(shown).toEqual([]);
  });

  it('survives a browser that refuses to construct notifications', async () => {
    class Throwing {
      static permission = 'granted';
      static requestPermission = (): Promise<string> => Promise.resolve('granted');
      constructor() {
        throw new TypeError('Illegal constructor');
      }
    }
    vi.stubGlobal('Notification', Throwing);
    storage.set('fwgen.notify', '1');
    installPage('hidden', false);
    expect((await load()).notifyFinished('done', '')).toBe(false);
  });
});
