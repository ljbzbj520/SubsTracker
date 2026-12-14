// @ts-check
/**
 * 分类管理路由测试（GET / POST / PUT 重命名合并 / DELETE）
 */
import { describe, it, expect, beforeEach } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';

import app from '../../src/app.js';
import * as subRepo from '../../src/data/subscriptions.repo.js';

async function clearKv() {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
}

async function loginCookie() {
  await env.SUBSCRIPTIONS_KV.put(
    'config',
    JSON.stringify({ ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'password', JWT_SECRET: 'k' })
  );
  const res = await app.request('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'password' })
  }, env);
  return res.headers.get('Set-Cookie')?.split(';')[0] || '';
}

beforeEach(clearKv);

describe('/api/categories 完整管理', () => {
  it('GET 返回保存的空分类与订阅真实使用计数（含多标签拆分）', async () => {
    const cookie = await loginCookie();
    await env.SUBSCRIPTIONS_KV.put('categories', JSON.stringify(['娱乐', 'vps', 'VPS']));
    await subRepo.save(env, { id: 's1', name: 'A', category: 'vps' });
    await subRepo.save(env, { id: 's2', name: 'B', category: 'VPS/常用' });

    const res = await app.request('/api/categories', { headers: { Cookie: cookie } }, env);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.categories).toEqual(['VPS', 'vps', '娱乐', '常用'].sort());

    const byName = Object.fromEntries(body.items.map((x) => [x.name, x.count]));
    expect(byName['vps']).toBe(1);
    expect(byName['VPS']).toBe(1);
    expect(byName['常用']).toBe(1);
    expect(byName['娱乐']).toBe(0);
  });

  it('POST 校验非法分隔符并支持正常新增', async () => {
    const cookie = await loginCookie();
    const bad = await app.request('/api/categories', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ name: 'AI/工具' })
    }, env);
    expect(bad.status).toBe(400);

    const ok = await app.request('/api/categories', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ name: 'AI' })
    }, env);
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body.categories).toContain('AI');
  });

  it('PUT 重命名并合并同类，自动批量同步关联订阅并去重', async () => {
    const cookie = await loginCookie();
    await env.SUBSCRIPTIONS_KV.put('categories', JSON.stringify(['vps', 'VPS', '域名']));
    await subRepo.save(env, { id: 's1', name: 'NoSLA', category: 'vps' });
    await subRepo.save(env, { id: 's2', name: 'Dual', category: 'vps/VPS/主力' });
    await subRepo.save(env, { id: 's3', name: 'Domain', category: '域名' });

    const res = await app.request('/api/categories', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ oldName: 'vps', newName: 'VPS' })
    }, env);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.updatedSubscriptions).toBe(2);
    expect(body.categories).not.toContain('vps');
    expect(body.categories).toContain('VPS');

    const s1 = await subRepo.getById(env, 's1');
    const s2 = await subRepo.getById(env, 's2');
    const s3 = await subRepo.getById(env, 's3');
    expect(s1.category).toBe('VPS');
    expect(s2.category).toBe('VPS/主力');
    expect(s3.category).toBe('域名');
  });

  it('DELETE 删除空分类与有关联订阅的分类（保留其他标签）', async () => {
    const cookie = await loginCookie();
    await env.SUBSCRIPTIONS_KV.put('categories', JSON.stringify(['娱乐', 'emby', '影音']));
    await subRepo.save(env, { id: 's1', name: 'G', category: 'emby/影音' });
    await subRepo.save(env, { id: 's2', name: 'Y', category: 'emby' });

    // 删除 0 使用的空分类
    const delEmpty = await app.request('/api/categories', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ name: '娱乐' })
    }, env);
    expect(delEmpty.status).toBe(200);
    const emptyBody = await delEmpty.json();
    expect(emptyBody.updatedSubscriptions).toBe(0);
    expect(emptyBody.categories).not.toContain('娱乐');

    // 删除有关联订阅的分类并同步摘除标签
    const delUsed = await app.request('/api/categories', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ name: 'emby', removeFromSubscriptions: true })
    }, env);
    expect(delUsed.status).toBe(200);
    const usedBody = await delUsed.json();
    expect(usedBody.updatedSubscriptions).toBe(2);
    expect(usedBody.categories).not.toContain('emby');

    const s1 = await subRepo.getById(env, 's1');
    const s2 = await subRepo.getById(env, 's2');
    expect(s1.category).toBe('影音');
    expect(s2.category).toBe('');
  });
});

describe('/api/types 订阅类型完整管理', () => {
  it('GET 返回保存的空类型与订阅真实使用计数，POST 支持新增', async () => {
    const cookie = await loginCookie();
    await env.SUBSCRIPTIONS_KV.put('types', JSON.stringify(['闲置类型', '云服务']));
    await subRepo.save(env, { id: 't1', name: 'VPS1', customType: '云服务' });
    await subRepo.save(env, { id: 't2', name: 'AI', customType: '软件订阅' });

    const res = await app.request('/api/types', { headers: { Cookie: cookie } }, env);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    const byName = Object.fromEntries(body.items.map((x) => [x.name, x.count]));
    expect(byName['云服务']).toBe(1);
    expect(byName['软件订阅']).toBe(1);
    expect(byName['闲置类型']).toBe(0);

    const addRes = await app.request('/api/types', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ name: '健身/运动' })
    }, env);
    expect(addRes.status).toBe(200);
    const addBody = await addRes.json();
    expect(addBody.types).toContain('健身/运动');
  });

  it('PUT 重命名/合并订阅类型并同步更新关联订阅，DELETE 同步清空', async () => {
    const cookie = await loginCookie();
    await env.SUBSCRIPTIONS_KV.put('types', JSON.stringify(['软件订阅', 'AI服务']));
    await subRepo.save(env, { id: 't1', name: 'Google AI', customType: '软件订阅' });
    await subRepo.save(env, { id: 't2', name: 'Cursor', customType: 'AI服务' });
    await subRepo.save(env, { id: 't3', name: 'VPS', customType: '云服务' });

    const putRes = await app.request('/api/types', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ oldName: '软件订阅', newName: 'AI服务' })
    }, env);
    expect(putRes.status).toBe(200);
    const putBody = await putRes.json();
    expect(putBody.updatedSubscriptions).toBe(1);
    expect(putBody.types).not.toContain('软件订阅');
    expect((await subRepo.getById(env, 't1')).customType).toBe('AI服务');
    expect((await subRepo.getById(env, 't3')).customType).toBe('云服务');

    const delRes = await app.request('/api/types', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ name: 'AI服务', removeFromSubscriptions: true })
    }, env);
    expect(delRes.status).toBe(200);
    const delBody = await delRes.json();
    expect(delBody.updatedSubscriptions).toBe(2);
    expect(delBody.types).not.toContain('AI服务');
    expect((await subRepo.getById(env, 't1')).customType).toBe('');
    expect((await subRepo.getById(env, 't2')).customType).toBe('');
  });
});
