
import { GoogleGenAI, ThinkingLevel } from "@google/genai";
import {
  SYSTEM_INSTRUCTION,
  AiProvider,
  getFallbackModels,
  getSelectableModels,
  getDefaultModel
} from "../constants";
import { TitleAnalysisResult } from '../types';
import { getKeyManager } from './apiKeyManager';
import { maskGoogleAiApiKey } from './googleAiApiKey';

export type FallbackNoticeCallback = (notice: string | null) => void;

let globalFallbackNoticeCallback: FallbackNoticeCallback | null = null;

export const setOnFallbackNotice = (callback: FallbackNoticeCallback | null) => {
  globalFallbackNoticeCallback = callback;
};

const emitFallbackNotice = (notice: string | null) => {
  globalFallbackNoticeCallback?.(notice);
};

// Thông báo cho App khi key đang dùng thay đổi do xoay key tự động
let activeKeyListener: ((key: string) => void) | null = null;
export const setOnActiveKeyChange = (listener: ((key: string) => void) | null) => {
  activeKeyListener = listener;
};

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

// Lấy mã HTTP: ưu tiên error.status (ApiError của SDK), sau đó mới dò "code": NNN trong message
const getHttpStatus = (error: any, message: string): number | null => {
  const candidates = [error?.status, error?.code, error?.cause?.status];
  for (const value of candidates) {
    if (typeof value === 'number' && value >= 100 && value < 600) return value;
  }
  const codeMatch = message.match(/"code"\s*:\s*(\d{3})/);
  if (codeMatch) return Number(codeMatch[1]);
  const statusMatch = message.match(/\b(?:status(?: code)?|HTTP)[:\s]+(\d{3})\b/i);
  if (statusMatch) return Number(statusMatch[1]);
  return null;
};

// Phân loại lỗi — thứ tự kiểm tra theo api.md mục VII.3
export const parseApiError = (error: any): ApiErrorType => {
  if (error instanceof PartialStreamError) return parseApiError(error.cause);

  const message: string = (typeof error === 'string' ? error : error?.message) || String(error ?? '');
  const lower = message.toLowerCase();

  if (error?.name === 'AbortError' || lower.includes('aborterror') || message.includes('Đã hủy')) {
    return 'ABORTED';
  }
  if (message.includes('Hết thời gian chờ')) return 'TIMEOUT';

  const status = getHttpStatus(error, message);

  // 1. Key sai/hết hạn — phải kiểm tra TRƯỚC 400 vì Google trả key sai dưới dạng 400 INVALID_ARGUMENT
  if (lower.includes('api_key_invalid') || lower.includes('api key not valid') ||
    lower.includes('api key expired') || lower.includes('invalid api key')) {
    return 'INVALID_API_KEY';
  }
  // 2. 401
  if (status === 401 || lower.includes('unauthenticated')) return 'INVALID_API_KEY';
  // 3. 429
  if (status === 429 || lower.includes('resource_exhausted') || lower.includes('quota') ||
    lower.includes('rate limit') || lower.includes('too many requests')) {
    if (lower.includes('per minute') || lower.includes('rate limit') || lower.includes('too many requests')) {
      return 'RATE_LIMIT';
    }
    return 'QUOTA_EXCEEDED';
  }
  // 4. 403
  if (status === 403 || lower.includes('permission_denied')) return 'PERMISSION_DENIED';
  // 5. 404
  if (status === 404 || lower.includes('not_found') || lower.includes('is not found') ||
    lower.includes('not supported for generatecontent')) {
    return 'MODEL_NOT_FOUND';
  }
  // 6. 5xx
  if (status === 503 || lower.includes('"unavailable"') || lower.includes('status: unavailable') ||
    lower.includes('overloaded') || lower.includes('high demand') || lower.includes('try again later') ||
    lower.includes('temporarily unavailable')) {
    return 'MODEL_OVERLOADED';
  }
  if ((status !== null && status >= 500) || lower.includes('"internal"') || lower.includes('deadline_exceeded') ||
    lower.includes('deadline exceeded') || lower.includes('bad gateway') || lower.includes('gateway timeout')) {
    return 'TRANSIENT_SERVER_ERROR';
  }
  // 7. 400
  if (status === 400 || lower.includes('invalid_argument')) return 'INVALID_ARGUMENT';
  // 8. Mạng
  if (lower.includes('failed to fetch') || lower.includes('fetch failed') || lower.includes('networkerror') ||
    lower.includes('network error') || lower.includes('net::err_') || lower.includes('econnreset') ||
    lower.includes('etimedout') || lower.includes('load failed')) {
    return 'NETWORK_ERROR';
  }
  return 'UNKNOWN';
};

