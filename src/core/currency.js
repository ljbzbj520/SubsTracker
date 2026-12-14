import { MS_PER_DAY, getCurrentTimeInTimezone, getDaysBetween, getTimezoneDateParts } from './time.js';

const CATEGORY_SEPARATOR_REGEX = /[\/，,\s]+/;

// 兜底汇率配置（单位：1 CNY 可兑换的外币数量，与 Frankfurter ?base=CNY 返回口径一致）
// 当汇率接口不可用或缺少特定币种（如 ECB 未收录的 TWD）时使用
const FALLBACK_RATES = {
  'CNY': 1,
  'USD': 0.15,
  'HKD': 1.18,
  'TWD': 4.55,
  'JPY': 24.0,
  'EUR': 0.138,
  'GBP': 0.115,
  'KRW': 200,
  'TRY': 7.6
};

async function getDynamicRates(env) {
  const CACHE_KEY = 'SYSTEM_EXCHANGE_RATES_V2';
  const CACHE_TTL = 86400000; // 24小时
  let staleRates = null;

  try {
    const cached = await env.SUBSCRIPTIONS_KV.get(CACHE_KEY, { type: 'json' });
    if (cached && cached.rates && typeof cached.rates === 'object') {
      if (cached.ts && (Date.now() - cached.ts < CACHE_TTL)) {
        return cached.rates;
      }
      // 保留过期缓存作为二级兜底（stale-if-error），主接口临时故障时避免回退到静态默认值
      staleRates = {
        ...FALLBACK_RATES,
        ...cached.rates,
        'CNY': 1
      };
    }

    const fetchInit = {};
    try {
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        fetchInit.signal = AbortSignal.timeout(2500);
      }
    } catch {
      /* ignore */
    }
    const response = await fetch('https://api.frankfurter.dev/v1/latest?base=CNY', fetchInit);
    if (response.ok) {
      const data = await response.json();
      if (data && data.rates && typeof data.rates === 'object') {
        const newRates = {
          ...FALLBACK_RATES,
          ...data.rates,
          'CNY': 1
        };

        await env.SUBSCRIPTIONS_KV.put(CACHE_KEY, JSON.stringify({
          ts: Date.now(),
          rates: newRates
        }));

        return newRates;
      }
      console.warn('[汇率] API 返回数据缺少有效 rates');
    } else {
      console.warn(
        `[汇率] API 请求失败 (HTTP ${response.status})，${staleRates ? '沿用最近缓存汇率' : '使用兜底汇率'}`
      );
    }
  } catch (error) {
    console.error('[汇率] 获取过程出错:', error);
  }
  return staleRates || FALLBACK_RATES;
}

function convertToCNY(amount, currency, rates) {
  const num = Number(amount);
  if (!Number.isFinite(num) || num <= 0) return 0;
  const code = String(currency || 'CNY').trim().toUpperCase();
  if (code === 'CNY') return num;
  const rate = rates && rates[code];
  if (!Number.isFinite(rate) || rate <= 0) return num;
  return num / rate;
}

function calculateMonthlyExpense(subscriptions, timezone, rates) {
  const now = getCurrentTimeInTimezone(timezone);
  const parts = getTimezoneDateParts(now, timezone);
  const currentYear = parts.year;
  const currentMonth = parts.month;

  let amount = 0;
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment || !payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      if (Number.isNaN(paymentDate.getTime())) return;
      const paymentParts = getTimezoneDateParts(paymentDate, timezone);
      if (paymentParts.year === currentYear && paymentParts.month === currentMonth) {
        amount += convertToCNY(payment.amount, payment.currency || sub.currency, rates);
      }
    });
  });

  const lastMonth = currentMonth === 1 ? 12 : currentMonth - 1;
  const lastMonthYear = currentMonth === 1 ? currentYear - 1 : currentYear;
  let lastMonthAmount = 0;
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment || !payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      if (Number.isNaN(paymentDate.getTime())) return;
      const paymentParts = getTimezoneDateParts(paymentDate, timezone);
      if (paymentParts.year === lastMonthYear && paymentParts.month === lastMonth) {
        lastMonthAmount += convertToCNY(payment.amount, payment.currency || sub.currency, rates);
      }
    });
  });

  let trend = 0;
  let trendDirection = 'flat';
  if (lastMonthAmount > 0) {
    trend = Math.round(((amount - lastMonthAmount) / lastMonthAmount) * 100);
    if (trend > 0) trendDirection = 'up';
    else if (trend < 0) trendDirection = 'down';
  } else if (amount > 0) {
    trend = 100;
    trendDirection = 'up';
  }
  return { amount, trend: Math.abs(trend), trendDirection };
}

function calculateYearlyExpense(subscriptions, timezone, rates) {
  const now = getCurrentTimeInTimezone(timezone);
  const parts = getTimezoneDateParts(now, timezone);
  const currentYear = parts.year;

  let amount = 0;
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment || !payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      if (Number.isNaN(paymentDate.getTime())) return;
      const paymentParts = getTimezoneDateParts(paymentDate, timezone);
      if (paymentParts.year === currentYear) {
        amount += convertToCNY(payment.amount, payment.currency || sub.currency, rates);
      }
    });
  });

  const monthlyAverage = amount / parts.month;
  return { amount, monthlyAverage };
}

