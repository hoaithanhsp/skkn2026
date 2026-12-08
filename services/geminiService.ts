import { GoogleGenAI, ThinkingLevel } from "@google/genai";
import {
  SYSTEM_INSTRUCTION,
  AiProvider,
  FALLBACK_MODELS,
  getFallbackModels,
  getSelectableModels,
  getDefaultModel,
  getModelConfigSafe,
  isGemini3Or4
} from "../constants";
import { TitleAnalysisResult } from '../types';
import { apiKeyManager, getKeyManager } from './apiKeyManager';
import { maskGoogleAiApiKey } from './googleAiApiKey';

export type FallbackNoticeCallback = (notice: string | null) => void;
export type KeyChangedCallback = (newKey: string) => void;

let globalFallbackNoticeCallback: FallbackNoticeCallback | null = null;
let globalKeyChangedCallback: KeyChangedCallback | null = null;

export const setOnFallbackNotice = (callback: FallbackNoticeCallback | null) => {
  globalFallbackNoticeCallback = callback;
};

export const setOnKeyChanged = (callback: KeyChangedCallback | null) => {
  globalKeyChangedCallback = callback;
};

// Giữ alias tương thích ngược
export const setOnActiveKeyChange = (listener: KeyChangedCallback | null) => {
  globalKeyChangedCallback = listener;
};

const emitFallbackNotice = (notice: string | null, localCallback?: FallbackNoticeCallback) => {
  localCallback?.(notice);
  globalFallbackNoticeCallback?.(notice);
};

const emitKeyChanged = (newKey: string) => {
  if (globalKeyChangedCallback && newKey) {
    globalKeyChangedCallback(newKey);
  }
};

// ============================================================
// SERVER PROXY STATUS (Vercel Edge /api/gemini — giữ key ngầm 100%)
// ============================================================
export interface ServerProxyStatus {
  checked: boolean;
  available: boolean;
  keyCount: number;
}

let serverProxyStatus: ServerProxyStatus = {
  checked: false,
  available: false,
  keyCount: 0,
};

export const getServerProxyStatus = (): ServerProxyStatus => ({ ...serverProxyStatus });

export const checkServerProxyAvailable = async (force = false): Promise<ServerProxyStatus> => {
  if (serverProxyStatus.checked && !force) {
    return { ...serverProxyStatus };
  }
  if (typeof window === 'undefined' || typeof fetch === 'undefined') {
    serverProxyStatus = { checked: true, available: false, keyCount: 0 };
    return { ...serverProxyStatus };
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const res = await fetch('/api/gemini', {
        method: 'GET',
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });
      const contentType = res.headers.get('content-type') || '';
      if (res.ok && contentType.includes('application/json')) {
        const data = await res.json();
        serverProxyStatus = {
          checked: true,
          available: Boolean(data?.available),
          keyCount: Number(data?.keyCount) || 0,
        };
      } else {
        serverProxyStatus = { checked: true, available: false, keyCount: 0 };
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    serverProxyStatus = { checked: true, available: false, keyCount: 0 };
  }
  return { ...serverProxyStatus };
};

// ============================================================
// PHÂN LOẠI LỖI (api.md v5.0)
// ============================================================
export type ApiErrorType =
  | 'ABORTED'
  | 'TIMEOUT'
  | 'INVALID_API_KEY'
  | 'QUOTA_EXCEEDED'
  | 'RATE_LIMIT'
  | 'PERMISSION_DENIED'
  | 'MODEL_NOT_FOUND'
  | 'MODEL_OVERLOADED'
  | 'TRANSIENT_SERVER_ERROR'
  | 'INVALID_ARGUMENT'
  | 'NETWORK_ERROR'
  | 'UNKNOWN';

const TIMEOUT_MESSAGE = '⏰ Hết thời gian chờ phản hồi từ AI.';
const ABORT_MESSAGE = 'Đã hủy bỏ quá trình.';

const createAbortError = () => new DOMException(ABORT_MESSAGE, 'AbortError');

/**
 * Lỗi xảy ra khi model ĐÃ trả về một phần nội dung. Không chuyển model để tránh nội dung bị viết lại và nhân đôi.
 */
export class PartialStreamError extends Error {
  readonly partialText: string;
  readonly cause: unknown;
  constructor(partialText: string, cause: unknown) {
    const causeMessage = (cause as any)?.message || String(cause);
    super(causeMessage);
    this.name = 'PartialStreamError';
    this.partialText = partialText;
    this.cause = cause;
  }
}

// Lấy mã HTTP thật của lỗi: ưu tiên error.status, sau đó mới dò "code": NNN / got status: NNN
const getHttpStatus = (error: any, message: string): number | null => {
  const candidates = [error?.status, error?.httpCode, error?.code, error?.cause?.status];
  for (const value of candidates) {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 100 && value < 600) return value;
  }
  const codeMatch = message.match(/"code"\s*:\s*(\d{3})/);
  if (codeMatch) return Number(codeMatch[1]);
  const statusMatch = message.match(/\b(?:got status|status(?: code)?|HTTP)[:\s]+(\d{3})\b/i);
  if (statusMatch) return Number(statusMatch[1]);
  return null;
};

// Trích xuất thời gian gợi ý chờ thử lại (giây) từ thông báo lỗi 429 của Google
export const extractRetryDelaySeconds = (error: any): number | undefined => {
  let serialized = '';
  try { serialized = JSON.stringify(error || {}); } catch { /* circular */ }
  const raw = `${error?.message || ''} ${serialized}`;
  const m1 = raw.match(/retry\s+in\s+([\d.]+)\s*s/i);
  if (m1) return Math.ceil(Number(m1[1]));
  const m2 = raw.match(/"retryDelay"\s*:\s*"([\d.]+)s"/i);
  if (m2) return Math.ceil(Number(m2[1]));
  return undefined;
};

// Nhận diện lỗi giới hạn theo phút (RPM/TPM) so với hết quota theo ngày (RPD)
export const isPerMinuteRateLimit = (error: any): boolean => {
  let serialized = '';
  try { serialized = JSON.stringify(error || {}); } catch { /* circular */ }
  const raw = `${error?.message || ''} ${serialized}`.toLowerCase();
  if (raw.includes('perday') || raw.includes('per_day') || raw.includes('daily')) return false;
  if (
    raw.includes('perminute') ||
    raw.includes('per_minute') ||
    raw.includes('per minute') ||
    raw.includes('requests per minute') ||
    raw.includes('tokens per minute') ||
    raw.includes('rate limit') ||
    raw.includes('too many requests')
  ) {
    return true;
  }
  const delaySec = extractRetryDelaySeconds(error);
  return delaySec !== undefined && delaySec > 0 && delaySec <= 90;
};

export const parseApiError = (error: any): ApiErrorType => {
  if (error instanceof PartialStreamError) return parseApiError(error.cause);

  const message: string = (typeof error === 'string' ? error : error?.message) || String(error ?? '');
  const lower = message.toLowerCase();
  let serialized = '';
  try {
    if (error && typeof error === 'object') serialized = JSON.stringify(error).toLowerCase();
  } catch { /* circular */ }
  const combined = `${lower} ${serialized}`;

  if (error?.name === 'AbortError' || lower.includes('aborterror') || message.includes('Đã hủy')) {
    return 'ABORTED';
  }
  if (message.includes('Hết thời gian chờ')) return 'TIMEOUT';

  const status = getHttpStatus(error, message);

  // Timeout / DEADLINE_EXCEEDED phải xét TRƯỚC quota, vì "deadline_exceeded" chứa chữ "exceeded"
  if (status === 504 || combined.includes('deadline_exceeded') || combined.includes('deadline exceeded') ||
    combined.includes('gateway timeout')) {
    return 'TRANSIENT_SERVER_ERROR';
  }

  // 1. Key sai/hết hạn — kiểm tra TRƯỚC 400 vì Google trả key sai dưới dạng 400 INVALID_ARGUMENT
  if (combined.includes('api_key_invalid') || combined.includes('api key not valid') ||
    combined.includes('api key expired') || combined.includes('api_key_expired') ||
    combined.includes('invalid api key')) {
    return 'INVALID_API_KEY';
  }
  // 2. 401
  if (status === 401 || combined.includes('unauthenticated') || combined.includes('unauthorized')) {
    return 'INVALID_API_KEY';
  }
  // 3. 429 / quota / rate limit
  if (status === 429 || combined.includes('resource_exhausted') || combined.includes('quota') ||
    combined.includes('rate limit') || combined.includes('too many requests')) {
    return isPerMinuteRateLimit(error) ? 'RATE_LIMIT' : 'QUOTA_EXCEEDED';
  }
  // 4. 403
  if (status === 403 || combined.includes('permission_denied') || combined.includes('forbidden')) {
    return 'PERMISSION_DENIED';
  }
  // 5. 404
  if (status === 404 || combined.includes('not_found') || combined.includes('is not found') ||
    combined.includes('not supported for generatecontent')) {
    return 'MODEL_NOT_FOUND';
  }
  // 6. 503 / quá tải model
  if (status === 503 || combined.includes('"unavailable"') || combined.includes('status: unavailable') ||
    combined.includes('overloaded') || combined.includes('high demand') || combined.includes('try again later') ||
    combined.includes('temporarily unavailable')) {
    return 'MODEL_OVERLOADED';
  }
  // 7. 5xx khác
  if ((status !== null && status >= 500) || combined.includes('"internal"') || combined.includes('bad gateway')) {
    return 'TRANSIENT_SERVER_ERROR';
  }
  // 8. 400
  if (status === 400 || combined.includes('invalid_argument') || combined.includes('bad request')) {
    return 'INVALID_ARGUMENT';
  }
  // 9. Mạng
  if (combined.includes('failed to fetch') || combined.includes('fetch failed') || combined.includes('networkerror') ||
    combined.includes('network error') || combined.includes('net::err_') || combined.includes('econnreset') ||
    combined.includes('etimedout') || combined.includes('load failed') || combined.includes('econnrefused')) {
    return 'NETWORK_ERROR';
  }
  return 'UNKNOWN';
};

