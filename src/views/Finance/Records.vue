<script setup>
import { computed, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';

import AppSideNav from '@/components/AppSideNav.vue';
import EmptyState from '@/components/EmptyState.vue';
import { useUserStore } from '@/store/modules/user';
import { fetchLedgerSummary } from '@/api/finance';
import { fetchOrderList, cancelOrder } from '@/api/order';
import { useToast } from '@/hooks/useToast';
import { resolveTeamLogoUrl } from '@/constants/teamLogos';
import { isWithinOrderCancelWindow } from '@/constants/orderCancel';
import { resolveRefundStatusKey } from '@/constants/orderRefund';

import leagueUclUrl from '@/assets/images/common/league_ucl.svg?url';
import orderCopyIconUrl from '@/assets/images/finance/icon_order_copy.svg?url';
import orderToggleIconUrl from '@/assets/images/finance/icon_order_toggle.svg?url';

const { t, locale } = useI18n();
const router = useRouter();
const toast = useToast();
const userStore = useUserStore();

const PAGE_SIZE = 20;

/** PC 侧栏 → OrderListReq.status（侧栏标签仍用「成功/已取消」，数据按细粒度合并）
 * 成功：已中奖(WON) + 已开奖(LOST)
 * 已取消：已退款(REFUNDED) + 已取消(CANCELLED)
 * 处理中：预约中 / 已成交待结算
 */
const STATUS_FILTER_MAP = {
  all: undefined,
  completed: ['WON', 'LOST'],
  processing: ['PENDING_MATCH', 'PLACED'],
  cancelled: ['REFUNDED', 'CANCELLED'],
};

const orders = ref([]);
const loading = ref(true);
const loadingMore = ref(false);
const error = ref(false);
const pageNum = ref(1);
const hasMore = ref(false);

const summary = ref({ totalIncome: 0, totalExpense: 0, netProfit: 0 });
const expandedId = ref(null);
const cancelingId = ref(null);
/** PC 侧栏：全部 / 成功 / 处理中 / 已取消（H5 不展示侧栏，始终按「全部」拉取） */
const statusFilter = ref('all');
/** 时间筛选：全部 / 昨日 / 近3天 / 本周 / 本月；默认全部 */
const timeRange = ref('all');

const statusNavItems = computed(() => [
  { key: 'all', label: t('全部') },
  { key: 'completed', label: t('成功') },
  { key: 'processing', label: t('处理中') },
  { key: 'cancelled', label: t('已取消') },
]);

const timeRangeItems = computed(() => [
  { key: 'all', label: t('全部') },
  { key: 'yesterday', label: t('昨日') },
  { key: 'last3', label: t('近3天') },
  { key: 'week', label: t('本周') },
  { key: 'month', label: t('本月') },
]);

/** 有登录态时始终展示汇总三卡（空列表也展示 0，对齐 Figma） */
const showSummary = computed(() => {
  if (!userStore.isLoggedIn) return false;
  if (loading.value || error.value) return false;
  return true;
});

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 本地时区 ISO（含 offset），对齐接口示例 2026-07-01T00:00:00+08:00 */
function toOffsetIso(date) {
  const y = date.getFullYear();
  const m = pad2(date.getMonth() + 1);
  const d = pad2(date.getDate());
  const h = pad2(date.getHours());
  const mi = pad2(date.getMinutes());
  const s = pad2(date.getSeconds());
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${y}-${m}-${d}T${h}:${mi}:${s}${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

function startOfDay(d) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}

function endOfDay(d) {
  const x = new Date(d);
  x.setHours(23, 59, 59, 0);
  return x;
}

/**
 * 时间 Tab → startAt/endAt
 * 「全部」不传参数（后端按钱包累计总额统计）
 * 其余 Tab 均不含今天：截止到昨天 23:59:59
 */
function getTimeRangeParams(key) {
  const now = new Date();
  if (key === 'all') return {};

  // 除「全部」外：列表与汇总都不含今天
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const endAt = toOffsetIso(endOfDay(yesterday));

  if (key === 'yesterday') {
    return { startAt: toOffsetIso(startOfDay(yesterday)), endAt };
  }

  if (key === 'last3') {
    // 不含今天的近 3 个自然日（昨天往前共 3 天）
    const start = new Date(yesterday);
    start.setDate(start.getDate() - 2);
    return { startAt: toOffsetIso(startOfDay(start)), endAt };
  }

  if (key === 'week') {
    // 本周：周一 00:00 ～ 昨天结束（周一当天本周尚无历史日）
    const start = startOfDay(now);
    const day = start.getDay();
    const diff = day === 0 ? 6 : day - 1;
    start.setDate(start.getDate() - diff);
    return { startAt: toOffsetIso(start), endAt };
  }

  if (key === 'month') {
    // 本月：1 号 00:00 ～ 昨天结束（月初第一天尚无本月历史日）
    const start = new Date(now.getFullYear(), now.getMonth(), 1);
    return { startAt: toOffsetIso(startOfDay(start)), endAt };
  }

  return {};
}

function formatMoney(val) {
  if (val == null || val === '') return '0.00';
  const n = Number(val);
  if (isNaN(n)) return String(val);
  return Math.abs(n).toFixed(2);
}

/**
 * 汇总头金额：带正负号，过万用「万」缩写（对齐设计稿）
 * @param val 数值
 * @param {'auto'|'plus'|'minus'} signMode auto 按正负；plus/minus 强制符号（支出列固定用减号；为 0 时不带符号）
 */
function formatSummaryAmount(val, signMode = 'auto') {
  const n = Number(val);
  if (!Number.isFinite(n)) return '0.00';
  const abs = Math.abs(n);
  let sign = '';
  // 支出/收入为 0 时不显示正负号，避免出现「- 0.00」
  if (abs !== 0) {
    if (signMode === 'plus') sign = '+ ';
    else if (signMode === 'minus') sign = '- ';
    else if (n > 0) sign = '+ ';
    else if (n < 0) sign = '- ';
  }

  if (abs >= 10000) {
    // 中文：3.2万；英文：32k
    if (String(locale.value).startsWith('zh')) {
      const wan = abs / 10000;
      return `${sign}${wan.toFixed(1)}${t('万')}`;
    }
    const k = abs / 1000;
    const kText = k % 1 === 0 ? String(k) : k.toFixed(1);
    return `${sign}${kText}k`;
  }
  return `${sign}${abs.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatKickoff(iso) {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    return `${mm}-${dd} ${hh}:${mi}`;
  } catch { return ''; }
}

function formatFullDateTime(iso) {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    const y = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${y}-${mm}-${dd} ${hh}:${mi}:${ss}`;
  } catch { return ''; }
}

/**
 * 卡片展示态：成功 / 处理中 / 已取消（用于样式与侧栏分类）
 * 成功 = 已中奖 + 已开奖；已取消 = 已退款 + 已取消
 */
function mapOrderState(status) {
  if (!status) return 'unknown';
  const s = status.toUpperCase();
  if (['PENDING_MATCH', 'PLACED', 'PENDING', 'CREATED'].includes(s)) return 'processing';
  if (['WON', 'LOST', 'SETTLED', 'SETTLED_WON', 'SETTLED_LOST'].includes(s)) return 'completed';
  if (['REFUNDED', 'CANCELLED', 'CANCELED', 'FAILED', 'REJECTED', 'EXPIRED'].includes(s)) return 'cancelled';
  return 'unknown';
}

/** 角标颜色：已失利 / 已退款 / 已取消 → 红色（PC/H5 共用） */
function statusBadgeTone(status, statusKey) {
  const s = String(status || '').toUpperCase();
  const key = String(statusKey || '');
  if (key === '已失利' || ['LOST', 'SETTLED_LOST'].includes(s)) return 'lost';
  // 具体退款原因文案也含「已退款」，与 REFUNDED 同为红色
  if (/已退款/.test(key) || s === 'REFUNDED') return 'refunded';
  if (key === '已取消' || ['CANCELLED', 'CANCELED', 'FAILED', 'REJECTED', 'EXPIRED'].includes(s)) {
    return 'cancelled';
  }
  if (key === '等结算' || ['PENDING_MATCH', 'PLACED', 'PENDING', 'CREATED'].includes(s)) {
    return 'processing';
  }
  if (key === '已收益' || key === '已结算' || ['WON', 'SETTLED_WON', 'SETTLED'].includes(s)) return 'completed';
  return 'unknown';
}

/** 角标文案（账务列表）
 * 下注中→等结算；未中→已失利；中了→已收益；用户取消→已取消；
 * 已退款按 refundReason 展示具体原因
 */
function statusBadgeKey(status, state, refundReason) {
  const s = String(status || '').toUpperCase();
  if (s === 'WON' || s === 'SETTLED_WON') return '已收益';
  if (s === 'LOST' || s === 'SETTLED_LOST') return '已失利';
  // 笼统 SETTLED 视为已中奖，展示已收益
  if (s === 'SETTLED') return '已收益';
  if (s === 'REFUNDED') return resolveRefundStatusKey(refundReason);
  if (['CANCELLED', 'CANCELED', 'FAILED', 'REJECTED', 'EXPIRED'].includes(s)) return '已取消';
  if (state === 'processing' || ['PENDING_MATCH', 'PLACED', 'PENDING', 'CREATED'].includes(s)) {
    return '等结算';
  }
  if (state === 'completed') return '已收益';
  if (state === 'cancelled') return '已取消';
  return '';
}

function resolveProfit(order, amount) {
  const explicitProfit = order.profit
    ?? order.netProfit
    ?? order.estimatedProfit
    ?? order.realizedProfit;
  if (explicitProfit != null && Number.isFinite(Number(explicitProfit))) {
    return Number(explicitProfit);
  }

  const payout = order.estimatedPayout ?? order.payout;
  if (payout == null || !Number.isFinite(Number(payout))) return 0;

  const payoutAmount = Number(payout);
  // 后端历史字段同时存在“盈利额”和“含本金到账额”两种语义。
  return amount > 0 && payoutAmount >= amount ? payoutAmount - amount : payoutAmount;
}

function resolveLeagueLogo(league, overrideUrl) {
  if (overrideUrl) return overrideUrl;
  return String(league).includes('欧冠') ? leagueUclUrl : '';
}

/** 图片加载失败的 logo key，用来切到占位，避免隐藏后对阵区塌掉 */
const failedLogoKeys = ref(new Set());

function markLogoFailed(key) {
  if (failedLogoKeys.value.has(key)) return;
  failedLogoKeys.value = new Set([...failedLogoKeys.value, key]);
}

function logoVisible(key, url) {
  return Boolean(url) && !failedLogoKeys.value.has(key);
}

/** 无队徽时用队名首字占位 */
function teamInitial(name) {
  const text = String(name || '').trim();
  return text ? text.slice(0, 1) : '';
}

function parseMatchScore(scoreStr) {
  if (scoreStr == null || scoreStr === '') return null;
  // 兼容对象形态 { home, away } / { homeScore, awayScore }
  if (typeof scoreStr === 'object') {
    const home = scoreStr.home ?? scoreStr.homeScore ?? scoreStr.h ?? scoreStr.ftHomeScore;
    const away = scoreStr.away ?? scoreStr.awayScore ?? scoreStr.a ?? scoreStr.ftAwayScore;
    if (home != null && away != null && String(home).trim() !== '' && String(away).trim() !== '') {
      return { home: String(home).trim(), away: String(away).trim() };
    }
    return null;
  }
  const text = String(scoreStr).trim();
  if (!text) return null;
  // split(":", "-", limit=2)；并兼容全角冒号「：」
  const m = text.match(/(\d+)\s*[:：\-]\s*(\d+)/);
  if (m) return { home: m[1], away: m[2] };
  return null;
}

/** 赛果比分：优先 matchScore，兼容其它别名（成功订单应有赛果） */
function resolveMatchScoreRaw(o) {
  const nested = o.match || o.matchInfo || o.matchResult || {};
  const candidates = [
    o.matchScore,
    o.resultScore,
    o.finalScore,
    o.ftScore,
    nested.matchScore,
    nested.score,
    nested.ftScore,
    isHalfPeriod(o.period) ? (o.htScore || nested.htScore) : null,
  ];
  for (const c of candidates) {
    if (c != null && c !== '') return c;
  }
  if (o.homeScore != null && o.awayScore != null) return `${o.homeScore}:${o.awayScore}`;
  if (o.ftHomeScore != null && o.ftAwayScore != null) return `${o.ftHomeScore}:${o.ftAwayScore}`;
  if (nested.homeScore != null && nested.awayScore != null) return `${nested.homeScore}:${nested.awayScore}`;
  if (o.htHomeScore != null && o.htAwayScore != null && isHalfPeriod(o.period)) {
    return `${o.htHomeScore}:${o.htAwayScore}`;
  }
  return '';
}

function isHalfPeriod(period) {
  const p = String(period || '').toUpperCase();
  return p === 'HT' || p === 'HALF' || p === 'HALFTIME';
}

/** 选项比分 0:0 / 0-0 / 0：0 → 0 - 0 */
function formatOptionScore(score) {
  if (!score) return '';
  return String(score).replace(/[:：\-]/, ' - ').replace(/\s+/g, ' ').trim();
}

function periodLabel(period) {
  const p = String(period || '').toUpperCase();
  if (p === 'HT' || p === 'HALF' || p === 'HALFTIME') return t('半场');
  if (p === 'FT' || p === 'FULL' || p === 'FULLTIME') return t('全场');
  return period || '';
}

function normalizeOrder(o) {
  const status = o.status || o.orderStatus || '';
  const state = mapOrderState(status);
  const amount = Number(o.transactionAmount ?? o.tradeAmount ?? o.totalAmount ?? o.amount ?? o.orderAmount ?? 0);
  const detailAmount = Number(o.orderAmount ?? o.buyAmount ?? o.stakeAmount ?? o.principalAmount ?? o.amount ?? 0);
  const profit = resolveProfit(o, amount);

  const league = o.leagueName || o.marketName || '';
  const leagueShort = o.leagueShortName || league;
  const leagueLogo = o.leagueLogo || o.leagueLogoUrl || '';
  const homeTeam = o.homeTeamShortName || o.homeTeamName || '';
  const awayTeam = o.awayTeamShortName || o.awayTeamName || '';
  const homeLogo = o.homeTeamLogoUrl || o.homeTeamLogo || o.homeLogoUrl || '';
  const awayLogo = o.awayTeamLogoUrl || o.awayTeamLogo || o.awayLogoUrl || '';
  const kickoff = o.matchKickoffAt || o.kickoffAt || o.matchTime || '';
  // 交易时间字段对齐安卓 FinanceFragment：placedAt / createdAt / createTime
  const placedAt = o.placedAt || o.createdAt || o.createTime || '';
  const placedAtMillis = (() => {
    if (!placedAt) return null;
    const ms = Date.parse(placedAt);
    return Number.isFinite(ms) ? ms : null;
  })();
  // 结算时间：接口 settledAt
  const settledAt = o.settledAt || '';
  const score = o.score || '';
  const yieldAtBuy = o.yieldAtBuy || o.yieldPct || o.yield || '';
  const matchScore = resolveMatchScoreRaw(o);
  const orderNo = o.orderNo || o.orderId || o.id || '';
  const parsedScore = parseMatchScore(matchScore);
  const periodText = periodLabel(o.period);

  let marketLabel = '';
  if (score && yieldAtBuy !== '' && yieldAtBuy != null) {
    const yieldFormatted = Number(String(yieldAtBuy).replace(/%$/, '')).toFixed(2);
    marketLabel = `${t('比分')} ${formatOptionScore(score)} @${yieldFormatted}%`;
    if (periodText) marketLabel += ` ${periodText}`;
  } else if (periodText) {
    marketLabel = periodText;
  }

  const badgeKey = statusBadgeKey(status, state, o.refundReason);

  return {
    id: o.id,
    status,
    state,
    statusText: o.statusLabel || '',
    // 角标优先细粒度文案；颜色按 badgeTone（已失利/已退款为红）
    statusKey: badgeKey,
    badgeTone: statusBadgeTone(status, badgeKey),
    amount,
    amountFormatted: formatMoney(amount),
    detailAmountFormatted: formatMoney(detailAmount),
    profit,
    profitFormatted: formatMoney(profit),
    league: leagueShort,
    leagueLogo: resolveLeagueLogo(league, leagueLogo),
    homeTeam,
    awayTeam,
    homeLogo: resolveTeamLogoUrl(homeTeam, homeLogo),
    awayLogo: resolveTeamLogoUrl(awayTeam, awayLogo),
    kickoffFormatted: formatKickoff(kickoff),
    placedAtFormatted: formatFullDateTime(placedAt),
    placedAtMillis,
    settledAtFormatted: settledAt ? formatFullDateTime(settledAt) : '',
    matchScore,
    parsedScore,
    marketLabel,
    orderNo: orderNo ? (String(orderNo).startsWith('NO.') ? orderNo : `NO.${orderNo}`) : '',
    cancelable: state === 'processing',
    // 角标「已收益」显示盈利；等结算 / 已失利 / 已退款等显示预估盈利
    profitLabel: badgeKey === '已收益' || badgeKey === '已结算' ? '盈利' : '预估盈利',
    _raw: o,
  };
}

/** 对齐 isWithinOrderCancelWindow：展开 + 处理中 + 下单 10 分钟内才显示取消 */
function canShowCancel(order) {
  if (!order?.cancelable || expandedId.value !== order.id) return false;
  return isWithinOrderCancelWindow(order.placedAtMillis);
}

async function loadPage(page, append = false) {
  try {
    if (page === 1) loading.value = true;
    else loadingMore.value = true;
    error.value = false;

    // 对齐文档：?status=WON&status=LOST；时间段与汇总共用 startAt/endAt
    const status = STATUS_FILTER_MAP[statusFilter.value];
    const range = getTimeRangeParams(timeRange.value);
    const promises = [
      fetchOrderList({ pageNum: page, pageSize: PAGE_SIZE, status, ...range }),
    ];
    if (page === 1) {
      promises.push(fetchLedgerSummary(range).catch(() => null));
    }

    const [orderRes, summaryRes] = await Promise.all(promises);

    if (summaryRes?.data) {
      const d = summaryRes.data;
      summary.value = {
        totalIncome: d.totalIncome ?? d.income ?? d.totalIn ?? d.depositTotal ?? 0,
        totalExpense: d.totalExpense ?? d.expense ?? d.totalOut ?? d.withdrawTotal ?? 0,
        netProfit: d.netProfit ?? d.netIncome ?? d.profit ?? d.profitLoss ?? 0,
      };
    }

    const page_ = orderRes?.data || {};
    const records = (page_.records || []).map(normalizeOrder);
    const total = page_.total;
    const pages = page_.pages;
    const current = page_.current || page;
    const size = page_.size || PAGE_SIZE;

    if (append) {
      orders.value = [...orders.value, ...records];
    } else {
      orders.value = records;
    }

    pageNum.value = page;
    hasMore.value = pages != null
      ? current < pages
      : total != null
        ? current * size < total
        : records.length >= PAGE_SIZE;
  } catch {
    error.value = true;
  } finally {
    loading.value = false;
    loadingMore.value = false;
  }
}

function loadMore() {
  if (loadingMore.value || !hasMore.value) return;
  loadPage(pageNum.value + 1, true);
}

/** PC 侧栏切换状态筛选并重新拉列表 */
function onStatusSelect(key) {
  if (statusFilter.value === key) return;
  statusFilter.value = key;
  expandedId.value = null;
  loadPage(1);
}

/** 切换时间筛选：同步刷新汇总 + 订单第一页 */
function onTimeRangeSelect(key) {
  if (timeRange.value === key) return;
  timeRange.value = key;
  expandedId.value = null;
  loadPage(1);
}

function toggleExpand(id) {
  // 手风琴：同时只展开一张；再点同一张则收起
  expandedId.value = expandedId.value === id ? null : id;
}

function isWinningSide(order, side) {
  if (!order.parsedScore) return false;
  const home = Number(order.parsedScore.home);
  const away = Number(order.parsedScore.away);
  if (!Number.isFinite(home) || !Number.isFinite(away)) return false;
  return side === 'home' ? home > away : away > home;
}

async function handleCancel(order) {
  if (cancelingId.value) return;
  cancelingId.value = order.id;
  try {
    await cancelOrder(order.id);
    toast.success(t('订单已取消'));
    loadPage(1);
  } catch (e) {
    toast.error(e.message || t('取消失败'));
  } finally {
    cancelingId.value = null;
  }
}

function copyOrderNo(orderNo) {
  navigator.clipboard?.writeText(orderNo).then(() => {
    toast.success(t('已复制'));
  }).catch(() => {});
}

function goToMarket() {
  router.push('/market');
}

onMounted(() => {
  if (userStore.isLoggedIn) {
    loadPage(1);
  } else {
    loading.value = false;
  }
});

watch(() => userStore.isLoggedIn, (loggedIn) => {
  if (loggedIn) {
    loadPage(1);
  } else {
    orders.value = [];
    summary.value = { totalIncome: 0, totalExpense: 0, netProfit: 0 };
    loading.value = false;
  }
});
</script>

<template>
  <div class="records-page">
    <!-- PC：状态筛选侧栏（AppSideNav 在 mobile 下自隐藏，H5 布局不变） -->
    <AppSideNav
      :items="statusNavItems"
      :active-key="statusFilter"
      aria-label="order-status"
      @select="onStatusSelect"
    />

    <div class="records-page__main">
      <!-- H5：时间筛选胶囊栏（Figma 1118:9023） -->
      <div
        v-if="userStore.isLoggedIn"
        class="fin-time-tabs"
        role="tablist"
        :aria-label="t('时间筛选')"
      >
        <button
          v-for="item in timeRangeItems"
          :key="item.key"
          type="button"
          role="tab"
          class="fin-time-tabs__btn"
          :class="{ 'fin-time-tabs__btn--active': timeRange === item.key }"
          :aria-selected="timeRange === item.key"
          @click="onTimeRangeSelect(item.key)"
        >
          {{ item.label }}
        </button>
      </div>

      <!-- 汇总头：收入加号、支出减号、净收益按正负；过万缩写为「万」 -->
      <section v-if="showSummary" class="fin-summary">
        <div class="fin-summary__item">
          <span class="fin-summary__label">{{ t('总收入') }}</span>
          <span class="fin-summary__value fin-summary__value--income">{{ formatSummaryAmount(summary.totalIncome, 'plus') }}</span>
        </div>
        <div class="fin-summary__item">
          <span class="fin-summary__label">{{ t('总支出') }}</span>
          <span class="fin-summary__value fin-summary__value--expense">{{ formatSummaryAmount(summary.totalExpense, 'minus') }}</span>
        </div>
        <div class="fin-summary__item">
          <span class="fin-summary__label">{{ t('净收益') }}</span>
          <span class="fin-summary__value fin-summary__value--profit">{{ formatSummaryAmount(summary.netProfit) }}</span>
        </div>
      </section>

      <!-- Loading -->
      <div v-if="loading" class="fin-state">
        <div class="fin-spinner" />
        <span>{{ t('加载中') }}</span>
      </div>

      <!-- Error -->
      <div v-else-if="error" class="fin-state">
        <span>{{ t('加载失败') }}</span>
        <button type="button" class="fin-retry" @click="loadPage(1)">{{ t('重试') }}</button>
      </div>

      <!-- Empty -->
      <EmptyState v-else-if="!orders.length" class="records-page__empty" :text="t('暂无记录')">
        <button type="button" class="fin-empty__btn" @click="goToMarket">{{ t('前往比赛') }}</button>
      </EmptyState>

      <!-- 订单列表：PC 双列网格；展开时顶对齐避免同行被拉高，且不切换瀑布流以免重排；同时仅允许展开一张 -->
      <div
        v-else
        class="fin-list"
        :class="{ 'fin-list--has-expanded': expandedId != null }"
      >
        <article
          v-for="order in orders"
          :key="order.id"
          class="ord"
          :class="{ 'ord--expanded': expandedId === order.id }"
        >
          <!-- 顶栏：平台 + 开赛时间 + 状态 -->
          <div class="ord__top">
            <span class="ord__platform">{{ t('ladbrokes平台') }}</span>
            <span v-if="order.kickoffFormatted" class="ord__kickoff">{{ order.kickoffFormatted }}</span>
            <span
              v-if="order.statusKey || order.statusText"
              class="ord__badge"
              :class="`ord__badge--${order.badgeTone || order.state}`"
            >{{ order.statusKey ? t(order.statusKey) : order.statusText }}</span>
          </div>

          <div class="ord__divider" />

          <!-- 联赛 -->
          <div class="ord__league">
            <img
              v-if="logoVisible(`${order.id}-league`, order.leagueLogo)"
              class="ord__league-logo"
              :src="order.leagueLogo"
              alt=""
              width="24"
              height="24"
              @error="markLogoFailed(`${order.id}-league`)"
            />
            <span v-else class="ord__league-logo ord__league-logo--fallback" aria-hidden="true">
              {{ teamInitial(order.league) }}
            </span>
            <span class="ord__league-name">{{ order.league }}</span>
          </div>

          <div class="ord__panel">
            <!-- 对阵区：有赛果显示比分（成功单应有 matchScore）；无比分时仍占位同高 -->
            <div class="ord__arena" :class="{ 'ord__arena--scored': order.parsedScore }">
              <div class="ord__arena-inner">
                <div class="ord__team">
                  <img
                    v-if="logoVisible(`${order.id}-home`, order.homeLogo)"
                    class="ord__team-logo"
                    :src="order.homeLogo"
                    alt=""
                    width="44"
                    height="44"
                    @error="markLogoFailed(`${order.id}-home`)"
                  />
                  <span v-else class="ord__team-logo ord__team-logo--fallback" aria-hidden="true">
                    {{ teamInitial(order.homeTeam) }}
                  </span>
                  <div class="ord__team-name">
                    <span class="ord__team-name-text">{{ order.homeTeam }}</span>
                    <span class="ord__side-tag ord__side-tag--home">{{ t('主') }}</span>
                  </div>
                  <span
                    v-if="order.parsedScore"
                    class="ord__score"
                    :class="isWinningSide(order, 'home') ? 'ord__score--high' : 'ord__score--default'"
                  >{{ order.parsedScore.home }}</span>
                  <span
                    v-else
                    class="ord__score ord__score--slot"
                    aria-hidden="true"
                  />
                </div>
                <div class="ord__score-area">
                  <span class="ord__vs">VS</span>
                </div>
                <div class="ord__team">
                  <img
                    v-if="logoVisible(`${order.id}-away`, order.awayLogo)"
                    class="ord__team-logo"
                    :src="order.awayLogo"
                    alt=""
                    width="44"
                    height="44"
                    @error="markLogoFailed(`${order.id}-away`)"
                  />
                  <span v-else class="ord__team-logo ord__team-logo--fallback" aria-hidden="true">
                    {{ teamInitial(order.awayTeam) }}
                  </span>
                  <div class="ord__team-name">
                    <span class="ord__team-name-text">{{ order.awayTeam }}</span>
                    <span class="ord__side-tag ord__side-tag--away">{{ t('客') }}</span>
                  </div>
                  <span
                    v-if="order.parsedScore"
                    class="ord__score"
                    :class="isWinningSide(order, 'away') ? 'ord__score--high' : 'ord__score--default'"
                  >{{ order.parsedScore.away }}</span>
                  <span
                    v-else
                    class="ord__score ord__score--slot"
                    aria-hidden="true"
                  />
                </div>
              </div>

            </div>

            <div class="ord__money">
              <div class="ord__money-row">
                <span class="ord__money-label">{{ t('交易金额') }}</span>
                <span class="ord__money-val">{{ order.amountFormatted }}</span>
              </div>
              <div class="ord__money-row">
                <span class="ord__money-label">{{ t(order.profitLabel) }}</span>
                <span class="ord__money-val ord__money-val--profit">{{ order.profitFormatted }}</span>
              </div>
            </div>

            <!-- 展开详情 -->
            <div v-if="expandedId === order.id" class="ord__detail">
              <div class="ord__detail-row">
                <span class="ord__detail-label">{{ t('订单号码') }}</span>
                <button type="button" class="ord__detail-val ord__detail-val--copy" @click.stop="copyOrderNo(order.orderNo)">
                  <span>{{ order.orderNo }}</span>
                  <img class="ord__copy-icon" :src="orderCopyIconUrl" width="24" height="20" alt="" aria-hidden="true" />
                </button>
              </div>
              <div class="ord__detail-row">
                <span class="ord__detail-label">{{ t('交易时间') }}</span>
                <span class="ord__detail-val">{{ order.placedAtFormatted }}</span>
              </div>
              <div v-if="order.marketLabel" class="ord__detail-row">
                <span class="ord__detail-label">{{ t('市场') }}</span>
                <span class="ord__detail-val">{{ order.marketLabel }}</span>
              </div>
              <div class="ord__detail-row">
                <span class="ord__detail-label">{{ t('金额') }}</span>
                <span class="ord__detail-val">{{ order.detailAmountFormatted }}</span>
              </div>
              <div v-if="order.settledAtFormatted" class="ord__detail-row">
                <span class="ord__detail-label">{{ t('结算时间') }}</span>
                <span class="ord__detail-val">{{ order.settledAtFormatted }}</span>
              </div>

            </div>

            <div
              class="ord__actions"
              :class="{ 'ord__actions--cancelable': canShowCancel(order) }"
            >
              <button
                v-if="canShowCancel(order)"
                type="button"
                class="ord__cancel"
                :disabled="cancelingId === order.id"
                @click.stop="handleCancel(order)"
              >
                {{ cancelingId === order.id ? t('取消中...') : t('取消订单') }}
              </button>

              <button
                type="button"
                class="ord__toggle"
                :aria-label="expandedId === order.id ? t('收起') : t('展开')"
                :aria-expanded="expandedId === order.id"
                @click="toggleExpand(order.id)"
              >
                <img
                  class="ord__toggle-icon"
                  :class="{ 'ord__toggle-icon--up': expandedId === order.id }"
                  :src="orderToggleIconUrl"
                  width="20"
                  height="20"
                  alt=""
                  aria-hidden="true"
                />
              </button>
            </div>
          </div>
        </article>

        <!-- 加载更多：PC 网格中占满整行 -->
        <div v-if="hasMore" class="fin-list__more fin-state" style="min-height: 60px">
          <button v-if="!loadingMore" type="button" class="fin-load-more" @click="loadMore">{{ t('加载更多') }}</button>
          <div v-else class="fin-spinner" />
        </div>
      </div>
    </div>
  </div>
</template>

<style lang="scss" scoped>
@use '@/styles/tools.scss' as *;

.records-page {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
  max-width: 100%;

  // PC：左侧状态筛选 + 右侧汇总/两列订单（对齐设计稿 157:6418）
  @include web-only {
    flex-direction: row;
    align-items: flex-start;
    gap: $spacing-xl;
  }
}

.records-page__main {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  width: 100%;

  @include web-only {
    flex: 1 1 auto;
    gap: 12px;
  }
}

.records-page__empty {
  min-height: calc(100dvh - 64px - #{$mobile-tab-bar-offset} - 32px);

  @include mobile-only {
    :deep(.empty-state__icon) {
      transform: translateY(24px) scale(1.8);
    }

    :deep(.empty-state__text),
    :deep(.empty-state__action) {
      transform: translateY(24px);
    }
  }
}

// --- 时间筛选（Figma：浅色胶囊轨 + 选中品牌底白字） ---
.fin-time-tabs {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  height: 48px;
  padding: 6px;
  border-radius: 30px;
  background: var(--surface-card);
  border: 0.8px solid #fff;
  box-shadow: 0 2px 10px rgba(var(--theme-shadow-rgb), 0.06);
  box-sizing: border-box;

  @include web-only {
    max-width: 520px;
  }
}

.fin-time-tabs__btn {
  flex: 1;
  height: 36px;
  padding: 0 6px;
  border: none;
  border-radius: 20px;
  background: transparent;
  color: var(--theme-primary);
  font-size: 13px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease;

  &--active {
    background: var(--theme-primary);
    color: #fff;
    font-weight: 600;
    box-shadow: 0 2px 8px rgba(var(--theme-primary-rgb), 0.35);
  }
}

// --- 汇总头（设计稿：白底/浅蓝容器 + 三列） ---
.fin-summary {
  display: flex;
  gap: 6px;
  padding: 12px;
  border-radius: 16px;
  background: #fff;
  border: 0.8px solid #fff;
  box-shadow: 0 4px 16px rgba(var(--theme-shadow-rgb), 0.08);
  box-sizing: border-box;

  @include web-only {
    gap: 10px;
    padding: 14px 16px;
    border-radius: 20px;
  }

  @include mobile-only {
    min-height: 90px;
    // 保持原 H5 样式：白底 + 顶部淡蓝渐变，内嵌三块浅蓝卡
    background:
      linear-gradient(180deg, rgba(var(--theme-primary-rgb), 0.2) 0%, rgba(var(--theme-primary-rgb), 0) 100%),
      #fff;
  }
}

.fin-summary__item {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 10px 4px;
  border-radius: 10px;
  background: var(--auxiliary-1);
  min-width: 0;

  @include web-only {
    padding: 12px 8px;
    border-radius: 12px;
    gap: 6px;
  }
}

.fin-summary__label {
  font-size: 13px;
  color: var(--theme-text-muted);
  line-height: 1.2;
}

.fin-summary__value {
  font-family: $font-family-num, $font-family-base;
  font-size: 16px;
  font-weight: 700;
  line-height: 1.2;
  white-space: nowrap;

  &--income { color: var(--theme-primary); }
  &--expense { color: var(--auxiliary-2); }
  &--profit { color: var(--theme-primary); }
}

// --- 状态 ---
.fin-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  min-height: 200px;
  gap: 12px;
  color: var(--theme-text-muted);
  font-size: 14px;
}

.fin-spinner {
  width: 24px;
  height: 24px;
  border: 3px solid var(--theme-divider);
  border-top-color: var(--theme-primary);
  border-radius: 50%;
  animation: fin-spin 0.8s linear infinite;
}

@keyframes fin-spin {
  to { transform: rotate(360deg); }
}

.fin-retry {
  height: 32px;
  padding: 0 20px;
  border: 1px solid var(--theme-primary);
  border-radius: 16px;
  background: transparent;
  color: var(--theme-primary);
  font-size: 14px;
  cursor: pointer;
}

.fin-empty__btn {
  width: 166px;
  height: 44px;
  border: none;
  border-radius: 22px;
  background: var(--theme-primary);
  color: #fff;
  font-size: 18px;
  font-weight: 600;
  cursor: pointer;
}

.fin-load-more {
  height: 36px;
  padding: 0 24px;
  border: 0;
  background: transparent;
  color: var(--theme-text-muted);
  font-size: 13px;
  cursor: pointer;
}

.fin-list {
  display: flex;
  flex-direction: column;
  gap: 10px;

  // PC：始终双列网格，展开不切瀑布流，避免一排卡片重排成错位两列
  @include web-only {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 20px;
    align-items: stretch;

    // 有展开项时顶对齐：展开卡变高，同行另一张保持原高，不拉齐
    &--has-expanded {
      align-items: start;
    }
  }
}

.fin-list__more {
  @include web-only {
    grid-column: 1 / -1;
  }
}

// --- 订单卡片（设计稿：白底圆角卡） ---
.ord {
  padding: 14px 16px 16px;
  border-radius: 16px;
  background: var(--surface-card);
  border: 0.8px solid #fff;
  box-sizing: border-box;

  @include web-only {
    display: flex;
    flex-direction: column;
    height: 100%;
    margin: 0;
  }
}

.fin-list--has-expanded .ord {
  @include web-only {
    // 顶对齐时按内容高度，避免 height:100% 再被拉满
    height: auto;
  }
}

.ord__top {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 24px;
}

.ord__platform {
  font-size: 15px;
  font-weight: 700;
  color: var(--theme-text);
  flex-shrink: 0;
}

.ord__kickoff {
  flex: 1;
  font-size: 13px;
  color: var(--theme-text);
  min-width: 0;
}

.ord__badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 56px;
  height: 24px;
  padding: 0 8px;
  border-radius: 6px;
  font-size: 13px;
  font-weight: 500;
  flex-shrink: 0;

  /* 等结算：设计稿为浅蓝底 + 蓝字，不用品牌红 */
  &--processing {
    background: #d0def6;
    color: #5b93e6;
  }

  &--completed {
    background: rgba(var(--theme-text-rgb), 0.1);
    color: var(--theme-text-muted);
  }

  /* 已失利 / 已退款 / 已取消：红色角标（PC + H5） */
  &--lost,
  &--refunded,
  &--cancelled {
    background: rgba(var(--theme-primary-rgb), 0.12);
    color: var(--auxiliary-2);
  }

  &--unknown {
    background: rgba(var(--theme-text-rgb), 0.1);
    color: var(--theme-text);
  }
}

