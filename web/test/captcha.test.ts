import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Captcha = typeof import('../src/captcha');

interface FakeScript {
  src: string;
  async: boolean;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  removed: boolean;
  remove(): void;
}

interface RenderOptions {
  sitekey: string;
  language?: string;
  callback: (token: string) => void;
  'expired-callback': () => void;
  'error-callback': () => boolean | void;
}

/** 假的 document：记录插入的 script 标签，由测试决定它加载成功还是失败。 */
function installDocument(): FakeScript[] {
  const scripts: FakeScript[] = [];
  vi.stubGlobal('document', {
    createElement: () => {
      const script: FakeScript = {
        src: '',
        async: false,
        onload: null,
        onerror: null,
        removed: false,
        remove() {
          this.removed = true;
        },
      };
      return script;
    },
    head: { appendChild: (script: FakeScript) => void scripts.push(script) },
  });
  return scripts;
}

/** 假的 turnstile 全局对象。 */
function makeTurnstile() {
  const widgets: { id: string; container: unknown; options: RenderOptions }[] = [];
  const calls = { reset: [] as (string | undefined)[], remove: [] as string[] };
  const api = {
    render(container: unknown, options: RenderOptions): string {
      const id = `w${widgets.length + 1}`;
      widgets.push({ id, container, options });
      return id;
    },
    reset: (id?: string) => void calls.reset.push(id),
    remove: (id: string) => void calls.remove.push(id),
  };
  return { api, widgets, calls };
}

let captcha: Captcha;
let scripts: FakeScript[];

beforeEach(async () => {
  vi.useFakeTimers();
  scripts = installDocument();
  vi.resetModules();
  captcha = await import('../src/captcha');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('loadTurnstile', () => {
  it('injects the script once and resolves when it has loaded', async () => {
    const first = captcha.loadTurnstile();
    const second = captcha.loadTurnstile();
    expect(scripts).toHaveLength(1);
    expect(scripts[0].src).toBe('https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit');

    const { api } = makeTurnstile();
    vi.stubGlobal('turnstile', api);
    scripts[0].onload?.();
    await expect(first).resolves.toBe(api);
    await expect(second).resolves.toBe(api);

    // 已经加载过就不再插入标签。
    await captcha.loadTurnstile();
    expect(scripts).toHaveLength(1);
  });

  it('fails when the script is blocked, and a later call loads it again', async () => {
    const attempt = captcha.loadTurnstile();
    scripts[0].onerror?.();
    await expect(attempt).rejects.toThrow('blocked');
    expect(scripts[0].removed).toBe(true);

    const retry = captcha.loadTurnstile();
    expect(scripts).toHaveLength(2);
    vi.stubGlobal('turnstile', makeTurnstile().api);
    scripts[1].onload?.();
    await expect(retry).resolves.toBeDefined();
  });

  it('gives up after the timeout', async () => {
    const attempt = captcha.loadTurnstile(5000);
    const outcome = expect(attempt).rejects.toThrow('timeout');
    await vi.advanceTimersByTimeAsync(5000);
    await outcome;
    expect(scripts[0].removed).toBe(true);
  });

  it('fails when the script loads but does not provide the API', async () => {
    const attempt = captcha.loadTurnstile();
    scripts[0].onload?.();
    await expect(attempt).rejects.toThrow('unavailable');
  });
});

describe('widget', () => {
  async function mounted() {
    const fake = makeTurnstile();
    vi.stubGlobal('turnstile', fake.api);
    const container = { name: 'box' };
    await captcha.mountCaptcha(container, 'site-key-1', 'zh-cn');
    return { ...fake, container };
  }

  it('renders the widget and hands out the token it produces', async () => {
    const { widgets, container } = await mounted();
    expect(widgets).toHaveLength(1);
    expect(widgets[0].container).toBe(container);
    expect(widgets[0].options.sitekey).toBe('site-key-1');
    expect(widgets[0].options.language).toBe('zh-cn');
    expect(captcha.captchaStatus.value).toBe('ready');
    expect(captcha.captchaToken.value).toBe('');

    widgets[0].options.callback('token-1');
    expect(captcha.captchaToken.value).toBe('token-1');
    expect(captcha.captchaStatus.value).toBe('solved');
  });

  it('drops the token when it expires or the widget fails', async () => {
    const { widgets } = await mounted();
    widgets[0].options.callback('token-1');
    widgets[0].options['expired-callback']();
    expect(captcha.captchaToken.value).toBe('');
    expect(captcha.captchaStatus.value).toBe('expired');

    widgets[0].options.callback('token-2');
    widgets[0].options['error-callback']();
    expect(captcha.captchaToken.value).toBe('');
    expect(captcha.captchaStatus.value).toBe('error');
  });

  it('reset discards the used token and restarts the widget', async () => {
    const { widgets, calls } = await mounted();
    widgets[0].options.callback('token-1');
    captcha.resetCaptcha();
    expect(captcha.captchaToken.value).toBe('');
    expect(captcha.captchaStatus.value).toBe('ready');
    expect(calls.reset).toEqual(['w1']);
  });

  it('unmount removes the widget and ignores its late callbacks', async () => {
    const { widgets, calls } = await mounted();
    captcha.unmountCaptcha();
    expect(calls.remove).toEqual(['w1']);
    expect(captcha.captchaStatus.value).toBe('idle');
    widgets[0].options.callback('late-token');
    expect(captcha.captchaToken.value).toBe('');
    // 没有控件时 reset 只是清空令牌。
    captcha.resetCaptcha();
    expect(calls.reset).toEqual([]);
  });

  it('mounting again replaces the previous widget', async () => {
    const { widgets, calls, container } = await mounted();
    widgets[0].options.callback('token-1');
    await captcha.mountCaptcha(container, 'site-key-1', 'en');
    expect(calls.remove).toEqual(['w1']);
    expect(widgets).toHaveLength(2);
    expect(widgets[1].options.language).toBe('en');
    expect(captcha.captchaToken.value).toBe('');
  });

  it('reports an error when the script cannot be loaded, and can be retried', async () => {
    const mounting = captcha.mountCaptcha({}, 'site-key-1', 'en');
    expect(captcha.captchaStatus.value).toBe('loading');
    scripts[0].onerror?.();
    await mounting;
    expect(captcha.captchaStatus.value).toBe('error');

    const fake = makeTurnstile();
    const retry = captcha.mountCaptcha({}, 'site-key-1', 'en');
    vi.stubGlobal('turnstile', fake.api);
    scripts[1].onload?.();
    await retry;
    expect(captcha.captchaStatus.value).toBe('ready');
    expect(fake.widgets).toHaveLength(1);
  });

  it('does not render a widget that was unmounted while the script was loading', async () => {
    const fake = makeTurnstile();
    const mounting = captcha.mountCaptcha({}, 'site-key-1', 'en');
    captcha.unmountCaptcha();
    vi.stubGlobal('turnstile', fake.api);
    scripts[0].onload?.();
    await mounting;
    expect(fake.widgets).toHaveLength(0);
    expect(captcha.captchaStatus.value).toBe('idle');
  });
});