// Lỗi cho phép chuyển model fallback (NETWORK_ERROR không chuyển model khi mạng cục bộ bị ngắt)
export const isFallbackableError = (errorType: ApiErrorType): boolean =>
  errorType === 'QUOTA_EXCEEDED' ||
  errorType === 'RATE_LIMIT' ||
  errorType === 'PERMISSION_DENIED' ||
  errorType === 'MODEL_NOT_FOUND' ||
  errorType === 'MODEL_OVERLOADED' ||
  errorType === 'TRANSIENT_SERVER_ERROR' ||
  errorType === 'INVALID_ARGUMENT' ||
  errorType === 'TIMEOUT';

// Lỗi chỉ do khả dụng của model/server (KHÔNG đánh dấu phạt API key)
const isModelAvailabilityError = (errorType: ApiErrorType, provider: AiProvider): boolean =>
  errorType === 'MODEL_OVERLOADED' ||
  errorType === 'TRANSIENT_SERVER_ERROR' ||
  errorType === 'MODEL_NOT_FOUND' ||
  errorType === 'TIMEOUT' ||
  (provider === 'agent-platform' && errorType === 'PERMISSION_DENIED');

// Lỗi gắn với KEY (quota / rate limit / key lỗi / không có quyền)
export const isKeyRelatedError = (errorType: ApiErrorType): boolean =>
  errorType === 'INVALID_API_KEY' ||
  errorType === 'QUOTA_EXCEEDED' ||
  errorType === 'RATE_LIMIT' ||
  errorType === 'PERMISSION_DENIED';

const getFallbackReason = (errorType: ApiErrorType): string => {
  switch (errorType) {
    case 'QUOTA_EXCEEDED': return 'hết lượt quota';
    case 'RATE_LIMIT': return 'đang bị giới hạn tốc độ';
    case 'MODEL_NOT_FOUND': return 'không khả dụng với API key này';
    case 'PERMISSION_DENIED': return 'không mở cho API key này';
    case 'INVALID_ARGUMENT': return 'không nhận cấu hình yêu cầu';
    case 'TIMEOUT': return 'phản hồi quá lâu';
    default: return 'đang bận';
  }
};

// Hàm tạo thông báo lỗi thân thiện
export const getFriendlyErrorMessage = (error: any): { type: string; title: string; message: string; suggestions: string[] } => {
  const errorType = parseApiError(error);
  const stats = apiKeyManager.getKeyStats();

  switch (errorType) {
    case 'QUOTA_EXCEEDED':
      return {
        type: 'quota',
        title: '⚠️ Đã hết quota trên tất cả key và model hiện có',
        message: stats.total <= 1
          ? 'API key hiện tại đã hết hạn mức trên tất cả các model miễn phí. Bạn nên thêm 2–5 API key từ các Gmail khác nhau để app tự động xoay vòng không bị ngắt quãng.'
          : `Tất cả ${stats.total} API key trong kho đều đã hết hạn mức (hoặc đang tạm nghỉ) trên các model miễn phí. Hãy dán thêm API key mới hoặc đợi hồi phục.`,
        suggestions: [
          '🔑 Bấm "Thêm / Quản lý nhiều API Key" → dán cùng lúc nhiều key từ các Gmail khác nhau (mỗi dòng 1 key) để app tự xoay vòng',
          '🌐 Tạo thêm API key miễn phí tại aistudio.google.com/api-keys bằng tài khoản Gmail khác',
          '⏰ Đợi vài phút (nếu hết hạn mức phút RPM) hoặc đến hôm sau khi quota ngày reset (14h–15h giờ VN)',
          '💾 Bấm "Lưu phiên" ở thanh bên trái để không mất tiến độ sáng kiến đang viết'
        ]
      };

    case 'RATE_LIMIT':
      return {
        type: 'rate_limit',
        title: '🚦 Vượt giới hạn tốc độ gửi yêu cầu (RPM)',
        message: 'Các API key đang gửi quá nhiều yêu cầu trong 1 phút. Hạn mức tốc độ sẽ tự hồi phục sau khoảng 30–60 giây.',
        suggestions: [
          '⏳ Đợi 30–60 giây rồi bấm "Thử lại" để tiếp tục ngay',
          '🔑 Dán thêm 2–3 API key dự phòng trong Cài đặt để app tự chuyển key khi bị giới hạn tốc độ',
          '🔄 Không bấm nút gửi nhiều lần liên tiếp'
        ]
      };

    case 'MODEL_OVERLOADED':
    case 'TRANSIENT_SERVER_ERROR':
      return {
        type: 'model_overloaded',
        title: '⚡ Model AI đang quá tải tạm thời',
        message: 'Các model Google Gemini hiện đang quá tải tạm thời. Đây là lỗi dịch vụ từ phía Google, không phải lỗi API Key.',
        suggestions: [
          '🔄 Bấm "Thử lại" sau vài chục giây — nội dung các phần đã hoàn tất vẫn được giữ nguyên',
          '⚡ Chọn model tốc độ cao như Gemini 4 Hydrogen hoặc Gemini 3.5 Flash-Lite trong Cài đặt',
          '🔑 Giữ nguyên API Key hiện tại (key của bạn vẫn hoạt động bình thường)'
        ]
      };

    case 'MODEL_NOT_FOUND':
      return {
        type: 'not_found',
        title: '🔍 Model không khả dụng',
        message: 'Model hoặc endpoint không khả dụng với API Key này.',
        suggestions: [
          '🔄 App đã tự động thử các model miễn phí dự phòng',
          '📋 Chọn Gemini 4 Hydrogen hoặc Gemini 3.8 Flash trong Cài đặt'
        ]
      };

    case 'INVALID_API_KEY':
      return {
        type: 'auth',
        title: '🔐 API Key không hợp lệ hoặc đã hết hạn',
        message: 'API Key không hợp lệ hoặc đã bị thu hồi. Vui lòng kiểm tra lại trong Cài đặt.',
        suggestions: [
          '🔑 Mở Cài đặt API Key → bấm "Kiểm tra tất cả" để lọc bỏ key lỗi',
          '🆕 Tạo API Key mới tại Google AI Studio (aistudio.google.com/api-keys)',
          '📋 Đảm bảo copy đầy đủ key (AIzaSy... hoặc AQ...), không thừa ký tự'
        ]
      };

    case 'PERMISSION_DENIED':
      return {
        type: 'permission',
        title: '🔒 API Key chưa được cấp quyền',
        message: 'Google đã nhận API key nhưng dự án/key chưa được cấp quyền gọi dịch vụ hoặc model đã chọn.',
        suggestions: [
          '⚙️ Kiểm tra API đã được bật (Gemini API / Agent Platform API) trong dự án Google Cloud',
          '🔑 Kiểm tra API restrictions trên key hoặc thêm key từ tài khoản Gmail khác',
          '🤖 Thử chọn model khác trong Cài đặt'
        ]
      };

    case 'INVALID_ARGUMENT':
      return {
        type: 'invalid_argument',
        title: '⚙️ Yêu cầu không được model chấp nhận',
        message: 'Model từ chối cấu hình hoặc nội dung yêu cầu (lỗi 400). Có thể tài liệu tham khảo quá dài hoặc model không hỗ trợ tham số.',
        suggestions: [
          '🤖 Chọn model Gemini 4 Hydrogen hoặc Gemini 3.8 Flash trong Cài đặt',
          '📝 Giảm độ dài tài liệu tham khảo nếu quá lớn'
        ]
      };

    case 'NETWORK_ERROR':
      return {
        type: 'network',
        title: '🌐 Lỗi kết nối mạng',
        message: 'Không thể kết nối đến máy chủ Google AI. Hãy kiểm tra kết nối internet của bạn.',
        suggestions: [
          '📶 Kiểm tra kết nối WiFi/Internet',
          '🔄 Bấm "Thử lại" khi mạng ổn định',
          '🌍 Thử sử dụng mạng khác'
        ]
      };

    case 'TIMEOUT':
      return {
        type: 'timeout',
        title: '⏰ Hết thời gian chờ',
        message: 'AI không gửi thêm dữ liệu trong thời gian dài. Có thể do mạng chậm hoặc model đang quá tải.',
        suggestions: [
          '🔄 Bấm "Thử lại" — thường sẽ nhanh hơn ở lần sau',
          '📶 Kiểm tra kết nối mạng',
          '📝 Giảm độ dài tài liệu tham khảo nếu quá lớn'
        ]
      };

    case 'ABORTED':
      return {
        type: 'aborted',
        title: '🛑 Đã hủy bỏ',
        message: 'Quá trình đã bị hủy bởi người dùng. Nội dung các phần đã hoàn tất vẫn được giữ nguyên.',
        suggestions: [
          '🔄 Bấm "Thử lại" để viết lại phần vừa hủy'
        ]
      };

    default:
      return {
        type: 'unknown',
        title: '❌ Đã xảy ra lỗi',
        message: (typeof error === 'string' ? error : error?.message) || 'Có lỗi không xác định xảy ra khi gọi AI.',
        suggestions: [
          '🔄 Bấm "Thử lại" để tiếp tục từ bước hiện tại',
          '🔑 Kiểm tra kho API Key trong Cài đặt',
          '⏰ Đợi một lúc rồi thử lại'
        ]
      };
  }
};