.ord__divider {
  height: 1px;
  margin: 6px 0 8px;
  background: rgba(255, 255, 255, 0.9);
}

.ord__league {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 8px;
  min-height: 24px;
}

.ord__league-logo {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  object-fit: contain;
  flex-shrink: 0;
}

.ord__league-logo--fallback {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: #fff;
  border: 1px solid #e4f0fe;
  color: #1c7bff;
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
}

.ord__league-name {
  font-size: 16px;
  font-weight: 700;
  color: var(--theme-text);
}

.ord__panel {
  overflow: hidden;
  border-radius: 18px;
  background-color: #fff;
  background-image: url('@/assets/images/finance/bg_order_arena.svg');
  background-position: top center;
  background-repeat: no-repeat;
  background-size: 100% auto;

  // PC 未展开：面板撑满卡片，保证同行左右卡视觉等高
  @include web-only {
    flex: 1 1 auto;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
}

// --- 对阵区 ---
.ord__arena {
  position: relative;
  border-radius: 18px 18px 0 0;
  overflow: hidden;
  background: transparent;
}

.ord__arena-inner {
  position: relative;
  z-index: 1;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
  align-items: start;
  gap: 8px;
  // 有无比分统一高度，避免左右卡因赛果显隐高低不一
  min-height: 126px;
  padding: 12px 27px 10px;
  background: transparent;
  border-radius: 18px 18px 0 0;
  box-sizing: border-box;
}

.ord__team {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.ord__team-logo {
  width: 44px;
  height: 44px;
  border-radius: 50%;
  object-fit: contain;
  box-sizing: border-box;
  padding: 4px;
  background: #fff;
  flex-shrink: 0;
}

/* 无队徽或图片加载失败时保持同尺寸圆形占位，避免比分上移 */
.ord__team-logo--fallback {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 1px solid #e4f0fe;
  color: #1c7bff;
  font-size: 16px;
  font-weight: 600;
  line-height: 1;
}

.ord__team-name {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  max-width: 100%;
  min-width: 0;
  font-size: 14px;
  font-weight: 500;
  line-height: 20px;
  color: var(--theme-text);
  text-align: center;
}

.ord__team-name-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

// 主/客角标贴队名旁（PC / H5 共用）
.ord__side-tag {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  min-width: 14px;
  height: 14px;
  padding: 0 2px;
  border-radius: 3px;
  font-size: 10px;
  line-height: 1;
  color: #fff;

  &--home {
    background: var(--theme-primary);
  }

  &--away {
    background: rgba(var(--theme-text-rgb), 0.5);
  }
}

.ord__score-area {
  display: flex;
  align-items: center;
  justify-content: center;
  padding-top: 22px;
}

.ord__score {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 29px;
  padding: 0 5px;
  background-repeat: no-repeat;
  background-position: center;
  background-size: 100% 100%;
  font-family: $font-family-num, $font-family-base;
  font-size: 18px;
  font-weight: 700;
  line-height: 1;

  &--default {
    background-image: url('@/assets/images/events/bg_score_default.png');
    color: var(--theme-text);
  }

  &--high {
    background-image: url('@/assets/images/events/bg_score_high.png');
    color: #fff;
  }

  // 无比分时占位，保证左右卡对阵区高度一致
  &--slot {
    visibility: hidden;
    background: none;
  }
}

.ord__vs {
  font-size: 24px;
  font-weight: 700;
  color: var(--theme-text);
}

// --- 金额摘要 ---
.ord__money {
  display: flex;
  flex-direction: column;
  gap: 0;
  margin: 0 12px;
  padding: 0 12px;
  border-radius: 12px;
  background: var(--surface-card);
}

.ord__money-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 44px;

  &:not(:last-child) {
    border-bottom: 1px solid rgba(255, 255, 255, 0.9);
  }
}

.ord__money-label {
  font-size: 12px;
  color: rgba(var(--theme-text-rgb), 0.5);
}

.ord__money-val {
  font-family: $font-family-num, $font-family-base;
  font-size: 14px;
  font-weight: 600;
  color: var(--theme-text);

  &--profit { color: var(--theme-primary); }
}

// --- 展开详情 ---
.ord__detail {
  margin: 8px 12px 0;
  padding: 0 12px;
}

.ord__detail-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 28px;
  padding: 0;
  font-size: 12px;

  &:not(:last-of-type) {
    border-bottom: 1px solid rgba(var(--theme-text-rgb), 0.06);
  }
}

