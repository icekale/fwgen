// 人机验证（Cloudflare Turnstile）：按需加载脚本、渲染控件、保管一次性令牌。
import { ref } from 'vue';

export interface CaptchaConfig {
  provider: string;
  site_key: string;
}

export type CaptchaStatus =
  /** 没有挂载控件。 */
  | 'idle'
  | 'loading'
  /** 控件已显示，等待用户完成。 */
  | 'ready'
  | 'solved'
  /** 令牌放太久失效了，控件会自动重新验证。 */
  | 'expired'
  /** 脚本加载失败或控件报错。 */
  | 'error';

export const TURNSTILE_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

interface TurnstileApi {
  render(
    container: unknown,
    options: {
      sitekey: string;
      language?: string;
      theme?: string;
      callback: (token: string) => void;
      'expired-callback': () => void;
      'error-callback': () => boolean | void;
    },
  ): string | undefined;
  reset(widgetId?: string): void;
  remove(widgetId: string): void;
}

/** 当前可用的一次性令牌；空串表示还没有。 */
export const captchaToken = ref('');
export const captchaStatus = ref<CaptchaStatus>('idle');

function turnstile(): TurnstileApi | undefined {
  return (globalThis as { turnstile?: TurnstileApi }).turnstile;
}

let pending: Promise<TurnstileApi> | null = null;

/**
 * 加载 Turnstile 脚本。失败（被拦截、超时）后把脚本标签撤掉，这样下次调用会重新加载。
 */
export function loadTurnstile(timeoutMs = 15_000): Promise<TurnstileApi> {
  const ready = turnstile();
  if (ready) return Promise.resolve(ready);
  if (pending) return pending;
  pending = new Promise<TurnstileApi>((resolve, reject) => {
    const script = document.createElement('script');
    const fail = (reason: string): void => {
      clearTimeout(timer);
      script.remove();
      pending = null;
      reject(new Error(reason));
    };
    const timer = setTimeout(() => fail('timeout'), timeoutMs);
    script.src = TURNSTILE_URL;
    script.async = true;
    script.onload = () => {
      const api = turnstile();
      if (!api) return fail('unavailable');
      clearTimeout(timer);
      resolve(api);
    };
    script.onerror = () => fail('blocked');
    document.head.appendChild(script);
  });
  return pending;
}

let widgetId: string | undefined;
// 每次挂载/卸载都递增；加载脚本期间被卸载的那次挂载据此放弃。
let mountSeq = 0;

function removeWidget(): void {
  if (widgetId !== undefined) {
    try {
      turnstile()?.remove(widgetId);
    } catch {
      // 控件已经不在了。
    }
    widgetId = undefined;
  }
}

/** 在容器里渲染验证控件。重复调用会先撤掉旧控件。 */
export async function mountCaptcha(container: unknown, siteKey: string, language: string): Promise<void> {
  const seq = ++mountSeq;
  removeWidget();
  captchaToken.value = '';
  captchaStatus.value = 'loading';
  let api: TurnstileApi;
  try {
    api = await loadTurnstile();
  } catch {
    if (seq === mountSeq) captchaStatus.value = 'error';
    return;
  }
  if (seq !== mountSeq) return;
  try {
    widgetId = api.render(container, {
      sitekey: siteKey,
      language,
      theme: 'auto',
      callback: (token) => {
        if (seq !== mountSeq) return;
        captchaToken.value = token;
        captchaStatus.value = 'solved';
      },
      'expired-callback': () => {
        if (seq !== mountSeq) return;
        captchaToken.value = '';
        captchaStatus.value = 'expired';
      },
      'error-callback': () => {
        if (seq !== mountSeq) return true;
        captchaToken.value = '';
        captchaStatus.value = 'error';
        // 返回 true 表示错误已由页面处理，控件不再往控制台报。
        return true;
      },
    });
    captchaStatus.value = 'ready';
  } catch {
    captchaStatus.value = 'error';
  }
}

export function unmountCaptcha(): void {
  mountSeq++;
  removeWidget();
  captchaToken.value = '';
  captchaStatus.value = 'idle';
}

/** 令牌只能用一次：每次提交之后调用，丢掉旧令牌并让控件重新验证。 */
export function resetCaptcha(): void {
  captchaToken.value = '';
  if (widgetId === undefined) return;
  try {
    turnstile()?.reset(widgetId);
    captchaStatus.value = 'ready';
  } catch {
    captchaStatus.value = 'error';
  }
}