const readStoredProvider = (): AiProvider => {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem('google_ai_provider') === 'agent-platform'
      ? 'agent-platform'
      : 'gemini';
  } catch {
    return 'gemini';
  }
};

let currentApiKey: string | null = null;
let currentSelectedModel: string | null = null;
let currentProvider: AiProvider = readStoredProvider();

// Model trả 404 trong phiên hiện tại → tạm bỏ qua để không gọi lại vô ích
const unavailableModels = new Set<string>();
// Model báo lỗi 400 liên quan thinkingConfig → gửi lại không kèm thinkingConfig
const noThinkingModels = new Set<string>();

const modelCacheKey = (model: string, provider: AiProvider) => `${provider}:${model}`;

const isThinkingConfigError = (error: any): boolean => {
  let serialized = '';
  try {
    if (error && typeof error === 'object') serialized = JSON.stringify(error).toLowerCase();
  } catch { /* circular */ }
  const msg = `${String(error?.message || '').toLowerCase()} ${serialized}`;
  return (
    msg.includes('thinking') ||
    msg.includes('thinking_config') ||
    msg.includes('thinkingconfig') ||
    msg.includes('thinking_level') ||
    msg.includes('thinkinglevel')
  );
};

// Ẩn mọi chuỗi giống API key (AIza... / AQ...) trước khi hiển thị chi tiết lỗi kỹ thuật ra UI
export const sanitizeErrorForDisplay = (raw: string): string => {
  return String(raw || '')
    .replace(/\b(?:AIza[0-9A-Za-z_-]{10,}|AQ\.[0-9A-Za-z._-]{10,})\b/g, (m) => maskGoogleAiApiKey(m))
    .slice(0, 600);
};

// ============================================================
// CLIENT FACTORY DUY NHẤT (api.md §III)
// ============================================================
export const createGoogleAiClient = (apiKey: string, provider: AiProvider = 'gemini') => {
  if (provider === 'agent-platform') {
    // Cờ định tuyến của Google Gen AI SDK tới aiplatform.googleapis.com ở chế độ API key
    return new GoogleGenAI({ vertexai: true, apiKey });
  }
  return new GoogleGenAI({ apiKey });
};

/**
 * Lưu cấu hình gọi AI. Mỗi lần gọi là một request độc lập (không dùng lịch sử chat),
 * nên đổi key/model/provider không làm mất ngữ cảnh.
 */
export const initializeGeminiChat = (apiKey: string, selectedModel?: string, provider?: AiProvider) => {
  const nextProvider = provider ?? readStoredProvider();
  if (currentApiKey !== apiKey || currentProvider !== nextProvider) {
    unavailableModels.clear();
  }
  currentApiKey = apiKey;
  currentProvider = nextProvider;
  currentSelectedModel = selectedModel || getDefaultModel(currentProvider);
};

export const updateApiKey = (apiKey: string, selectedModel?: string, provider?: AiProvider) => {
  if (provider && provider !== currentProvider) {
    unavailableModels.clear();
    currentProvider = provider;
  }
  if (apiKey !== currentApiKey) {
    unavailableModels.clear();
  }
  currentApiKey = apiKey;
  if (selectedModel) currentSelectedModel = selectedModel;
};

export const getCurrentProvider = () => currentProvider;

const resolveActiveProvider = (provider?: AiProvider): AiProvider => {
  if (provider) return provider;
  const stored = readStoredProvider();
  return stored || currentProvider || 'gemini';
};

// Sắp xếp models với model được chọn đầu tiên, theo sau là chuỗi fallback chuẩn (loại trùng & bỏ 404)
export const getOrderedModels = (selectedModel?: string | null, provider: AiProvider = currentProvider): string[] => {
  const preferredModel = selectedModel || currentSelectedModel;
  const fallbackChain = getFallbackModels(provider);
  const allowed = new Set([...getSelectableModels(provider), ...fallbackChain]);

  const ordered = (!preferredModel || !allowed.has(preferredModel))
    ? [...fallbackChain]
    : [preferredModel, ...fallbackChain.filter((model) => model !== preferredModel)];

  const available = ordered.filter((model) => !unavailableModels.has(modelCacheKey(model, provider)));
  return available.length > 0 ? available : ordered;
};

type TaskType = 'main' | 'auxiliary';

// Tạo cấu hình chuẩn cho từng thế hệ model (Gemini 4.x/3.x vs 2.x) và provider (api.md v5.0)
const buildGenerationConfig = ({
  model,
  provider,
  taskType,
  systemInstruction,
  enableSearch = false,
  customConfig
}: {
  model: string;
  provider: AiProvider;
  taskType: TaskType;
  systemInstruction?: string;
  enableSearch?: boolean;
  customConfig?: Record<string, any>;
}) => {
  const safeDefaults = getModelConfigSafe(model);
  const isModern = isGemini3Or4(model);
  const isLiteModel = model.includes('lite');
  const thinkingAllowed = !noThinkingModels.has(modelCacheKey(model, provider));
  const config: Record<string, any> = { ...(customConfig || {}) };

  if (systemInstruction && !config.systemInstruction) {
    config.systemInstruction = systemInstruction;
  }
  if (!config.maxOutputTokens) {
    config.maxOutputTokens = taskType === 'auxiliary'
      ? Math.min(safeDefaults.maxOutputTokens || 16384, 16384)
      : (safeDefaults.maxOutputTokens || 65536);
  }

  if (isModern) {
    // Gemini 4.x & 3.x: TUYỆT ĐỐI KHÔNG gửi temperature, topP, topK, thinkingBudget
    delete config.temperature;
    delete config.topP;
    delete config.topK;
    delete config.thinkingBudget;
    if (thinkingAllowed && provider === 'gemini' && !isLiteModel) {
      config.thinkingConfig = {
        thinkingLevel: taskType === 'auxiliary' ? ThinkingLevel.LOW : ThinkingLevel.MEDIUM
      };
    } else {
      delete config.thinkingConfig;
    }
  } else {
    // Gemini 2.x (Agent Platform)
    if (config.temperature === undefined) {
      config.temperature = safeDefaults.temperature ?? (taskType === 'auxiliary' ? 0.5 : 0.7);
    }
    if (taskType === 'main') {
      if (config.topK === undefined && safeDefaults.topK !== undefined) config.topK = safeDefaults.topK;
      if (config.topP === undefined && safeDefaults.topP !== undefined) config.topP = safeDefaults.topP;
      if (thinkingAllowed && provider === 'gemini' && !config.thinkingConfig && !isLiteModel && safeDefaults.thinkingBudget) {
        config.thinkingConfig = { thinkingBudget: safeDefaults.thinkingBudget };
      }
    }
  }

  // Google Search chỉ bật với Gemini API
  if (enableSearch && provider === 'gemini') {
    config.tools = [{ googleSearch: {} }];
  } else {
    delete config.tools;
  }

  return config;
};