.ord__detail-label {
  width: 56px;
  flex-shrink: 0;
  color: rgba(var(--theme-text-rgb), 0.5);
}

.ord__detail-val {
  flex: 1;
  text-align: left;
  font-size: 12px;
  font-weight: 500;
  color: var(--theme-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;

  &--copy {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    cursor: pointer;
    justify-content: space-between;
    padding: 0;
    border: 0;
    background: transparent;
  }
}

.ord__copy-icon {
  display: block;
  width: 24px;
  height: 20px;
  flex: 0 0 24px;
}

.ord__cancel {
  display: block;
  width: 100%;
  max-width: 88px;
  height: 32px;
  margin: 0;
  border: 1px solid var(--auxiliary-2);
  border-radius: 32px;
  background: transparent;
  color: var(--auxiliary-2);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;

  &:disabled { opacity: 0.5; cursor: not-allowed; }
}

// --- 展开/收起 ---
.ord__actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  min-height: 32px;
  margin: 8px 10px 10px 12px;

  &--cancelable {
    justify-content: space-between;
  }
}

.ord__toggle {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  margin: 0;
  padding: 0;
  border: 0;
  background: transparent;
  cursor: pointer;
}

.ord__toggle-icon {
  display: block;
  width: 20px;
  height: 20px;
  transition: transform 0.15s ease;

  &--up {
    transform: rotate(180deg);
  }
}

@include web-only {
  .fin-summary__item {
    background: var(--surface-card);
  }

  .fin-load-more {
    border: 1px solid var(--theme-divider);
    border-radius: 18px;
    background: #fff;
    color: var(--theme-primary);
  }

  // 未展开且列表无展开项时：操作区沉底，同行左右卡内容对齐
  .fin-list:not(.fin-list--has-expanded) .ord .ord__actions {
    margin-top: auto;
  }
}
</style>
