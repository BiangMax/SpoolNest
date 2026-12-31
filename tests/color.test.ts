import { describe, it, expect } from 'vitest';
import { normalizeHexColor } from '../apps/web/src/lib/color';

describe('颜色代码归一化（色块展示）', () => {
  it('接受六位与三位十六进制并输出可安全绑定的小写色值', () => {
    expect(normalizeHexColor('#BCBCBC')).toBe('#bcbcbc');
    expect(normalizeHexColor(' 2fA045 ')).toBe('#2fa045');
    expect(normalizeHexColor('#f0a')).toBe('#ff00aa');
  });
  it('缺失或无效颜色返回 null，由占位色块显示', () => {
    expect(normalizeHexColor(undefined)).toBeNull();
    expect(normalizeHexColor(null)).toBeNull();
    expect(normalizeHexColor('')).toBeNull();
    expect(normalizeHexColor('#12')).toBeNull();
    expect(normalizeHexColor('#GGGGGG')).toBeNull();
    expect(normalizeHexColor('red')).toBeNull();
    expect(normalizeHexColor('url(javascript:alert(1))')).toBeNull();
  });
});