// Hết thời gian khi KHÔNG nhận được dữ liệu mới trong khoảng này (đếm lại sau mỗi chunk)
const DEFAULT_IDLE_TIMEOUT = 150_000;
const DEFAULT_REQUEST_TIMEOUT = 120_000;

// Chờ có thể hủy bằng AbortSignal (dùng cho nhịp chờ ngắn khi dính RPM)
const sleepWithAbort = (ms: number, signal?: AbortSignal): Promise<void> => {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
};

// ============================================================
// SERVER PROXY HELPERS (/api/gemini)
// ============================================================
const buildProxyRequestBody = (
  model: string,
  contents: any,
  config: Record<string, any>,
  stream: boolean
) => {
  const normalizedContents = typeof contents === 'string'
    ? [{ role: 'user', parts: [{ text: contents }] }]
    : Array.isArray(contents)
      ? contents
      : [contents];

  const { systemInstruction, tools, abortSignal: _abortSignal, ...generationConfig } = config || {};
  void _abortSignal;
  return {
    model,
    contents: normalizedContents,
    ...(systemInstruction ? { systemInstruction } : {}),
    ...(Array.isArray(tools) && tools.length > 0 ? { tools } : {}),
    generationConfig,
    stream,
  };
};

// Trích xuất text từ 1 JSON candidate của Gemini REST API (bỏ qua thought summary)
const extractTextFromRestPayload = (data: any): string => {
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((p: any) => p && typeof p.text === 'string' && !p.thought)
    .map((p: any) => p.text)
    .join('');
};

const callServerProxyGenerateContent = async ({
  model,
  contents,
  config,
  signal,
}: {
  model: string;
  contents: any;
  config: Record<string, any>;
  signal?: AbortSignal;
}): Promise<{ text: string; modelVersion: string }> => {
  const res = await fetch('/api/gemini', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(buildProxyRequestBody(model, contents, config, false)),
    signal,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const err: any = new Error(errText || `Server proxy got status: ${res.status}`);
    err.status = res.status;
    throw err;
  }

  const data = await res.json();
  return {
    text: extractTextFromRestPayload(data),
    modelVersion: data?.modelVersion || model,
  };
};

const callServerProxyStream = async ({
  model,
  prompt,
  config,
  onText,
  options,
}: {
  model: string;
  prompt: string;
  config: Record<string, any>;
  onText: (text: string) => void;
  options: StreamOptions;
}): Promise<{ text: string; finishReason?: string }> => {
  const controller = new AbortController();
  const externalSignal = options.signal;
  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  const timeoutMs = options.timeoutMs ?? DEFAULT_IDLE_TIMEOUT;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectIdle: (reason: unknown) => void = () => { };
  const idlePromise = new Promise<never>((_, reject) => { rejectIdle = reject; });
  const armIdleTimer = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      rejectIdle(new Error(`${TIMEOUT_MESSAGE} (Không nhận được dữ liệu mới sau ${Math.round(timeoutMs / 1000)} giây)`));
      controller.abort();
    }, timeoutMs);
  };
  const abortPromise = new Promise<never>((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(createAbortError()), { once: true });
  });
  abortPromise.catch(() => { /* tránh unhandled rejection */ });

  armIdleTimer();
  try {
    const run = (async () => {
      const res = await fetch('/api/gemini', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildProxyRequestBody(model, prompt, config, true)),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        const err: any = new Error(errText || `Server proxy got status: ${res.status}`);
        err.status = res.status;
        throw err;
      }

      if (!res.body) {
        throw new Error('Server proxy không trả về luồng dữ liệu.');
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let text = '';
      let finishReason: string | undefined;

      const processLine = (rawLine: string) => {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) return;
        const jsonStr = line.slice(5).trim();
        if (!jsonStr || jsonStr === '[DONE]') return;
        try {
          const parsed = JSON.parse(jsonStr);
          const chunkText = extractTextFromRestPayload(parsed);
          if (chunkText) {
            text += chunkText;
            onText(chunkText);
          }
          const reason = parsed?.candidates?.[0]?.finishReason;
          if (reason) finishReason = String(reason);
        } catch {
          // Bỏ qua frame SSE không đầy đủ
        }
      };

      try {
        while (true) {
          const readResult = await reader.read();
          if (controller.signal.aborted) throw createAbortError();
          if (readResult.done) break;
          armIdleTimer();

          buffer += decoder.decode(readResult.value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() || '';
          for (const rawLine of lines) {
            processLine(rawLine);
          }
        }
        buffer += decoder.decode();
        if (buffer.trim()) {
          for (const rawLine of buffer.split(/\r?\n/)) {
            processLine(rawLine);
          }
        }
      } finally {
        try { reader.releaseLock(); } catch { /* ignore */ }
      }

      if (text && !finishReason) {
        throw new Error('Kết nối bị ngắt trước khi AI viết xong (không nhận được tín hiệu kết thúc).');
      }
      return { text, finishReason };
    })();

    return await Promise.race([run, idlePromise, abortPromise]);
  } finally {
    if (timer) clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
};

// Helper lấy danh sách key ứng viên cho 1 model (tôn trọng provider và allowKeyRotation)
const resolveCandidateKeys = (
  model: string,
  preferredKey: string | null | undefined,
  provider: AiProvider,
  allowKeyRotation: boolean
): string[] => {
  if (!allowKeyRotation) {
    return preferredKey ? [preferredKey] : [];
  }
  const manager = getKeyManager(provider);
  const poolKeys = manager.getAvailableKeysForModel(model, preferredKey || undefined);
  if (poolKeys.length > 0) return poolKeys;
  // Nếu tất cả key trong pool đang cooldown trên model này nhưng có key chưa từng đăng ký vào pool
  if (preferredKey && !manager.getAllKeys().some(k => k.key === preferredKey)) {
    return [preferredKey];
  }
  return [];
};

export interface StreamOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  taskType?: TaskType;
  useSearch?: boolean;
  systemInstruction?: string;
}

export interface StreamResult {
  text: string;
  finishReason?: string;
  model: string;
}

// Gọi stream một lần với một model: có timeout theo chunk thật sự và hủy được request
const streamOnce = async (
  ai: GoogleGenAI,
  model: string,
  provider: AiProvider,
  prompt: string,
  onText: (text: string) => void,
  options: StreamOptions
): Promise<{ text: string; finishReason?: string }> => {
  const controller = new AbortController();
  const externalSignal = options.signal;
  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  const timeoutMs = options.timeoutMs ?? DEFAULT_IDLE_TIMEOUT;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectIdle: (reason: unknown) => void = () => { };
  const idlePromise = new Promise<never>((_, reject) => { rejectIdle = reject; });
  const armIdleTimer = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      rejectIdle(new Error(`${TIMEOUT_MESSAGE} (Không nhận được dữ liệu mới sau ${Math.round(timeoutMs / 1000)} giây)`));
      controller.abort();
    }, timeoutMs);
  };
  const abortPromise = new Promise<never>((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(createAbortError()), { once: true });
  });
  abortPromise.catch(() => { /* tránh unhandled rejection */ });

  armIdleTimer();
  try {
    const config = buildGenerationConfig({
      model,
      provider,
      taskType: options.taskType ?? 'main',
      systemInstruction: options.systemInstruction,
      enableSearch: options.useSearch
    });
    config.abortSignal = controller.signal;

    const run = (async () => {
      const stream = await ai.models.generateContentStream({ model, contents: prompt, config });
      let text = '';
      let finishReason: string | undefined;
      for await (const chunk of stream) {
        if (controller.signal.aborted) throw createAbortError();
        armIdleTimer();
        const chunkText = chunk.text;
        if (chunkText) {
          text += chunkText;
          onText(chunkText);
        }
        const reason = chunk.candidates?.[0]?.finishReason;
        if (reason) finishReason = String(reason);
      }
      // Luồng đóng mà không có tín hiệu kết thúc → kết nối bị cắt, nội dung có thể dở dang
      if (text && !finishReason) {
        throw new Error('Kết nối bị ngắt trước khi AI viết xong (không nhận được tín hiệu kết thúc).');
      }
      return { text, finishReason };
    })();

    return await Promise.race([run, idlePromise, abortPromise]);
  } finally {
    if (timer) clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
};

/**
 * Sinh nội dung dạng stream với cơ chế chống ngắt quãng 2 tầng (Multi-Key × Multi-Model)
 * + Server Proxy /api/gemini + chờ ngắn tự động khi dính RPM <= 35s.
 * Prompt tự chứa đủ ngữ cảnh (không dùng lịch sử chat).
 */
