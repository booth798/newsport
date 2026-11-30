/**
 * 客服业务协调 composable（对齐 Android OnlineServiceCoordinator）。
 *
 * 串联 HTTP 初始化 → WebSocket 连接 → 消息收发 → 发送状态机。
 * 聊天记录缓存在本地。CONNECT 的 lastMessageId 告诉服务端从哪里补发。
 * 离开未满 10 分钟再进来只补新消息；超过 10 分钟才从 0 重新拉历史。
 */
import { ref, reactive, computed, watch, onBeforeUnmount } from 'vue';
import { useI18n } from 'vue-i18n';
import { useUserStore } from '@/store/modules/user';
import { useAppStore } from '@/store/modules/app';
import {
  generateVisitorToken,
  resolveKfBase,
  resolveEntryLinkCode,
  resolveKfUserAvatarUrl,
  kfInitVisitor,
  kfGetConfig,
  kfUploadImage,
  kfUploadVideo,
  buildKfWebSocketUrl,
  buildKfImageUrl,
} from '@/api/kf';
import { SITE_CONFIG } from '@/config/site';
import { useKfWebSocket, KfConnectionState } from './useKfWebSocket';
import { useToast } from './useToast';

const __DEV__ = import.meta.env.DEV;

/* ─── 常量（对齐 Android Coordinator companion） ─── */
const MESSAGE_ACK_TIMEOUT_MS = 15_000;
const AUTO_REPLY_INTERVAL_MS = 10 * 60 * 1_000;
const MAX_IMAGE_SIZE = 10 * 1024 * 1024; // 10MB
const WITHDRAW_WINDOW_MS = 5 * 60 * 1000;
const ALLOWED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/bmp', 'image/webp'];
/** 已撤回的服务端 messageId，用于离线通知幂等，并挡住历史回放再次插入 */
const KF_WITHDRAWN_KEY = 'mysport:kf-withdrawn-ids';
/** 当前会话消息缓存，撤回时同步删掉 */
const KF_MSG_CACHE_KEY = 'mysport:kf-message-cache';
/** 历史游标：lastMessageId + 上次离开时间，刷新后仍按 10 分钟决定是否重拉 */
const KF_SYNC_KEY = 'mysport:kf-sync';

// 访客身份：未登录时也允许连接客服（对齐 Android SportsOnlineServiceHost 的 guest 分支）。
// 用持久化到 localStorage 的稳定随机 id 充当浏览器「设备指纹」，
// 保证同一浏览器多次进入客服复用同一访客身份（历史消息可续接）。
const KF_GUEST_ID_KEY = 'mysport:kf-guest-id';

function resolveGuestKey() {
  let id = '';
  try {
    id = localStorage.getItem(KF_GUEST_ID_KEY) || '';
    if (!id) {
      id = (typeof crypto !== 'undefined' && crypto.randomUUID)
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
      localStorage.setItem(KF_GUEST_ID_KEY, id);
    }
  } catch {
    // localStorage 不可用时退化为本次会话内的临时 id
    id = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }
  return `guest:${id}`;
}

/* ─── 消息方向 & 内容类型 & 发送状态（对齐 Android 枚举） ─── */
export const MessageDirection = Object.freeze({
  TO_OPERATOR: 'TO_OPERATOR',
  FROM_OPERATOR: 'FROM_OPERATOR',
  SYSTEM: 'SYSTEM',
});

export const ContentType = Object.freeze({
  TEXT: 'TEXT',
  IMAGE: 'IMAGE',
  VIDEO: 'VIDEO',
  LINK: 'LINK',
  SYSTEM: 'SYSTEM',
  UNKNOWN: 'UNKNOWN',
});

export const SendState = Object.freeze({
  UPLOADING: 'UPLOADING',
  SENDING: 'SENDING',
  SUBMITTED: 'SUBMITTED',
  SENT: 'SENT',
  FAILED: 'FAILED',
  RECEIVED: 'RECEIVED',
});

let tempIdCounter = 0;
function generateTempId() {
  return `tmp_${Date.now()}_${++tempIdCounter}`;
}

/**
 * @returns 客服协调器的响应式状态与操作方法
 */
function loadWithdrawnIds() {
  try {
    const raw = JSON.parse(localStorage.getItem(KF_WITHDRAWN_KEY) || '[]');
    return new Set((Array.isArray(raw) ? raw : []).map((id) => String(id)));
  } catch {
    return new Set();
  }
}

function saveWithdrawnIds(ids) {
  try {
    localStorage.setItem(KF_WITHDRAWN_KEY, JSON.stringify([...ids]));
  } catch { /* 缓存写失败不影响聊天 */ }
}

/** 读取本地视频时长、宽高，并截一帧做封面 */
function readVideoMeta(file) {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.preload = 'auto';
    video.muted = true;
    video.playsInline = true;
    video.src = objectUrl;

    const fail = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('VIDEO_UNREADABLE'));
    };

    video.onerror = fail;
    video.onloadeddata = () => {
      const duration = Number.isFinite(video.duration) ? Math.round(video.duration) : 0;
      const width = video.videoWidth || 0;
      const height = video.videoHeight || 0;
      const canvas = document.createElement('canvas');
      canvas.width = width || 320;
      canvas.height = height || 180;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        fail();
        return;
      }
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      canvas.toBlob((blob) => {
        URL.revokeObjectURL(objectUrl);
        if (!blob) {
          reject(new Error('VIDEO_UNREADABLE'));
          return;
        }
        resolve({
          duration,
          width: canvas.width,
          height: canvas.height,
          posterFile: new File([blob], 'poster.jpg', { type: 'image/jpeg' }),
        });
      }, 'image/jpeg', 0.82);
    };
  });
}

