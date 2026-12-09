import { gunzipSync } from 'node:zlib';
import type { EpgProgram } from './types';

/**
 * XMLTV 节目单解析（v2.0 算法优化版）：
 * - currentAndNext 采用二分查找定位当前/下一节目，O(N) → O(log N)。
 */

const PROGRAMME_RE = /<programme\s+([^>]*?)\/>|<programme\s+([^>]*?)>([\s\S]*?)<\/programme>/g;
const ATTR_RE = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
const TITLE_RE = /<title(?:\s[^>]*)?>([\s\S]*?)<\/title>/i;
const DESC_RE = /<desc(?:\s[^>]*)?>([\s\S]*?)<\/desc>/i;

const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;

function safeCodePoint(n: number): string {
  return Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
}

function decodeXmlText(raw: string): string {
  let text = raw.trim();
  const cdata = text.match(/^<!\[CDATA\[([\s\S]*)\]\]>$/);
  if (cdata) text = cdata[1];
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => safeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => safeCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

export function parseXmltvTime(raw: string): number {
  const m = raw
    .trim()
    .match(/^(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?(\d{2})?(?:\.(\d{1,3}))?(?:\s*([+-])(\d{2})(\d{2})|Z)?$/);
  if (!m) return NaN;
  const [, y, mo, d, h, mi, s, frac, sign, tzh, tzm] = m;
  const utcMs = Date.UTC(
    +y,
    +mo - 1,
    +d,
    +(h || 0),
    +(mi || 0),
    +(s || 0),
    frac ? +(frac.padEnd(3, '0')) : 0
  );
  if (!sign) return utcMs;
  const offsetMin = (+tzh) * 60 + (+tzm);
  const offsetMs = offsetMin * 60 * 1000 * (sign === '-' ? -1 : 1);
  return utcMs - offsetMs;
}

function extractAttrs(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  ATTR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ATTR_RE.exec(attrText))) attrs[m[1].toLowerCase()] = m[2];
  return attrs;
}

const MAX_XMLTV_BYTES = 64 * 1024 * 1024;

export function parseXmltv(
  content: string | Buffer,
  windowMs: number = DEFAULT_WINDOW_MS,
  now: number = Date.now()
): Map<string, EpgProgram[]> {
  let text: string;
  if (Buffer.isBuffer(content)) {
    text =
      content.length >= 2 && content[0] === 0x1f && content[1] === 0x8b
        ? gunzipSync(content, { maxOutputLength: MAX_XMLTV_BYTES }).toString('utf8')
        : content.toString('utf8');
  } else {
    text = content;
  }

  const result = new Map<string, EpgProgram[]>();
  const windowEnd = now + windowMs;

  PROGRAMME_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PROGRAMME_RE.exec(text))) {
    const attrText = m[1] ?? m[2] ?? '';
    const inner = m[3] ?? '';
    const attrs = extractAttrs(attrText);
    const channelId = attrs['channel']?.trim();
    if (!channelId) continue;
    const start = parseXmltvTime(attrs['start'] || '');
    const stop = parseXmltvTime(attrs['stop'] || '');
    if (!Number.isFinite(start) || !Number.isFinite(stop)) continue;
    if (stop <= now || start >= windowEnd) continue;

    const titleMatch = inner.match(TITLE_RE);
    const descMatch = inner.match(DESC_RE);
    const program: EpgProgram = {
      channelId,
      start,
      stop,
      title: titleMatch ? decodeXmlText(titleMatch[1]) : '',
    };
    if (descMatch) program.desc = decodeXmlText(descMatch[1]);
    if (!program.title) continue;

    const list = result.get(channelId);
    if (list) list.push(program);
    else result.set(channelId, [program]);
  }

  for (const list of result.values()) list.sort((a, b) => a.start - b.start);
  return result;
}

/** 二分查找当前正在播出的节目与下一个节目（programs 已按 start 升序） */
export function currentAndNext(
  programs: EpgProgram[],
  at: number = Date.now()
): { current?: EpgProgram; next?: EpgProgram } {
  const n = programs.length;
  if (n === 0) return {};

  // 找到第一个 start > at 的位置 upper（O(log N)）
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (programs[mid].start <= at) lo = mid + 1;
    else hi = mid;
  }
  const next = lo < n ? programs[lo] : undefined;

  // 在 [0, lo - 1] 中逆向找到最后一个 stop > at 的重叠/当前节目（与原语义「取最后一个命中者」完全一致）
  let current: EpgProgram | undefined;
  for (let i = lo - 1; i >= 0; i--) {
    if (programs[i].stop > at) {
      current = programs[i];
      break;
    }
  }
  return { current, next };
}