export const streamGenerate = async (
  prompt: string,
  onChunk: (text: string) => void,
  options: StreamOptions = {}
): Promise<StreamResult> => {
  if (options.signal?.aborted) throw createAbortError();
  const provider = currentProvider;

  if (provider === 'gemini' && !serverProxyStatus.checked) {
    await checkServerProxyAvailable();
  }

  const manager = getKeyManager(provider);
  const initialKey = currentApiKey || manager.getActiveKey();
  if (!initialKey && !(provider === 'gemini' && serverProxyStatus.available)) {
    throw new Error('Vui lòng cấu hình API Key trước khi sử dụng tính năng này.');
  }

  const resolvedOptions: StreamOptions = {
    taskType: 'main',
    systemInstruction: SYSTEM_INSTRUCTION,
    ...options,
    useSearch: !!options.useSearch && provider === 'gemini',
  };

  const executePass = async (): Promise<StreamResult> => {
    const modelsToTry = getOrderedModels(currentSelectedModel, provider);
    let lastError: unknown = null;
    let activePreferredKey = currentApiKey || manager.getActiveKey(modelsToTry[0]) || '';

    console.log(`🚀 [streamGenerate] Thử ${modelsToTry.length} model: ${modelsToTry.join(' → ')}`);

    for (let mIdx = 0; mIdx < modelsToTry.length; mIdx++) {
      const model = modelsToTry[mIdx];
      if (options.signal?.aborted) throw createAbortError();

      const keysForModel = resolveCandidateKeys(model, activePreferredKey, provider, true);
      let modelFailedByAvailability = false;

      // Tầng 1: Thử lần lượt tất cả các API key khả dụng trên CÙNG model này
      for (let kIdx = 0; kIdx < keysForModel.length; kIdx++) {
        const keyToUse = keysForModel[kIdx];
        let retriedWithoutThinking = false;

        while (true) {
          if (options.signal?.aborted) throw createAbortError();
          let emitted = '';

          try {
            console.log(`🤖 [streamGenerate] Model ${model} | Key [${kIdx + 1}/${keysForModel.length}] (${maskGoogleAiApiKey(keyToUse)})`);
            const ai = createGoogleAiClient(keyToUse, provider);
            const result = await streamOnce(ai, model, provider, prompt, (text) => {
              emitted += text;
              onChunk(text);
            }, resolvedOptions);

            if (keyToUse !== currentApiKey && provider === currentProvider) {
              currentApiKey = keyToUse;
              emitKeyChanged(keyToUse);
            }
            console.log(`✅ [streamGenerate] Thành công với model ${model}`);
            emitFallbackNotice(null);
            return { ...result, model };
          } catch (error: any) {
            if (options.signal?.aborted) throw createAbortError();
            if (emitted) {
              console.warn(`⚠️ [streamGenerate] Model ${model} lỗi sau khi đã trả một phần nội dung; không tự fallback.`);
              throw new PartialStreamError(emitted, error);
            }

            lastError = error;
            const errorType = parseApiError(error);
            console.warn(`⚠️ [streamGenerate] ${model} (${maskGoogleAiApiKey(keyToUse)}) lỗi ${errorType}:`, error?.message || error);

            const cacheK = modelCacheKey(model, provider);
            // Nếu đang bật Google Search Grounding (tools) mà gặp lỗi (400/403/429/5xx trên Free Tier) → tắt tools & thử lại ngay trên đúng (key, model)
            if (
              resolvedOptions.useSearch &&
              errorType !== 'INVALID_API_KEY' &&
              errorType !== 'NETWORK_ERROR' &&
              errorType !== 'ABORTED'
            ) {
              console.warn(`⚠️ [streamGenerate] Tắt Google Search Grounding và thử lại ${model}...`);
              resolvedOptions.useSearch = false;
              continue;
            }

            // 400 INVALID_ARGUMENT (thinkingConfig hoặc tham số model không hỗ trợ) → thử lại không kèm thinkingConfig trước, nếu vẫn 400 thì chuyển model dự phòng
            if (errorType === 'INVALID_ARGUMENT') {
              if (!retriedWithoutThinking && !noThinkingModels.has(cacheK)) {
                noThinkingModels.add(cacheK);
                retriedWithoutThinking = true;
                continue;
              }
              if (isThinkingConfigError(error) || mIdx < modelsToTry.length - 1) {
                modelFailedByAvailability = true;
                break;
              }
            }

            // Lỗi do model/server (503/500/502/504/404/timeout hoặc 403 Agent Platform) → KHÔNG phạt key, chuyển model
            if (isModelAvailabilityError(errorType, provider)) {
              if (errorType === 'MODEL_NOT_FOUND') unavailableModels.add(cacheK);
              modelFailedByAvailability = true;
              break;
            }

            // Lỗi quota / rate limit / key sai / quyền → đánh dấu cặp (key, model) và xoay key kế tiếp
            if (isKeyRelatedError(errorType)) {
              if (errorType === 'QUOTA_EXCEEDED' || errorType === 'RATE_LIMIT') {
                manager.markKeyModelQuotaError(keyToUse, model, errorType, {
                  isPerMinute: isPerMinuteRateLimit(error),
                  retryDelaySec: extractRetryDelaySeconds(error),
                });
              } else {
                manager.markKeyError(keyToUse, errorType, model);
              }

              const nextKey = keysForModel[kIdx + 1];
              if (nextKey) {
                activePreferredKey = nextKey;
                emitFallbackNotice(
                  `🔑 Key hiện tại hết lượt ${model} — tự động xoay sang key dự phòng (${kIdx + 2}/${keysForModel.length})...`
                );
              }
              break; // Chuyển sang key tiếp theo trong keysForModel
            }

            // Lỗi cứng (NETWORK_ERROR, ABORTED, 400 payload xấu...)
            throw error;
          }
        }

        if (modelFailedByAvailability) break;
      }

      // Tầng 1b: Dự phòng qua Server Proxy ngầm /api/gemini nếu đã cấu hình trên Vercel
      if (!modelFailedByAvailability && provider === 'gemini' && serverProxyStatus.available) {
        let proxyEmitted = '';
        try {
          emitFallbackNotice(`🛡️ Đang kết nối kho key dự phòng bảo mật trên máy chủ (${model})...`);
          const proxyConfig = buildGenerationConfig({
            model,
            provider,
            taskType: resolvedOptions.taskType ?? 'main',
            systemInstruction: resolvedOptions.systemInstruction,
            enableSearch: resolvedOptions.useSearch,
          });
          const result = await callServerProxyStream({
            model,
            prompt,
            config: proxyConfig,
            onText: (text) => {
              proxyEmitted += text;
              onChunk(text);
            },
            options: resolvedOptions,
          });
          console.log(`✅ [streamGenerate] Hoàn tất qua Server Proxy với ${model}`);
          emitFallbackNotice(null);
          return { ...result, model };
        } catch (proxyError: any) {
          if (options.signal?.aborted) throw createAbortError();
          if (proxyEmitted) {
            throw new PartialStreamError(proxyEmitted, proxyError);
          }
          lastError = proxyError;
          console.warn(`⚠️ [streamGenerate] Server Proxy (${model}) lỗi:`, proxyError?.message || proxyError);
          if (parseApiError(proxyError) === 'MODEL_NOT_FOUND') {
            unavailableModels.add(modelCacheKey(model, provider));
          }
        }
      }

      // Tầng 2: Hết key trên model này (hoặc model bận) → chuyển sang model Free Tier kế tiếp (hạn mức riêng!)
      const nextModel = modelsToTry[mIdx + 1];
      if (nextModel) {
        const reason = lastError ? getFallbackReason(parseApiError(lastError)) : 'đang tạm nghỉ';
        console.log(`⏭️ [streamGenerate] Tự động chuyển từ ${model} sang ${nextModel} (${reason})...`);
        emitFallbackNotice(`🔄 Đang tự động chuyển từ ${model} sang ${nextModel} (do ${model} ${reason})...`);
      }
    }

    throw lastError || new Error('Tất cả API key và model miễn phí đều đã hết hạn mức. Vui lòng thêm API key mới hoặc thử lại sau.');
  };

  try {
    return await executePass();
  } catch (firstError: any) {
    if (options.signal?.aborted || firstError instanceof PartialStreamError) {
      throw firstError;
    }

    // Nhịp chờ thông minh 1 lần nếu chỉ dính giới hạn RPM ngắn (<= 35 giây)
    const errType = parseApiError(firstError);
    if (provider === 'gemini' && (errType === 'RATE_LIMIT' || errType === 'QUOTA_EXCEEDED')) {
      const candidateModels = getOrderedModels(currentSelectedModel, provider);
      let soonestMs: number | null = null;
      for (const m of candidateModels) {
        const cd = apiKeyManager.getSoonestCooldownMs(m);
        if (cd !== null && cd > 0 && (soonestMs === null || cd < soonestMs)) {
          soonestMs = cd;
        }
      }
      if (soonestMs !== null && soonestMs > 0 && soonestMs <= 35_000) {
        const waitSec = Math.ceil(soonestMs / 1000);
        emitFallbackNotice(`⏳ Hạn mức tốc độ (RPM) sẽ hồi phục sau ${waitSec}s — đang tự động chờ để tiếp tục...`);
        await sleepWithAbort(soonestMs + 1000, options.signal);
        return await executePass();
      }
    }

    throw firstError;
  } finally {
    emitFallbackNotice(null);
  }
};

