
import { GoogleGenAI, Chat, ThinkingLevel } from "@google/genai";
import {
  SYSTEM_INSTRUCTION,
  FALLBACK_MODELS,
  AiProvider,
  AGENT_PLATFORM_MODELS,
  AGENT_PLATFORM_FALLBACK_MODELS
} from "../constants";
import { TitleAnalysisResult } from '../types';

export type FallbackNoticeCallback = (notice: string | null) => void;

let globalFallbackNoticeCallback: FallbackNoticeCallback | null = null;

export const setOnFallbackNotice = (callback: FallbackNoticeCallback | null) => {
  globalFallbackNoticeCallback = callback;
};

const emitFallbackNotice = (notice: string | null, localCallback?: FallbackNoticeCallback) => {
  if (localCallback) {
    localCallback(notice);
  }
  if (globalFallbackNoticeCallback) {
    globalFallbackNoticeCallback(notice);
  }
};

// Hàm phân tích và trả về thông báo lỗi thân thiện
export const parseApiError = (error: any): string => {
  const errorMessage = error?.message || error?.toString() || '';
  const errorString = JSON.stringify(error) || '';
  const normalizedMessage = errorMessage.toLowerCase();
  const normalizedErrorString = errorString.toLowerCase();
  const combined = `${normalizedMessage} ${normalizedErrorString}`;

  // Kiểm tra lỗi abort (người dùng hủy)
  if (error?.name === 'AbortError' || errorMessage.includes('AbortError') || errorMessage.includes('hủy bỏ')) {
    return 'ABORTED';
  }

  // Kiểm tra lỗi quota exceeded (429)
  if (errorString.includes('429') ||
    normalizedErrorString.includes('resource_exhausted') ||
    normalizedMessage.includes('quota') ||
    errorMessage.includes('RESOURCE_EXHAUSTED') ||
    normalizedMessage.includes('exceeded')) {
    return 'QUOTA_EXCEEDED';
  }

  // Kiểm tra lỗi rate limit
  if (normalizedMessage.includes('rate limit') || normalizedMessage.includes('too many requests')) {
    return 'RATE_LIMIT';
  }

  // Kiểm tra lỗi model/service quá tải tạm thời (503 / UNAVAILABLE)
  if (errorString.includes('503') ||
    combined.includes('unavailable') ||
    combined.includes('high demand') ||
    combined.includes('overloaded') ||
    combined.includes('service unavailable') ||
    combined.includes('temporarily unavailable') ||
    combined.includes('try again later')) {
    return 'MODEL_OVERLOADED';
  }

  // Kiểm tra lỗi máy chủ / mạng tạm thời (500, 502, 504, DEADLINE_EXCEEDED, fetch failed...)
  if (errorString.includes('500') ||
    errorString.includes('502') ||
    errorString.includes('504') ||
    combined.includes('internal error') ||
    combined.includes('internal_error') ||
    combined.includes('deadline_exceeded') ||
    combined.includes('bad gateway') ||
    combined.includes('gateway timeout') ||
    combined.includes('fetch failed') ||
    combined.includes('failed to fetch') ||
    combined.includes('networkerror') ||
    combined.includes('econnreset') ||
    combined.includes('etimedout')) {
    return 'TRANSIENT_SERVER_ERROR';
  }

  // Kiểm tra lỗi model không tồn tại hoặc không hỗ trợ (404 / NOT_FOUND)
  if (errorString.includes('404') ||
    combined.includes('not_found') ||
    combined.includes('is not found') ||
    combined.includes('not supported for generatecontent') ||
    combined.includes('model not found')) {
    return 'MODEL_NOT_FOUND';
  }

  // Kiểm tra lỗi sai tham số request (400 / INVALID_ARGUMENT)
  if (errorString.includes('400') ||
    combined.includes('invalid_argument') ||
    combined.includes('thinking_budget and thinking_level are not supported together') ||
    combined.includes('thinking level is not supported for this model')) {
    return 'INVALID_ARGUMENT';
  }

  // Kiểm tra lỗi quyền truy cập (403 / PERMISSION_DENIED)
  if (errorString.includes('403') ||
    combined.includes('permission_denied') ||
    combined.includes('forbidden')) {
    return 'PERMISSION_DENIED';
  }

  // Kiểm tra lỗi API key không hợp lệ (401 / API_KEY_INVALID)
  if (errorMessage.includes('API_KEY_INVALID') ||
    errorMessage.includes('401') ||
    combined.includes('api_key_invalid') ||
    combined.includes('unauthorized')) {
    return 'INVALID_API_KEY';
  }

  // Kiểm tra lỗi rate limit chung
  if (normalizedMessage.includes('rate') || normalizedMessage.includes('limit')) {
    return 'RATE_LIMIT';
  }

  // Kiểm tra lỗi timeout
  if (errorMessage.includes('Hết thời gian') || normalizedMessage.includes('timeout')) {
    return 'TIMEOUT';
  }

  // Kiểm tra lỗi kết nối mạng
  if (normalizedMessage.includes('network') ||
    normalizedMessage.includes('fetch') ||
    normalizedMessage.includes('connection')) {
    return 'NETWORK_ERROR';
  }

  return 'UNKNOWN';
};

