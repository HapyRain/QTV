import type { AggregatedGroup } from '@/components/video-card';
import type { SearchResultItem } from '@/lib/types';
import { inferGroupRemarks } from '@/lib/remarks';

export type SearchArchetype = 'single' | 'multi-season' | 'compare' | 'franchise';

export type MediaCategory = '电影' | '剧集' | '动漫' | '综艺' | '纪录片';

export interface EnrichedGroup extends AggregatedGroup {
  baseTitle: string;
  season?: number;
  seasonLabel?: string;
  category: MediaCategory;
  area?: string;
  score: number;
  diffBadge?: string;
  eraLabel?: string;
  subSeries?: string;
}

export interface SearchIntentResult {
  archetype: SearchArchetype;
  primary: EnrichedGroup[];
  secondary: EnrichedGroup[];
  categories: Array<{ label: string; count: number }>;
  subFacets: Array<{ label: string; count: number }>;
}

const CN_NUM: Record<string, number> = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  十一: 11, 十二: 12, 十三: 13, 十四: 14, 十五: 15,
};

function parseCnOrDigit(raw: string): number | undefined {
  if (/^\d+$/.test(raw)) return Number(raw);
  return CN_NUM[raw];
}

/** 归一化片名：统一全角半角冒号、空格，剥离尾部画质/语言噪声标签 */
export function normalizeMediaTitle(raw: string): string {
  return (raw || '')
    .trim()
    .replace(/[：:·•\-—]+/g, '：')
    .replace(/\s*：\s*/g, '：')
    .replace(/\s+/g, ' ')
    .replace(/\s*[\[(（](?:HD|BD|TC|TS|4K|1080P|720P|国语|粤语|中字|双语|未删减|完整版)[\])）]\s*$/gi, '')
    .trim();
}

/** 提取季数与基底片名 */
export function extractSeasonMeta(title: string): { baseTitle: string; season?: number } {
  const norm = normalizeMediaTitle(title);
  const patterns: RegExp[] = [
    /[\s：]*第([一二三四五六七八九十\d]{1,3})季\s*$/,
    /[\s：]*Season\s*(\d{1,2})\s*$/i,
    /[\s：]*S0?(\d{1,2})\s*$/i,
  ];
  for (const re of patterns) {
    const m = re.exec(norm);
    if (m) {
      const season = parseCnOrDigit(m[1]);
      const base = norm.replace(re, '').trim();
      if (season && base) return { baseTitle: base, season };
    }
  }
  return { baseTitle: norm };
}

/** 归并 Apple CMS 分类为 5 大 C 端易懂形态 */
export function normalizeCategory(typeName?: string, remarks?: string): MediaCategory {
  const t = (typeName || '').toLowerCase();
  const r = (remarks || '').toLowerCase();
  if (/动漫|动画|番剧|anime/.test(t)) return '动漫';
  if (/综艺|真人秀|晚会|脱口秀/.test(t)) return '综艺';
  if (/纪录|记录|doc/.test(t)) return '纪录片';
  if (/剧|连续剧|美剧|韩剧|日剧|港剧|台剧|泰剧|短剧|tv/.test(t) || /第\d+集|全\d+集|更新至\d+/.test(r)) {
    return '剧集';
  }
  return '电影';
}

function yearNum(y?: string): number {
  const m = /(\d{4})/.exec(y || '');
  return m ? Number(m[1]) : 0;
}

function eraOf(y?: string): string | undefined {
  const n = yearNum(y);
  if (!n) return undefined;
  if (n >= 2020) return '2020年后';
  if (n >= 2010) return '2010年代';
  return '经典老片';
}

