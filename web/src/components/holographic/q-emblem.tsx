'use client';

import type { VisualTheme } from '@/components/theme';

/**
 * QTV v2.0.0 光影 Q 核心图标（四套主题专属矢量造型，独立渐变 ID 零冲突）
 */
export function QEmblem({
  theme,
  size = 78,
  uid = 'main',
  className,
}: {
  theme: VisualTheme;
  size?: number;
  uid?: string;
  className?: string;
}) {
  if (theme === 'gemini') {
    const gid = `gemG-${uid}`;
    return (
      <svg width={size} height={size} viewBox="0 0 80 80" fill="none" className={className} aria-hidden="true">
        <defs>
          <linearGradient id={gid} x1="8%" y1="6%" x2="92%" y2="94%">
            <stop offset="0%" stopColor="#4285f4" />
            <stop offset="38%" stopColor="#8e75ff" />
            <stop offset="72%" stopColor="#ec4899" />
            <stop offset="100%" stopColor="#f59e0b" />
          </linearGradient>
        </defs>
        <circle cx="40" cy="40" r="34" fill="rgba(255,255,255,0.95)" stroke={`url(#${gid})`} strokeWidth="2.6" />
        <circle cx="40" cy="40" r="25" stroke="rgba(66,133,244,0.22)" strokeWidth="1" />
        <path d="M40 18 A22 22 0 1 0 56 56" stroke={`url(#${gid})`} strokeWidth="5.8" strokeLinecap="round" />
        <path d="M48 48 L61 61" stroke="#4285f4" strokeWidth="5.2" strokeLinecap="round" />
        <path
          d="M40 29 C40.8 36 44 39.2 51 40 C44 40.8 40.8 44 40 51 C39.2 44 36 40.8 29 40 C36 39.2 39.2 36 40 29 Z"
          fill={`url(#${gid})`}
        />
      </svg>
    );
  }

  if (theme === 'optical') {
    const gid = `optG-${uid}`;
    return (
      <svg width={size} height={size} viewBox="0 0 80 80" fill="none" className={className} aria-hidden="true">
        <defs>
          <radialGradient id={gid} cx="35%" cy="30%" r="70%">
            <stop offset="0%" stopColor="#fff8eb" />
            <stop offset="45%" stopColor="#f2b35e" />
            <stop offset="100%" stopColor="#6b4114" />
          </radialGradient>
        </defs>
        <circle cx="40" cy="40" r="34" fill="rgba(16,14,12,0.88)" stroke={`url(#${gid})`} strokeWidth="2.2" />
        <circle cx="40" cy="40" r="24" stroke="rgba(242,179,94,0.45)" strokeWidth="1" strokeDasharray="6 4" />
        <path d="M40 19 A21 21 0 1 0 55 55" stroke={`url(#${gid})`} strokeWidth="5.5" strokeLinecap="round" />
        <path d="M47 47 L61 61" stroke="#eef6ff" strokeWidth="5" strokeLinecap="round" />
        <circle cx="40" cy="40" r="5" fill="#f2b35e" />
      </svg>
    );
  }

  if (theme === 'liquid') {
    const gid = `liqG-${uid}`;
    return (
      <svg width={size} height={size} viewBox="0 0 80 80" fill="none" className={className} aria-hidden="true">
        <defs>
          <linearGradient id={gid} x1="10%" y1="0%" x2="90%" y2="100%">
            <stop offset="0%" stopColor="#38bdf8" />
            <stop offset="52%" stopColor="#818cf8" />
            <stop offset="100%" stopColor="#f472b6" />
          </linearGradient>
        </defs>
        <circle cx="40" cy="40" r="34" fill="rgba(10,16,34,0.78)" stroke={`url(#${gid})`} strokeWidth="2.5" />
        <ellipse
          cx="40"
          cy="40"
          rx="28"
          ry="15"
          transform="rotate(-24 40 40)"
          stroke="rgba(125,211,252,0.45)"
          strokeWidth="1.2"
        />
        <circle cx="38" cy="38" r="16" stroke={`url(#${gid})`} strokeWidth="6.5" />
        <path d="M48 48 L60 60" stroke="#f472b6" strokeWidth="6" strokeLinecap="round" />
        <circle cx="31" cy="29" r="3.5" fill="rgba(255,255,255,0.85)" />
      </svg>
    );
  }

  return (
    <svg width={size} height={size} viewBox="0 0 80 80" fill="none" className={className} aria-hidden="true">
      <polygon
        points="40,5 71,22 71,58 40,75 9,58 9,22"
        fill="rgba(16,17,21,0.95)"
        stroke="#ff5a1f"
        strokeWidth="2"
      />
      <circle cx="40" cy="40" r="22" stroke="rgba(255,255,255,0.2)" strokeWidth="1" strokeDasharray="2 4" />
      <path d="M40 22 A18 18 0 1 0 53 53" stroke="#f2f3f5" strokeWidth="5" strokeLinecap="square" />
      <path d="M46 46 L60 60" stroke="#ff5a1f" strokeWidth="5.5" strokeLinecap="square" />
      <rect x="37" y="37" width="6" height="6" fill="#ff5a1f" />
    </svg>
  );
}