export const isFallbackableError = (error: any, provider: AiProvider = 'gemini'): boolean => {
  const errorType = parseApiError(error);
  if (
    errorType === 'MODEL_OVERLOADED' ||
    errorType === 'TRANSIENT_SERVER_ERROR' ||
    errorType === 'MODEL_NOT_FOUND' ||
    errorType === 'TIMEOUT' ||
    errorType === 'NETWORK_ERROR'
  ) {
    return true;
  }
  if (provider === 'agent-platform' && errorType === 'PERMISSION_DENIED') {
    return true;
  }
  return false;
};

// Hàm tạo thông báo lỗi thân thiện
export const getFriendlyErrorMessage = (error: any): { type: string; title: string; message: string; suggestions: string[] } => {
  const errorType = parseApiError(error);

  switch (errorType) {
    case 'QUOTA_EXCEEDED':
      return {
        type: 'quota',
        title: '⚠️ Đã vượt quá giới hạn sử dụng',
        message: 'Bạn đã sử dụng hết lượt gọi API miễn phí trong ngày. Đây là giới hạn từ phía Google, không phải lỗi của ứng dụng.',
        suggestions: [
          '⏰ Đợi khoảng 1-2 phút rồi thử lại',
          '🔑 Sử dụng API Key khác nếu có',
          '📅 Đợi đến ngày hôm sau khi quota được reset',
          '💳 Nâng cấp tài khoản Google AI Studio để có thêm quota'
        ]
      };

    case 'RATE_LIMIT':
      return {
        type: 'rate_limit',
        title: '🚦 Đang gửi yêu cầu quá nhanh',
        message: 'Bạn đang gửi quá nhiều yêu cầu trong thời gian ngắn. Hãy chờ một chút rồi thử lại.',
        suggestions: [
          '⏳ Đợi 30-60 giây rồi thử lại',
          '🔄 Không bấm nút nhiều lần liên tiếp'
        ]
      };

    case 'MODEL_OVERLOADED':
    case 'TRANSIENT_SERVER_ERROR':
    case 'MODEL_NOT_FOUND':
      return {
        type: 'model_overloaded',
        title: '⚠️ Model Gemini đang quá tải tạm thời',
        message: 'Các model Google Gemini hiện đang quá tải hoặc bảo trì tạm thời. Đây là lỗi khả dụng dịch vụ từ Google, không phải lỗi API Key.',
        suggestions: [
          '🔄 Thử lại sau ít phút',
          '⚡ Chọn model nhẹ hơn như Gemini 3.5 Flash-Lite hoặc Gemini 3.1 Flash-Lite',
          '🔑 Giữ nguyên API Key hiện tại; chỉ đổi key nếu có lỗi quota hoặc key không hợp lệ'
        ]
      };

    case 'INVALID_API_KEY':
    case 'PERMISSION_DENIED':
      return {
        type: 'auth',
        title: '🔐 API Key không hợp lệ hoặc không có quyền',
        message: 'API Key bạn đang sử dụng không đúng, đã hết hạn hoặc không có quyền truy cập dịch vụ đã chọn.',
        suggestions: [
          '🔑 Kiểm tra lại API Key và dịch vụ AI (Gemini API / Agent Platform) đã chọn',
          '🆕 Tạo API Key mới tại Google AI Studio',
          '📋 Đảm bảo copy đầy đủ API Key (không thừa/thiếu ký tự)'
        ]
      };

    case 'NETWORK_ERROR':
      return {
        type: 'network',
        title: '🌐 Lỗi kết nối mạng',
        message: 'Không thể kết nối đến máy chủ Google AI. Hãy kiểm tra kết nối internet của bạn.',
        suggestions: [
          '📶 Kiểm tra kết nối WiFi/Internet',
          '🔄 Thử làm mới trang (F5)',
          '🌍 Thử sử dụng mạng khác'
        ]
      };

    case 'TIMEOUT':
      return {
        type: 'timeout',
        title: '⏰ Hết thời gian chờ',
        message: 'AI mất quá lâu để phản hồi (hơn 2 phút). Có thể do mạng chậm hoặc yêu cầu quá phức tạp.',
        suggestions: [
          '🔄 Thử lại - thường sẽ nhanh hơn ở lần sau',
          '📶 Kiểm tra kết nối mạng',
          '📝 Giảm độ dài tài liệu tham khảo nếu quá lớn'
        ]
      };

    case 'ABORTED':
      return {
        type: 'aborted',
        title: '🛑 Đã hủy bỏ',
        message: 'Quá trình đã bị hủy bởi người dùng.',
        suggestions: [
          '🔄 Bấm "Viết tiếp" để tiếp tục từ chỗ đang dừng',
          '📝 Kiểm tra lại nội dung đã tạo trước khi tiếp tục'
        ]
      };

    default:
      return {
        type: 'unknown',
        title: '❌ Đã xảy ra lỗi',
        message: error?.message || 'Có lỗi không xác định xảy ra khi gọi AI.',
        suggestions: [
          '🔄 Thử làm mới trang và thực hiện lại',
          '🔑 Kiểm tra API Key',
          '⏰ Đợi một lúc rồi thử lại'
        ]
      };
  }
};

