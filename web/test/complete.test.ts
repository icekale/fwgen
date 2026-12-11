import { describe, expect, it } from 'vitest';
import { applyCompletion, buildNameTable, suggestPackages, tokenAt } from '../src/complete';

describe('tokenAt', () => {
  it('finds the word under the caret', () => {
    const text = 'vim luci-app-tt -ppp';
    expect(tokenAt(text, 15)).toEqual({ start: 4, end: 15, word: 'luci-app-tt', remove: false });
    // 光标在词的中间时取整个词。
    expect(tokenAt(text, 8)).toEqual({ start: 4, end: 15, word: 'luci-app-tt', remove: false });
    expect(tokenAt(text, 2)).toMatchObject({ start: 0, end: 3, word: 'vim' });
  });

  it('recognises the removal prefix', () => {
    expect(tokenAt('vim -pp', 7)).toEqual({ start: 4, end: 7, word: 'pp', remove: true });
    expect(tokenAt('-', 1)).toEqual({ start: 0, end: 1, word: '', remove: true });
  });

  it('treats spaces, new lines and commas as separators', () => {
    expect(tokenAt('a,bcd\nefg', 5)).toMatchObject({ start: 2, end: 5, word: 'bcd' });
    expect(tokenAt('a，bcd', 5)).toMatchObject({ start: 2, word: 'bcd' });
    expect(tokenAt('vim ', 4)).toEqual({ start: 4, end: 4, word: '', remove: false });
  });

  it('clamps an out-of-range caret', () => {
    expect(tokenAt('vim', 99)).toMatchObject({ start: 0, end: 3, word: 'vim' });
    expect(tokenAt('vim', -5)).toMatchObject({ start: 0, end: 3, word: 'vim' });
  });
});

describe('suggestPackages', () => {
  const table = buildNameTable([
    'luci-app-ttyd',
    'ttyd',
    'luci-i18n-ttyd-zh-cn',
    'tty-utils',
    'UDPspeeder',
    'kmod-usb-acm',
    'luci-app-upnp',
    'tcpdump',
  ]);

  it('puts prefix matches before substring matches, each in order', () => {
    expect(suggestPackages(table, 'tty')).toEqual(['tty-utils', 'ttyd', 'luci-app-ttyd', 'luci-i18n-ttyd-zh-cn']);
  });

  it('respects the limit', () => {
    expect(suggestPackages(table, 'tty', 2)).toEqual(['tty-utils', 'ttyd']);
    expect(suggestPackages(table, 'tty', 3)).toEqual(['tty-utils', 'ttyd', 'luci-app-ttyd']);
    expect(suggestPackages(table, 'tty', 0)).toEqual([]);
  });

  it('ignores case and keeps the original spelling', () => {
    expect(suggestPackages(table, 'udp')).toEqual(['UDPspeeder']);
    expect(suggestPackages(table, 'UPNP')).toEqual(['luci-app-upnp']);
  });

  it('does not offer the exact word that was typed', () => {
    expect(suggestPackages(table, 'ttyd')).toEqual(['luci-app-ttyd', 'luci-i18n-ttyd-zh-cn']);
    expect(suggestPackages(table, 'tcpdump')).toEqual([]);
  });

  it('returns nothing for an empty query or no match', () => {
    expect(suggestPackages(table, '')).toEqual([]);
    expect(suggestPackages(table, 'zzz')).toEqual([]);
  });

  it('stays fast and correct on a large index', () => {
    const names: string[] = [];
    for (let i = 0; i < 20000; i++) names.push(`pkg-${String(i).padStart(5, '0')}`);
    names.push('luci-app-needle', 'needle');
    const big = buildNameTable(names);
    const started = performance.now();
    for (let i = 0; i < 200; i++) suggestPackages(big, 'needle');
    expect(performance.now() - started).toBeLessThan(2000);
    expect(suggestPackages(big, 'needl')).toEqual(['needle', 'luci-app-needle']);
    expect(suggestPackages(big, 'pkg-0000')).toHaveLength(8);
  });
});

describe('applyCompletion', () => {
  it('replaces the word and puts the caret after a space', () => {
    const text = 'vim luci-app-tt';
    const result = applyCompletion(text, tokenAt(text, text.length), 'luci-app-ttyd');
    expect(result).toEqual({ text: 'vim luci-app-ttyd ', caret: 18 });
  });

  it('keeps the removal prefix', () => {
    const text = '-pp vim';
    const result = applyCompletion(text, tokenAt(text, 3), 'ppp-mod-pppoe');
    expect(result.text).toBe('-ppp-mod-pppoe vim');
    // 后面已经有空格时不再补，光标落在空格之后。
    expect(result.caret).toBe(15);
  });

  it('replaces the whole word when the caret is in its middle', () => {
    const text = 'aa luci-xyz bb';
    const result = applyCompletion(text, tokenAt(text, 6), 'luci-app-upnp');
    expect(result.text).toBe('aa luci-app-upnp bb');
  });
});
