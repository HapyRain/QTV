import { describe, expect, it } from 'vitest';
import {
  aggregateNormalized,
  classifySearchIntent,
  extractSeasonMeta,
  normalizeCategory,
  normalizeMediaTitle,
} from './search-intent';
import type { SearchResultItem } from './types';

let seq = 0;
function item(name: string, extra: Partial<SearchResultItem> = {}): SearchResultItem {
  seq += 1;
  return {
    sourceKey: `s${seq % 3}`,
    sourceName: `源${seq % 3}`,
    vodId: String(seq),
    name,
    ...extra,
  };
}

describe('normalizeMediaTitle', () => {
  it('统一冒号并剥离尾部画质标签', () => {
    expect(normalizeMediaTitle('  沙丘: 第二部 [HD] ')).toBe('沙丘：第二部');
    expect(normalizeMediaTitle('流浪地球2（国语）')).toBe('流浪地球2');
  });
});

describe('extractSeasonMeta', () => {
  it('识别中文季数', () => {
    expect(extractSeasonMeta('庆余年 第二季')).toEqual({ baseTitle: '庆余年', season: 2 });
  });

  it('识别英文与 Sxx 写法', () => {
    expect(extractSeasonMeta('The Bear Season 3')).toEqual({ baseTitle: 'The Bear', season: 3 });
    expect(extractSeasonMeta('Severance S02')).toEqual({ baseTitle: 'Severance', season: 2 });
  });
});

describe('normalizeCategory', () => {
  it('按分类与集数备注归类', () => {
    expect(normalizeCategory('国产剧')).toBe('剧集');
    expect(normalizeCategory('电影', '更新至12集')).toBe('剧集');
    expect(normalizeCategory('番剧')).toBe('动漫');
    expect(normalizeCategory('纪录片')).toBe('纪录片');
    expect(normalizeCategory('动作片')).toBe('电影');
  });
});

describe('aggregateNormalized', () => {
  it('空格差异不会产生重复卡', () => {
    const groups = aggregateNormalized([
      item('流浪 地球', { year: '2019' }),
      item('流浪地球', { year: '2019' }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].items).toHaveLength(2);
  });

  it('同名不同年份拆成独立卡片', () => {
    const groups = aggregateNormalized([
      item('沙丘', { year: '1984' }),
      item('沙丘', { year: '2021' }),
    ]);
    expect(groups).toHaveLength(2);
  });
});

describe('classifySearchIntent', () => {
  it('单组结果走独苗态', () => {
    const result = classifySearchIntent('沙丘', [item('沙丘', { year: '2021', typeName: '电影' })]);
    expect(result.archetype).toBe('single');
    expect(result.primary).toHaveLength(1);
  });

  it('同名多季走多季态并按季数排序', () => {
    const result = classifySearchIntent('庆余年', [
      item('庆余年 第二季', { year: '2024', typeName: '国产剧' }),
      item('庆余年 第一季', { year: '2019', typeName: '国产剧' }),
    ]);
    expect(result.archetype).toBe('multi-season');
    expect(result.primary.map((g) => g.season)).toEqual([1, 2]);
  });

  it('2 到 3 部不同作品走对比态', () => {
    const result = classifySearchIntent('沙丘', [
      item('沙丘', { year: '2021', typeName: '电影' }),
      item('沙丘2', { year: '2024', typeName: '电影' }),
      item('沙丘之子', { year: '2003', typeName: '电影' }),
    ]);
    expect(result.archetype).toBe('compare');
    expect(result.primary).toHaveLength(3);
  });

  it('四部以上走合集态', () => {
    const result = classifySearchIntent(
      '复仇者联盟',
      ['1', '2', '3', '4', '5'].map((n) => item(`复仇者联盟${n}`, { year: String(2011 + Number(n)), typeName: '电影' }))
    );
    expect(result.archetype).toBe('franchise');
    expect(result.primary).toHaveLength(5);
  });

  it('空结果不抛错', () => {
    expect(classifySearchIntent('不存在', []).primary).toEqual([]);
  });
});