let chatSession: Chat | null = null;
let currentApiKey: string | null = null;
let currentSelectedModel: string | null = null;
let currentProvider: AiProvider = 'gemini';

export const createGoogleAiClient = (apiKey: string, provider: AiProvider = 'gemini') => {
  if (provider === 'agent-platform') {
    return new GoogleGenAI({ vertexai: true, apiKey });
  }
  return new GoogleGenAI({ apiKey });
};

let history: any[] = []; // Store history to restore when switching models

export const initializeGeminiChat = (apiKey: string, selectedModel?: string, provider: AiProvider = 'gemini') => {
  currentApiKey = apiKey;
  currentProvider = provider;
  const defaultModel = provider === 'agent-platform' ? AGENT_PLATFORM_MODELS[0] : FALLBACK_MODELS[0];
  currentSelectedModel = selectedModel || defaultModel;
  chatSession = null;
  history = []; // Reset history on new initialization
};

// Lấy lịch sử chat để lưu phiên làm việc
export const getChatHistory = (): any[] => {
  return [...history];
};

// Khôi phục lịch sử chat từ phiên đã lưu
export const setChatHistory = (savedHistory: any[]) => {
  history = savedHistory || [];
};

// Sắp xếp models với model được chọn đầu tiên, theo sau là chuỗi fallback chuẩn
export const getOrderedModels = (selectedModel?: string | null, provider: AiProvider = currentProvider): string[] => {
  const preferredModel = selectedModel || currentSelectedModel;
  const allowedModels = provider === 'agent-platform' ? AGENT_PLATFORM_MODELS : FALLBACK_MODELS;
  const fallbackChain = provider === 'agent-platform' ? AGENT_PLATFORM_FALLBACK_MODELS : FALLBACK_MODELS;

  if (!preferredModel || !(allowedModels as readonly string[]).includes(preferredModel)) {
    return [...fallbackChain];
  }

  return [preferredModel, ...fallbackChain.filter((model) => model !== preferredModel)];
};