function getRecentPayments(subscriptions, timezone) {
  const now = getCurrentTimeInTimezone(timezone);
  const sevenDaysAgo = new Date(now.getTime() - 7 * MS_PER_DAY);
  const recentPayments = [];
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment || !payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      if (Number.isNaN(paymentDate.getTime())) return;
      if (paymentDate >= sevenDaysAgo && paymentDate <= now) {
        recentPayments.push({
          name: sub.name,
          amount: payment.amount,
          currency: payment.currency || sub.currency || 'CNY',
          customType: sub.customType,
          paymentDate: payment.date,
          note: payment.note
        });
      }
    });
  });
  return recentPayments.sort((a, b) => new Date(b.paymentDate) - new Date(a.paymentDate));
}

function getUpcomingRenewals(subscriptions, timezone, maxDays = 7) {
  const now = getCurrentTimeInTimezone(timezone);
  const safeMaxDays = Math.max(0, Number(maxDays) || 7);
  return subscriptions
    .filter(sub => {
      if (!sub || !sub.isActive || !sub.expiryDate) return false;
      const renewalDate = new Date(sub.expiryDate);
      if (Number.isNaN(renewalDate.getTime())) return false;
      const days = getDaysBetween(now, renewalDate, timezone);
      return days >= 0 && days <= safeMaxDays;
    })
    .map(sub => {
      const renewalDate = new Date(sub.expiryDate);
      const daysUntilRenewal = getDaysBetween(now, renewalDate, timezone);
      return {
        id: sub.id,
        name: sub.name,
        amount: sub.amount || 0,
        currency: sub.currency || 'CNY',
        customType: sub.customType,
        manageUrl: sub.manageUrl || '',
        renewalDate: sub.expiryDate,
        daysUntilRenewal
      };
    })
    .sort((a, b) => a.daysUntilRenewal - b.daysUntilRenewal);
}

function getExpenseByType(subscriptions, timezone, rates) {
  const now = getCurrentTimeInTimezone(timezone);
  const parts = getTimezoneDateParts(now, timezone);
  const currentYear = parts.year;
  const typeMap = {};
  let total = 0;
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment || !payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      if (Number.isNaN(paymentDate.getTime())) return;
      const paymentParts = getTimezoneDateParts(paymentDate, timezone);
      if (paymentParts.year === currentYear) {
        const type = sub.customType || '未分类';
        const amountCNY = convertToCNY(payment.amount, payment.currency || sub.currency, rates);
        typeMap[type] = (typeMap[type] || 0) + amountCNY;
        total += amountCNY;
      }
    });
  });

  return Object.entries(typeMap)
    .map(([type, amount]) => ({
      type,
      amount,
      percentage: total > 0 ? Math.round((amount / total) * 100) : 0
    }))
    .sort((a, b) => b.amount - a.amount);
}

function getExpenseByCategory(subscriptions, timezone, rates) {
  const now = getCurrentTimeInTimezone(timezone);
  const parts = getTimezoneDateParts(now, timezone);
  const currentYear = parts.year;

  const categoryMap = {};
  let total = 0;
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment || !payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      if (Number.isNaN(paymentDate.getTime())) return;
      const paymentParts = getTimezoneDateParts(paymentDate, timezone);
      if (paymentParts.year === currentYear) {
        const split = sub.category
          ? String(sub.category).split(CATEGORY_SEPARATOR_REGEX).map(c => c.trim()).filter(Boolean)
          : [];
        const categories = split.length > 0 ? split : ['未分类'];
        const amountCNY = convertToCNY(payment.amount, payment.currency || sub.currency, rates);

        categories.forEach(category => {
          categoryMap[category] = (categoryMap[category] || 0) + amountCNY / categories.length;
        });
        total += amountCNY;
      }
    });
  });

  return Object.entries(categoryMap)
    .map(([category, amount]) => ({
      category,
      amount,
      percentage: total > 0 ? Math.round((amount / total) * 100) : 0
    }))
    .sort((a, b) => b.amount - a.amount);
}

function calculateRecurringCost(subscriptions, rates) {
  let monthlyEquivalent = 0;
  let yearlyEquivalent = 0;
  let countedCount = 0;

  (Array.isArray(subscriptions) ? subscriptions : []).forEach(sub => {
    if (!sub || sub.isActive === false) return;
    const amount = Number(sub.amount);
    if (!Number.isFinite(amount) || amount <= 0) return;

    const amountCNY = convertToCNY(amount, sub.currency, rates);
    if (!Number.isFinite(amountCNY) || amountCNY <= 0) return;

    const rawPeriodVal = Number(sub.periodValue);
    const periodVal = Number.isFinite(rawPeriodVal) && rawPeriodVal > 0 ? rawPeriodVal : 1;
    const unit = String(sub.periodUnit || 'month').toLowerCase();

    let monthly = 0;
    let yearly = 0;
    if (unit === 'day') {
      yearly = amountCNY * (365 / periodVal);
      monthly = yearly / 12;
    } else if (unit === 'year') {
      yearly = amountCNY / periodVal;
      monthly = yearly / 12;
    } else {
      monthly = amountCNY / periodVal;
      yearly = monthly * 12;
    }

    monthlyEquivalent += monthly;
    yearlyEquivalent += yearly;
    countedCount += 1;
  });

  return {
    monthlyEquivalent,
    yearlyEquivalent,
    countedCount
  };
}

export {
  FALLBACK_RATES,
  getDynamicRates,
  convertToCNY,
  calculateMonthlyExpense,
  calculateYearlyExpense,
  calculateRecurringCost,
  getRecentPayments,
  getUpcomingRenewals,
  getExpenseByType,
  getExpenseByCategory
};
