import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const ASSETS_DIR = path.join(ROOT_DIR, 'assets');

const USERNAME = process.env.GITHUB_USERNAME || 'Lemion1';
const TOKEN = process.env.GITHUB_TOKEN || '';

const LEVEL_MAP = {
  NONE: 0,
  FIRST_QUARTILE: 1,
  SECOND_QUARTILE: 2,
  THIRD_QUARTILE: 3,
  FOURTH_QUARTILE: 4,
};

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

async function fetchViaGraphQL(username, token) {
  const query = `
    query ($login: String!) {
      user(login: $login) {
        contributionsCollection {
          contributionCalendar {
            totalContributions
            weeks {
              contributionDays {
                date
                contributionCount
                contributionLevel
                weekday
              }
            }
          }
        }
      }
    }
  `;

  const response = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'Lemion1-Contrib-Plotter',
    },
    body: JSON.stringify({ query, variables: { login: username } }),
  });

  if (!response.ok) {
    throw new Error(`GraphQL HTTP ${response.status}`);
  }

  const payload = await response.json();
  const calendar = payload?.data?.user?.contributionsCollection?.contributionCalendar;
  if (!calendar || !Array.isArray(calendar.weeks)) {
    throw new Error('GraphQL payload missing contributionCalendar');
  }

  const days = [];
  for (const week of calendar.weeks) {
    for (const day of week.contributionDays || []) {
      days.push({
        date: day.date,
        count: day.contributionCount ?? 0,
        level: LEVEL_MAP[day.contributionLevel] ?? 0,
      });
    }
  }

  return {
    source: 'graphql',
    totalContributions: Number(calendar.totalContributions ?? 0),
    days,
  };
}

