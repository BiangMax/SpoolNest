import { describe, expect, it } from 'vitest';
import { formatJobDisplayName, projectTitleFromRaw } from '../packages/shared/src';

describe('projectTitleFromRaw', () => {
  it('优先取 synDesignTitle，回退 designTitle', () => {
    expect(projectTitleFromRaw({ synDesignTitle: '极简Xbox手柄支架', designTitle: '备用' })).toBe(
      '极简Xbox手柄支架',
    );
    expect(projectTitleFromRaw({ synDesignTitle: '  ', designTitle: '高达模型xxx' })).toBe(
      '高达模型xxx',
    );
  });

  it('缺失或结构异常时返回 null', () => {
    expect(projectTitleFromRaw(null)).toBeNull();
    expect(projectTitleFromRaw(undefined)).toBeNull();
    expect(projectTitleFromRaw('text')).toBeNull();
    expect(projectTitleFromRaw([1])).toBeNull();
    expect(projectTitleFromRaw({ designTitle: '   ' })).toBeNull();
    expect(projectTitleFromRaw({ designTitle: 123 })).toBeNull();
    expect(projectTitleFromRaw({ synDesignTitle: '装甲' })).toBe('装甲');
  });
});

describe('formatJobDisplayName', () => {
  it('按「模型名称 [项目名称]」拼接', () => {
    expect(formatJobDisplayName('stand_no_feet', '极简Xbox手柄支架')).toBe(
      'stand_no_feet [极简Xbox手柄支架]',
    );
    expect(formatJobDisplayName('装甲', '高达模型xxx')).toBe('装甲 [高达模型xxx]');
  });

  it('无项目名称时保持原名', () => {
    expect(formatJobDisplayName('stand_no_feet', null)).toBe('stand_no_feet');
    expect(formatJobDisplayName('stand_no_feet', '  ')).toBe('stand_no_feet');
    expect(formatJobDisplayName('stand_no_feet', undefined)).toBe('stand_no_feet');
  });

  it('已包含相同后缀时不重复追加', () => {
    expect(formatJobDisplayName('stand_no_feet [极简Xbox手柄支架]', '极简Xbox手柄支架')).toBe(
      'stand_no_feet [极简Xbox手柄支架]',
    );
  });

  it('项目名与模型名相同时不追加，避免 "X [X]" 冗余', () => {
    expect(formatJobDisplayName('装甲', '装甲')).toBe('装甲');
    expect(formatJobDisplayName('装甲', ' 装甲 ')).toBe('装甲');
  });
});
