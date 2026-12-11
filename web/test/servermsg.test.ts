// 服务器给出的英文原因换成界面语言。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installStorage } from './helpers';

type I18n = typeof import('../src/i18n');
type ServerMsg = typeof import('../src/servermsg');

let i18n: I18n;
let msg: ServerMsg;

beforeEach(async () => {
  installStorage();
  vi.resetModules();
  i18n = await import('../src/i18n');
  msg = await import('../src/servermsg');
  i18n.locale.value = 'zh';
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('explainServer', () => {
  it('translates the fixed sentences', () => {
    expect(msg.explainServer('The build timed out')).toBe('构建超时了。');
    expect(
      msg.explainServer('The firmware does not fit: remove some packages, or increase the root partition size if the device has one'),
    ).toBe('固件装不下：请去掉一些软件包；机型支持的话，也可以调大根分区。');
  });

  it('keeps the variable part of a sentence as it is', () => {
    expect(msg.explainServer('Impossible package selection: badpkg (no such package) required by: world[badpkg]')).toBe(
      '软件包的选择无法满足：badpkg (no such package) required by: world[badpkg]',
    );
    expect(msg.explainServer('Unsupported profile: nope')).toBe('不支持的机型：nope');
    expect(msg.explainServer('Unsupported target for 25.12.2: nope/generic')).toBe('不支持的平台：25.12.2: nope/generic');
    expect(msg.explainServer('Too many packages (limit 400)')).toBe('软件包太多了（上限 400 个）。');
  });

  it('adds the note about a feed that failed verification', () => {
    expect(
      msg.explainServer('The package selection could not be resolved; see the build log (a package feed failed signature verification)'),
    ).toBe('软件包的选择无法满足，原因见下面的构建日志。（有软件源的签名校验没有通过）');
  });

  it('shows what it does not know unchanged, and everything unchanged in English', () => {
    expect(msg.explainServer('Something new the page has not heard of')).toBe('Something new the page has not heard of');
    expect(msg.explainServer('toString')).toBe('toString');
    i18n.locale.value = 'en';
    expect(msg.explainServer('The build timed out')).toBe('The build timed out');
    expect(msg.explainServer('Unsupported profile: nope')).toBe('Unsupported profile: nope');
  });

  it('knows only sentences the server really sends', () => {
    // 服务器那边改了措辞而这里没跟上的话，译文就悄悄失效了：这里把两边对上。
    const files = import.meta.glob('../../server/src/*.ts', { query: '?raw', import: 'default', eager: true });
    const source = Object.values(files).join('\n');
    expect(source.length).toBeGreaterThan(10_000);
    for (const sentence of Object.keys(msg.EXACT)) {
      expect(source.includes(`'${sentence}'`), sentence).toBe(true);
    }
  });
});