async function fetchViaPublicHtml(username) {
  const response = await fetch(`https://github.com/users/${encodeURIComponent(username)}/contributions`, {
    headers: {
      'User-Agent': 'Mozilla/5.0',
      Accept: 'text/html',
    },
  });

  if (!response.ok) {
    throw new Error(`Public contributions HTTP ${response.status}`);
  }

  const html = await response.text();

  let totalContributions = 0;
  const h2Match = html.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
  if (h2Match) {
    const cleanH2 = h2Match[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const numMatch = cleanH2.match(/([\d,]+)\s+contributions/i);
    if (numMatch) {
      totalContributions = Number.parseInt(numMatch[1].replace(/,/g, ''), 10) || 0;
    }
  }

  const dayMap = new Map();
  const tdRegex = /<td\b[^>]*>/gi;
  let tdMatch;
  while ((tdMatch = tdRegex.exec(html)) !== null) {
    const tag = tdMatch[0];
    const dateMatch = tag.match(/data-date="(\d{4}-\d{2}-\d{2})"/i);
    const levelMatch = tag.match(/data-level="([0-4])"/i);
    if (dateMatch && levelMatch) {
      dayMap.set(dateMatch[1], {
        date: dateMatch[1],
        count: null,
        level: Number.parseInt(levelMatch[1], 10),
      });
    }
  }

  const days = Array.from(dayMap.values());
  if (days.length === 0) {
    throw new Error('No contribution cells parsed from public HTML');
  }

  return {
    source: 'public-html',
    totalContributions,
    days,
  };
}

async function loadContributions(username, token) {
  if (token) {
    try {
      return await fetchViaGraphQL(username, token);
    } catch (err) {
      console.warn(`GraphQL fetch failed (${err.message}), falling back to public HTML...`);
    }
  }
  return await fetchViaPublicHtml(username);
}

function buildCalendarGrid(rawDays) {
  const deduped = new Map();
  for (const d of rawDays) {
    if (d && /^\d{4}-\d{2}-\d{2}$/.test(d.date)) {
      deduped.set(d.date, {
        date: d.date,
        count: d.count,
        level: Math.max(0, Math.min(4, Number(d.level) || 0)),
      });
    }
  }

  const sorted = Array.from(deduped.values()).sort((a, b) => a.date.localeCompare(b.date));
  let col = 0;
  const placed = sorted.map((d, index) => {
    const weekday = new Date(`${d.date}T00:00:00Z`).getUTCDay();
    if (index > 0 && weekday === 0) {
      col += 1;
    }
    return {
      ...d,
      weekday,
      rawCol: col,
    };
  });

  const maxRawCol = placed.length > 0 ? placed[placed.length - 1].rawCol : 0;
  const minRawCol = Math.max(0, maxRawCol - 52);
  const windowDays = placed
    .filter((d) => d.rawCol >= minRawCol)
    .map((d) => ({
      ...d,
      col: d.rawCol - minRawCol,
    }));

  return windowDays;
}

function buildSmoothTrailPath(points) {
  if (points.length < 2) {
    return '';
  }
  if (points.length === 2) {
    return `M ${points[0].x} ${points[0].y} L ${points[1].x} ${points[1].y}`;
  }

  const parts = [`M ${points[0].x} ${points[0].y}`];
  for (let i = 1; i < points.length - 1; i += 1) {
    const midX = ((points[i].x + points[i + 1].x) / 2).toFixed(1);
    const midY = ((points[i].y + points[i + 1].y) / 2).toFixed(1);
    parts.push(`Q ${points[i].x} ${points[i].y} ${midX} ${midY}`);
  }
  const last = points[points.length - 1];
  parts.push(`L ${last.x} ${last.y}`);
  return parts.join(' ');
}

const THEMES = {
  light: {
    id: 'light',
    bgStart: '#F8FAFC',
    bgEnd: '#EEF5F2',
    border: '#CBD5E1',
    ambient: '#059669',
    ambientOpacity: '0.09',
    gridStroke: '#94A3B8',
    gridOpacity: '0.13',
    titleColor: '#065F46',
    subtitleColor: '#334155',
    mutedColor: '#475569',
    pulseStroke: '#059669',
    dotFill: '#065F46',
    idleDot: '#CBD5E1',
    trailStroke: '#059669',
    trailOpacity: '0.58',
    sparkGlow: '#059669',
    sparkCore: '#047857',
    sparkCenter: '#ECFDF5',
    levels: {
      1: { fill: '#6EE7B7', stroke: '#059669' },
      2: { fill: '#34D399', stroke: '#059669' },
      3: { fill: '#10B981', stroke: '#047857' },
      4: { fill: '#047857', stroke: '#065F46' },
    },
  },
  dark: {
    id: 'dark',
    bgStart: '#070D19',
    bgEnd: '#0D1829',
    border: '#334155',
    ambient: '#34D399',
    ambientOpacity: '0.12',
    gridStroke: '#94A3B8',
    gridOpacity: '0.09',
    titleColor: '#34D399',
    subtitleColor: '#CBD5E1',
    mutedColor: '#94A3B8',
    pulseStroke: '#34D399',
    dotFill: '#34D399',
    idleDot: '#1E293B',
    trailStroke: '#34D399',
    trailOpacity: '0.62',
    sparkGlow: '#34D399',
    sparkCore: '#34D399',
    sparkCenter: '#FFFFFF',
    levels: {
      1: { fill: '#065F46', stroke: '#10B981' },
      2: { fill: '#047857', stroke: '#34D399' },
      3: { fill: '#10B981', stroke: '#6EE7B7' },
      4: { fill: '#34D399', stroke: '#A7F3D0' },
    },
  },
};

const TILE_SPECS = {
  1: { size: 8, rx: 4 },
  2: { size: 10, rx: 3.5 },
  3: { size: 12, rx: 3.5 },
  4: { size: 13, rx: 4 },
};

function renderContribSvg(theme, calendarDays, meta) {
  const originX = 64;
  const stepX = 16;
  const originY = 76;
  const stepY = 16;

  const activeDays = calendarDays.filter((d) => d.level > 0);
  const activePoints = activeDays.map((d) => ({
    ...d,
    x: originX + d.col * stepX,
    y: originY + d.weekday * stepY,
  }));

  const monthLabels = [];
  const firstDayByCol = new Map();
  for (const d of calendarDays) {
    if (!firstDayByCol.has(d.col)) {
      firstDayByCol.set(d.col, d);
    }
  }
  let lastMonth = -1;
  let lastLabelCol = -10;
  const cols = Array.from(firstDayByCol.keys()).sort((a, b) => a - b);
  for (const col of cols) {
    const first = firstDayByCol.get(col);
    const month = new Date(`${first.date}T00:00:00Z`).getUTCMonth();
    if (month !== lastMonth) {
      if (col - lastLabelCol >= 3 && col <= 50) {
        monthLabels.push({ x: originX + col * stepX, label: MONTHS_SHORT[month] });
        lastLabelCol = col;
      }
      lastMonth = month;
    }
  }

  const idleCircles = [];
  const activeTiles = [];
  const peakRings = [];
  let peakIndex = 0;

  for (const d of calendarDays) {
    const cx = originX + d.col * stepX;
    const cy = originY + d.weekday * stepY;

    if (d.level === 0) {
      idleCircles.push(`      <circle cx="${cx}" cy="${cy}" r="1.75" fill="${theme.idleDot}" />`);
    } else {
      const spec = TILE_SPECS[d.level];
      const style = theme.levels[d.level];
      const half = spec.size / 2;
      const x = (cx - half).toFixed(1).replace(/\.0$/, '');
      const y = (cy - half).toFixed(1).replace(/\.0$/, '');
      const titleText = `${d.date}: level ${d.level}`;
      activeTiles.push(
        `      <rect x="${x}" y="${y}" width="${spec.size}" height="${spec.size}" rx="${spec.rx}" fill="${style.fill}" stroke="${style.stroke}" stroke-width="1"><title>${escapeXml(titleText)}</title></rect>`
      );

      if (d.level === 4) {
        const delay = (peakIndex * 0.35).toFixed(2);
        peakRings.push(
          `      <rect class="peak-ring" x="${cx - 6.5}" y="${cy - 6.5}" width="13" height="13" rx="4" fill="none" stroke="${theme.pulseStroke}" stroke-width="1.2" style="transform-origin: ${cx}px ${cy}px; animation-delay: ${delay}s;" />`
        );
        peakIndex += 1;
      }
    }
  }

  const trailPath = buildSmoothTrailPath(activePoints);
  let trailSection = '';
  if (activePoints.length >= 2 && trailPath) {
    trailSection = `
    <path class="trail-path" d="${trailPath}" fill="none" stroke="${theme.trailStroke}" stroke-opacity="${theme.trailOpacity}" stroke-width="1.5" stroke-linecap="round" stroke-dasharray="4 4" />
    <g class="plotter-head">
      <circle cx="0" cy="0" r="7.5" fill="${theme.sparkGlow}" fill-opacity="0.28" />
      <circle cx="0" cy="0" r="3.8" fill="${theme.sparkCore}" />
      <circle cx="0" cy="0" r="1.5" fill="${theme.sparkCenter}" />
      <animateMotion path="${trailPath}" dur="8.5s" repeatCount="indefinite" calcMode="linear" />
    </g>`;
  } else if (activePoints.length === 1) {
    const p = activePoints[0];
    trailSection = `
    <circle class="pulse-ring" cx="${p.x}" cy="${p.y}" r="5" fill="none" stroke="${theme.pulseStroke}" stroke-width="1.5" style="transform-origin: ${p.x}px ${p.y}px;" />`;
  } else {
    trailSection = `
    <text x="480" y="132" text-anchor="middle" fill="${theme.mutedColor}" font-size="11.5" font-family="'Cascadia Code', 'JetBrains Mono', Consolas, ui-monospace, monospace">No public contributions recorded in this 12-month window.</text>`;
  }

  const summaryText = `${meta.totalContributions} contributions · ${activeDays.length} active days (12m)`;
  const footerText = `Synced from github.com/${meta.username} · Updated ${meta.updatedDate}`;
  const sansStack = "'Segoe UI', -apple-system, BlinkMacSystemFont, 'Helvetica Neue', Arial, sans-serif";
  const monoStack = "'Cascadia Code', 'JetBrains Mono', Consolas, ui-monospace, monospace";
  const serifStack = "Georgia, 'Times New Roman', serif";

  return `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="232" viewBox="0 0 960 232" role="img" aria-labelledby="contrib-${theme.id}-title contrib-${theme.id}-desc">
  <title id="contrib-${theme.id}-title">${escapeXml(meta.username)} Contribution Plotter (${theme.id} mode)</title>
  <desc id="contrib-${theme.id}-desc">${escapeXml(summaryText)}. Real GitHub contribution intensity plotted across the last 12 months.</desc>
  <style><![CDATA[
    .pulse-ring {
      animation: pulseBeat 2.4s ease-out infinite;
    }
    .pulse-header {
      transform-origin: 41px 32px;
    }
    .peak-ring {
      animation: peakPulse 2.8s ease-out infinite;
    }
    .trail-path {
      animation: dashFlow 1.8s linear infinite;
    }
    @keyframes pulseBeat {
      0% {
        transform: scale(1);
        opacity: 0.72;
      }
      70% {
        transform: scale(2.8);
        opacity: 0;
      }
      100% {
        transform: scale(2.8);
        opacity: 0;
      }
    }
    @keyframes peakPulse {
      0% {
        transform: scale(1);
        opacity: 0.68;
      }
      75% {
        transform: scale(1.65);
        opacity: 0;
      }
      100% {
        transform: scale(1.65);
        opacity: 0;
      }
    }
    @keyframes dashFlow {
      from {
        stroke-dashoffset: 16;
      }
      to {
        stroke-dashoffset: 0;
      }
    }
    @media (prefers-reduced-motion: reduce) {
      .pulse-ring,
      .peak-ring,
      .trail-path {
        animation: none !important;
      }
      .pulse-ring,
      .peak-ring {
        opacity: 0 !important;
      }
      .plotter-head {
        display: none !important;
      }
    }
  ]]></style>
  <defs>
    <linearGradient id="contrib-bg-${theme.id}" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${theme.bgStart}" />
      <stop offset="100%" stop-color="${theme.bgEnd}" />
    </linearGradient>
    <radialGradient id="contrib-ambient-${theme.id}" cx="86%" cy="18%" r="48%">
      <stop offset="0%" stop-color="${theme.ambient}" stop-opacity="${theme.ambientOpacity}" />
      <stop offset="100%" stop-color="${theme.ambient}" stop-opacity="0" />
    </radialGradient>
    <pattern id="contrib-grid-${theme.id}" width="32" height="32" patternUnits="userSpaceOnUse">
      <path d="M 32 0 L 0 0 0 32" fill="none" stroke="${theme.gridStroke}" stroke-opacity="${theme.gridOpacity}" stroke-width="1" />
    </pattern>
    <clipPath id="contrib-clip-${theme.id}">
      <rect x="1" y="1" width="958" height="230" rx="16" />
    </clipPath>
  </defs>

  <g clip-path="url(#contrib-clip-${theme.id})">
    <rect x="0" y="0" width="960" height="232" fill="url(#contrib-bg-${theme.id})" />
    <rect x="0" y="0" width="960" height="232" fill="url(#contrib-grid-${theme.id})" />
    <rect x="0" y="0" width="960" height="232" fill="url(#contrib-ambient-${theme.id})" />

    <circle class="pulse-ring pulse-header" cx="41" cy="32" r="3.5" fill="none" stroke="${theme.pulseStroke}" stroke-width="1.5" />
    <circle cx="41" cy="32" r="3.5" fill="${theme.dotFill}" />
    <text x="54" y="36" fill="${theme.titleColor}" font-size="11.5" font-weight="700" letter-spacing="0.8" font-family="${monoStack}">CONTRIBUTION PLOTTER</text>
    <text x="220" y="36" fill="${theme.subtitleColor}" font-size="13.5" font-style="italic" font-family="${serifStack}">/ Real GitHub activity trail</text>
    <text x="924" y="36" text-anchor="end" fill="${theme.mutedColor}" font-size="11.5" font-weight="500" font-family="${monoStack}">${escapeXml(summaryText)}</text>

    <g fill="${theme.mutedColor}" font-size="10" font-weight="500" font-family="${monoStack}">
${monthLabels.map((m) => `      <text x="${m.x}" y="62">${escapeXml(m.label)}</text>`).join('\n')}
      <text x="36" y="${originY + 1 * stepY + 3}">Mon</text>
      <text x="36" y="${originY + 3 * stepY + 3}">Wed</text>
      <text x="36" y="${originY + 5 * stepY + 3}">Fri</text>
    </g>

    <g>
${idleCircles.join('\n')}
    </g>
${trailSection}
    <g>
${peakRings.join('\n')}
${activeTiles.join('\n')}
    </g>

    <text x="36" y="208" fill="${theme.mutedColor}" font-size="10.5" font-weight="500" font-family="${monoStack}">${escapeXml(footerText)}</text>

    <g font-size="10" font-weight="500" font-family="${monoStack}" fill="${theme.mutedColor}">
      <circle cx="674" cy="204" r="1.75" fill="${theme.idleDot}" />
      <text x="682" y="208">Idle</text>

      <text x="718" y="208">Less</text>
      <rect x="750" y="200" width="8" height="8" rx="4" fill="${theme.levels[1].fill}" stroke="${theme.levels[1].stroke}" stroke-width="1" />
      <rect x="765" y="199" width="10" height="10" rx="3.5" fill="${theme.levels[2].fill}" stroke="${theme.levels[2].stroke}" stroke-width="1" />
      <rect x="782" y="198" width="12" height="12" rx="3.5" fill="${theme.levels[3].fill}" stroke="${theme.levels[3].stroke}" stroke-width="1" />
      <rect x="800.5" y="197.5" width="13" height="13" rx="4" fill="${theme.levels[4].fill}" stroke="${theme.levels[4].stroke}" stroke-width="1" />
      <text x="820" y="208">More</text>

      <line x1="858" y1="204" x2="880" y2="204" stroke="${theme.trailStroke}" stroke-width="1.5" stroke-dasharray="3 3" />
      <circle cx="882" cy="204" r="2.5" fill="${theme.sparkCore}" />
      <text x="890" y="208">Trail</text>
    </g>
  </g>

  <rect x="1" y="1" width="958" height="230" rx="16" fill="none" stroke="${theme.border}" stroke-width="1" />
</svg>
`;
}

async function main() {
  const data = await loadContributions(USERNAME, TOKEN);
  const calendarDays = buildCalendarGrid(data.days);
  const activeCount = calendarDays.filter((d) => d.level > 0).length;
  const updatedDate = new Date().toISOString().slice(0, 10);

  const meta = {
    username: USERNAME,
    totalContributions: data.totalContributions,
    updatedDate,
  };

  fs.mkdirSync(ASSETS_DIR, { recursive: true });
  const lightPath = path.join(ASSETS_DIR, 'contrib-light.svg');
  const darkPath = path.join(ASSETS_DIR, 'contrib-dark.svg');

  fs.writeFileSync(lightPath, renderContribSvg(THEMES.light, calendarDays, meta), 'utf8');
  fs.writeFileSync(darkPath, renderContribSvg(THEMES.dark, calendarDays, meta), 'utf8');

  console.log(
    `Generated contribution SVGs from ${data.source}: ${data.totalContributions} contributions, ${activeCount} active days across ${calendarDays.length} days.`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
