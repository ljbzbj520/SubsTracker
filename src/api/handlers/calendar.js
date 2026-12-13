// @ts-check
/**
 * 私有 iCalendar (.ics) 订阅源
 *
 * GET /api/calendar.ics?token=<CALENDAR_TOKEN>
 *
 * 特性：
 * - 使用 constantTimeEqual 校验私有 token，无需登录 Cookie，可直接添加到 Apple/Google/Outlook 日历
 * - 导出全部活跃订阅的到期全天事件，并附带金额、周期、备注、管理链接及提前 1 天提醒
 */
import { constantTimeEqual } from '../../core/auth.js';
import { formatAmount } from '../../core/currency-format.js';
import { formatDateInputInTimezone } from '../../core/time.js';
import * as subRepo from '../../data/subscriptions.repo.js';

/**
 * RFC 5545 文本转义
 * @param {string} value
 * @returns {string}
 */
function escapeIcsText(value) {
  return String(value == null ? '' : value)
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

/**
 * 将 YYYY-MM-DD 转为 YYYYMMDD 及次日 YYYYMMDD（全天事件 DTEND 为排他次日）
 * @param {string} dateStr
 * @returns {{ start: string, end: string } | null}
 */
function toIcsAllDayPair(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || '').trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (Number.isNaN(dt.getTime())) return null;
  const next = new Date(dt.getTime() + 86400000);
  const fmt = (t) =>
    `${t.getUTCFullYear()}${String(t.getUTCMonth() + 1).padStart(2, '0')}${String(t.getUTCDate()).padStart(2, '0')}`;
  return { start: fmt(dt), end: fmt(next) };
}

/**
 * 生成 RFC 5545 UTC 时间戳 YYYYMMDDTHHMMSSZ
 * @param {Date} date
 * @returns {string}
 */
function toIcsTimestamp(date) {
  return (
    date.getUTCFullYear().toString().padStart(4, '0') +
    String(date.getUTCMonth() + 1).padStart(2, '0') +
    String(date.getUTCDate()).padStart(2, '0') +
    'T' +
    String(date.getUTCHours()).padStart(2, '0') +
    String(date.getUTCMinutes()).padStart(2, '0') +
    String(date.getUTCSeconds()).padStart(2, '0') +
    'Z'
  );
}

/**
 * 构建完整 .ics 文本
 * @param {Array<any>} subscriptions
 * @param {string} timezone
 * @param {Date} [now]
 * @returns {string}
 */
export function buildSubscriptionsIcs(subscriptions, timezone, now = new Date()) {
  const tz = timezone || 'Asia/Shanghai';
  const dtstamp = toIcsTimestamp(now);
  const unitMap = { day: '天', month: '月', year: '年' };

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//SubsTracker//Subscription Calendar//ZH',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-CALNAME:SubsTracker 订阅到期',
    `X-WR-TIMEZONE:${escapeIcsText(tz)}`,
    'REFRESH-INTERVAL;VALUE=DURATION:PT6H',
    'X-PUBLISHED-TTL:PT6H'
  ];

  const activeSubs = (Array.isArray(subscriptions) ? subscriptions : [])
    .filter((s) => s && s.isActive !== false && s.expiryDate)
    .sort((a, b) => new Date(a.expiryDate).getTime() - new Date(b.expiryDate).getTime());

  for (const sub of activeSubs) {
    const dateStr = formatDateInputInTimezone(sub.expiryDate, tz);
    const pair = toIcsAllDayPair(dateStr);
    if (!pair) continue;

    const amountText = formatAmount(sub.amount, sub.currency || 'CNY');
    const summary = amountText
      ? `【到期】${sub.name} (${amountText})`
      : `【到期】${sub.name}`;

    const descParts = [];
    if (sub.customType) descParts.push(`类型：${sub.customType}`);
    if (sub.category) descParts.push(`分类：${sub.category}`);
    if (sub.periodValue && sub.periodUnit) {
      descParts.push(`周期：每 ${sub.periodValue} ${unitMap[sub.periodUnit] || sub.periodUnit}`);
    }
    if (amountText) descParts.push(`金额：${amountText}`);
    descParts.push(`自动续订：${sub.autoRenew !== false ? '开启' : '关闭'}`);
    if (sub.manageUrl) descParts.push(`管理链接：${sub.manageUrl}`);
    if (sub.notes) descParts.push(`备注：${sub.notes}`);

    lines.push('BEGIN:VEVENT');
    lines.push(`UID:sub-${escapeIcsText(sub.id)}-${pair.start}@substracker`);
    lines.push(`DTSTAMP:${dtstamp}`);
    lines.push(`DTSTART;VALUE=DATE:${pair.start}`);
    lines.push(`DTEND;VALUE=DATE:${pair.end}`);
    lines.push(`SUMMARY:${escapeIcsText(summary)}`);
    lines.push(`DESCRIPTION:${escapeIcsText(descParts.join('\n'))}`);
    if (sub.manageUrl && /^https?:\/\//i.test(String(sub.manageUrl))) {
      lines.push(`URL:${String(sub.manageUrl).trim()}`);
    }
    lines.push('BEGIN:VALARM');
    lines.push('ACTION:DISPLAY');
    lines.push('TRIGGER:-P1D');
    lines.push(`DESCRIPTION:${escapeIcsText(summary)} 将于明天到期`);
    lines.push('END:VALARM');
    lines.push('END:VEVENT');
  }

  lines.push('END:VCALENDAR');
  return lines.join('\r\n') + '\r\n';
}

/**
 * GET /api/calendar.ics?token=...
 * @param {Request} request
 * @param {any} env
 * @param {any} config
 * @param {URL} url
 */
export async function handleCalendarIcs(request, env, config, url) {
  const configuredToken = typeof config?.CALENDAR_TOKEN === 'string' ? config.CALENDAR_TOKEN.trim() : '';
  const suppliedToken = (url.searchParams.get('token') || '').trim();

  if (!configuredToken || !suppliedToken || !(await constantTimeEqual(suppliedToken, configuredToken))) {
    return new Response('Unauthorized', {
      status: 401,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store'
      }
    });
  }

  const subscriptions = await subRepo.listAll(env);
  const ics = buildSubscriptionsIcs(subscriptions, config?.TIMEZONE || 'Asia/Shanghai');

  return new Response(ics, {
    status: 200,
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': 'inline; filename="substracker.ics"',
      'Cache-Control': 'private, max-age=900'
    }
  });
}