// Helper gọi generateContent đơn lẻ có đầy đủ xoay key + fallback model 2 tầng + server proxy (api.md v5.0)
const generateContentWithModelFallback = async ({
  apiKey,
  selectedModel,
  provider = currentProvider,
  contents,
  config,
  taskType = 'auxiliary',
  logLabel = 'generateContent',
  onFallback,
  allowKeyRotation = true,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT,
}: {
  apiKey: string;
  selectedModel?: string;
  provider?: AiProvider;
  contents: any;
  config?: Record<string, any>;
  taskType?: TaskType;
  logLabel?: string;
  onFallback?: FallbackNoticeCallback;
  allowKeyRotation?: boolean;
  timeoutMs?: number;
}) => {
  if (provider === 'gemini' && allowKeyRotation && !serverProxyStatus.checked) {
    await checkServerProxyAvailable();
  }

  const manager = getKeyManager(provider);
  const hasAnyKey = Boolean(apiKey || currentApiKey || (allowKeyRotation && manager.getActiveKey()));
  if (!hasAnyKey && !(provider === 'gemini' && allowKeyRotation && serverProxyStatus.available)) {
    throw new Error('Vui lòng cấu hình API Key trước khi sử dụng tính năng này.');
  }

  const executePass = async (): Promise<any> => {
    const modelsToTry = getOrderedModels(selectedModel, provider);
    let lastError: unknown = null;
    let activePreferredKey = apiKey || currentApiKey || (allowKeyRotation ? manager.getActiveKey(modelsToTry[0]) : '') || '';

    console.log(`🚀 [${logLabel}] Thử ${modelsToTry.length} model: ${modelsToTry.join(' → ')}`);

    for (let mIdx = 0; mIdx < modelsToTry.length; mIdx++) {
      const model = modelsToTry[mIdx];
      const keysForModel = resolveCandidateKeys(model, activePreferredKey, provider, allowKeyRotation);
      let modelFailedByAvailability = false;

      // Tầng 1: Thử lần lượt tất cả các API key khả dụng cho model này
      for (let kIdx = 0; kIdx < keysForModel.length; kIdx++) {
        const keyToUse = keysForModel[kIdx];
        let retriedWithoutThinking = false;

        while (true) {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          try {
            console.log(`🤖 [${logLabel}] Model ${model} | Key [${kIdx + 1}/${keysForModel.length}] (${maskGoogleAiApiKey(keyToUse)})`);
            const ai = createGoogleAiClient(keyToUse, provider);
            const mergedConfig = buildGenerationConfig({ model, provider, taskType, customConfig: config });
            mergedConfig.abortSignal = controller.signal;
            const response = await ai.models.generateContent({ model, contents, config: mergedConfig });

            if (allowKeyRotation && keyToUse !== currentApiKey && provider === currentProvider) {
              currentApiKey = keyToUse;
              emitKeyChanged(keyToUse);
            }
            console.log(`✅ [${logLabel}] Thành công với ${model}`);
            emitFallbackNotice(null, onFallback);
            return response;
          } catch (error: any) {
            const normalizedError = controller.signal.aborted
              ? new Error(`${TIMEOUT_MESSAGE} (model ${model})`)
              : error;
            lastError = normalizedError;
            const errorType = parseApiError(normalizedError);
            console.warn(`⚠️ [${logLabel}] ${model} (${maskGoogleAiApiKey(keyToUse)}) lỗi ${errorType}:`, normalizedError?.message || normalizedError);

            const cacheK = modelCacheKey(model, provider);
            // 400 INVALID_ARGUMENT (thinkingConfig hoặc tham số model không hỗ trợ) → thử lại không kèm thinkingConfig, nếu vẫn 400 thì chuyển model
            if (errorType === 'INVALID_ARGUMENT') {
              if (!retriedWithoutThinking && !noThinkingModels.has(cacheK)) {
                noThinkingModels.add(cacheK);
                retriedWithoutThinking = true;
                continue;
              }
              if (isThinkingConfigError(normalizedError) || mIdx < modelsToTry.length - 1) {
                modelFailedByAvailability = true;
                break;
              }
            }

            // Lỗi do model/server → KHÔNG đánh dấu key, chuyển model tiếp theo
            if (isModelAvailabilityError(errorType, provider)) {
              if (errorType === 'MODEL_NOT_FOUND') unavailableModels.add(cacheK);
              modelFailedByAvailability = true;
              break;
            }

            // Lỗi quota / rate limit / key sai / quyền (khi cho phép xoay key)
            if (allowKeyRotation && isKeyRelatedError(errorType)) {
              if (errorType === 'QUOTA_EXCEEDED' || errorType === 'RATE_LIMIT') {
                manager.markKeyModelQuotaError(keyToUse, model, errorType, {
                  isPerMinute: isPerMinuteRateLimit(normalizedError),
                  retryDelaySec: extractRetryDelaySeconds(normalizedError),
                });
              } else {
                manager.markKeyError(keyToUse, errorType, model);
              }

              const nextKey = keysForModel[kIdx + 1];
              if (nextKey) {
                activePreferredKey = nextKey;
                emitFallbackNotice(
                  `🔑 Key hiện tại hết lượt ${model} — tự động xoay sang key dự phòng (${kIdx + 2}/${keysForModel.length})...`,
                  onFallback
                );
              }
              break; // Chuyển sang key tiếp theo trong keysForModel
            }

            // Khi testApiKey (allowKeyRotation = false): nếu 1 model hết quota/không có quyền nhưng key hợp lệ → vẫn thử tiếp các model Free Tier khác trên ĐÚNG key này!
            if (
              !allowKeyRotation &&
              (errorType === 'QUOTA_EXCEEDED' || errorType === 'RATE_LIMIT' || errorType === 'PERMISSION_DENIED') &&
              mIdx < modelsToTry.length - 1
            ) {
              break;
            }

            // Lỗi cứng (INVALID_API_KEY, NETWORK_ERROR, v.v.)
            emitFallbackNotice(null, onFallback);
            throw normalizedError;
          } finally {
            clearTimeout(timer);
          }
        }

        if (modelFailedByAvailability) break;
      }

      // Tầng 1b: Dự phòng qua Server Proxy ngầm /api/gemini nếu đã cấu hình trên Vercel
      if (!modelFailedByAvailability && provider === 'gemini' && allowKeyRotation && serverProxyStatus.available) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          emitFallbackNotice(`🛡️ Đang sử dụng kho key dự phòng bảo mật trên máy chủ (${model})...`, onFallback);
          const mergedConfig = buildGenerationConfig({ model, provider, taskType, customConfig: config });
          const proxyResp = await callServerProxyGenerateContent({
            model,
            contents,
            config: mergedConfig,
            signal: controller.signal,
          });
          console.log(`✅ [${logLabel}] Thành công qua Server Proxy với ${model}`);
          emitFallbackNotice(null, onFallback);
          return proxyResp;
        } catch (proxyError: any) {
          const normalizedError = controller.signal.aborted
            ? new Error(`${TIMEOUT_MESSAGE} (model ${model})`)
            : proxyError;
          lastError = normalizedError;
          console.warn(`⚠️ [${logLabel}] Server Proxy (${model}) lỗi:`, normalizedError?.message || normalizedError);
          if (parseApiError(normalizedError) === 'MODEL_NOT_FOUND') {
            unavailableModels.add(modelCacheKey(model, provider));
          }
        } finally {
          clearTimeout(timer);
        }
      }

      // Tầng 2: Chuyển sang model miễn phí kế tiếp
      const nextModel = modelsToTry[mIdx + 1];
      if (nextModel) {
        const reason = lastError ? getFallbackReason(parseApiError(lastError)) : 'đang tạm nghỉ';
        emitFallbackNotice(
          `🔄 Đang tự động chuyển từ ${model} sang ${nextModel} (do ${model} ${reason})...`,
          onFallback
        );
      }
    }

    throw lastError || new Error('Tất cả API key và model Gemini đều tạm hết hạn mức. Vui lòng thêm API key mới hoặc thử lại sau.');
  };

  try {
    return await executePass();
  } catch (firstError: any) {
    const errType = parseApiError(firstError);
    if (provider === 'gemini' && allowKeyRotation && (errType === 'RATE_LIMIT' || errType === 'QUOTA_EXCEEDED')) {
      const soonestMs = apiKeyManager.getSoonestCooldownMs(selectedModel || FALLBACK_MODELS[0]);
      if (soonestMs !== null && soonestMs > 0 && soonestMs <= 35_000) {
        const waitSec = Math.ceil(soonestMs / 1000);
        emitFallbackNotice(`⏳ Đang chờ ${waitSec}s để giới hạn tốc độ (RPM) hồi phục rồi tự động thử lại...`, onFallback);
        await sleepWithAbort(soonestMs + 1000);
        return await executePass();
      }
    }
    throw firstError;
  } finally {
    emitFallbackNotice(null, onFallback);
  }
};