// Tạo cấu hình chuẩn cho từng thế hệ model (Gemini 3.x vs 2.5) và provider
const buildGenerationConfig = ({
  model,
  provider = currentProvider,
  taskType = 'main',
  includeSystemInstruction = false,
  enableSearch = false,
  customConfig
}: {
  model: string;
  provider?: AiProvider;
  taskType?: 'main' | 'auxiliary';
  includeSystemInstruction?: boolean;
  enableSearch?: boolean;
  customConfig?: Record<string, any>;
}) => {
  const isGemini3 = model.startsWith('gemini-3');
  const isLiteModel = model.includes('lite');
  const config: Record<string, any> = {
    ...(customConfig || {})
  };

  if (includeSystemInstruction && !config.systemInstruction) {
    config.systemInstruction = SYSTEM_INSTRUCTION;
  }

  if (taskType === 'main' && !config.maxOutputTokens) {
    config.maxOutputTokens = 65536;
  }

  if (isGemini3) {
    // Tuyệt đối không truyền temperature, topP, topK, thinkingBudget cho Gemini 3.x
    delete config.temperature;
    delete config.topP;
    delete config.topK;
    if (provider !== 'agent-platform' && !isLiteModel) {
      config.thinkingConfig = {
        thinkingLevel: taskType === 'auxiliary' ? ThinkingLevel.LOW : ThinkingLevel.MEDIUM
      };
    } else {
      delete config.thinkingConfig;
    }
  } else {
    // Gemini 2.5 trở xuống
    if (config.temperature === undefined) {
      config.temperature = taskType === 'auxiliary' ? 0.5 : 0.85;
    }
    if (taskType === 'main') {
      if (config.topK === undefined) config.topK = 64;
      if (config.topP === undefined) config.topP = 0.92;
      if (provider !== 'agent-platform' && !config.thinkingConfig && !isLiteModel) {
        config.thinkingConfig = { thinkingBudget: 2048 };
      }
    }
  }

  if (enableSearch && provider === 'gemini') {
    config.tools = [{ googleSearch: {} }];
  } else {
    delete config.tools;
  }

  return config;
};

// Timeout mặc định cho mỗi request (120 giây - đủ dài cho SKKN generation)
const DEFAULT_STREAM_TIMEOUT = 120_000;

const generateContentWithModelFallback = async ({
  apiKey,
  selectedModel,
  provider = currentProvider,
  contents,
  config,
  taskType = 'auxiliary',
  logLabel = 'generateContent',
  onFallback
}: {
  apiKey: string;
  selectedModel?: string;
  provider?: AiProvider;
  contents: any;
  config?: any;
  taskType?: 'main' | 'auxiliary';
  logLabel?: string;
  onFallback?: FallbackNoticeCallback;
}) => {
  const ai = createGoogleAiClient(apiKey, provider);
  const modelsToTry = getOrderedModels(selectedModel, provider);
  let lastError: any = null;

  console.log(`🚀 ${logLabel}: sẽ thử ${modelsToTry.length} model theo thứ tự: ${modelsToTry.join(' → ')}`);

  for (let i = 0; i < modelsToTry.length; i++) {
    const model = modelsToTry[i];
    try {
      console.log(`🤖 ${logLabel}: đang thử model ${model}`);
      const mergedConfig = buildGenerationConfig({
        model,
        provider,
        taskType,
        customConfig: config
      });
      const response = await ai.models.generateContent({
        model,
        contents,
        ...(Object.keys(mergedConfig).length > 0 ? { config: mergedConfig } : {})
      });
      console.log(`✅ ${logLabel}: thành công với model ${model}`);
      emitFallbackNotice(null, onFallback);
      return response;
    } catch (error: any) {
      lastError = error;
      const errorType = parseApiError(error);
      console.warn(`⚠️ ${logLabel}: model ${model} lỗi ${errorType}`, error?.message || error);

      if (!isFallbackableError(error, provider)) {
        break;
      }

      const nextModel = modelsToTry[i + 1];
      if (nextModel) {
        emitFallbackNotice(
          `Đang tự động chuyển từ ${model} sang ${nextModel} (do ${model} đang bận)...`,
          onFallback
        );
      }
    }
  }

  emitFallbackNotice(null, onFallback);
  throw lastError || new Error('Tất cả model Gemini đều thất bại. Vui lòng thử lại sau.');
};

