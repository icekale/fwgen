import { describe, expect, it } from 'vitest';
import { randomSalt, sha512crypt } from '../src/sha512crypt';

// 测试向量来自 Ulrich Drepper 的 SHA-crypt 规范。
describe('sha512crypt', () => {
  it('matches the reference vector with default rounds', () => {
    expect(sha512crypt('Hello world!', 'saltstring')).toBe(
      '$6$saltstring$svn8UoSVapNtMuq1ukKS4tPQd8iKwSMHWjl/O817G3uBnIFNjnQJuesI68u4OTLiBFdcbYEdFCoEOfaS35inz1',
    );
  });

  it('accepts a $6$ prefixed salt', () => {
    expect(sha512crypt('Hello world!', '$6$saltstring')).toBe(
      '$6$saltstring$svn8UoSVapNtMuq1ukKS4tPQd8iKwSMHWjl/O817G3uBnIFNjnQJuesI68u4OTLiBFdcbYEdFCoEOfaS35inz1',
    );
  });

  it('matches the reference vector with rounds=10000 and truncates the salt to 16 chars', () => {
    const expected =
      '$6$rounds=10000$saltstringsaltst$OW1/O6BYHV6BcXZu8QVeXbDWra3Oeqh0sbHbbMCVNSnCM/UrjmM0Dp8vOuZeHBy/YTBmSK6H9qs/y3RnOaw5v.';
    expect(sha512crypt('Hello world!', 'saltstringsaltstring', 10000)).toBe(expected);
    expect(sha512crypt('Hello world!', '$6$rounds=10000$saltstringsaltstring')).toBe(expected);
  });

  it('matches the reference vector with an explicit rounds=5000', () => {
    expect(sha512crypt('This is just a test', '$6$rounds=5000$toolongsaltstring')).toBe(
      '$6$rounds=5000$toolongsaltstrin$lQ8jolhgVRVhY4b5pZKaysCLi0QBxGoNeKQzQ3glMhwllF7oGDZxUhx1yxdYcz/e1JSbq3y6JMxxl8audkUEm0',
    );
  });

  it('matches the reference vector for a password longer than one digest block', () => {
    expect(
      sha512crypt(
        'a very much longer text to encrypt.  This one even stretches over morethan one line.',
        '$6$rounds=1400$anotherlongsaltstring',
      ),
    ).toBe(
      '$6$rounds=1400$anotherlongsalts$POfYwTEok97VWcjxIiSOjiykti.o/pQs.wPvMxQ6Fm7I6IoYN3CmLs66x9t0oSwbtEW7o7UmJEiDwGqd8p4ur1',
    );
  });

  it('handles non-ASCII passwords as UTF-8 and is deterministic', () => {
    const a = sha512crypt('密码pässwörd', 'abcdefgh');
    expect(a).toBe(sha512crypt('密码pässwörd', 'abcdefgh'));
    expect(a).toMatch(/^\$6\$abcdefgh\$[./0-9A-Za-z]{86}$/);
    expect(a).not.toBe(sha512crypt('密码passwörd', 'abcdefgh'));
  });

  it('generates 16-character salts from the crypt alphabet', () => {
    const salt = randomSalt();
    expect(salt).toMatch(/^[./0-9A-Za-z]{16}$/);
    expect(randomSalt()).not.toBe(salt);
  });
});