/**
 * Gọi thử một yêu cầu rất ngắn để biết ĐÚNG 1 API key cụ thể có hoạt động không.
 * Cố tình tắt xoay key (allowKeyRotation: false) và tắt Server Proxy để kiểm tra chính xác key được chọn.
 */
export const testApiKey = async (
  apiKey: string,
  provider: AiProvider = 'gemini',
  selectedModel?: string
): Promise<{ ok: boolean; title: string; message: string; model?: string; errorType?: ApiErrorType }> => {
  try {
    const response: any = await generateContentWithModelFallback({
      apiKey,
      selectedModel,
      provider,
      contents: 'Chỉ trả lời đúng một từ: OK',
      config: { maxOutputTokens: 64 },
      taskType: 'auxiliary',
      logLabel: 'testApiKey',
      allowKeyRotation: false,
      timeoutMs: 30_000,
    });
    const model = response?.modelVersion || selectedModel;
    return {
      ok: true,
      title: '✅ API key hoạt động',
      message: `Kết nối thành công${model ? ` (model: ${model})` : ''}.`,
      model,
    };
  } catch (error: any) {
    const info = getFriendlyErrorMessage(error);
    return {
      ok: false,
      title: info.title,
      message: info.message,
      errorType: parseApiError(error),
    };
  }
};

// Giữ tương thích ngược cho validateApiKey
export const validateApiKey = async (
  apiKey: string,
  provider: AiProvider,
  preferredModel?: string
): Promise<{ ok: boolean; workingModel?: string; errorType?: ApiErrorType; message: string }> => {
  const result = await testApiKey(apiKey, provider, preferredModel);
  return {
    ok: result.ok,
    workingModel: result.model,
    errorType: result.errorType,
    message: result.message,
  };
};

const stripJsonFence = (text: string): string => {
  let jsonText = text.trim();
  if (jsonText.startsWith('```')) {
    jsonText = jsonText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  }
  return jsonText;
};

// Giới hạn ký tự gửi cho các tác vụ phân tích (model có context 1M token; giữ ở mức hợp lý về chi phí)
export const DOCUMENT_ANALYSIS_CHAR_LIMIT = 60000;
export const TEMPLATE_STRUCTURE_CHAR_LIMIT = 60000;

const truncationNote = (originalLength: number, limit: number) =>
  `> ⚠️ Tài liệu dài ${originalLength.toLocaleString('vi-VN')} ký tự; AI chỉ đọc ${limit.toLocaleString('vi-VN')} ký tự đầu. Nội dung phía sau chưa được phân tích.\n\n`;

// Phân tích tài liệu để trích xuất thông tin cho SKKN
export const analyzeDocumentForSKKN = async (
  apiKey: string,
  documentContent: string,
  documentType: 'reference' | 'template',
  selectedModel?: string,
  provider?: AiProvider
): Promise<string> => {
  const isTruncated = documentContent.length > DOCUMENT_ANALYSIS_CHAR_LIMIT;
  const truncatedContent = documentContent.substring(0, DOCUMENT_ANALYSIS_CHAR_LIMIT);

  const prompt = documentType === 'reference'
    ? `Bạn là chuyên gia phân tích tài liệu giáo dục. Hãy phân tích TÀI LIỆU THAM KHẢO sau và trích xuất thông tin hữu ích cho việc viết SKKN (Sáng kiến Kinh nghiệm):

📚 **TÀI LIỆU THAM KHẢO:**
${truncatedContent}

---

Hãy phân tích và trả về kết quả theo format sau:

## 📖 1. NỘI DUNG CHÍNH
- Liệt kê các chủ đề, khái niệm, kiến thức quan trọng
- Tóm tắt ý chính của tài liệu

## 🔧 2. PHƯƠNG PHÁP / KỸ THUẬT (nếu có)
- Các phương pháp dạy học được đề cập
- Kỹ thuật, chiến lược giảng dạy

## 📊 3. SỐ LIỆU / DỮ LIỆU QUAN TRỌNG (nếu có)
- Chỉ liệt kê số liệu XUẤT HIỆN TRONG TÀI LIỆU, ghi rõ vị trí/ngữ cảnh; không suy diễn thêm số liệu

## 💡 4. GỢI Ý ÁP DỤNG CHO SKKN
- Cách tận dụng tài liệu này vào đề tài SKKN
- Các điểm có thể tham khảo, trích dẫn
- Ý tưởng phát triển giải pháp

⚠️ Lưu ý: Trả lời ngắn gọn, súc tích, tập trung vào thông tin hữu ích nhất.`
    : `Bạn là chuyên gia về quy trình viết SKKN. Hãy phân tích MẪU YÊU CẦU SKKN sau và trích xuất thông tin quan trọng:

📋 **MẪU YÊU CẦU SKKN:**
${truncatedContent}

---

Hãy phân tích và trả về kết quả theo format sau:

## 📝 1. CẤU TRÚC YÊU CẦU
- Các phần bắt buộc phải có
- Thứ tự các mục
- Quy định về format

## ⭐ 2. TIÊU CHÍ ĐÁNH GIÁ (nếu có)
- Các tiêu chí chấm điểm
- Thang điểm
- Trọng số các phần

## 📏 3. YÊU CẦU ĐẶC BIỆT
- Độ dài tối thiểu/tối đa
- Font chữ, cỡ chữ, căn lề
- Quy định về trích dẫn, tài liệu tham khảo

## ⚠️ 4. LƯU Ý QUAN TRỌNG
- Các điểm cần tuân thủ nghiêm ngặt
- Lỗi thường gặp cần tránh
- Điểm khác biệt so với mẫu chuẩn (nếu có)

⚠️ Lưu ý: Trả lời ngắn gọn, súc tích, tập trung vào thông tin cần thiết nhất.`;

  try {
    const response = await generateContentWithModelFallback({
      apiKey,
      selectedModel,
      provider: resolveActiveProvider(provider),
      contents: prompt,
      taskType: 'auxiliary',
      logLabel: 'analyzeDocumentForSKKN'
    });

    const text = response.text || 'Không thể phân tích tài liệu. Vui lòng thử lại.';
    return isTruncated ? truncationNote(documentContent.length, DOCUMENT_ANALYSIS_CHAR_LIMIT) + text : text;
  } catch (error: any) {
    console.error('Lỗi phân tích tài liệu:', error);
    throw new Error(getFriendlyErrorMessage(error).message, { cause: error });
  }
};

// Interface cho cấu trúc mục SKKN
interface SKKNSection {
  id: string;
  level: number;
  title: string;
  suggestedContent?: string;
}

// Trích xuất cấu trúc mục từ mẫu SKKN
export const extractSKKNStructure = async (
  apiKey: string,
  templateContent: string,
  selectedModel?: string,
  provider?: AiProvider
): Promise<SKKNSection[]> => {
  if (templateContent.length > TEMPLATE_STRUCTURE_CHAR_LIMIT) {
    console.warn(`⚠️ Mẫu SKKN dài ${templateContent.length} ký tự, chỉ phân tích ${TEMPLATE_STRUCTURE_CHAR_LIMIT} ký tự đầu`);
  }
  const truncatedContent = templateContent.substring(0, TEMPLATE_STRUCTURE_CHAR_LIMIT);

  const prompt = `Bạn là chuyên gia phân tích cấu trúc tài liệu SKKN (Sáng kiến Kinh nghiệm).

NHIỆM VỤ: Phân tích MẪU YÊU CẦU SKKN sau và TRÍCH XUẤT CHÍNH XÁC cấu trúc các mục/phần.

═══════════════════════════════════════════════════════════════
MẪU SKKN CẦN PHÂN TÍCH:
═══════════════════════════════════════════════════════════════
${truncatedContent}
═══════════════════════════════════════════════════════════════

TRẢ VỀ JSON ARRAY với format CHÍNH XÁC sau:

[
  {"id": "1", "level": 1, "title": "PHẦN I: ĐẶT VẤN ĐỀ"},
  {"id": "1.1", "level": 2, "title": "1. Lý do chọn đề tài"},
  {"id": "2", "level": 1, "title": "PHẦN II: NỘI DUNG"},
  {"id": "2.1.1", "level": 3, "title": "1.1. Khái niệm"}
]

QUY TẮC QUAN TRỌNG:
1. level 1: Phần lớn nhất (PHẦN I, PHẦN II, CHƯƠNG 1, MỤC A...)
2. level 2: Mục con (1., 2., I.1., 1.1...)
3. level 3: Mục nhỏ hơn (a., b., 1.1.1., 1.1.2...)
4. Giữ NGUYÊN tiêu đề gốc trong mẫu (không dịch, không sửa)
5. Trích xuất TẤT CẢ các mục có trong mẫu
6. CHỈ TRẢ VỀ JSON ARRAY`;

  try {
    const response = await generateContentWithModelFallback({
      apiKey,
      selectedModel,
      provider: resolveActiveProvider(provider),
      contents: prompt,
      config: { responseMimeType: 'application/json' },
      taskType: 'auxiliary',
      logLabel: 'extractSKKNStructure'
    });

    let jsonText = stripJsonFence(response.text || '[]');
    const jsonMatch = jsonText.match(/\[[\s\S]*\]/);
    if (jsonMatch) jsonText = jsonMatch[0];

    const sections: SKKNSection[] = JSON.parse(jsonText);
    return Array.isArray(sections)
      ? sections.filter(s => s && s.id && s.title && typeof s.level === 'number')
      : [];
  } catch (error: any) {
    console.error('Lỗi trích xuất cấu trúc SKKN:', error);
    // Trả về array rỗng nếu không parse được - sẽ fallback về mẫu chuẩn
    return [];
  }
};

