// @ts-check
import { getKVJson, putKVJson } from './kv.js';
import * as subRepo from './subscriptions.repo.js';
import { CATEGORY_SEPARATOR_REGEX } from '../api/utils.js';

const KEY = 'categories';

/**
 * 将订阅的 category 字段按分隔符拆分为去重保序的标签数组。
 *
 * @param {string | null | undefined} raw
 * @returns {string[]}
 */
export function splitCategoryTags(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const seen = new Set();
  const out = [];
  for (const part of raw.split(CATEGORY_SEPARATOR_REGEX)) {
    const t = part.trim();
    if (t && !seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  }
  return out;
}

/**
 * 校验单个分类名是否合法（非空、长度 <= 40、不含标签分隔符）。
 *
 * @param {unknown} raw
 * @returns {{ ok: boolean, name: string, message?: string }}
 */
export function validateCategoryName(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, name: '', message: '分类名不能为空' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, name: '', message: '分类名不能为空' };
  }
  if (trimmed.length > 40) {
    return { ok: false, name: '', message: '分类名长度不能超过 40 个字符' };
  }
  if (CATEGORY_SEPARATOR_REGEX.test(trimmed)) {
    return { ok: false, name: '', message: '分类名不能包含 /、逗号或空格' };
  }
  return { ok: true, name: trimmed };
}

/**
 * 读取 KV 中保存的分类列表。
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @returns {Promise<string[]>}
 */
export async function getCategories(env) {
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
 * 添加分类（兼容传入单标签或用 / 拼接的多标签字符串，自动拆分入库）。
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {string} category
 * @returns {Promise<string[]>}
 */
export async function addCategory(env, category) {
  const tags = splitCategoryTags(category);
  const list = await getCategories(env);
  if (tags.length === 0) return list;

  let changed = false;
  for (const tag of tags) {
    if (!list.includes(tag)) {
      list.push(tag);
      changed = true;
    }
  }
  if (changed) {
    list.sort();
    await putKVJson(env, KEY, list);
  }
  return list;
}

/**
 * 列出全部分类及其在订阅中的真实使用计数。
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @returns {Promise<{ categories: string[], items: Array<{ name: string, count: number }> }>}
 */
export async function listCategoriesWithUsage(env) {
  const [saved, subs] = await Promise.all([
    getCategories(env),
    subRepo.listAll(env)
  ]);

  /** @type {Map<string, number>} */
  const countMap = new Map();
  for (const name of saved) {
    countMap.set(name, 0);
  }

  for (const sub of subs) {
    if (!sub || typeof sub !== 'object') continue;
    const tags = splitCategoryTags(/** @type {any} */ (sub).category);
    for (const tag of tags) {
      countMap.set(tag, (countMap.get(tag) || 0) + 1);
    }
  }

  const categories = Array.from(countMap.keys()).sort();
  const items = Array.from(countMap.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => (b.count - a.count) || a.name.localeCompare(b.name, 'zh-CN'));

  return { categories, items };
}

/**
 * 重命名（或合并）分类，并批量同步所有关联订阅的 category 字段。
 * 若 newName 已存在，则自动去重合并。
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {string} oldName
 * @param {string} newName
 * @returns {Promise<{ updatedSubscriptions: number, categories: string[], items: Array<{ name: string, count: number }> }>}
 */
export async function renameCategory(env, oldName, newName) {
  const from = String(oldName || '').trim();
  const toCheck = validateCategoryName(newName);
  if (!from) throw new Error('原分类名不能为空');
  if (!toCheck.ok) throw new Error(toCheck.message);
  const to = toCheck.name;

  if (from === to) {
    const summary = await listCategoriesWithUsage(env);
    return { updatedSubscriptions: 0, ...summary };
  }

  const [saved, subs] = await Promise.all([
    getCategories(env),
    subRepo.listAll(env)
  ]);

  const nowIso = new Date().toISOString();
  /** @type {Object[]} */
  const changedSubs = [];

  for (const sub of subs) {
    if (!sub || typeof sub !== 'object') continue;
    const s = /** @type {any} */ (sub);
    const tags = splitCategoryTags(s.category);
    if (!tags.includes(from)) continue;

    const nextSeen = new Set();
    const nextTags = [];
    for (const tag of tags) {
      const mapped = tag === from ? to : tag;
      if (!nextSeen.has(mapped)) {
        nextSeen.add(mapped);
        nextTags.push(mapped);
      }
    }
    const nextCategory = nextTags.join('/');
    if (nextCategory !== s.category) {
      changedSubs.push({ ...s, category: nextCategory, updatedAt: nowIso });
    }
  }

  if (changedSubs.length > 0) {
    await subRepo.saveMany(env, changedSubs);
  }

  const nextSavedSet = new Set(saved.filter((item) => item !== from));
  nextSavedSet.add(to);
  const nextSaved = Array.from(nextSavedSet).sort();
  await putKVJson(env, KEY, nextSaved);

  const summary = await listCategoriesWithUsage(env);
  return {
    updatedSubscriptions: changedSubs.length,
    ...summary
  };
}

/**
 * 删除分类；默认同时从关联订阅中移除该标签。
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {string} name
 * @param {{ removeFromSubscriptions?: boolean }} [options]
 * @returns {Promise<{ updatedSubscriptions: number, categories: string[], items: Array<{ name: string, count: number }> }>}
 */
export async function deleteCategory(env, name, options = {}) {
  const target = String(name || '').trim();
  if (!target) throw new Error('分类名不能为空');
  const removeFromSubscriptions = options.removeFromSubscriptions !== false;

  const [saved, subs] = await Promise.all([
    getCategories(env),
    removeFromSubscriptions ? subRepo.listAll(env) : Promise.resolve([])
  ]);

  const nowIso = new Date().toISOString();
  /** @type {Object[]} */
  const changedSubs = [];

  if (removeFromSubscriptions) {
    for (const sub of subs) {
      if (!sub || typeof sub !== 'object') continue;
      const s = /** @type {any} */ (sub);
      const tags = splitCategoryTags(s.category);
      if (!tags.includes(target)) continue;

      const nextTags = tags.filter((tag) => tag !== target);
      const nextCategory = nextTags.join('/');
      if (nextCategory !== s.category) {
        changedSubs.push({ ...s, category: nextCategory, updatedAt: nowIso });
      }
    }
    if (changedSubs.length > 0) {
      await subRepo.saveMany(env, changedSubs);
    }
  }

  const nextSaved = saved.filter((item) => item !== target);
  await putKVJson(env, KEY, nextSaved);

  const summary = await listCategoriesWithUsage(env);
  return {
    updatedSubscriptions: changedSubs.length,
    ...summary
  };
}