export const sendMessageStream = async (
  message: string,
  onChunk: (text: string) => void,
  options?: { signal?: AbortSignal; timeoutMs?: number; onFallback?: FallbackNoticeCallback }
) => {
  // Sử dụng API key từ localStorage (đã được khởi tạo qua initializeGeminiChat)
  if (!currentApiKey) {
    throw new Error("Không có API Key. Vui lòng nhập API key trong phần Cài đặt.");
  }

  const externalSignal = options?.signal;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_STREAM_TIMEOUT;
  const onFallback = options?.onFallback;

  // Kiểm tra nếu đã bị hủy trước khi bắt đầu
  if (externalSignal?.aborted) {
    throw new DOMException("Đã hủy bỏ quá trình.", "AbortError");
  }

  let lastError: any = null;
  const modelsToTry = getOrderedModels(currentSelectedModel, currentProvider);

  console.log(`🚀 Bắt đầu gửi tin nhắn. Sẽ thử ${modelsToTry.length} model theo thứ tự: ${modelsToTry.join(' → ')}`);

  // Thử lần lượt các model theo thứ tự fallback
  for (let i = 0; i < modelsToTry.length; i++) {
    const model = modelsToTry[i];
    let hasEmittedChunks = false;

    // Kiểm tra abort trước mỗi lần thử model
    if (externalSignal?.aborted) {
      emitFallbackNotice(null, onFallback);
      throw new DOMException("Đã hủy bỏ quá trình.", "AbortError");
    }

    try {
      console.log(`🤖 Đang thử model: ${model}`);

      // Tạo session với model hiện tại
      const ai = createGoogleAiClient(currentApiKey, currentProvider);
      const chatConfig = buildGenerationConfig({
        model,
        provider: currentProvider,
        taskType: 'main',
        includeSystemInstruction: true,
        enableSearch: true
      });

      chatSession = ai.chats.create({
        model: model,
        config: chatConfig,
        history: history
      });

      // Tạo timeout promise
      let timeoutId: ReturnType<typeof setTimeout> | null = null;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(new Error("⏰ Hết thời gian chờ phản hồi từ AI. Vui lòng thử lại."));
        }, timeoutMs);
      });

      // Lắng nghe abort signal từ bên ngoài
      const abortPromise = externalSignal
        ? new Promise<never>((_, reject) => {
          const onAbort = () => reject(new DOMException("Đã hủy bỏ quá trình.", "AbortError"));
          if (externalSignal.aborted) { onAbort(); return; }
          externalSignal.addEventListener('abort', onAbort, { once: true });
        })
        : new Promise<never>(() => { }); // Never resolves

      const responseStream = await chatSession.sendMessageStream({ message });

      let fullResponse = "";

      // Stream với race giữa data, timeout và abort
      const streamPromise = (async () => {
        for await (const chunk of responseStream) {
          // Kiểm tra abort giữa các chunk
          if (externalSignal?.aborted) {
            throw new DOMException("Đã hủy bỏ quá trình.", "AbortError");
          }
          if (chunk.text) {
            onChunk(chunk.text);
            fullResponse += chunk.text;
            hasEmittedChunks = true;
            // Reset timeout mỗi khi nhận chunk (vì stream đang hoạt động)
            if (timeoutId) {
              clearTimeout(timeoutId);
              timeoutId = setTimeout(() => {
                // Timeout chỉ xảy ra khi không nhận được chunk mới
              }, timeoutMs);
            }
          }
        }
      })();

      await Promise.race([streamPromise, timeoutPromise, abortPromise]);

      // Clear timeout khi hoàn thành
      if (timeoutId) clearTimeout(timeoutId);

      // Thành công - cập nhật history và return
      history.push({ role: 'user', parts: [{ text: message }] });
      history.push({ role: 'model', parts: [{ text: fullResponse }] });
      console.log(`✅ Thành công với model ${model}`);
      emitFallbackNotice(null, onFallback);
      return;

    } catch (error: any) {
      // Nếu là lỗi abort, throw ngay không fallback
      if (error?.name === 'AbortError') {
        console.log('🛑 Đã hủy bỏ quá trình bởi người dùng.');
        emitFallbackNotice(null, onFallback);
        throw error;
      }

      console.error(`❌ Model ${model} thất bại:`, error.message || error);
      lastError = error;

      const errorType = parseApiError(error);

      if (hasEmittedChunks) {
        console.warn(`⚠️ Model ${model} đã trả một phần nội dung trước khi lỗi; không tự fallback để tránh trộn nội dung.`);
        emitFallbackNotice(null, onFallback);
        throw error;
      }

      if (!isFallbackableError(error, currentProvider)) {
        console.log(`🛑 Lỗi ${errorType} không thuộc diện fallback model, dừng thử model.`);
        break;
      }

      const nextModel = modelsToTry[i + 1];
      if (nextModel) {
        console.log(`⏭️ Lỗi ${errorType}, tự động chuyển từ ${model} sang ${nextModel}...`);
        emitFallbackNotice(
          `Đang tự động chuyển từ ${model} sang ${nextModel} (do ${model} đang bận)...`,
          onFallback
        );
      }

      // Tiếp tục thử model tiếp theo
      continue;
    }
  }

  // Tất cả models đều thất bại
  emitFallbackNotice(null, onFallback);
  console.error(`💀 Tất cả ${modelsToTry.length} models đều thất bại.`);
  throw lastError || new Error("Tất cả models đều thất bại. Vui lòng kiểm tra API key hoặc thử lại sau.");
};