// Lỗi gắn với MODEL → thử model kế tiếp. Quota free tier tính theo từng model; 403/400 có thể chỉ do một model.
export const isFallbackableError = (errorType: ApiErrorType): boolean =>
  errorType === 'QUOTA_EXCEEDED' ||
  errorType === 'RATE_LIMIT' ||
  errorType === 'PERMISSION_DENIED' ||
  errorType === 'MODEL_NOT_FOUND' ||
  errorType === 'MODEL_OVERLOADED' ||
  errorType === 'TRANSIENT_SERVER_ERROR' ||
  errorType === 'INVALID_ARGUMENT' ||
  errorType === 'TIMEOUT';

// Lỗi gắn với KEY → sau khi đã thử hết model mới đánh dấu key và xoay sang key khác cùng provider
export const isKeyRelatedError = (errorType: ApiErrorType): boolean =>
  errorType === 'INVALID_API_KEY' ||
  errorType === 'QUOTA_EXCEEDED' ||
  errorType === 'RATE_LIMIT' ||
  errorType === 'PERMISSION_DENIED';

const getFallbackReason = (errorType: ApiErrorType): string => {
  switch (errorType) {
    case 'QUOTA_EXCEEDED': return 'đã hết lượt sử dụng';
    case 'RATE_LIMIT': return 'đang bị giới hạn tốc độ';
    case 'MODEL_NOT_FOUND': return 'không khả dụng';
    case 'PERMISSION_DENIED': return 'không mở cho API key này';
    case 'INVALID_ARGUMENT': return 'không nhận cấu hình yêu cầu';
    case 'TIMEOUT': return 'phản hồi quá lâu';
    default: return 'đang bận';
  }
};

// Hàm tạo thông báo lỗi thân thiện
export const getFriendlyErrorMessage = (error: any): { type: string; title: string; message: string; suggestions: string[] } => {
  const errorType = parseApiError(error);

  switch (errorType) {
    case 'QUOTA_EXCEEDED':
      return {
        type: 'quota',
        title: '⚠️ Đã hết quota API',
        message: 'Đã hết quota hoặc vượt giới hạn sử dụng API (đã thử các model và key dự phòng). Đây là giới hạn từ phía Google, không phải lỗi của ứng dụng.',
        suggestions: [
          '⏰ Đợi vài phút rồi bấm "Thử lại"',
          '🔑 Thêm API Key khác trong Cài đặt',
          '📅 Quota miễn phí được Google đặt lại theo ngày',
          '💳 Bật thanh toán cho dự án Google AI Studio để có thêm quota'
        ]
      };

    case 'RATE_LIMIT':
      return {
        type: 'rate_limit',
        title: '🚦 Đang gửi yêu cầu quá nhanh',
        message: 'Đã vượt giới hạn tốc độ API. Vui lòng đợi rồi thử lại.',
        suggestions: [
          '⏳ Đợi 30-60 giây rồi bấm "Thử lại"',
          '🔄 Không bấm nút nhiều lần liên tiếp'
        ]
      };

    case 'MODEL_OVERLOADED':
    case 'TRANSIENT_SERVER_ERROR':
    case 'MODEL_NOT_FOUND':
      return {
        type: 'model_overloaded',
        title: '⚠️ Model AI đang quá tải hoặc không khả dụng',
        message: 'Các model Google Gemini hiện đang quá tải, bảo trì hoặc không khả dụng với key này. Đây là lỗi khả dụng dịch vụ từ Google, không phải lỗi API Key.',
        suggestions: [
          '🔄 Thử lại sau ít phút',
          '⚡ Chọn model nhẹ hơn như Gemini 3.5 Flash-Lite trong Cài đặt',
          '🔑 Giữ nguyên API Key hiện tại; chỉ đổi key nếu có lỗi quota hoặc key không hợp lệ'
        ]
      };

    case 'INVALID_API_KEY':
      return {
        type: 'auth',
        title: '🔐 API Key không hợp lệ',
        message: 'API Key không hợp lệ hoặc đã hết hạn. Vui lòng kiểm tra lại trong Cài đặt.',
        suggestions: [
          '🔑 Kiểm tra lại API Key và dịch vụ AI (Gemini API / Agent Platform API) đã chọn',
          '🆕 Tạo API Key mới tại Google AI Studio',
          '📋 Đảm bảo copy đầy đủ API Key (không thừa/thiếu ký tự)'
        ]
      };

    case 'PERMISSION_DENIED':
      return {
        type: 'permission',
        title: '🔒 API Key chưa được cấp quyền',
        message: 'Google đã nhận API key nhưng dự án/key chưa được cấp quyền gọi dịch vụ hoặc model đã chọn.',
        suggestions: [
          '⚙️ Kiểm tra API đã được bật (Gemini API / Agent Platform API) trong dự án Google Cloud',
          '💳 Kiểm tra billing và giới hạn (API restrictions, website/IP) của key',
          '🤖 Thử chọn model khác trong Cài đặt'
        ]
      };

    case 'INVALID_ARGUMENT':
      return {
        type: 'invalid_argument',
        title: '⚙️ Yêu cầu không được model chấp nhận',
        message: 'Model từ chối cấu hình hoặc nội dung yêu cầu (lỗi 400). Có thể tài liệu tham khảo quá dài hoặc model không hỗ trợ tham số.',
        suggestions: [
          '🤖 Chọn model khác trong Cài đặt',
          '📝 Giảm độ dài tài liệu tham khảo'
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
          '🔄 Bấm "Thử lại" - thường sẽ nhanh hơn ở lần sau',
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
          '🔄 Bấm "Thử lại"',
          '🔑 Kiểm tra API Key',
          '⏰ Đợi một lúc rồi thử lại'
        ]
      };
  }
};