/**
 * Đánh giá tham khảo tên đề tài SKKN bằng AI.
 * KHÔNG phải kiểm tra trùng lặp/đạo văn: không truy vấn cơ sở dữ liệu hay website nào.
 */
export const analyzeTitleSKKN = async (
  apiKey: string,
  title: string,
  subject?: string,
  level?: string,
  selectedModel?: string,
  provider?: AiProvider
): Promise<TitleAnalysisResult> => {
  const prompt = `Bạn là chuyên gia góp ý tên đề tài Sáng kiến kinh nghiệm (SKKN).

## THÔNG TIN ĐỀ TÀI CẦN ĐÁNH GIÁ:
- Tên đề tài: "${title}"
${subject ? `- Môn học/Lĩnh vực: ${subject}` : ''}
${level ? `- Cấp học: ${level}` : ''}

## PHẠM VI ĐÁNH GIÁ (QUAN TRỌNG):
- Đây là ĐÁNH GIÁ THAM KHẢO dựa trên kiến thức chung của bạn về các hướng đề tài SKKN thường gặp.
- Bạn KHÔNG tra cứu được cơ sở dữ liệu, website hay kho SKKN nào. KHÔNG được viết rằng đã tra cứu, đối chiếu hoặc tìm thấy đề tài trùng ở bất kỳ nguồn nào; KHÔNG nêu số lượng đề tài trùng cụ thể.
- "duplicateLevel" là mức độ PHỔ BIẾN của HƯỚNG đề tài (ước đoán), không phải tỉ lệ trùng lặp văn bản.

## THAM CHIẾU MỨC ĐỘ PHỔ BIẾN (ước đoán):
🔴 Cao: hướng đề tài rất nhiều người đã làm, ví dụ "Ứng dụng AI trong dạy học môn [X]", "Sử dụng Kahoot/Quizizz tăng tính tương tác", "Ứng dụng Google Classroom quản lý lớp học".
🟡 Trung bình: "Dạy học theo dự án môn [X]", "Phương pháp dạy học tích cực môn [X]", "Phát triển năng lực tự học của học sinh".
🟢 Thấp: đề tài kết hợp nhiều yếu tố cụ thể, đối tượng đặc biệt, bối cảnh riêng của đơn vị.

## CHẤM ĐIỂM THAM KHẢO (TỔNG 100 ĐIỂM):

1. **Độ cụ thể (max 25đ)**: 25 có đủ môn học, cấp học, công cụ, phạm vi; 20 có 3/4; 15 có 2/4; 10 có 1; 5 quá chung chung.
2. **Tính mới (max 30đ)** (ước đoán theo mức độ phổ biến): 30 hướng rất ít gặp; 25 kết hợp 2-3 yếu tố mới; 20 có 1 điểm mới rõ; 15 cải tiến từ hướng cũ; 10 hướng rất phổ biến.
3. **Tính khả thi (max 25đ)**: 25 rất dễ thực hiện; 20 khả thi, cần chuẩn bị ít; 15 cần thời gian/chi phí; 10 khó khăn; 5 không khả thi.
4. **Độ rõ ràng (max 20đ)**: 20 ngắn gọn, dễ hiểu, có từ khóa rõ; 15 rõ nhưng hơi dài; 10 chưa tối ưu; 5 khó hiểu.

## PHÁT HIỆN VẤN ĐỀ:
- Từ ngữ chung chung: "ứng dụng công nghệ", "nâng cao chất lượng", "một số biện pháp"
- Từ quá tham vọng: "toàn diện", "cách mạng hóa", "đột phá"
- Công cụ lỗi thời hoặc quá phổ biến

## ĐỀ XUẤT 5 TÊN THAY THẾ (Công thức):
1. Cụ thể hóa: Thêm [Cấp học] + [Bối cảnh đặc biệt]
2. Kết hợp: [Công nghệ A] + [Phương pháp B] + [Môn học C]
3. Đối tượng đặc biệt: [Phương pháp] + [HS đặc thù] + [Mục tiêu]
4. Bài học cụ thể: [Phương pháp] + [Bài/Chương cụ thể] + [Công cụ]
5. Tạo công cụ mới: Thiết kế [Công cụ tự tạo] + [Mục đích]

TRẢ VỀ JSON thuần theo cấu trúc:
{
  "structure": {
    "action": "Từ khóa hành động (hoặc rỗng)",
    "tool": "Công cụ/Phương tiện (hoặc rỗng)",
    "subject": "Môn học/Lĩnh vực",
    "scope": "Phạm vi (lớp, cấp học)",
    "purpose": "Mục đích"
  },
  "duplicateLevel": "Cao|Trung bình|Thấp",
  "duplicateDetails": "Giải thích vì sao hướng đề tài phổ biến/ít phổ biến (không nêu nguồn tra cứu)",
  "scores": { "specificity": 0, "novelty": 0, "feasibility": 0, "clarity": 0, "total": 0 },
  "scoreDetails": [
    { "category": "Độ cụ thể", "score": 0, "maxScore": 25, "reason": "lý do" },
    { "category": "Tính mới", "score": 0, "maxScore": 30, "reason": "lý do" },
    { "category": "Tính khả thi", "score": 0, "maxScore": 25, "reason": "lý do" },
    { "category": "Độ rõ ràng", "score": 0, "maxScore": 20, "reason": "lý do" }
  ],
  "problems": ["Vấn đề 1"],
  "suggestions": [
    { "title": "Tên đề tài thay thế", "strength": "Điểm mạnh", "predictedScore": 0 }
  ],
  "relatedTopics": ["Hướng đề tài liên quan"],
  "overallVerdict": "Kết luận tổng quan và lời khuyên"
}`;

  try {
    const response = await generateContentWithModelFallback({
      apiKey,
      selectedModel,
      provider: resolveActiveProvider(provider),
      contents: prompt,
      config: { responseMimeType: 'application/json' },
      taskType: 'auxiliary',
      logLabel: 'analyzeTitleSKKN'
    });

    let jsonText = stripJsonFence(response.text || '{}');
    const jsonMatch = jsonText.match(/\{[\s\S]*\}/);
    if (jsonMatch) jsonText = jsonMatch[0];

    const parsed = JSON.parse(jsonText);
    const result: TitleAnalysisResult = {
      structure: { action: '', tool: '', subject: '', scope: '', purpose: '', ...(parsed.structure || {}) },
      duplicateLevel: ['Cao', 'Trung bình', 'Thấp'].includes(parsed.duplicateLevel) ? parsed.duplicateLevel : 'Trung bình',
      duplicateDetails: parsed.duplicateDetails || '',
      scores: { specificity: 0, novelty: 0, feasibility: 0, clarity: 0, total: 0, ...(parsed.scores || {}) },
      scoreDetails: Array.isArray(parsed.scoreDetails) ? parsed.scoreDetails : [],
      problems: Array.isArray(parsed.problems) ? parsed.problems : [],
      suggestions: Array.isArray(parsed.suggestions) ? parsed.suggestions : [],
      relatedTopics: Array.isArray(parsed.relatedTopics) ? parsed.relatedTopics : [],
      overallVerdict: parsed.overallVerdict || ''
    };
    return result;
  } catch (error: any) {
    console.error('Lỗi phân tích đề tài:', error);
    throw new Error(error instanceof SyntaxError
      ? 'AI trả về dữ liệu không đúng định dạng. Vui lòng thử lại.'
      : getFriendlyErrorMessage(error).message, { cause: error });
  }
};