// Phân tích tài liệu để trích xuất thông tin cho SKKN (không dùng chat session)
export const analyzeDocumentForSKKN = async (
  apiKey: string,
  documentContent: string,
  documentType: 'reference' | 'template',
  selectedModel?: string,
  provider: AiProvider = currentProvider
): Promise<string> => {
  // Giới hạn nội dung để tránh vượt token limit
  const truncatedContent = documentContent.substring(0, 20000);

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
- Thống kê, bảng biểu
- Kết quả nghiên cứu, khảo sát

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

    return response.text || 'Không thể phân tích tài liệu. Vui lòng thử lại.';
  } catch (error: any) {
    console.error('Lỗi phân tích tài liệu:', error);
    throw new Error(getFriendlyErrorMessage(error).message);
  }
};

// Interface cho cấu trúc mục SKKN (import từ types.ts nếu cần)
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
  // Giới hạn nội dung để tránh vượt token limit
  const truncatedContent = templateContent.substring(0, 25000);

  const prompt = `Bạn là chuyên gia phân tích cấu trúc tài liệu SKKN (Sáng kiến Kinh nghiệm).

NHIỆM VỤ: Phân tích MẪU YÊU CẦU SKKN sau và TRÍCH XUẤT CHÍNH XÁC cấu trúc các mục/phần.

═══════════════════════════════════════════════════════════════
MẪU SKKN CẦN PHÂN TÍCH:
═══════════════════════════════════════════════════════════════
${truncatedContent}
═══════════════════════════════════════════════════════════════

TRẢ VỀ JSON ARRAY với format CHÍNH XÁC sau (KHÔNG có text khác, CHỈ JSON):

[
  {"id": "1", "level": 1, "title": "PHẦN I: ĐẶT VẤN ĐỀ"},
  {"id": "1.1", "level": 2, "title": "1. Lý do chọn đề tài"},
  {"id": "1.2", "level": 2, "title": "2. Mục đích nghiên cứu"},
  {"id": "2", "level": 1, "title": "PHẦN II: NỘI DUNG"},
  {"id": "2.1", "level": 2, "title": "1. Cơ sở lý luận"},
  {"id": "2.1.1", "level": 3, "title": "1.1. Khái niệm"},
  ...
]

QUY TẮC QUAN TRỌNG:
1. level 1: Phần lớn nhất (PHẦN I, PHẦN II, CHƯƠNG 1, MỤC A...)
2. level 2: Mục con (1., 2., I.1., 1.1...)  
3. level 3: Mục nhỏ hơn (a., b., 1.1.1., 1.1.2...)
4. Giữ NGUYÊN tiêu đề gốc trong mẫu (không dịch, không sửa)
5. Trích xuất TẤT CẢ các mục có trong mẫu
6. CHỈ TRẢ VỀ JSON ARRAY, KHÔNG giải thích, KHÔNG markdown code block

BẮT ĐẦU JSON NGAY:`;

  try {
    const response = await generateContentWithModelFallback({
      apiKey,
      selectedModel,
      provider,
      contents: prompt,
      taskType: 'auxiliary',
      logLabel: 'extractSKKNStructure'
    });

    const responseText = response.text || '[]';

    // Cố gắng parse JSON từ response
    // Xử lý trường hợp AI trả về có markdown code block
    let jsonText = responseText.trim();

    // Remove markdown code blocks if present
    if (jsonText.startsWith('```json')) {
      jsonText = jsonText.replace(/^```json\s*/, '').replace(/\s*```$/, '');
    } else if (jsonText.startsWith('```')) {
      jsonText = jsonText.replace(/^```\s*/, '').replace(/\s*```$/, '');
    }

    // Find JSON array in response
    const jsonMatch = jsonText.match(/\[[\s\S]*\]/);
    if (jsonMatch) {
      jsonText = jsonMatch[0];
    }

    const sections: SKKNSection[] = JSON.parse(jsonText);

    // Validate và clean up
    return sections.filter(s => s.id && s.title && typeof s.level === 'number');

  } catch (error: any) {
    console.error('Lỗi trích xuất cấu trúc SKKN:', error);
    // Trả về array rỗng nếu không parse được - sẽ fallback về mẫu chuẩn
    return [];
  }
};

