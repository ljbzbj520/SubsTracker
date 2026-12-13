// @ts-check
/**
 * 私有 .ics 日历订阅源、/api/rates、manageUrl 安全校验与每月 1 号账单月报测试
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import app from '../../src/app.js';
import * as subRepo from '../../src/data/subscriptions.repo.js';
import { maybeSendMonthlyReport } from '../../src/services/scheduler.js';
import { getNowInTimezone } from '../../src/core/time.js';

async function clearKv() {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
}

async function seedConfigAndLogin(extra = {}) {
  await env.SUBSCRIPTIONS_KV.put(
    'config',
    JSON.stringify({
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'password',
      JWT_SECRET: 'cal-test-secret',
      TIMEZONE: 'Asia/Shanghai',
      ...extra
    })
  );
  const res = await app.request(
    '/api/login',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'password' })
    },
    env
  );
  return res.headers.get('Set-Cookie')?.split(';')[0] || '';
}

beforeEach(async () => {
  await clearKv();
  vi.stubGlobal('fetch', async () => ({ ok: false, status: 500 }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('GET /api/calendar.ics 私有日历订阅源', () => {
  it('未配置或 token 错误 → 401', async () => {
    await seedConfigAndLogin({ CALENDAR_TOKEN: '' });
    const r1 = await app.request('/api/calendar.ics?token=abc', {}, env);
    expect(r1.status).toBe(401);

    await seedConfigAndLogin({ CALENDAR_TOKEN: 'secret-cal-token' });
    const r2 = await app.request('/api/calendar.ics?token=wrong', {}, env);
    expect(r2.status).toBe(401);
  });

  it('有效 token → 输出 RFC 5545 活跃订阅事件并排除停用项', async () => {
    await seedConfigAndLogin({ CALENDAR_TOKEN: 'secret-cal-token' });
    await subRepo.save(env, {
      id: 'sub-1',
      name: 'VPS主机',
      isActive: true,
      expiryDate: '2026-12-25T00:00:00.000Z',
      periodValue: 1,
      periodUnit: 'month',
      amount: 12,
      currency: 'CNY',
      manageUrl: 'https://panel.example.com/billing',
      notes: '备注;带逗号,测试'
    });
    await subRepo.save(env, {
      id: 'sub-off',
      name: '已停用服务',
      isActive: false,
      expiryDate: '2026-12-26T00:00:00.000Z',
      amount: 99,
      currency: 'CNY'
    });

    const res = await app.request('/api/calendar.ics?token=secret-cal-token', {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/calendar');
    const text = await res.text();
    expect(text).toContain('BEGIN:VCALENDAR');
    expect(text).toContain('SUMMARY:【到期】VPS主机 (¥12.00)');
    expect(text).toContain('URL:https://panel.example.com/billing');
    expect(text).toContain('备注\\;带逗号\\,测试');
    expect(text).not.toContain('已停用服务');
  });
});

describe('manageUrl 安全校验与 /api/rates', () => {
  it('创建/更新订阅时保留合法 https manageUrl 并拒绝 javascript: 协议', async () => {
    const cookie = await seedConfigAndLogin();

    const createRes = await app.request(
      '/api/subscriptions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          name: '测试服务',
          expiryDate: '2026-12-30',
          periodValue: 1,
          periodUnit: 'month',
          manageUrl: 'https://console.example.com/subs'
        })
      },
      env
    );
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    expect(created.subscription.manageUrl).toBe('https://console.example.com/subs');

    const badRes = await app.request(
      '/api/subscriptions/' + created.subscription.id,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          name: '测试服务',
          expiryDate: '2026-12-30',
          periodValue: 1,
          periodUnit: 'month',
          manageUrl: 'javascript:alert(1)'
        })
      },
      env
    );
    expect(badRes.status).toBe(200);
    const updated = await badRes.json();
    expect(updated.subscription.manageUrl).toBe('');
  });

  it('GET /api/rates 鉴权后返回实时或兜底汇率', async () => {
    const unauth = await app.request('/api/rates', {}, env);
    expect(unauth.status).toBe(401);

    const cookie = await seedConfigAndLogin();
    const res = await app.request('/api/rates', { headers: { Cookie: cookie } }, env);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.rates.CNY).toBe(1);
    expect(body.rates.USD).toBeGreaterThan(0);
  });
});

describe('maybeSendMonthlyReport 每月 1 号账单月报', () => {
  it('每月 1 号推送本月待扣款与固定均价，且同月自动去重仅发一次', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T00:05:00.000Z')); // 北京时间 2026-12-01 08:05

    const sentPayloads = [];
    vi.stubGlobal('fetch', async (url, init) => {
      if (String(url).includes('api.telegram.org')) {
        sentPayloads.push(JSON.parse(String(init?.body || '{}')));
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response('', { status: 500 });
    });

    const config = {
      TIMEZONE: 'Asia/Shanghai',
      MONTHLY_REPORT_ENABLED: true,
      ENABLED_NOTIFIERS: ['telegram'],
      TG_BOT_TOKEN: 'bot-token',
      TG_CHAT_ID: '12345'
    };
    const subs = [
      {
        id: 's1',
        name: '主机A',
        isActive: true,
        expiryDate: '2026-12-15T00:00:00.000Z',
        periodValue: 1,
        periodUnit: 'month',
        amount: 20,
        currency: 'CNY'
      },
      {
        id: 's2',
        name: '次年服务B',
        isActive: true,
        expiryDate: '2027-02-01T00:00:00.000Z',
        periodValue: 1,
        periodUnit: 'year',
        amount: 120,
        currency: 'CNY'
      }
    ];
    const now = getNowInTimezone('Asia/Shanghai');

    const first = await maybeSendMonthlyReport(env, config, subs, now);
    expect(first.sent).toBe(true);
    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0].text).toContain('2026年12月 订阅账单月报');
    expect(sentPayloads[0].text).toContain('主机A');
    expect(sentPayloads[0].text).toContain('¥20.00');
    expect(sentPayloads[0].text).toContain('月均 ¥30.00');

    // 同月再次触发应被去重跳过
    const second = await maybeSendMonthlyReport(env, config, subs, now);
    expect(second.sent).toBe(false);
    expect(second.reason).toBe('deduped');
    expect(sentPayloads).toHaveLength(1);
  });

  it('非每月 1 号不触发月报', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-02T00:05:00.000Z'));
    const now = getNowInTimezone('Asia/Shanghai');
    const r = await maybeSendMonthlyReport(
      env,
      { TIMEZONE: 'Asia/Shanghai', MONTHLY_REPORT_ENABLED: true },
      [],
      now
    );
    expect(r.sent).toBe(false);
    expect(r.reason).toBe('not_first_day');
  });
});
