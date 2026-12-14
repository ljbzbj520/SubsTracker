// @ts-check
import { getKVJson, putKVJson } from './kv.js';
import * as subRepo from './subscriptions.repo.js';

const KEY = 'types';

/**
 * 校验订阅类型名称（非空、长度 <= 40）。
 *
 * @param {unknown} raw
 * @returns {{ ok: boolean, name: string, message?: string }}
 */
export function validateTypeName(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, name: '', message: '类型名称不能为空' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, name: '', message: '类型名称不能为空' };
  }
  if (trimmed.length > 40) {
    return { ok: false, name: '', message: '类型名称长度不能超过 40 个字符' };
  }
  return { ok: true, name: trimmed };
}

/**
 * 读取 KV 中保存的自定义订阅类型列表。
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @returns {Promise<string[]>}
 */
export async function getTypes(env) {
  const list = await getKVJson(env, KEY);
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const t = item.trim();
    if (t && !seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  }
  return out;
}

/**
 * 保存一个订阅类型到 KV 列表。
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {string} typeName
 * @returns {Promise<string[]>}
 */
export async function addType(env, typeName) {
  const checked = validateTypeName(typeName);
  const list = await getTypes(env);
  if (!checked.ok) return list;

  if (!list.includes(checked.name)) {
    list.push(checked.name);
    list.sort();
    await putKVJson(env, KEY, list);
  }
  return list;
}

/**
 * 列出全部订阅类型及其在订阅中的真实使用计数。
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @returns {Promise<{ types: string[], items: Array<{ name: string, count: number }> }>}
 */
export async function listTypesWithUsage(env) {
  const [saved, subs] = await Promise.all([
    getTypes(env),
    subRepo.listAll(env)
  ]);

  /** @type {Map<string, number>} */
  const countMap = new Map();
  for (const name of saved) {
    countMap.set(name, 0);
  }

  for (const sub of subs) {
    if (!sub || typeof sub !== 'object') continue;
    const raw = /** @type {any} */ (sub).customType;
    if (typeof raw !== 'string') continue;
    const t = raw.trim();
    if (t) {
      countMap.set(t, (countMap.get(t) || 0) + 1);
    }
  }

  const types = Array.from(countMap.keys()).sort();
  const items = Array.from(countMap.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => (b.count - a.count) || a.name.localeCompare(b.name, 'zh-CN'));

  return { types, items };
}

/**
 * 重命名（或合并）订阅类型，并批量同步所有关联订阅的 customType 字段。
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {string} oldName
 * @param {string} newName
 * @returns {Promise<{ updatedSubscriptions: number, types: string[], items: Array<{ name: string, count: number }> }>}
 */
export async function renameType(env, oldName, newName) {
  const from = String(oldName || '').trim();
  const toCheck = validateTypeName(newName);
  if (!from) throw new Error('原类型名称不能为空');
  if (!toCheck.ok) throw new Error(toCheck.message || '类型名称不合法');
  const to = toCheck.name;

  if (from === to) {
    const summary = await listTypesWithUsage(env);
    return { updatedSubscriptions: 0, ...summary };
  }

  const [saved, subs] = await Promise.all([
    getTypes(env),
    subRepo.listAll(env)
  ]);

  const nowIso = new Date().toISOString();
  /** @type {Object[]} */
  const changedSubs = [];

  for (const sub of subs) {
    if (!sub || typeof sub !== 'object') continue;
    const s = /** @type {any} */ (sub);
    if (typeof s.customType !== 'string' || s.customType.trim() !== from) continue;
    changedSubs.push({ ...s, customType: to, updatedAt: nowIso });
  }

  if (changedSubs.length > 0) {
    await subRepo.saveMany(env, changedSubs);
  }

  const nextSavedSet = new Set(saved.filter((item) => item !== from));
  nextSavedSet.add(to);
  await putKVJson(env, KEY, Array.from(nextSavedSet).sort());

  const summary = await listTypesWithUsage(env);
  return {
    updatedSubscriptions: changedSubs.length,
    ...summary
  };
}

/**
 * 删除订阅类型；默认同时清空关联订阅的 customType 字段。
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {string} name
 * @param {{ removeFromSubscriptions?: boolean }} [options]
 * @returns {Promise<{ updatedSubscriptions: number, types: string[], items: Array<{ name: string, count: number }> }>}
 */
export async function deleteType(env, name, options = {}) {
  const target = String(name || '').trim();
  if (!target) throw new Error('类型名称不能为空');
  const removeFromSubscriptions = options.removeFromSubscriptions !== false;

  const [saved, subs] = await Promise.all([
    getTypes(env),
    removeFromSubscriptions ? subRepo.listAll(env) : Promise.resolve([])
  ]);

  const nowIso = new Date().toISOString();
  /** @type {Object[]} */
  const changedSubs = [];

  if (removeFromSubscriptions) {
    for (const sub of subs) {
      if (!sub || typeof sub !== 'object') continue;
      const s = /** @type {any} */ (sub);
      if (typeof s.customType !== 'string' || s.customType.trim() !== target) continue;
      changedSubs.push({ ...s, customType: '', updatedAt: nowIso });
    }
    if (changedSubs.length > 0) {
      await subRepo.saveMany(env, changedSubs);
    }
  }

  const nextSaved = saved.filter((item) => item !== target);
  await putKVJson(env, KEY, nextSaved);

  const summary = await listTypesWithUsage(env);
  return {
    updatedSubscriptions: changedSubs.length,
    ...summary
  };
}