/** 归一化聚合：消除采集站空格/冒号差异导致的假重复卡 */
export function aggregateNormalized(list: SearchResultItem[]): AggregatedGroup[] {
  const byNorm = new Map<string, { displayName: string; items: SearchResultItem[] }>();
  for (const item of list) {
    const norm = normalizeMediaTitle(item.name || '');
    if (!norm) continue;
    const key = norm.toLowerCase().replace(/\s+/g, '');
    const bucket = byNorm.get(key);
    if (bucket) {
      bucket.items.push(item);
    } else {
      byNorm.set(key, { displayName: norm, items: [item] });
    }
  }

  const groups: AggregatedGroup[] = [];
  for (const { displayName, items } of byNorm.values()) {
    const years = [...new Set(items.map((i) => i.year).filter(Boolean))] as string[];
    if (years.length > 1) {
      for (const y of years) {
        const sub = items.filter((i) => i.year === y);
        groups.push({
          key: `${displayName}|${y}`,
          name: displayName,
          year: y,
          typeName: sub.find((i) => i.typeName)?.typeName,
          pic: sub.find((i) => i.pic)?.pic,
          remarks: inferGroupRemarks(sub.map((i) => i.remarks)),
          items: sub,
        });
      }
      const noYear = items.filter((i) => !i.year);
      if (noYear.length) {
        groups.push({
          key: `${displayName}|`,
          name: displayName,
          typeName: noYear.find((i) => i.typeName)?.typeName,
          pic: noYear.find((i) => i.pic)?.pic,
          remarks: inferGroupRemarks(noYear.map((i) => i.remarks)),
          items: noYear,
        });
      }
    } else {
      groups.push({
        key: `${displayName}|${years[0] ?? ''}`,
        name: displayName,
        year: years[0],
        typeName: items.find((i) => i.typeName)?.typeName,
        pic: items.find((i) => i.pic)?.pic,
        remarks: inferGroupRemarks(items.map((i) => i.remarks)),
        items,
      });
    }
  }
  return groups;
}

/**
 * 确定性四态搜索意图分类器（<2ms 纯本地运行，零外部依赖）：
 * 1. single（独苗）
 * 2. multi-season（同名多季）
 * 3. compare（2–3 部多版本 / 新老对比）
 * 4. franchise（≥4 部大 IP 合集 + 动态筛选气泡）
 */
