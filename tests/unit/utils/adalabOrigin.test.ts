import { describe, it, expect } from 'vitest';
import { isAdalabUrl, isAdalabLocation } from '@/shared/utils/adalabOrigin';

describe('adalab origin checks', () => {
  it('accepts the production web app over https', () => {
    expect(isAdalabUrl('https://study.adalabtech.com/', false)).toBe(true);
    expect(isAdalabUrl('https://study.adalabtech.com/tasks?x=1', false)).toBe(
      true
    );
  });

  it('rejects http and look-alike hosts', () => {
    expect(isAdalabUrl('http://study.adalabtech.com/', false)).toBe(false);
    expect(
      isAdalabUrl('https://study.adalabtech.com.evil.example/', false)
    ).toBe(false);
    expect(
      isAdalabUrl('https://evil.example/?study.adalabtech.com', false)
    ).toBe(false);
    expect(isAdalabUrl('https://adalabtech.com/', false)).toBe(false);
  });

  it('trusts localhost:5173 only in dev builds', () => {
    expect(isAdalabUrl('http://localhost:5173/', false)).toBe(false);
    expect(isAdalabUrl('http://127.0.0.1:5173/', false)).toBe(false);
    expect(isAdalabUrl('http://localhost:5173/', true)).toBe(true);
    expect(isAdalabUrl('http://localhost:3000/', true)).toBe(false);
  });

  it('handles missing or malformed urls', () => {
    expect(isAdalabUrl(undefined, true)).toBe(false);
    expect(isAdalabUrl('', true)).toBe(false);
    expect(isAdalabUrl('not a url', true)).toBe(false);
  });

  it('works with location-like objects', () => {
    expect(
      isAdalabLocation(
        { protocol: 'https:', hostname: 'study.adalabtech.com', port: '' },
        false
      )
    ).toBe(true);
  });
});