export function useCustomerService() {
  const userStore = useUserStore();
  const appStore = useAppStore();
  const { t } = useI18n();
  const toast = useToast();
  const withdrawnIds = loadWithdrawnIds();

  /* ─── 响应式状态 ─── */
  const messages = ref([]);
  const connectionState = ref(KfConnectionState.IDLE);
  const errorMessage = ref('');
  const kfName = ref('');
  const kfAvatar = ref('');
  const isInitializing = ref(false);

  /* ─── 内部状态 ─── */
  let visitorToken = null;
  let visitorAccount = null;
  /** EXTEND 视频帧的 sendId：登录用户 ID，访客用 token */
  let selfSendId = null;
  let receiveId = null;
  let kfBase = null;
  let entryLinkCode = null;
  let lastMessageId = 0;
  let lastAutoReplyAt = 0;
  let lastPageClosedAt = 0;
  /** 本次进页已经决定过是否重拉历史，同页重连不再把游标打回 0 */
  let historyCursorToken = '';
  let connectAccount = '';
  let connectUserName = '';
  let connectAvatar = '';
  /** getConfig.json 的 videoMaxFileSize，字节。0 表示后台没给上限，前端不拦 */
  let videoMaxFileSize = 0;
  const ackTimeoutMap = new Map();
  let generation = 0; // 账号版本号

  /* ─── WebSocket ─── */
  const ws = useKfWebSocket({
    onFrame: handleFrame,
    onStateChange: (newState) => {
      connectionState.value = newState;
    },
  });

  /* ─── 帧构建器（对齐 OnlineServiceFrameParser） ─── */

  function buildFrame(type, extra = {}) {
    return JSON.stringify({ type, token: visitorToken, ...extra });
  }

  function buildMsgFrame(text, tempId) {
    return buildFrame('MSG', {
      receiveId,
      text,
      extend: { tempId },
    });
  }

  function buildImageFrame(remoteUrl, tempId) {
    return buildFrame('EXTEND', {
      receiveId,
      text: '',
      extend: { name: 'image', url: remoteUrl, tempId },
    });
  }

  /** 视频 EXTEND：封面走原图片上传，name 固定为 video */
  function buildVideoFrame(meta, tempId) {
    return buildFrame('EXTEND', {
      sendId: selfSendId,
      receiveId,
      text: '',
      time: Date.now(),
      extend: {
        name: 'video',
        url: meta.url,
        poster: meta.poster,
        duration: meta.duration,
        width: meta.width,
        height: meta.height,
        tempId,
      },
    });
  }

  function buildWithdrawFrame(messageId) {
    return buildFrame('WITHDRAW', { messageId });
  }

  function buildAutoReplyFrame() {
    return buildFrame('AUTO_REPLY', { receiveId });
  }

  function buildReadReceiptFrame(time) {
    return buildFrame('READ_RECEIPT', { receiveId, time, extend: {} });
  }

  function buildConnectFrame(account, userName, avatar) {
    // 对齐 mystock / 安卓 OnlineServiceFrameParser.connect：
    // account / userName / avatar 建连时传入，后台才显示真实账号昵称与头像
    const payload = {
      type: 'CONNECT',
      token: visitorToken,
      lastMessageId,
    };
    if (account) payload.account = account;
    if (userName) payload.userName = userName;
    if (avatar) payload.avatar = avatar;
    return JSON.stringify(payload);
  }

  /**
   * 组装 CONNECT 身份：登录传账号+昵称+公网头像；未登录走 guest。
   * 参考 mystock-web ensureAuthProfile。
   */
  async function resolveConnectIdentity() {
    const loggedIn = !!userStore.customerId;
    if (!loggedIn) {
      return {
        identityKey: resolveGuestKey(),
        account: 'guest',
        userName: 'guest',
        avatar: '',
      };
    }

    try {
      await userStore.loadUserProfile();
    } catch {
      /* 失败仍用本地缓存 */
    }

    const profile = userStore.userProfile || userStore.customer || {};
    const account = String(
      profile.username
      || profile.customerNo
      || profile.memberId
      || userStore.customerId
      || '',
    ).trim();
    const userName = String(profile.nickname || profile.username || '').trim() || account;
    const rawAvatar = profile.avatarUrl || profile.avatar || userStore.loggedInAvatarUrl || '';
    const avatar = resolveKfUserAvatarUrl(rawAvatar);

    return {
      identityKey: String(userStore.customerId),
      account,
      userName,
      avatar,
    };
  }

  /* ─── 连接流程（对齐 ensureConnected） ─── */

  async function connect() {
    if (
      connectionState.value === KfConnectionState.CONNECTED ||
      connectionState.value === KfConnectionState.CONNECTING
    ) {
      return;
    }

    isInitializing.value = true;
    errorMessage.value = '';
    const gen = ++generation;

    try {
      const identity = await resolveConnectIdentity();
      if (gen !== generation) return;
      visitorAccount = identity.account;
      selfSendId = identity.identityKey.startsWith('guest:')
        ? null
        : String(identity.identityKey);

      // 确保公开配置已加载
      await appStore.loadPublicConfig();
      if (gen !== generation) return;

      // 对齐 Android SportsOnlineServiceHost + resolveEntryLinkCode：
      // 1. kfBase：customer-service.url 的 origin，缺失时回退主 API 域名
      // 2. entryLinkCode：优先 customer-service.linkcode，兼容旧版从 URL 解析
      // 3. 解析失败时强制刷新一次公开配置再试
      // 4. 所有 HTTP 和 WebSocket 均直连 kfBase（不走本地代理）
      let csUrl = appStore.csUrl;
      let csLinkCode = appStore.csLinkCode;
      kfBase = resolveKfBase(csUrl, SITE_CONFIG.apiBaseUrl);
      entryLinkCode = resolveEntryLinkCode(csLinkCode, csUrl);

      // 兜底：配置为空或解析失败时，强制拉一次公开配置
      if (!kfBase || !entryLinkCode) {
        await appStore.loadPublicConfig({ force: true });
        if (gen !== generation) return;
        csUrl = appStore.csUrl;
        csLinkCode = appStore.csLinkCode;
        if (!kfBase) kfBase = resolveKfBase(csUrl, SITE_CONFIG.apiBaseUrl);
        if (!entryLinkCode) entryLinkCode = resolveEntryLinkCode(csLinkCode, csUrl);
      }

      if (!kfBase) {
        fail('在线客服地址尚未配置');
        return;
      }
      if (!entryLinkCode) {
        fail('在线客服入口 code 尚未获取，请稍后重试');
        return;
      }

      visitorToken = await generateVisitorToken(identity.identityKey);
      if (!selfSendId) selfSendId = visitorToken;
      if (gen !== generation) return;
      restoreMessageCache();
      // 10 分钟内复用游标，避免每次进入 / 刷新都让服务端重放全部历史
      applyHistoryCursor();

      // 访客昵称追加 token 后四位，便于客服区分不同访客
      if (identity.identityKey.startsWith('guest:')) {
        identity.userName = `访客${visitorToken.slice(-4)}`;
      }
      
      if (__DEV__) {
        console.log('[KF] CONNECT 身份', {
          account: identity.account,
          userName: identity.userName,
          avatar: identity.avatar,
          token: `${visitorToken.slice(0, 12)}…`,
        });
      }

      // 1. init.json
      await kfInitVisitor(kfBase, visitorToken);
      if (gen !== generation) return;

      // 2. getConfig.json
      const config = await kfGetConfig(kfBase, visitorToken, entryLinkCode);
      if (gen !== generation) return;

      receiveId = config.linkCode?.trim();
      if (!receiveId) throw new Error('客服配置缺少 linkCode');

      kfName.value = config.kfName || '';
      // kfAvatar 是相对路径（如 /profile/upload/...），需拼接 kfBase 得到完整 URL
      kfAvatar.value = buildKfImageUrl(kfBase, config.kfAvatar) || '';
      // 后台没下发或不是正整数时不在本地卡大小，避免和服务器限制不一致
      videoMaxFileSize = readVideoMaxFileSize(config);

      if (__DEV__) console.log('[KF] 配置获取成功', { receiveId, kfName: kfName.value });

      // 3. 建立 WebSocket（带账号 / 昵称 / 公网头像）
      const wsUrl = buildKfWebSocketUrl(kfBase);
      connectAccount = identity.account;
      connectUserName = identity.userName;
      connectAvatar = identity.avatar;
      const connectPayload = buildConnectFrame(
        connectAccount,
        connectUserName,
        connectAvatar,
      );

      ws.connect(wsUrl, connectPayload);
    } catch (e) {
      if (gen !== generation) return;
      if (__DEV__) console.error('[KF] 连接失败', e);
      fail(e.message || '在线客服连接失败');
    } finally {
      if (gen === generation) {
        isInitializing.value = false;
      }
    }
  }

  function fail(msg) {
    errorMessage.value = msg;
    ws.fail();
    // 将所有 in-flight 消息标为失败
    messages.value.forEach((m) => {
      if (
        m.direction === MessageDirection.TO_OPERATOR &&
        m.sendState !== SendState.SENT &&
        m.sendState !== SendState.FAILED
      ) {
        m.sendState = SendState.FAILED;
        m.errorMessage = '客服连接失败，请点击重试';
      }
    });
    clearAllAckTimeouts();
  }

  /* ─── 帧处理（对齐 handleFrame） ─── */

  function handleFrame({ type, json }) {
    switch (type) {
      case 'BIND_SUCCESS':
        handleBindSuccess();
        break;
      case 'SET_OPERATOR':
        receiveId = json.operatorId || receiveId;
        break;
      case 'MSG':
      case 'EXTEND':
      case 'SYSTEM':
        handleIncomingMessage(type, json);
        break;
      case 'MSG_ACK':
        handleAck(json);
        break;
      case 'WITHDRAW_NOTICE':
      case 'WITHDRAW_SYNC':
        handleWithdraw(json);
        break;
      case 'ERROR': {
        // 撤回失败只取消这一条的「撤回中」，其他 ERROR 不改撤回状态
        if (json.operation === 'WITHDRAW') {
          clearWithdrawing(json.messageId);
          if (json.message) toast.error(json.message);
          break;
        }
        const msg = json.message || '';
        if (msg) toast.error(msg);
        if (msg.includes('not connected') || msg.includes('receiveId does not match')) {
          // 重启连接
          ws.disconnect();
          connect();
        } else {
          errorMessage.value = msg;
        }
        break;
      }
      default:
        break;
    }
  }

  function handleBindSuccess() {
    errorMessage.value = '';
    // 自动重发未完成消息
    retryInFlightMessages();
    // 检查是否需要发送欢迎语
    requestWelcomeMessageIfNeeded();
  }

  /**
   * 处理服务端推送的消息帧（对齐 saveIncomingFrame）。
   */
  function handleIncomingMessage(frameType, json) {
    const extend = typeof json.extend === 'string'
      ? tryParseJson(json.extend)
      : (json.extend || null);
    const text = json.text || extend?.text || '';
    const clientTempId = extend?.tempId || json.tempId;
    const serverMessageId = json.messageId ?? extend?.messageId;
    if (serverMessageId != null && withdrawnIds.has(String(serverMessageId))) return;
    // 自己发的和客服发的都要推进游标，否则下次 CONNECT 仍从 0 重放
    if (serverMessageId != null) updateLastMessageId(serverMessageId);
    // 保存服务端 localId，撤回通知通过该字段定位原消息。
    const serverLocalId = json.localId || extend?.localId || null;

    // 自己发送的消息回显，更新本地状态而不重复插入
    if (clientTempId) {
      const existing = messages.value.find((m) => m.clientTempId === clientTempId);
      if (existing) {
        existing.serverMessageId = serverMessageId;
        existing.sendState = SendState.SENT;
        existing.errorMessage = '';
        cancelAckTimeout(clientTempId);
        return;
      }
    }

    // 按 serverMessageId 去重
    if (serverMessageId != null && messages.value.some((m) => m.serverMessageId != null && String(m.serverMessageId) === String(serverMessageId))) {
      return;
    }

    const contentType = resolveContentType(frameType, extend);
    const direction = resolveDirection(frameType, json, extend);
    const createdAt = json.time || Date.now();

    const msg = reactive({
      clientTempId: clientTempId || generateTempId(),
      serverMessageId,
      serverLocalId,
      direction,
      contentType,
      text,
      imageUrl: contentType === ContentType.IMAGE ? resolveImagePath(extend?.url) : null,
      videoUrl: contentType === ContentType.VIDEO ? resolveImagePath(extend?.url) : null,
      posterUrl: contentType === ContentType.VIDEO ? resolveImagePath(extend?.poster) : null,
      remoteVideoPath: contentType === ContentType.VIDEO ? (extend?.url || null) : null,
      remotePosterPath: contentType === ContentType.VIDEO ? (extend?.poster || null) : null,
      videoDuration: contentType === ContentType.VIDEO ? Number(extend?.duration) || 0 : null,
      videoWidth: contentType === ContentType.VIDEO ? Number(extend?.width) || 0 : null,
      videoHeight: contentType === ContentType.VIDEO ? Number(extend?.height) || 0 : null,
      linkUrl: extend?.url && contentType === ContentType.LINK ? extend.url : null,
      linkType: extend?.type || null,
      sendState: SendState.RECEIVED,
      errorMessage: '',
      createdAt,
    });

    messages.value.push(msg);
  }

  function resolveContentType(frameType, extend) {
    if (frameType === 'SYSTEM') return ContentType.SYSTEM;
    if (frameType === 'MSG') return ContentType.TEXT;
    if (extend?.name === 'image') return ContentType.IMAGE;
    if (extend?.name === 'video') return ContentType.VIDEO;
    if (extend?.name === 'link') return ContentType.LINK;
    return ContentType.UNKNOWN;
  }

  /**
   * 推断消息方向（对齐 Android resolveMessageDirection）。
   */
  function resolveDirection(frameType, json, extend) {
    if (frameType === 'SYSTEM') return MessageDirection.SYSTEM;

    // 检查显式方向字段
    const directionFields = ['direction', 'messageDirection', 'fromType', 'senderType', 'role'];
    for (const field of directionFields) {
      const val = (json[field] || extend?.[field] || '').toString().toLowerCase().trim();
      if (!val) continue;
      const outgoing = ['to_operator', 'out', 'outgoing', 'send', 'sent', 'mine', 'self', 'user', 'visitor', 'customer', 'youke'];
      const incoming = ['from_operator', 'in', 'incoming', 'receive', 'received', 'operator', 'kf', 'kefu', 'service', 'staff'];
      if (outgoing.includes(val)) return MessageDirection.TO_OPERATOR;
      if (incoming.includes(val)) return MessageDirection.FROM_OPERATOR;
    }

    // 按 sender/receiver 字段与本地身份匹配
    const senderFields = ['sender', 'senderId', 'from', 'fromId', 'token', 'account'];
    const visitorIds = [visitorToken, visitorAccount].filter(Boolean).map((s) => s.toLowerCase());

    for (const field of senderFields) {
      const val = (json[field] || extend?.[field] || '').toString().toLowerCase().trim();
      if (val && visitorIds.includes(val)) return MessageDirection.TO_OPERATOR;
      if (val && receiveId && val === receiveId.toLowerCase()) return MessageDirection.FROM_OPERATOR;
    }

    // 默认视为客服发来的消息
    return MessageDirection.FROM_OPERATOR;
  }

  function resolveImagePath(remotePath) {
    if (!remotePath) return null;
    return buildKfImageUrl(kfBase, remotePath);
  }

  function updateLastMessageId(id) {
    const next = greaterMessageId(lastMessageId, id);
    if (String(next) === String(lastMessageId)) return;
    lastMessageId = next;
    writeKfSync({ lastMessageId: next });
    refreshConnectPayload();
  }

  /* ─── ACK 处理 ─── */

  function handleAck(json) {
    const extend = typeof json.extend === 'string' ? tryParseJson(json.extend) : (json.extend || null);
    const clientTempId = extend?.tempId || json.tempId;
    if (!clientTempId) return;

    const msg = messages.value.find((m) => m.clientTempId === clientTempId);
    if (msg) {
      msg.serverMessageId = extend?.messageId || json.messageId;
      msg.sendState = SendState.SENT;
      msg.errorMessage = '';
      cancelAckTimeout(clientTempId);
      updateLastMessageId(msg.serverMessageId);
    }
  }

  function scheduleAckTimeout(clientTempId, gen) {
    cancelAckTimeout(clientTempId);
    const timer = setTimeout(() => {
      ackTimeoutMap.delete(clientTempId);
      if (gen !== generation) return;
      const msg = messages.value.find((m) => m.clientTempId === clientTempId);
      if (msg && msg.sendState === SendState.SUBMITTED) {
        msg.sendState = SendState.FAILED;
        msg.errorMessage = '消息发送超时，请重试';
      }
    }, MESSAGE_ACK_TIMEOUT_MS);
    ackTimeoutMap.set(clientTempId, timer);
  }

  function cancelAckTimeout(clientTempId) {
    const timer = ackTimeoutMap.get(clientTempId);
    if (timer) {
      clearTimeout(timer);
      ackTimeoutMap.delete(clientTempId);
    }
  }

  function clearAllAckTimeouts() {
    for (const timer of ackTimeoutMap.values()) {
      clearTimeout(timer);
    }
    ackTimeoutMap.clear();
  }

  /* ─── 撤回（对齐 handleWithdrawNotice） ─── */

  function handleWithdraw(json) {
    const extend = typeof json.extend === 'string' ? tryParseJson(json.extend) : (json.extend || null);
    const localIdFields = ['localId', 'serverLocalId', 'withdrawLocalId', 'targetLocalId'];
    const msgIdFields = ['targetMessageId', 'withdrawMessageId', 'messageId'];
    const seen = new Set();

    const dropByMessageId = (val) => {
      if (val == null || !String(val).trim()) return false;
      const targetId = String(val);
      if (seen.has(targetId)) return false;
      seen.add(targetId);
      // 重复通知只记一次，消息不在列表里也要挡住后续历史回放
      withdrawnIds.add(targetId);
      saveWithdrawnIds(withdrawnIds);
      const idx = messages.value.findIndex(
        (m) => m.serverMessageId != null && String(m.serverMessageId) === targetId,
      );
      if (idx >= 0) messages.value.splice(idx, 1);
      persistMessageCache();
      return true;
    };

    // 通知可能只带 localId，先换成服务端 messageId 再删，方便和历史回放对齐
    for (const field of localIdFields) {
      const val = extend?.[field] ?? json[field];
      if (val == null || !String(val).trim()) continue;
      const targetId = String(val);
      const hit = messages.value.find(
        (m) => m.serverLocalId != null && String(m.serverLocalId) === targetId,
      );
      if (hit?.serverMessageId != null) dropByMessageId(hit.serverMessageId);
    }

    for (const field of msgIdFields) {
      dropByMessageId(extend?.[field] ?? json[field]);
    }
  }

  /* ─── 欢迎语（对齐 requestWelcomeMessageIfNeeded） ─── */

  function requestWelcomeMessageIfNeeded() {
    const now = Date.now();
    if (lastAutoReplyAt && now - lastAutoReplyAt < AUTO_REPLY_INTERVAL_MS) return;
    if (lastPageClosedAt && now - lastPageClosedAt < AUTO_REPLY_INTERVAL_MS) return;

    const queued = ws.send(buildAutoReplyFrame());
    if (queued) {
      lastAutoReplyAt = now;
      writeKfSync({ lastAutoReplyAt: now });
    }
  }

  /* ─── 重发未完成消息（对齐 retryInFlightOutgoingMessages） ─── */

  function retryInFlightMessages() {
    const recoverable = messages.value.filter(
      (m) =>
        m.direction === MessageDirection.TO_OPERATOR &&
        (m.sendState === SendState.SENDING ||
          m.sendState === SendState.SUBMITTED ||
          m.sendState === SendState.FAILED)
    );
    // 最多重发 20 条
    for (const msg of recoverable.slice(0, 20)) {
      retryMessage(msg.clientTempId);
    }
  }

  /* ─── 发送文本（对齐 sendText） ─── */

  function sendText(content) {
    const text = content?.trim();
    if (!text) return;

    const gen = generation;
    const isConnected = connectionState.value === KfConnectionState.CONNECTED;
    const tempId = generateTempId();

    const msg = reactive({
      clientTempId: tempId,
      serverMessageId: null,
      direction: MessageDirection.TO_OPERATOR,
      contentType: ContentType.TEXT,
      text,
      imageUrl: null,
      localImageUrl: null,
      sendState: isConnected ? SendState.SENDING : SendState.FAILED,
      errorMessage: isConnected ? '' : '客服当前未连接，请点击重试',
      createdAt: Date.now(),
    });
    messages.value.push(msg);

    if (!isConnected) return;

    const queued = ws.send(buildMsgFrame(text, tempId));
    msg.sendState = queued ? SendState.SUBMITTED : SendState.FAILED;
    if (!queued) msg.errorMessage = '消息发送失败，请重试';
    if (queued) scheduleAckTimeout(tempId, gen);
  }

  /* ─── 发送图片（对齐 sendImage） ─── */

  async function sendImage(file) {
    if (!file) return;

    // 校验格式与大小
    if (!ALLOWED_IMAGE_TYPES.includes(file.type)) {
      errorMessage.value = '仅支持 PNG、JPEG、GIF、BMP、WebP 格式图片';
      return;
    }
    if (file.size > MAX_IMAGE_SIZE) {
      errorMessage.value = '图片大小不能超过 10MB';
      return;
    }

    const gen = generation;
    const isConnected = connectionState.value === KfConnectionState.CONNECTED;
    const tempId = generateTempId();
    // 创建本地预览 URL
    const localUrl = URL.createObjectURL(file);

    const msg = reactive({
      clientTempId: tempId,
      serverMessageId: null,
      direction: MessageDirection.TO_OPERATOR,
      contentType: ContentType.IMAGE,
      text: '',
      imageUrl: localUrl,
      localImageUrl: localUrl,
      remoteImagePath: null,
      sendState: isConnected ? SendState.UPLOADING : SendState.FAILED,
      errorMessage: isConnected ? '' : '客服当前未连接，请点击重试',
      createdAt: Date.now(),
    });
    messages.value.push(msg);

    if (!isConnected) return;

    try {
      // HTTP 上传图片
      const result = await kfUploadImage(kfBase, visitorToken, file);
      if (gen !== generation) return;

      msg.remoteImagePath = result.url;
      msg.imageUrl = resolveImagePath(result.url);
      msg.sendState = SendState.SENDING;

      // WebSocket 发送 EXTEND 帧
      const queued = ws.send(buildImageFrame(result.url, tempId));
      msg.sendState = queued ? SendState.SUBMITTED : SendState.FAILED;
      if (!queued) msg.errorMessage = '图片发送失败，请重试';
      if (queued) scheduleAckTimeout(tempId, gen);
    } catch (e) {
      if (gen !== generation) return;
      msg.sendState = SendState.FAILED;
      msg.errorMessage = e.message || '图片上传失败';
    }
  }

  /* ─── 发送视频：封面走图片接口，视频走 uploadVideo.json ─── */

  async function sendVideo(file) {
    if (!file) return;
    // 选中后立刻按后台上限拦截，避免先上传再等服务端返回「文件过大」
    if (videoMaxFileSize > 0 && file.size > videoMaxFileSize) {
      toast.error(t('视频过大', { size: formatByteSize(videoMaxFileSize) }));
      return;
    }

    const gen = generation;
    const isConnected = connectionState.value === KfConnectionState.CONNECTED;
    const tempId = generateTempId();
    const localUrl = URL.createObjectURL(file);

    const msg = reactive({
      clientTempId: tempId,
      serverMessageId: null,
      direction: MessageDirection.TO_OPERATOR,
      contentType: ContentType.VIDEO,
      text: '',
      imageUrl: null,
      videoUrl: localUrl,
      posterUrl: '',
      localVideoUrl: localUrl,
      remoteVideoPath: null,
      remotePosterPath: null,
      videoDuration: 0,
      videoWidth: 0,
      videoHeight: 0,
      playing: false,
      sendState: isConnected ? SendState.UPLOADING : SendState.FAILED,
      errorMessage: isConnected ? '' : '客服当前未连接，请点击重试',
      createdAt: Date.now(),
    });
    messages.value.push(msg);
    if (!isConnected) return;

    try {
      const meta = await readVideoMeta(file);
      if (gen !== generation) return;
      msg.videoDuration = meta.duration;
      msg.videoWidth = meta.width;
      msg.videoHeight = meta.height;

      const poster = await kfUploadImage(kfBase, visitorToken, meta.posterFile);
      if (gen !== generation) return;
      msg.remotePosterPath = poster.url;
      msg.posterUrl = resolveImagePath(poster.url);

      const uploaded = await kfUploadVideo(kfBase, file);
      if (gen !== generation) return;
      msg.remoteVideoPath = uploaded.url;
      msg.videoUrl = resolveImagePath(uploaded.url) || uploaded.url;
      msg.sendState = SendState.SENDING;

      const queued = ws.send(buildVideoFrame({
        url: uploaded.url,
        poster: poster.url,
        duration: meta.duration,
        width: meta.width,
        height: meta.height,
      }, tempId));
      msg.sendState = queued ? SendState.SUBMITTED : SendState.FAILED;
      if (!queued) msg.errorMessage = t('发送失败');
      if (queued) scheduleAckTimeout(tempId, gen);
    } catch (e) {
      if (gen !== generation) return;
      msg.sendState = SendState.FAILED;
      const raw = e?.message || '';
      msg.errorMessage = raw === 'VIDEO_TOO_LARGE'
        ? (videoMaxFileSize > 0
          ? t('视频过大', { size: formatByteSize(videoMaxFileSize) })
          : t('视频过大未知'))
        : raw === 'VIDEO_UNREADABLE'
          ? t('视频读取失败')
          : (raw || t('发送失败'));
      toast.error(msg.errorMessage);
    }
  }

  /**
   * 撤回本人消息。messageId 只用服务端 ID（MSG_ACK.extend.messageId 或历史记录 ID）。
   * 5 分钟窗口由界面控制按钮，服务端拒绝时保留原消息并展示 ERROR.message。
   */
  function findMessageByServerId(messageId) {
    if (messageId == null || !String(messageId).trim()) return null;
    const targetId = String(messageId);
    return messages.value.find(
      (item) => item.serverMessageId != null && String(item.serverMessageId) === targetId,
    ) || null;
  }

  /** 撤回失败：按 messageId 取消「撤回中」，原消息保留 */
  function clearWithdrawing(messageId) {
    const msg = findMessageByServerId(messageId);
    if (msg) msg.withdrawing = false;
  }

  function withdrawMessage(serverMessageId) {
    if (serverMessageId == null || !String(serverMessageId).trim()) return false;
    if (connectionState.value !== KfConnectionState.CONNECTED) return false;
    const msg = findMessageByServerId(serverMessageId);
    if (msg?.withdrawing) return false;
    if (msg) msg.withdrawing = true;
    const id = /^\d+$/.test(String(serverMessageId)) ? Number(serverMessageId) : serverMessageId;
    const queued = ws.send(buildWithdrawFrame(id));
    if (!queued && msg) msg.withdrawing = false;
    return queued;
  }

  /* ─── 重试单条消息（对齐 retry） ─── */

  function retryMessage(clientTempId) {
    if (connectionState.value !== KfConnectionState.CONNECTED) return false;
    const msg = messages.value.find((m) => m.clientTempId === clientTempId);
    if (!msg) return false;

    const gen = generation;
    msg.sendState = SendState.SENDING;
    msg.errorMessage = '';

    let queued = false;
    if (msg.contentType === ContentType.TEXT) {
      queued = ws.send(buildMsgFrame(msg.text, clientTempId));
    } else if (msg.contentType === ContentType.IMAGE) {
      if (msg.remoteImagePath) {
        // 已上传过，直接重发 EXTEND 帧
        queued = ws.send(buildImageFrame(msg.remoteImagePath, clientTempId));
      } else {
        // 需要重新上传（Web 端无法保留原始 File，标记失败提示重新选择）
        msg.sendState = SendState.FAILED;
        msg.errorMessage = '本地图片已失效，请重新选择';
        return false;
      }
    } else if (msg.contentType === ContentType.VIDEO) {
      if (msg.remoteVideoPath) {
        queued = ws.send(buildVideoFrame({
          url: msg.remoteVideoPath,
          poster: msg.remotePosterPath,
          duration: msg.videoDuration,
          width: msg.videoWidth,
          height: msg.videoHeight,
        }, clientTempId));
      } else {
        msg.sendState = SendState.FAILED;
        msg.errorMessage = '本地视频已失效，请重新选择';
        return false;
      }
    }

    msg.sendState = queued ? SendState.SUBMITTED : SendState.FAILED;
    if (!queued) msg.errorMessage = '消息发送失败，请重试';
    if (queued) scheduleAckTimeout(clientTempId, gen);
    return queued;
  }

  /* ─── 已读回执（对齐 markLatestVisibleMessageRead） ─── */

  function sendReadReceipt() {
    if (connectionState.value !== KfConnectionState.CONNECTED) return;
    const incoming = messages.value.filter(
      (m) => m.direction === MessageDirection.FROM_OPERATOR || m.direction === MessageDirection.SYSTEM
    );
    const latest = incoming[incoming.length - 1];
    if (!latest) return;
    ws.send(buildReadReceiptFrame(latest.createdAt));
  }

  /* ─── 手动重试连接 ─── */

  function retryConnect() {
    connect();
  }

  /* ─── 断开连接（对齐 disconnectWhenPageClosed） ─── */

  function persistLeaveStamp() {
    if (!visitorToken) return;
    // 记下离开时间。10 分钟内再进只补新消息，超过才重新拉历史
    lastPageClosedAt = Date.now();
    const saved = readKfSync();
    const savedId = saved && saved.token === visitorToken ? saved.lastMessageId : 0;
    writeKfSync({
      lastClosedAt: lastPageClosedAt,
      // 历史还没回放完时不要用 0 覆盖已经记过的游标
      lastMessageId: greaterMessageId(savedId, lastMessageId),
      lastAutoReplyAt,
    });
  }

  function disconnect() {
    persistLeaveStamp();
    clearAllAckTimeouts();
    ws.disconnect();
  }

  /* ─── 生命周期清理 ─── */

  // 刷新时组件卸载可能来不及，pagehide 先把离开时间写下去
  window.addEventListener('pagehide', persistLeaveStamp);

  onBeforeUnmount(() => {
    window.removeEventListener('pagehide', persistLeaveStamp);
    disconnect();
  });

  /* ─── 历史游标：10 分钟内不重拉，超时才让服务端从 0 补发 ─── */

  function readKfSync() {
    try {
      const raw = JSON.parse(localStorage.getItem(KF_SYNC_KEY) || 'null');
      return raw && typeof raw === 'object' ? raw : null;
    } catch {
      return null;
    }
  }

  function writeKfSync(patch) {
    if (!visitorToken) return;
    const prev = readKfSync();
    const base = prev && prev.token === visitorToken ? prev : { token: visitorToken };
    try {
      localStorage.setItem(KF_SYNC_KEY, JSON.stringify({ ...base, token: visitorToken, ...patch }));
    } catch { /* 游标写失败时下次进入会重新拉历史 */ }
  }

  /** 只比较十进制 messageId，避免 UUID 把游标比乱 */
  function normalizeMessageId(id) {
    if (id == null || id === '' || id === 0 || id === '0') return null;
    const digits = String(id).trim();
    if (!/^\d+$/.test(digits)) return null;
    const stripped = digits.replace(/^0+/, '');
    return stripped || null;
  }

  function greaterMessageId(current, incoming) {
    const next = normalizeMessageId(incoming);
    const prev = normalizeMessageId(current);
    if (!next) return prev ? asMessageCursor(prev) : 0;
    if (!prev) return asMessageCursor(next);
    if (next.length !== prev.length) {
      return next.length > prev.length ? asMessageCursor(next) : asMessageCursor(prev);
    }
    return next > prev ? asMessageCursor(next) : asMessageCursor(prev);
  }

  function asMessageCursor(digits) {
    if (!digits) return 0;
    if (digits.length > 15) return digits;
    return Number(digits);
  }

  function maxCachedMessageId() {
    let best = 0;
    for (const msg of messages.value) {
      best = greaterMessageId(best, msg.serverMessageId);
    }
    return best;
  }

  function refreshConnectPayload() {
    if (!visitorToken || (!connectAccount && !connectUserName)) return;
    ws.setConnectPayload(buildConnectFrame(connectAccount, connectUserName, connectAvatar));
  }

  /**
   * 离开不足 10 分钟：带上已有 lastMessageId，服务端只补这之后的消息。
   * 超过 10 分钟或没有离开记录：lastMessageId 用 0，重新拉历史。
   */
  function applyHistoryCursor() {
    if (historyCursorToken === visitorToken) return;
    historyCursorToken = visitorToken;

    const saved = readKfSync();
    const sameVisitor = saved && saved.token === visitorToken;
    const closedAt = sameVisitor ? Number(saved.lastClosedAt) || 0 : 0;
    const withinWindow = closedAt > 0 && Date.now() - closedAt < AUTO_REPLY_INTERVAL_MS;
    if (!withinWindow) {
      lastMessageId = 0;
      lastPageClosedAt = 0;
      lastAutoReplyAt = 0;
      return;
    }

    lastPageClosedAt = closedAt;
    lastAutoReplyAt = Number(saved.lastAutoReplyAt) || 0;
    lastMessageId = greaterMessageId(saved.lastMessageId, maxCachedMessageId());
  }

  /* ─── 本地消息缓存：撤回通知要能删掉缓存，历史回放不再插入 ─── */

  function persistMessageCache() {
    if (!visitorToken) return;
    try {
      const payload = {
        token: visitorToken,
        messages: messages.value
          .filter((m) => m.sendState === SendState.SENT || m.sendState === SendState.RECEIVED)
          .map((m) => ({
            clientTempId: m.clientTempId,
            serverMessageId: m.serverMessageId,
            serverLocalId: m.serverLocalId || null,
            direction: m.direction,
            contentType: m.contentType,
            text: m.text || '',
            imageUrl: m.remoteImagePath ? resolveImagePath(m.remoteImagePath) : (m.imageUrl || null),
            remoteImagePath: m.remoteImagePath || null,
            videoUrl: m.remoteVideoPath ? (resolveImagePath(m.remoteVideoPath) || m.videoUrl) : (m.videoUrl || null),
            posterUrl: m.remotePosterPath ? resolveImagePath(m.remotePosterPath) : (m.posterUrl || null),
            remoteVideoPath: m.remoteVideoPath || null,
            remotePosterPath: m.remotePosterPath || null,
            videoDuration: m.videoDuration ?? null,
            videoWidth: m.videoWidth ?? null,
            videoHeight: m.videoHeight ?? null,
            linkUrl: m.linkUrl || null,
            linkType: m.linkType || null,
            sendState: m.sendState,
            createdAt: m.createdAt,
          })),
      };
      localStorage.setItem(KF_MSG_CACHE_KEY, JSON.stringify(payload));
    } catch { /* 缓存写失败不影响聊天 */ }
  }

  function restoreMessageCache() {
    try {
      const raw = JSON.parse(localStorage.getItem(KF_MSG_CACHE_KEY) || 'null');
      if (!raw || raw.token !== visitorToken || !Array.isArray(raw.messages)) return;
      const existing = new Set(messages.value.map((m) => String(m.serverMessageId || m.clientTempId)));
      raw.messages.forEach((item) => {
        if (item.serverMessageId != null && withdrawnIds.has(String(item.serverMessageId))) return;
        const key = String(item.serverMessageId || item.clientTempId);
        if (existing.has(key)) return;
        messages.value.push(reactive({
          ...item,
          playing: false,
          errorMessage: '',
          imageUrl: item.remoteImagePath ? resolveImagePath(item.remoteImagePath) : item.imageUrl,
          videoUrl: item.remoteVideoPath ? (resolveImagePath(item.remoteVideoPath) || item.videoUrl) : item.videoUrl,
          posterUrl: item.remotePosterPath ? resolveImagePath(item.remotePosterPath) : item.posterUrl,
        }));
      });
      messages.value.sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
    } catch { /* 缓存损坏则忽略 */ }
  }

  watch(messages, () => persistMessageCache(), { deep: true });

  /* ─── 工具函数 ─── */

  /** 只接受正数字节数；缺字段、0、非法值都当成「后台未限制」 */
  function readVideoMaxFileSize(config) {
    const size = Number(config?.videoMaxFileSize);
    if (!Number.isFinite(size) || size <= 0) return 0;
    return size;
  }

  /** 把字节数收成用户能看懂的大小，整 MB 不带小数 */
  function formatByteSize(bytes) {
    const mb = bytes / (1024 * 1024);
    if (mb >= 1) {
      const rounded = bytes % (1024 * 1024) === 0 ? mb : Math.round(mb * 10) / 10;
      return `${rounded}MB`;
    }
    const kb = Math.max(1, Math.round(bytes / 1024));
    return `${kb}KB`;
  }


  function tryParseJson(str) {
    try { return JSON.parse(str); } catch { return null; }
  }

  return {
    /** 消息列表（reactive 数组） */
    messages,
    /** 连接状态 */
    connectionState,
    /** 错误消息 */
    errorMessage,
    /** 客服名称 */
    kfName,
    /** 客服头像 */
    kfAvatar,
    /** 是否正在初始化（HTTP 阶段） */
    isInitializing,
    /** 是否已连接 */
    isConnected: computed(() => connectionState.value === KfConnectionState.CONNECTED),
    /** 建立连接 */
    connect,
    /** 断开连接 */
    disconnect,
    /** 手动重试连接 */
    retryConnect,
    /** 发送文本消息 */
    sendText,
    /** 发送图片消息 */
    sendImage,
    /** 发送视频消息 */
    sendVideo,
    /** 撤回本人消息（服务端 messageId） */
    withdrawMessage,
    /** 重试失败消息 */
    retryMessage,
    /** 发送已读回执 */
    sendReadReceipt,
  };
}