const readStoredProvider = (): AiProvider => {
  try {
    return localStorage.getItem('google_ai_provider') === 'agent-platform' ? 'agent-platform' : 'gemini';
  } catch {
    return 'gemini';
  }
};

let currentApiKey: string | null = null;
let currentSelectedModel: string | null = null;
let currentProvider: AiProvider = readStoredProvider();

// Client factory duy nhất được phép khởi tạo SDK
export const createGoogleAiClient = (apiKey: string, provider: AiProvider) => {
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
  currentApiKey = apiKey;
  currentProvider = provider ?? readStoredProvider();
  currentSelectedModel = selectedModel || getDefaultModel(currentProvider);
};

export const getCurrentProvider = () => currentProvider;

// Sắp xếp models với model được chọn đầu tiên, theo sau là chuỗi fallback chuẩn (loại trùng)
export const getOrderedModels = (selectedModel?: string | null, provider: AiProvider = currentProvider): string[] => {
  const preferredModel = selectedModel || currentSelectedModel;
  const fallbackChain = getFallbackModels(provider);
  const allowed = new Set([...getSelectableModels(provider), ...fallbackChain]);

  if (!preferredModel || !allowed.has(preferredModel)) {
    return [...fallbackChain];
  }
  return [preferredModel, ...fallbackChain.filter((model) => model !== preferredModel)];
};

type TaskType = 'main' | 'auxiliary';