export function classifySearchIntent(query: string, rawList: SearchResultItem[]): SearchIntentResult {
  const qNorm = normalizeMediaTitle(query).toLowerCase().replace(/\s+/g, '');
  const groups = aggregateNormalized(rawList);

  const enriched: EnrichedGroup[] = groups.map((g) => {
    const { baseTitle, season } = extractSeasonMeta(g.name);
    const baseKey = baseTitle.toLowerCase().replace(/\s+/g, '');
    const fullKey = g.name.toLowerCase().replace(/\s+/g, '');
    const category = normalizeCategory(g.typeName, g.remarks);
    const area = g.items.find((i) => i.area)?.area;

    let score = Math.min(g.items.length, 12) * 9;
    if (qNorm) {
      if (fullKey === qNorm || baseKey === qNorm) score += 110;
      else if (fullKey.startsWith(qNorm) || baseKey.startsWith(qNorm)) score += 65;
      else if (fullKey.includes(qNorm)) score += 32;
    }
    if (g.pic) score += 6;
    if (yearNum(g.year) >= 2020) score += 5;

    return {
      ...g,
      baseTitle,
      season,
      seasonLabel: season ? `第 ${season} 季${g.year ? ` · ${g.year}` : ''}` : g.year ? `${g.year} 版` : undefined,
      category,
      area,
      score,
      eraLabel: eraOf(g.year),
    };
  });

  enriched.sort((a, b) => b.score - a.score || b.items.length - a.items.length || yearNum(b.year) - yearNum(a.year));

  if (enriched.length === 0) {
    return { archetype: 'single', primary: [], secondary: [], categories: [], subFacets: [] };
  }

  // 1. 独苗判定：只有 1 个组，或第 1 名精确匹配且聚合源数碾压第 2 名（≥3 倍）
  const top = enriched[0];
  const topExact = qNorm && (top.baseTitle.toLowerCase().replace(/\s+/g, '') === qNorm || top.name.toLowerCase().replace(/\s+/g, '') === qNorm);
  if (enriched.length === 1) {
    return { archetype: 'single', primary: [top], secondary: [], categories: [], subFacets: [] };
  }

  // 2. 同名多季判定：检查与 top 同基底片名的多个季/不同年份剧集
  const topBaseKey = top.baseTitle.toLowerCase().replace(/\s+/g, '');
  const sameBase = enriched.filter((g) => g.baseTitle.toLowerCase().replace(/\s+/g, '') === topBaseKey);
  const distinctSeasons = new Set(sameBase.map((g) => g.season).filter(Boolean));
  const sameBaseAllSeries = sameBase.every((g) => g.category === '剧集' || g.category === '动漫' || g.category === '综艺');
  const distinctYears = new Set(sameBase.map((g) => g.year).filter(Boolean));

  if (sameBase.length >= 2 && (distinctSeasons.size >= 2 || (sameBaseAllSeries && distinctYears.size >= 2))) {
    const ordered = [...sameBase].sort((a, b) => (a.season ?? 0) - (b.season ?? 0) || yearNum(a.year) - yearNum(b.year));
    ordered.forEach((g, idx) => {
      if (!g.season) g.seasonLabel = g.year ? `第 ${idx + 1} 季 · ${g.year}` : `第 ${idx + 1} 季`;
    });
    const sameKeys = new Set(ordered.map((g) => g.key));
    const secondary = enriched.filter((g) => !sameKeys.has(g.key));
    return { archetype: 'multi-season', primary: ordered, secondary, categories: [], subFacets: [] };
  }

  // 精确独苗压制噪声（如 9 源正片 + 1 源无关花絮）
  if (topExact && top.items.length >= 3 && enriched[1].items.length * 3 <= top.items.length && enriched[1].score < top.score - 45) {
    return { archetype: 'single', primary: [top], secondary: enriched.slice(1), categories: [], subFacets: [] };
  }

  // 过滤明显低置信长尾，保留高相关主集合
  const highConf = enriched.filter((g, idx) => idx < 3 || g.score >= top.score - 65 || g.items.length >= 2);

  // 3. 2~3 部对比态（含同名新老版本自动徽章）
  if (highConf.length <= 3) {
    const years = highConf.map((g) => yearNum(g.year)).filter(Boolean);
    const maxY = years.length ? Math.max(...years) : 0;
    const minY = years.length ? Math.min(...years) : 0;
    const hasEraGap = maxY > 0 && minY > 0 && maxY - minY >= 3;

    highConf.forEach((g) => {
      const y = yearNum(g.year);
      if (hasEraGap && y === maxY) g.diffBadge = `${y} 新版`;
      else if (hasEraGap && y === minY) g.diffBadge = `${y} 经典版`;
      else if (g.year) g.diffBadge = `${g.year} · ${g.category}`;
      else g.diffBadge = g.category;
    });

    const pKeys = new Set(highConf.map((g) => g.key));
    return {
      archetype: 'compare',
      primary: highConf,
      secondary: enriched.filter((g) => !pKeys.has(g.key)),
      categories: [],
      subFacets: [],
    };
  }

  // 4. 大 IP 合集（≥4 部）+ 自动提取两排动态筛选气泡
  const catMap = new Map<MediaCategory, number>();
  for (const g of enriched) {
    catMap.set(g.category, (catMap.get(g.category) ?? 0) + 1);
  }
  const categories =
    catMap.size >= 2
      ? [{ label: '全部', count: enriched.length }, ...[...catMap.entries()].sort((a, b) => b[1] - a[1]).map(([label, count]) => ({ label, count }))]
      : [];

  // 子系列词频聚类 + 年代桶
  const wordCount = new Map<string, number>();
  for (const g of enriched) {
    const stripped = g.baseTitle
      .replace(new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '')
      .replace(/[：:\s\d]+/g, ' ')
      .trim();
    const tokens = stripped.split(/\s+/).filter((w) => w.length >= 2 && w.length <= 6);
    const seen = new Set<string>();
    for (const tk of tokens) {
      if (seen.has(tk)) continue;
      seen.add(tk);
      wordCount.set(tk, (wordCount.get(tk) ?? 0) + 1);
    }
  }
  const topWords = [...wordCount.entries()]
    .filter(([, c]) => c >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3);

  for (const g of enriched) {
    for (const [w] of topWords) {
      if (g.name.includes(w)) {
        g.subSeries = w;
        break;
      }
    }
  }

  const subFacetList: Array<{ label: string; count: number }> = [];
  for (const [w, c] of topWords) subFacetList.push({ label: w, count: c });

  const allYears = enriched.map((g) => yearNum(g.year)).filter(Boolean);
  if (allYears.length >= 2 && Math.max(...allYears) - Math.min(...allYears) >= 8) {
    for (const era of ['2020年后', '2010年代', '经典老片'] as const) {
      const cnt = enriched.filter((g) => g.eraLabel === era).length;
      if (cnt >= 1) subFacetList.push({ label: era, count: cnt });
    }
  }

  const subFacets = subFacetList.length >= 2 ? [{ label: '全部', count: enriched.length }, ...subFacetList] : [];

  return {
    archetype: 'franchise',
    primary: enriched,
    secondary: [],
    categories,
    subFacets,
  };
}