/**
 * Phân tích tên đề tài SKKN
 * Theo quy trình kiểm tra 3 lớp từ quy trinh kiem tra.txt
 */
export const analyzeTitleSKKN = async (
  apiKey: string,
  title: string,
  subject?: string,
  level?: string,
  selectedModel?: string,
  provider: AiProvider = currentProvider
): Promise<TitleAnalysisResult> => {
  const prompt = `Bạn là chuyên gia phân tích tên đề tài Sáng kiến kinh nghiệm (SKKN) với 20 năm kinh nghiệm.

## THÔNG TIN ĐỀ TÀI CẦN PHÂN TÍCH:
- Tên đề tài: "${title}"
${subject ? `- Môn học/Lĩnh vực: ${subject}` : ''}
${level ? `- Cấp học: ${level}` : ''}

## QUY TRÌNH KIỂM TRA 3 LỚP:

### LỚP 1: DATABASE NỘI BỘ (Đề tài phổ biến)
So sánh với database đề tài tích hợp:

🔴 TRÙNG LẶP CAO (80-90%):
- "Ứng dụng AI trong dạy học môn [X]"
- "Sử dụng ChatGPT hỗ trợ [công việc Y]"
- "Ứng dụng Canva thiết kế bài giảng"
- "Sử dụng Kahoot/Quizizz tăng tính tương tác"
- "Dạy học trực tuyến qua Google Meet/Zoom"
- "Ứng dụng Google Classroom quản lý lớp học"

🟡 TRÙNG LẶP TRUNG BÌNH (60-70%):
- "Dạy học theo dự án (PBL) môn [X]"
- "Phương pháp dạy học tích cực môn [X]"
- "Dạy học theo nhóm hiệu quả"
- "Phát triển năng lực tự học của học sinh"

🟢 TRÙNG LẶP THẤP (20-40%):
- "Kết hợp AI và PBL trong dạy STEM lớp 8"
- Các đề tài kết hợp nhiều phương pháp
- Đề tài có đối tượng đặc biệt (HS khuyết tật, vùng cao)

### LỚP 2: TÌM KIẾM ONLINE (Mô phỏng)
Ước tính số lượng đề tài tương tự trên:
- Cổng SKKN Bộ GD&ĐT
- Sở GD&ĐT các tỉnh
- Tạp chí Giáo dục
- Google Scholar

### LỚP 3: WEBSITE CHUYÊN NGÀNH
- violet.vn, tailieu.vn, 123doc.net
- thuvienvatly.com, giaoducthoidai.vn

## CHẤM ĐIỂM (TỔNG 100 ĐIỂM):

1. **Độ cụ thể (max 25đ)**:
   - 25: Có đầy đủ: môn học, cấp học, công cụ, phạm vi cụ thể
   - 20: Có 3/4 yếu tố
   - 15: Có 2/4 yếu tố
   - 10: Chỉ có 1 yếu tố cụ thể
   - 5: Quá chung chung

2. **Tính mới (max 30đ)**:
   - 30: Chưa ai làm, hoàn toàn mới
   - 25: Kết hợp 2-3 yếu tố mới
   - 20: Có 1 điểm mới rõ ràng
   - 15: Cải tiến từ đề tài cũ
   - 10: Đã có nhiều người làm
   - 5: Trùng lặp hoàn toàn

3. **Tính khả thi (max 25đ)**:
   - 25: Rất dễ thực hiện, nguồn lực sẵn có
   - 20: Khả thi, cần chuẩn bị ít
   - 15: Khả thi nhưng cần thời gian/chi phí
   - 10: Khó khăn, cần nhiều nguồn lực
   - 5: Không khả thi

4. **Độ rõ ràng (max 20đ)**:
   - 20: Tên ngắn gọn, dễ hiểu, có từ khóa rõ
   - 15: Rõ ràng nhưng hơi dài
   - 10: Có thể hiểu nhưng chưa tối ưu
   - 5: Khó hiểu, rườm rà

## PHÁT HIỆN VẤN ĐỀ:
- Từ ngữ chung chung: "ứng dụng công nghệ", "nâng cao chất lượng", "một số biện pháp"
- Từ quá tham vọng: "toàn diện", "cách mạng hóa", "đột phá"
- Công cụ lỗi thời: "băng hình", "đĩa CD", "máy chiếu overhead"
- Công cụ quá phổ biến: "ChatGPT", "Kahoot", "Google Classroom"

## ĐỀ XUẤT 5 TÊN THAY THẾ (Công thức):
1. Cụ thể hóa: Thêm [Cấp học] + [Bối cảnh đặc biệt]
2. Kết hợp: [Công nghệ A] + [Phương pháp B] + [Môn học C]
3. Đối tượng đặc biệt: [Phương pháp] + [HS đặc thù] + [Mục tiêu]
4. Bài học cụ thể: [Phương pháp] + [Bài/Chương cụ thể] + [Công cụ]
5. Tạo công cụ mới: Thiết kế [Công cụ tự tạo] + [Mục đích]

TRẢ VỀ JSON (KHÔNG có markdown code block, CHỈ JSON thuần):
{
  "structure": {
    "action": "Từ khóa hành động (hoặc rỗng)",
    "tool": "Công cụ/Phương tiện (hoặc rỗng)",
    "subject": "Môn học/Lĩnh vực",
    "scope": "Phạm vi (lớp, cấp học)",
    "purpose": "Mục đích"
  },
  "duplicateLevel": "Cao|Trung bình|Thấp",
  "duplicateDetails": "Giải thích chi tiết về mức độ trùng lặp",
  "scores": {
    "specificity": <điểm>,
    "novelty": <điểm>,
    "feasibility": <điểm>,
    "clarity": <điểm>,
    "total": <tổng điểm>
  },
  "scoreDetails": [
    { "category": "Độ cụ thể", "score": <điểm>, "maxScore": 25, "reason": "lý do" },
    { "category": "Tính mới", "score": <điểm>, "maxScore": 30, "reason": "lý do" },
    { "category": "Tính khả thi", "score": <điểm>, "maxScore": 25, "reason": "lý do" },
    { "category": "Độ rõ ràng", "score": <điểm>, "maxScore": 20, "reason": "lý do" }
  ],
  "problems": ["Vấn đề 1", "Vấn đề 2"],
  "suggestions": [
    { "title": "Tên đề tài thay thế 1", "strength": "Điểm mạnh", "predictedScore": <điểm dự kiến> },
    { "title": "Tên đề tài thay thế 2", "strength": "Điểm mạnh", "predictedScore": <điểm dự kiến> },
    { "title": "Tên đề tài thay thế 3", "strength": "Điểm mạnh", "predictedScore": <điểm dự kiến> },
    { "title": "Tên đề tài thay thế 4", "strength": "Điểm mạnh", "predictedScore": <điểm dự kiến> },
    { "title": "Tên đề tài thay thế 5", "strength": "Điểm mạnh", "predictedScore": <điểm dự kiến> }
  ],
  "relatedTopics": ["Đề tài mới nổi 1", "Đề tài mới nổi 2", "Đề tài mới nổi 3"],
  "overallVerdict": "Kết luận tổng quan và lời khuyên"
}

BẮT ĐẦU JSON NGAY:`;

  try {
    const response = await generateContentWithModelFallback({
      apiKey,
      selectedModel,
      provider,
      contents: prompt,
      taskType: 'auxiliary',
      logLabel: 'analyzeTitleSKKN'
    });

    const responseText = response.text || '{}';

    // Xử lý response để lấy JSON
    let jsonText = responseText.trim();

    // Remove markdown code blocks if present
    if (jsonText.startsWith('```json')) {
      jsonText = jsonText.replace(/^```json\s*/, '').replace(/\s*```$/, '');
    } else if (jsonText.startsWith('```')) {
      jsonText = jsonText.replace(/^```\s*/, '').replace(/\s*```$/, '');
    }

    // Find JSON object in response
    const jsonMatch = jsonText.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      jsonText = jsonMatch[0];
    }

    const result: TitleAnalysisResult = JSON.parse(jsonText);
    return result;

  } catch (error: any) {
    console.error('Lỗi phân tích đề tài:', error);
    throw new Error(getFriendlyErrorMessage(error).message);
  }
};