// Tạo cấu hình chuẩn cho từng thế hệ model (Gemini 3.x vs 2.5) và provider (api.md mục VII.7)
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
  const isGemini3 = model.startsWith('gemini-3') || model === 'gemini-flash-latest';
  const isLiteModel = model.includes('lite');
  const config: Record<string, any> = { ...(customConfig || {}) };

  if (systemInstruction && !config.systemInstruction) {
    config.systemInstruction = systemInstruction;
  }
  if (taskType === 'main' && !config.maxOutputTokens) {
    config.maxOutputTokens = 65536;
  }

  if (isGemini3) {
    // Không gửi temperature, topP, topK, thinkingBudget cho Gemini 3.x
    delete config.temperature;
    delete config.topP;
    delete config.topK;
    if (provider === 'gemini' && !isLiteModel) {
      config.thinkingConfig = {
        thinkingLevel: taskType === 'auxiliary' ? ThinkingLevel.LOW : ThinkingLevel.MEDIUM
      };
    } else {
      delete config.thinkingConfig;
    }
  } else {
    if (config.temperature === undefined) {
      config.temperature = taskType === 'auxiliary' ? 0.5 : 0.85;
    }
    if (taskType === 'main') {
      if (config.topK === undefined) config.topK = 64;
      if (config.topP === undefined) config.topP = 0.92;
      if (provider === 'gemini' && !config.thinkingConfig && !isLiteModel) {
        config.thinkingConfig = { thinkingBudget: 2048 };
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

/**
 * Xoay API key cùng provider khi lỗi gắn với key (sau khi đã thử hết model). Mỗi key thử tối đa 1 lần.
 */
const runWithKeyRotation = async <T>(
  provider: AiProvider,
  initialKey: string | null | undefined,
  task: (apiKey: string) => Promise<T>,
  label: string
): Promise<T> => {
  const manager = getKeyManager(provider);
  let key = initialKey || manager.getActiveKey();
  if (!key) {
    throw new Error('Vui lòng cấu hình API Key trước khi sử dụng tính năng này.');
  }
  const tried = new Set<string>();

  while (true) {
    tried.add(key);
    try {
      return await task(key);
    } catch (error) {
      if (error instanceof PartialStreamError) throw error;
      const errorType = parseApiError(error);
      if (!isKeyRelatedError(errorType)) throw error;

      manager.markKeyError(key, errorType);
      const nextKey = manager.getActiveKey();
      if (!nextKey || tried.has(nextKey)) throw error;

      console.warn(`🔑 ${label}: key ${maskGoogleAiApiKey(key)} lỗi ${errorType}, chuyển sang key ${maskGoogleAiApiKey(nextKey)}`);
      emitFallbackNotice('Đang tự động chuyển sang API key dự phòng...');
      key = nextKey;
      if (provider === currentProvider) {
        currentApiKey = nextKey;
        activeKeyListener?.(nextKey);
      }
    }
  }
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

// Thử lần lượt các model với MỘT key
const streamWithFallback = async (
  apiKey: string,
  provider: AiProvider,
  prompt: string,
  onChunk: (text: string) => void,
  options: StreamOptions
): Promise<StreamResult> => {
  const modelsToTry = getOrderedModels(currentSelectedModel, provider);
  const ai = createGoogleAiClient(apiKey, provider);
  let lastError: unknown = null;

  console.log(`🚀 Sẽ thử ${modelsToTry.length} model theo thứ tự: ${modelsToTry.join(' → ')}`);

  try {
    for (let i = 0; i < modelsToTry.length; i++) {
      const model = modelsToTry[i];
      if (options.signal?.aborted) throw createAbortError();

      let emitted = '';
      try {
        console.log(`🤖 Đang thử model: ${model}`);
        const result = await streamOnce(ai, model, provider, prompt, (text) => {
          emitted += text;
          onChunk(text);
        }, options);
        console.log(`✅ Thành công với model ${model}`);
        return { ...result, model };
      } catch (error: any) {
        if (options.signal?.aborted) throw createAbortError();
        if (emitted) {
          // Đã nhận một phần nội dung → không chuyển model để tránh viết lại/nhân đôi
          console.warn(`⚠️ Model ${model} lỗi sau khi đã trả một phần nội dung; không tự fallback.`);
          throw new PartialStreamError(emitted, error);
        }

        lastError = error;
        const errorType = parseApiError(error);
        console.warn(`⚠️ Model ${model} lỗi ${errorType}:`, error?.message || error);
        if (!isFallbackableError(errorType)) throw error;

        const nextModel = modelsToTry[i + 1];
        if (nextModel) {
          emitFallbackNotice(`Đang tự động chuyển từ ${model} sang ${nextModel} (do ${model} ${getFallbackReason(errorType)})...`);
        }
      }
    }
    throw lastError || new Error('Tất cả model đều thất bại. Vui lòng thử lại sau.');
  } finally {
    // 'done': xoá thông báo ngay khi lần gọi kết thúc, kể cả khi lỗi
    emitFallbackNotice(null);
  }
};

/**
 * Sinh nội dung dạng stream: fallback model → xoay key cùng provider.
 * Prompt phải tự chứa đủ ngữ cảnh (không dùng lịch sử chat).
 */
export const streamGenerate = async (
  prompt: string,
  onChunk: (text: string) => void,
  options: StreamOptions = {}
): Promise<StreamResult> => {
  if (options.signal?.aborted) throw createAbortError();
  const provider = currentProvider;
  return runWithKeyRotation(
    provider,
    currentApiKey,
    (key) => streamWithFallback(key, provider, prompt, onChunk, {
      taskType: 'main',
      systemInstruction: SYSTEM_INSTRUCTION,
      ...options,
      useSearch: !!options.useSearch && provider === 'gemini'
    }),
    'streamGenerate'
  );
};

const generateContentWithModelFallback = async ({
  apiKey,
  selectedModel,
  provider = currentProvider,
  contents,
  config,
  taskType = 'auxiliary',
  logLabel = 'generateContent'
}: {
  apiKey: string;
  selectedModel?: string;
  provider?: AiProvider;
  contents: any;
  config?: Record<string, any>;
  taskType?: TaskType;
  logLabel?: string;
}) => {
  return runWithKeyRotation(provider, apiKey, async (key) => {
    const ai = createGoogleAiClient(key, provider);
    const modelsToTry = getOrderedModels(selectedModel, provider);
    let lastError: unknown = null;

    console.log(`🚀 ${logLabel}: sẽ thử ${modelsToTry.length} model: ${modelsToTry.join(' → ')}`);

    try {
      for (let i = 0; i < modelsToTry.length; i++) {
        const model = modelsToTry[i];
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), DEFAULT_REQUEST_TIMEOUT);
        try {
          const mergedConfig = buildGenerationConfig({ model, provider, taskType, customConfig: config });
          mergedConfig.abortSignal = controller.signal;
          const response = await ai.models.generateContent({ model, contents, config: mergedConfig });
          console.log(`✅ ${logLabel}: thành công với model ${model}`);
          return response;
        } catch (error: any) {
          const normalizedError = controller.signal.aborted
            ? new Error(`${TIMEOUT_MESSAGE} (model ${model})`)
            : error;
          lastError = normalizedError;
          const errorType = parseApiError(normalizedError);
          console.warn(`⚠️ ${logLabel}: model ${model} lỗi ${errorType}`, normalizedError?.message || normalizedError);
          if (!isFallbackableError(errorType)) throw normalizedError;

          const nextModel = modelsToTry[i + 1];
          if (nextModel) {
            emitFallbackNotice(`Đang tự động chuyển từ ${model} sang ${nextModel} (do ${model} ${getFallbackReason(errorType)})...`);
          }
        } finally {
          clearTimeout(timer);
        }
      }
      throw lastError || new Error('Tất cả model đều thất bại. Vui lòng thử lại sau.');
    } finally {
      emitFallbackNotice(null);
    }
  }, logLabel);
};

/**
 * Kiểm tra key: gửi request rất nhỏ lần lượt qua chuỗi model, trả về model đầu tiên gọi được.
 * Dừng ngay khi key sai hoặc lỗi mạng (1 request, không đốt quota).
 */
export const validateApiKey = async (
  apiKey: string,
  provider: AiProvider,
  preferredModel?: string
): Promise<{ ok: boolean; workingModel?: string; errorType?: ApiErrorType; message: string }> => {
  const ai = createGoogleAiClient(apiKey, provider);
  const modelsToTry = getOrderedModels(preferredModel, provider);
  let lastError: unknown = null;

  for (const model of modelsToTry) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    try {
      const config = buildGenerationConfig({
        model,
        provider,
        taskType: 'auxiliary',
        customConfig: { maxOutputTokens: 64 }
      });
      config.abortSignal = controller.signal;
      await ai.models.generateContent({ model, contents: 'Trả lời đúng một từ: OK', config });
      return { ok: true, workingModel: model, message: `Key hoạt động với model ${model}.` };
    } catch (error: any) {
      lastError = controller.signal.aborted ? new Error(TIMEOUT_MESSAGE) : error;
      const errorType = parseApiError(lastError);
      if (errorType === 'INVALID_API_KEY' || errorType === 'NETWORK_ERROR') {
        return { ok: false, errorType, message: getFriendlyErrorMessage(lastError).message };
      }
    } finally {
      clearTimeout(timer);
    }
  }

  const errorType = parseApiError(lastError);
  return { ok: false, errorType, message: getFriendlyErrorMessage(lastError).message };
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
  provider: AiProvider = currentProvider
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
      provider,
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
  provider: AiProvider = currentProvider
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
      provider,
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
  provider: AiProvider = currentProvider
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
      provider,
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
