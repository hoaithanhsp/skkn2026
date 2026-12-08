import React, { useState, useEffect, useLayoutEffect, useCallback, useRef, useMemo } from 'react';
import { UserInfo, GenerationStep, GenerationState, SKKNTemplate, WrittenSectionStep } from './types';
import {
  STEPS_INFO,
  SECTION_III_1_PROMPT,
  HIGHER_ED_LEVELS,
  HIGHER_ED_SYSTEM_INSTRUCTION,
  DATA_INTEGRITY_RULE,
  AiProvider,
  GEMINI_MODEL_STORAGE_KEY,
  LEGACY_GEMINI_MODEL_STORAGE_KEYS,
  getSelectableModels,
  getDefaultModel
} from './constants';
import {
  initializeGeminiChat,
  updateApiKey,
  streamGenerate,
  getFriendlyErrorMessage,
  parseApiError,
  sanitizeErrorForDisplay,
  setOnFallbackNotice,
  setOnKeyChanged,
  checkServerProxyAvailable,
  getServerProxyStatus,
  type ServerProxyStatus,
  PartialStreamError
} from './services/geminiService';
import { apiKeyManager, getKeyManager } from './services/apiKeyManager';
import { checkDataIntegrity } from './services/integrityCheck';
import { computePageAllocation, formatPages, SectionKey } from './services/pageAllocation';
import { skkn2026AuthService, AuthSnapshot } from './services/skkn2026AuthService';
import { SKKNForm } from './components/SKKNForm';
import { DocumentPreview } from './components/DocumentPreview';
import { Button } from './components/Button';
import { ApiKeyModal } from './components/ApiKeyModal';
import { Download, ChevronRight, Wand2, FileText, CheckCircle, RefreshCw, Settings, AlertTriangle, Save, Trash2, XCircle, Loader2, ShieldAlert, LogOut, User } from 'lucide-react';

import { LockScreen } from './components/LockScreen';

// Progress mapping: mỗi step tương ứng với % tiến trình
const STEP_PROGRESS: Record<number, { percent: number; label: string }> = {
  [GenerationStep.INPUT_FORM]: { percent: 0, label: 'Chuẩn bị' },
  [GenerationStep.OUTLINE]: { percent: 10, label: 'Lập dàn ý' },
  [GenerationStep.PART_I]: { percent: 20, label: 'Phần I - Thông tin chung' },
  [GenerationStep.PART_II]: { percent: 35, label: 'Phần II - Giải pháp đã biết' },
  [GenerationStep.PART_III_1]: { percent: 55, label: 'Phần III.1 - Nội dung giải pháp' },
  [GenerationStep.PART_III_2]: { percent: 75, label: 'Phần III.2 - Tính mới, sáng tạo' },
  [GenerationStep.PART_III_3]: { percent: 85, label: 'Phần III.3 - Phạm vi ảnh hưởng' },
  [GenerationStep.PART_III_4]: { percent: 92, label: 'Phần III.4 - Hiệu quả, lợi ích' },
  [GenerationStep.COMPLETED]: { percent: 100, label: 'Hoàn thành!' },
};

const WRITTEN_STEPS: WrittenSectionStep[] = [
  GenerationStep.PART_II,
  GenerationStep.PART_III_1,
  GenerationStep.PART_III_2,
  GenerationStep.PART_III_3,
  GenerationStep.PART_III_4,
];

const isWrittenStep = (step: GenerationStep): step is WrittenSectionStep =>
  (WRITTEN_STEPS as GenerationStep[]).includes(step);

const SECTION_SEPARATOR = '\n\n---\n\n';
const PART_I_HEADING = '## I. THÔNG TIN CHUNG VỀ SÁNG KIẾN';

// Helper: Truncate text dài cho AI prompt - giữ phần đầu (nội dung chính) và thông báo lược bớt
const MAX_REF_DOCS_FOR_OUTLINE = 80000; // dàn ý cần đọc rộng
const MAX_REF_DOCS_FOR_SECTION = 20000; // mỗi phần chỉ cần ý chính

const truncateForPrompt = (text: string, maxChars: number): string => {
  if (!text || text.length <= maxChars) return text;

  const truncated = text.substring(0, maxChars);
  const removedChars = text.length - maxChars;
  const estimatedPages = Math.round(removedChars / 2500); // ~2500 ký tự/trang A4

  return truncated + `\n\n[... ĐÃ LƯỢC BỚT ${removedChars.toLocaleString()} KÝ TỰ (~${estimatedPages} trang) DO QUÁ DÀI. Nội dung phía trên đã đủ để tham khảo các ý chính ...]`;
};

// SessionStorage key cho tài liệu tham khảo lớn
const SESSION_REF_DOCS_KEY = 'skkn_ref_docs';

// LocalStorage key cho lưu/khôi phục phiên làm việc
const SESSION_SAVE_KEY = 'skkn_session_data';

// Phiên lưu v2: nội dung tách theo từng phần. Phiên v1 (bản cũ) chỉ có fullDocument.
interface SessionData {
  version?: 2;
  userInfo: Omit<UserInfo, 'referenceDocuments'> & { hasReferenceDocuments: boolean };
  state: {
    step: GenerationStep;
    outline?: string;
    sections?: GenerationState['sections'];
    legacyBody?: string;
    fullDocument?: string;
  };
  appendixDocument: string;
  outlineFeedback: string;
  savedAt: string;
}

type RetryAction =
  | { kind: 'outline-new' }
  | { kind: 'outline-regenerate'; feedback: string }
  | { kind: 'section'; step: WrittenSectionStep };

const buildPartIMarkdown = (userInfo: UserInfo) => `${PART_I_HEADING}

**1. Tên sáng kiến:** ${userInfo.topic}

**2. Lĩnh vực áp dụng sáng kiến:** ${userInfo.fieldOfApplication || userInfo.subject}

**3. Tác giả:**
- Họ và tên: ${userInfo.authorName || '...........................'}
- Ngày tháng/năm sinh: ${userInfo.authorDob || '...........................'}
- Chức vụ, đơn vị công tác: ${userInfo.authorPosition || '...........................'}
- Điện thoại: ${userInfo.authorPhone || '...........................'}

${userInfo.coAuthorName ? `**4. Đồng tác giả:**
- Họ và tên: ${userInfo.coAuthorName}
- Ngày tháng/năm sinh: ${userInfo.coAuthorDob || '...........................'}
- Chức vụ, đơn vị công tác: ${userInfo.coAuthorPosition || '...........................'}
- Điện thoại: ${userInfo.coAuthorPhone || '...........................'}` : '**4. Đồng tác giả:** Không có'}

**5. Đơn vị áp dụng sáng kiến:**
- Tên đơn vị: ${userInfo.applicationUnit || userInfo.school}
- Địa chỉ: ${userInfo.applicationAddress || userInfo.location}
- Điện thoại: ${userInfo.applicationPhone || '...........................'}`;

// Nội dung thân bài (Phần II → III.4) — đúng phần sẽ xuất Word
const composeBody = (state: GenerationState, includeStreaming: boolean): string => {
  const parts: string[] = [];
  if (state.legacyBody?.trim()) parts.push(state.legacyBody.trim());
  for (const step of WRITTEN_STEPS) {
    const text = includeStreaming && state.isStreaming && state.activeStep === step
      ? state.streamingText
      : state.sections[step];
    if (text?.trim()) parts.push(text.trim());
  }
  return parts.join(SECTION_SEPARATOR);
};

// Tiêu đề và bảng của các phần đã viết — giúp AI giữ mạch, thống nhất số liệu mà không gửi lại toàn văn
const summarizeWrittenSections = (state: GenerationState, beforeStep: GenerationStep): string => {
  const blocks: string[] = [];
  const texts = [
    state.legacyBody || '',
    ...WRITTEN_STEPS.filter(step => step < beforeStep).map(step => state.sections[step] || '')
  ];
  for (const text of texts) {
    const lines = text.split('\n').filter(line => /^\s*(#{1,4}\s|\|)/.test(line) || /^\s*\*\*[^*]+\*\*\s*$/.test(line));
    if (lines.length > 0) blocks.push(lines.join('\n'));
  }
  const summary = blocks.join('\n\n');
  return summary.length > 6000 ? summary.slice(0, 6000) + '\n[...]' : summary;
};

// Chuyển phiên lưu bản cũ (một chuỗi fullDocument) sang cấu trúc mới
const migrateLegacyDocument = (fullDocument: string): { outline: string; legacyBody?: string } => {
  const markerIndex = fullDocument.indexOf(PART_I_HEADING);
  if (markerIndex < 0) return { outline: fullDocument };

  const outline = fullDocument.slice(0, markerIndex).replace(/\n*-{3,}\s*$/, '').trim();
  const rest = fullDocument.slice(markerIndex);
  const partIIIndex = rest.search(/^\s*(?:#{1,4}\s*|\*\*\s*)(?:PHẦN\s+)?II[.:\s]/m);
  return {
    outline,
    legacyBody: partIIIndex >= 0 ? rest.slice(partIIIndex).trim() : undefined
  };
};

const readStoredProvider = (): AiProvider => {
  const rawProvider = localStorage.getItem('google_ai_provider') || localStorage.getItem('ai_provider');
  // Bản cũ từng lưu 'vertex' → chuyển về Gemini mặc định, yêu cầu người dùng xác nhận lại
  const provider: AiProvider = rawProvider === 'agent-platform' ? 'agent-platform' : 'gemini';
  localStorage.setItem('google_ai_provider', provider);
  localStorage.removeItem('ai_provider');
  return provider;
};

const INITIAL_STATE: GenerationState = {
  step: GenerationStep.INPUT_FORM,
  outline: '',
  sections: {},
  legacyBody: undefined,
  activeStep: null,
  streamingText: '',
  failedStep: null,
  isStreaming: false,
  error: null
};

// Đọc cấu hình đã lưu một lần khi mở app (dùng làm giá trị khởi tạo state, không cần effect)
const loadInitialAppConfig = () => {
  const provider = readStoredProvider();

  // Xóa toàn bộ key lưu model cũ để tự động nâng cấp lên gemini-4-hydrogen (api.md v5.0)
  LEGACY_GEMINI_MODEL_STORAGE_KEYS.forEach(k => localStorage.removeItem(k));

  const savedModel = localStorage.getItem(GEMINI_MODEL_STORAGE_KEY);
  const model = savedModel && getSelectableModels(provider).includes(savedModel) ? savedModel : getDefaultModel(provider);
  localStorage.setItem(GEMINI_MODEL_STORAGE_KEY, model);

  // Key người dùng đã lưu hoặc key hệ thống (.env, chỉ giữ trong RAM)
  const apiKey = getKeyManager(provider).getActiveKey(model) || '';
  initializeGeminiChat(apiKey, model, provider);

  // Phiên làm việc đã lưu (chỉ đề nghị khôi phục khi đã qua bước nhập form)
  let pendingSession: SessionData | null = null;
  try {
    const savedSession = localStorage.getItem(SESSION_SAVE_KEY);
    if (savedSession) {
      const sessionData: SessionData = JSON.parse(savedSession);
      if (sessionData.state && sessionData.state.step > GenerationStep.INPUT_FORM) {
        pendingSession = sessionData;
      }
    }
  } catch (e) {
    console.warn('Không thể đọc phiên đã lưu:', e);
    localStorage.removeItem(SESSION_SAVE_KEY);
  }

  return { provider, model, apiKey, pendingSession };
};

const readSavedReferenceDocuments = (): string => {
  try {
    return sessionStorage.getItem(SESSION_REF_DOCS_KEY) || '';
  } catch (e) {
    console.warn('Không thể khôi phục tài liệu tham khảo:', e);
    return '';
  }
};

const App: React.FC = () => {
  const [initialConfig] = useState(loadInitialAppConfig);

  // Auth, License & Single-Session State (Firebase Google/Email + SePay QR + Legacy Accounts)
  const [authSnap, setAuthSnap] = useState<AuthSnapshot>(() => skkn2026AuthService.getSnapshot());
  const isUnlocked = authSnap.unlocked;
  const checkingAuth = !authSnap.ready;

  useEffect(() => {
    return skkn2026AuthService.subscribe(setAuthSnap);
  }, []);

  // Session Restore State
  const [showRestoreModal, setShowRestoreModal] = useState(!!initialConfig.pendingSession);
  const [pendingSessionData, setPendingSessionData] = useState<SessionData | null>(initialConfig.pendingSession);
  const [sessionSavedAt, setSessionSavedAt] = useState<string | null>(null);
  const [sessionSaveError, setSessionSaveError] = useState<string | null>(null);

  // API Key, Server Proxy & Fallback Notice State
  const [apiKey, setApiKey] = useState(initialConfig.apiKey);
  const [showApiModal, setShowApiModal] = useState(!initialConfig.apiKey && initialConfig.provider !== 'gemini');
  const [selectedModel, setSelectedModel] = useState(initialConfig.model);
  const [currentProvider, setCurrentProvider] = useState<AiProvider>(initialConfig.provider);
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null);
  const [serverProxy, setServerProxy] = useState<ServerProxyStatus>(() => getServerProxyStatus());
  const [keyPoolTick, setKeyPoolTick] = useState(0);

  // Ref luôn giữ API key mới nhất — tránh closure cũ khi xoay key / retry
  const apiKeyRef = useRef(apiKey);
  useEffect(() => { apiKeyRef.current = apiKey; }, [apiKey]);

  const keyStats = useMemo(() => {
    void keyPoolTick;
    void apiKey;
    void showApiModal;
    return apiKeyManager.getKeyStats();
  }, [keyPoolTick, apiKey, showApiModal]);

  const hasAiAccess = Boolean(apiKey) || (currentProvider === 'gemini' && (keyStats.total > 0 || serverProxy.available));

  useEffect(() => {
    setOnFallbackNotice(setFallbackNotice);
    setOnKeyChanged((newKey) => {
      apiKeyRef.current = newKey;
      setApiKey(newKey);
      setKeyPoolTick(t => t + 1);
    });
    return () => {
      setOnFallbackNotice(null);
      setOnKeyChanged(null);
    };
  }, []);

  // Kiểm tra Server Proxy bảo mật trên Vercel (/api/gemini) khi mở app
  useEffect(() => {
    let cancelled = false;
    checkServerProxyAvailable().then((proxyInfo) => {
      if (cancelled) return;
      setServerProxy(proxyInfo);
      if (
        initialConfig.provider === 'gemini' &&
        !apiKeyRef.current &&
        apiKeyManager.getKeyStats().total === 0 &&
        !proxyInfo.available
      ) {
        setShowApiModal(true);
      }
    });
    return () => { cancelled = true; };
  }, [initialConfig.provider]);

  const [userInfo, setUserInfo] = useState<UserInfo>(() => ({
    topic: '',
    subject: '',
    level: '',
    grade: '',
    school: '',
    location: '',
    facilities: '',
    // Thông tin tác giả
    authorName: '',
    authorDob: '',
    authorPosition: '',
    authorPhone: '',
    // Đồng tác giả
    coAuthorName: '',
    coAuthorDob: '',
    coAuthorPosition: '',
    coAuthorPhone: '',
    // Đơn vị áp dụng
    applicationUnit: '',
    applicationAddress: '',
    applicationPhone: '',
    // Lĩnh vực
    fieldOfApplication: '',
    textbook: '',
    researchSubjects: '',
    timeframe: '',
    applyAI: '',
    focus: '',
    // Khôi phục tài liệu tham khảo của tab hiện tại (sessionStorage)
    referenceDocuments: readSavedReferenceDocuments(),
    skknTemplate: '',
    specialRequirements: '',
    pageLimit: '',
    solutionCount: 0,
    includePracticalExamples: false,
    includeStatistics: false,
    requirementsConfirmed: false,
    customTemplate: undefined
  }));

  // Lưu referenceDocuments vào sessionStorage khi thay đổi
  useEffect(() => {
    try {
      if (userInfo.referenceDocuments) {
        sessionStorage.setItem(SESSION_REF_DOCS_KEY, userInfo.referenceDocuments);
      } else {
        sessionStorage.removeItem(SESSION_REF_DOCS_KEY);
      }
    } catch (e) {
      console.warn('Text quá lớn cho sessionStorage, bỏ qua persistence:', e);
    }
  }, [userInfo.referenceDocuments]);

  const [state, setState] = useState<GenerationState>(INITIAL_STATE);
  // Luôn đọc state mới nhất trong các hàm bất đồng bộ (tránh closure cũ)
  const stateRef = useRef(state);
  useLayoutEffect(() => {
    stateRef.current = state;
  });

  const [outlineFeedback, setOutlineFeedback] = useState("");
  const lastActionRef = useRef<RetryAction | null>(null);

  // Phụ lục riêng biệt
  const [appendixDocument, setAppendixDocument] = useState('');
  const [isAppendixLoading, setIsAppendixLoading] = useState(false);
  const [showIntegrityDetails, setShowIntegrityDetails] = useState(false);

  // ═══════════════════════════════════════════════════════════
  // ABORT CONTROLLER: Cho phép hủy quá trình generation
  // ═══════════════════════════════════════════════════════════
  const abortControllerRef = useRef<AbortController | null>(null);

  const createAbortController = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    abortControllerRef.current = new AbortController();
    return abortControllerRef.current;
  }, []);

  // Hàm hủy generation — phần xử lý lỗi của lần gọi đang chạy sẽ cập nhật state
  const cancelGeneration = useCallback(() => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
  }, []);

  // ═══════════════════════════════════════════════════════════
  // SESSION PERSISTENCE: Tự động lưu phiên vào localStorage
  // ═══════════════════════════════════════════════════════════

  const saveSession = useCallback(() => {
    // Chỉ lưu khi đã bắt đầu làm việc (không lưu khi đang ở form nhập)
    if (state.step <= GenerationStep.INPUT_FORM || state.isStreaming) return;

    try {
      const sessionData: SessionData = {
        version: 2,
        userInfo: {
          ...userInfo,
          referenceDocuments: '', // Không lưu ref docs (quá lớn, đã có sessionStorage)
          hasReferenceDocuments: !!userInfo.referenceDocuments,
        } as any,
        state: {
          step: state.step,
          outline: state.outline,
          sections: state.sections,
          legacyBody: state.legacyBody,
        },
        appendixDocument,
        outlineFeedback,
        savedAt: new Date().toISOString(),
      };

      localStorage.setItem(SESSION_SAVE_KEY, JSON.stringify(sessionData));
      setSessionSavedAt(new Date().toLocaleTimeString('vi-VN'));
      setSessionSaveError(null);
    } catch (e) {
      console.warn('Không thể lưu phiên (có thể do dữ liệu quá lớn):', e);
      setSessionSaveError('Không lưu được phiên (bộ nhớ trình duyệt đầy). Hãy xuất file Word để không mất bài.');
    }
  }, [state.step, state.outline, state.sections, state.legacyBody, state.isStreaming, userInfo, appendixDocument, outlineFeedback]);

  // Tự động lưu khi nội dung thay đổi (debounce 5 giây)
  useEffect(() => {
    if (state.step <= GenerationStep.INPUT_FORM || state.isStreaming) return;

    const timer = setTimeout(() => {
      saveSession();
    }, 5000);

    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.step, state.outline, state.sections, state.isStreaming, appendixDocument]);

  const restoreSession = useCallback((sessionData: SessionData) => {
    try {
      const savedUserInfo = { ...(sessionData.userInfo as any) };
      delete savedUserInfo.hasReferenceDocuments;
      setUserInfo(prev => ({
        ...prev,
        ...savedUserInfo,
        referenceDocuments: prev.referenceDocuments || '', // Giữ ref docs từ sessionStorage
      }));

      const saved = sessionData.state;
      const migrated = sessionData.version === 2
        ? { outline: saved.outline || '', legacyBody: saved.legacyBody }
        : migrateLegacyDocument(saved.fullDocument || '');

      setState({
        ...INITIAL_STATE,
        step: saved.step,
        outline: migrated.outline,
        legacyBody: migrated.legacyBody,
        sections: sessionData.version === 2 ? (saved.sections || {}) : {},
      });

      if (sessionData.appendixDocument) setAppendixDocument(sessionData.appendixDocument);
      if (sessionData.outlineFeedback) setOutlineFeedback(sessionData.outlineFeedback);

      console.log('✅ Đã khôi phục phiên làm việc thành công!');
    } catch (e) {
      console.error('Lỗi khôi phục phiên:', e);
      setState(prev => ({ ...prev, error: 'Không thể khôi phục phiên làm việc. Vui lòng bắt đầu lại.' }));
    }
  }, []);

  const clearSavedSession = useCallback(() => {
    localStorage.removeItem(SESSION_SAVE_KEY);
    setSessionSavedAt(null);
  }, []);

  // ═══════════════════════════════════════════════════════════
  // API KEY
  // ═══════════════════════════════════════════════════════════

  const handleSaveApiKey = (key: string, model: string, provider: AiProvider) => {
    const manager = getKeyManager(provider);
    const trimmedKey = key.trim();
    if (trimmedKey) {
      manager.useKey(trimmedKey);
    }
    const activeKey = trimmedKey || manager.getActiveKey(model) || manager.getAllKeys()[0]?.key || '';
    if (!activeKey && !(provider === 'gemini' && serverProxy.available)) return;

    LEGACY_GEMINI_MODEL_STORAGE_KEYS.forEach(k => localStorage.removeItem(k));
    localStorage.removeItem('ai_provider');
    localStorage.setItem(GEMINI_MODEL_STORAGE_KEY, model);
    localStorage.setItem('google_ai_provider', provider);
    localStorage.setItem('google_ai_provider_selection_source', 'manual');

    apiKeyRef.current = activeKey;
    setApiKey(activeKey);
    setSelectedModel(model);
    setCurrentProvider(provider);
    setFallbackNotice(null);
    setShowApiModal(false);
    setKeyPoolTick(t => t + 1);
    updateApiKey(activeKey, model, provider);

    if (state.error && !state.isStreaming) {
      setState(prev => ({ ...prev, error: null, failedStep: null }));
    }
  };

  const handleLogout = useCallback(() => {
    void skkn2026AuthService.signOut();
  }, []);

  // ═══════════════════════════════════════════════════════════
  // PROMPT HELPERS
  // ═══════════════════════════════════════════════════════════

  const getPageAllocation = useCallback(() => computePageAllocation(userInfo.pageLimit), [userInfo.pageLimit]);

  // Prompt giới hạn số trang cho MỘT phần cụ thể đang viết
  const getSectionPagePrompt = useCallback((sectionName: string, sectionKey: SectionKey) => {
    const alloc = getPageAllocation();
    const section = alloc[sectionKey];
    const maxChars = Math.ceil(section.chars * 1.1); // Chỉ cho phép vượt 10%
    return `
🚨 GIỚI HẠN TRANG CHO PHẦN NÀY - KHÔNG VƯỢT QUÁ 🚨
📌 ${sectionName}: KHOẢNG ${formatPages(section.pages)} TRANG (≈ ${section.words.toLocaleString('vi-VN')} từ ≈ ${section.chars.toLocaleString('vi-VN')} ký tự)
🚫 TRẦN: KHÔNG QUÁ ${maxChars.toLocaleString('vi-VN')} ký tự. DỪNG khi gần đạt.
⚠️ Phần II–III.4 tổng cộng ${formatPages(alloc.totalPages)} trang (Phần I lấy từ form). Mỗi từ phải có giá trị.

📝 QUY TẮC VIẾT GỌN:
- KHÔNG mở đầu lan man, đi thẳng vào vấn đề
- KHÔNG lặp lại ý đã viết ở phần trước
- Dùng bảng biểu thay cho mô tả dài dòng
- Mỗi đoạn văn tối đa 4-5 câu, mỗi câu mang thông tin mới
- Giọng văn TỰ NHIÊN, không sáo rỗng, không khuôn mẫu
`;
  }, [getPageAllocation]);

  // Prompt nhắc lại các yêu cầu đặc biệt người dùng đã xác nhận
  const getPageLimitPrompt = useCallback(() => {
    if (!userInfo.requirementsConfirmed) return '';

    const requirements: string[] = [];
    const alloc = getPageAllocation();
    requirements.push(`
📌 TỔNG SỐ TRANG PHẦN II–III.4: ${formatPages(alloc.totalPages)} TRANG

📊 PHÂN BỔ:
- Phần II (Giải pháp đã biết): ${formatPages(alloc.partII.pages)} trang (≤${alloc.partII.chars.toLocaleString('vi-VN')} ký tự)
- Phần III.1 (Nội dung giải pháp): ${formatPages(alloc.partIII_1.pages)} trang (≤${alloc.partIII_1.chars.toLocaleString('vi-VN')} ký tự)
- Phần III.2 (Tính mới, sáng tạo): ${formatPages(alloc.partIII_2.pages)} trang (≤${alloc.partIII_2.chars.toLocaleString('vi-VN')} ký tự)
- Phần III.3 (Phạm vi ảnh hưởng): ${formatPages(alloc.partIII_3.pages)} trang (≤${alloc.partIII_3.chars.toLocaleString('vi-VN')} ký tự)
- Phần III.4 (Hiệu quả, lợi ích): ${formatPages(alloc.partIII_4.pages)} trang (≤${alloc.partIII_4.chars.toLocaleString('vi-VN')} ký tự)

📝 NGUYÊN TẮC VIẾT GỌN - KHÔNG LAN MAN:
1. ĐI THẲNG VÀO VẤN ĐỀ, không mở đầu dài dòng
2. MỖI CÂU phải mang thông tin MỚI, không lặp lại
3. Dùng BẢNG BIỂU thay cho mô tả dài
4. Đoạn văn ngắn (3-5 câu), ý rõ ràng
5. GIỌNG VĂN TỰ NHIÊN - viết như người thật đang kể, không sáo rỗng
6. KHÔNG dùng các cụm mở đầu cũ mòn: "Trong bối cảnh...", "Trong thời đại..."
7. KHÔNG kê khai lý thuyết suông, phải gắn với thực tế`);

    if (userInfo.includePracticalExamples) {
      requirements.push(`
📊 YÊU CẦU THÊM VÍ DỤ THỰC TẾ:
- Mỗi phần PHẢI có ít nhất 2-3 ví dụ thực tế cụ thể`);
    }

    if (userInfo.includeStatistics) {
      requirements.push(`
📈 YÊU CẦU BỔ SUNG BẢNG BIỂU, SỐ LIỆU THỐNG KÊ:
- Trình bày bằng bảng Markdown chuẩn
- Số liệu CHỈ lấy từ dữ liệu người dùng cung cấp; ô chưa có dữ liệu ghi [...] để giáo viên điền`);
    }

    if (userInfo.solutionCount > 0) {
      requirements.push(`
🎯 SỐ LƯỢNG GIẢI PHÁP - BẮT BUỘC TUYỆT ĐỐI:
- Người dùng YÊU CẦU CHÍNH XÁC ${userInfo.solutionCount} GIẢI PHÁP.
- KHÔNG ĐƯỢC viết nhiều hơn hoặc ít hơn ${userInfo.solutionCount} giải pháp.
- Dàn ý và nội dung Phần III.1 phải có ĐÚNG ${userInfo.solutionCount} giải pháp.`);
    }

    if (userInfo.specialRequirements && userInfo.specialRequirements.trim()) {
      requirements.push(`
✏️ YÊU CẦU BỔ SUNG TỪ NGƯỜI DÙNG:
${userInfo.specialRequirements}`);
    }

    return `
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
⚠️ CÁC YÊU CẦU ĐẶC BIỆT (BẮT BUỘC TUÂN THỦ):
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
${requirements.join('\n')}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
`;
  }, [userInfo.requirementsConfirmed, userInfo.solutionCount, userInfo.includePracticalExamples, userInfo.includeStatistics, userInfo.specialRequirements, getPageAllocation]);

  // Prompt cấu trúc từ mẫu SKKN đã trích xuất
  const getCustomTemplatePrompt = useCallback(() => {
    if (!userInfo.customTemplate) return null;

    try {
      const template: SKKNTemplate = JSON.parse(userInfo.customTemplate);
      if (!template.sections || template.sections.length === 0) return null;

      const structureText = template.sections.map(s => {
        const indent = '  '.repeat(Math.max(0, s.level - 1));
        const prefix = s.level === 1 ? '📌' : s.level === 2 ? '•' : '○';
        return `${indent}${prefix} ${s.id}. ${s.title}`;
      }).join('\n');

      return `
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
🚨 CẤU TRÚC MẪU SÁNG KIẾN TỪ ${template.name || 'Sở/Phòng GD'} (BẮT BUỘC TUYỆT ĐỐI) 🚨
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
⚠️ CẢNH BÁO: Đây là CẤU TRÚC DUY NHẤT được phép sử dụng.
✅ BẮT BUỘC TẠO DÀN Ý VÀ NỘI DUNG THEO ĐÚNG CẤU TRÚC NÀY:

${structureText}

[HẾT CẤU TRÚC MẪU - MỌI NỘI DUNG PHẢI TUÂN THỦ CẤU TRÚC TRÊN]
`;
    } catch (e) {
      console.error('Lỗi parse customTemplate:', e);
      return null;
    }
  }, [userInfo.customTemplate]);

  const isHigherEd = HIGHER_ED_LEVELS.includes(userInfo.level);

  // Thông tin đề tài do người dùng cung cấp — đi kèm MỌI prompt
  const buildProjectInfo = () => `
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
THÔNG TIN ĐỀ TÀI (DO NGƯỜI DÙNG CUNG CẤP):
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
• Tên sáng kiến: ${userInfo.topic}
• Lĩnh vực áp dụng: ${userInfo.fieldOfApplication || userInfo.subject}
• Tác giả: ${userInfo.authorName || '(chưa cung cấp)'}
• Chức vụ, đơn vị: ${userInfo.authorPosition || '(chưa cung cấp)'}
• Đơn vị áp dụng: ${userInfo.applicationUnit || userInfo.school}
• Địa chỉ: ${userInfo.applicationAddress || userInfo.location}
• Môn học: ${userInfo.subject}
• Cấp học: ${userInfo.level}
• Khối lớp: ${userInfo.grade}
• Trường: ${userInfo.school}
• Địa phương: ${userInfo.location}
• Sách giáo khoa: ${userInfo.textbook || '(chưa cung cấp)'}
• Điều kiện CSVC: ${userInfo.facilities}
• Đối tượng nghiên cứu: ${userInfo.researchSubjects || 'Học sinh tại đơn vị'}
• Thời gian thực hiện: ${userInfo.timeframe || 'Năm học hiện tại'}
• Đặc thù/Công nghệ/AI: ${userInfo.applyAI ? userInfo.applyAI : ''} ${userInfo.focus ? `- ${userInfo.focus}` : ''}
${isHigherEd ? `\n⚠️ LƯU Ý: Đây là sáng kiến dành cho BẬC ${userInfo.level.toUpperCase()} - KHÔNG PHẢI PHỔ THÔNG.\n${HIGHER_ED_SYSTEM_INSTRUCTION}` : ''}`;

  const buildReferenceBlock = (maxChars: number) => userInfo.referenceDocuments ? `
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
TÀI LIỆU THAM KHẢO (nguồn số liệu/trích dẫn hợp lệ):
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
${truncateForPrompt(userInfo.referenceDocuments, maxChars)}
[HẾT TÀI LIỆU THAM KHẢO]
` : '';

  const buildTemplateBlock = () => userInfo.customTemplate ? (getCustomTemplatePrompt() || '') : (userInfo.skknTemplate ? `
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
🚨 MẪU YÊU CẦU SÁNG KIẾN (BẮT BUỘC):
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
${truncateForPrompt(userInfo.skknTemplate, 30000)}
[HẾT MẪU]
` : '');

  // Ngữ cảnh chung cho mỗi phần: đề tài + dàn ý đã chốt + khung các phần đã viết + tài liệu tham khảo
  const buildSectionContext = (current: GenerationState, step: GenerationStep) => {
    const written = summarizeWrittenSections(current, step);
    return `${buildProjectInfo()}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
DÀN Ý CHÍNH THỨC ĐÃ CHỐT (DÙNG CHÍNH XÁC):
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
${current.outline || '(Không có dàn ý — bám theo cấu trúc Bản mô tả sáng kiến chuẩn)'}
[HẾT DÀN Ý]
${written ? `
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
TIÊU ĐỀ VÀ BẢNG CỦA CÁC PHẦN ĐÃ VIẾT (giữ mạch, thống nhất số liệu, KHÔNG viết lại):
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
${written}
` : ''}
${buildTemplateBlock()}
${buildReferenceBlock(MAX_REF_DOCS_FOR_SECTION)}
${DATA_INTEGRITY_RULE}
Phần I (Thông tin chung) đã được ứng dụng tự động điền — KHÔNG viết lại Phần I.
CHỈ viết đúng phần được giao dưới đây, bắt đầu bằng tiêu đề "## ..." của phần đó.
`;
  };

  const buildOutlinePrompt = () => {
    const alloc = getPageAllocation();
    return `
Bạn là chuyên gia giáo dục cấp quốc gia, có 20+ năm kinh nghiệm viết, thẩm định và chấm điểm Sáng kiến tại Việt Nam.

NHIỆM VỤ CỦA BẠN:
Lập DÀN Ý CHI TIẾT cho một BẢN MÔ TẢ SÁNG KIẾN (Phần II–III.4 khoảng ${formatPages(alloc.totalPages)} trang) dựa trên thông tin tôi cung cấp.
${buildProjectInfo()}
${buildReferenceBlock(MAX_REF_DOCS_FOR_OUTLINE)}
${buildTemplateBlock()}
${userInfo.specialRequirements ? `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
📝 YÊU CẦU ĐẶC BIỆT:
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
${userInfo.specialRequirements}
[HẾT YÊU CẦU ĐẶC BIỆT]
` : ''}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
CẤU TRÚC BẢN MÔ TẢ SÁNG KIẾN:
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

I. THÔNG TIN CHUNG VỀ SÁNG KIẾN
   1. Tên sáng kiến
   2. Lĩnh vực áp dụng sáng kiến
   3. Tác giả (Họ tên, Ngày sinh, Chức vụ, Điện thoại)
   4. Đồng tác giả (nếu có)
   5. Đơn vị áp dụng sáng kiến

II. MÔ TẢ GIẢI PHÁP ĐÃ BIẾT (khoảng ${formatPages(alloc.partII.pages)} trang)
   → Thực trạng giải pháp đã biết tại Việt Nam, ${userInfo.location || 'địa phương'} và tại đơn vị
   → Ưu điểm của giải pháp đã biết
   → Tồn tại, bất cập, nhược điểm
   → Từ đó đưa ra giải pháp đề nghị công nhận sáng kiến

III. NỘI DUNG GIẢI PHÁP ĐỀ NGHỊ CÔNG NHẬN SÁNG KIẾN

   III.1. Nội dung giải pháp (khoảng ${formatPages(alloc.partIII_1.pages)} trang)
   → Nêu các bước, các nội dung thực hiện giải pháp
   → Chi tiết cách làm, quy trình

   III.2. Tính mới, tính sáng tạo (khoảng ${formatPages(alloc.partIII_2.pages)} trang)
   → Các nội dung cải tiến, sáng tạo
   → Tính ưu việt so với giải pháp đã biết

   III.3. Phạm vi ảnh hưởng, khả năng áp dụng (khoảng ${formatPages(alloc.partIII_3.pages)} trang)
   → Khả năng áp dụng cho đối tượng, cơ quan khác
   → Phạm vi ảnh hưởng rộng

   III.4. Hiệu quả, lợi ích thu được (khoảng ${formatPages(alloc.partIII_4.pages)} trang)
   → So sánh trước và sau áp dụng sáng kiến
   → Minh chứng cụ thể (giáo viên bổ sung số liệu thật)

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
YÊU CẦU DÀN Ý (NGẮN GỌN - CHỈ ĐẦU MỤC):
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
✓ Mỗi phần chỉ ghi tiêu đề mục và các ý chính (1-2 dòng mỗi ý)
✓ KHÔNG viết đoạn văn dài trong dàn ý
✓ Phù hợp với đặc thù môn ${userInfo.subject} và cấp ${userInfo.level}
${userInfo.solutionCount > 0 ? `✓ PHẦN III.1 PHẢI CÓ ĐÚNG ${userInfo.solutionCount} GIẢI PHÁP (người dùng đã chọn ${userInfo.solutionCount} giải pháp)` : '✓ Phần III.1 nên có 2-3 giải pháp (AI tự quyết định phù hợp)'}
✓ Ở mục cần minh chứng, ghi rõ loại số liệu giáo viên cần chuẩn bị (không tự đặt số liệu)
${DATA_INTEGRITY_RULE}
${getPageLimitPrompt()}

Kết thúc phần dàn ý, viết thêm dòng:
✅ Đồng ý dàn ý này?
✏️ Bạn có thể chỉnh sửa trực tiếp bằng nút "Chỉnh sửa" phía trên.
`;
  };

  const buildRegenerateOutlinePrompt = (currentOutline: string, feedback: string) => `
Dưới đây là dàn ý Bản mô tả sáng kiến hiện tại và yêu cầu chỉnh sửa của người dùng.
${buildProjectInfo()}
${buildTemplateBlock()}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
DÀN Ý HIỆN TẠI:
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
${currentOutline}
[HẾT DÀN Ý]

YÊU CẦU CHỈNH SỬA CỦA NGƯỜI DÙNG:
"${feedback}"

Hãy viết lại TOÀN BỘ Dàn ý chi tiết mới đã được cập nhật theo yêu cầu trên.
Vẫn đảm bảo cấu trúc chuẩn Bản mô tả sáng kiến (I, II, III.1-III.4).
${DATA_INTEGRITY_RULE}
${getPageLimitPrompt()}

Kết thúc phần dàn ý, viết thêm dòng:
✅ Đồng ý dàn ý này?
✏️ Bạn có thể chỉnh sửa trực tiếp bằng nút "Chỉnh sửa" phía trên.
`;

  const buildSectionPrompt = (step: WrittenSectionStep, current: GenerationState): string => {
    const alloc = getPageAllocation();
    const context = buildSectionContext(current, step);
    const subjects = userInfo.researchSubjects || 'học sinh';

    switch (step) {
      case GenerationStep.PART_II:
        return `${context}
NHIỆM VỤ: Viết chi tiết PHẦN II: MÔ TẢ GIẢI PHÁP ĐÃ BIẾT (khoảng ${formatPages(alloc.partII.pages)} trang).

━━━━ CẤU TRÚC HÌNH PHỄU (VĨ MÔ → VI MÔ) ━━━━

📌 1. THỰC TRẠNG CHUNG (Việt Nam & ${userInfo.location}):
- Nêu khái quát các văn bản chỉ đạo, xu hướng giáo dục/quản lý hiện nay liên quan đến đề tài (chỉ nêu văn bản có thật, đúng số hiệu)

📌 2. THỰC TRẠNG TẠI ĐƠN VỊ ${userInfo.applicationUnit || userInfo.school}:
- Mô tả chi tiết CÁCH LÀM CŨ mà đơn vị đang áp dụng
- Minh chứng thực trạng: CHỈ dùng số liệu người dùng cung cấp; nếu chưa có, lập bảng khảo sát với các ô [...] và ghi [cần điền kết quả khảo sát thực tế]
- Dùng bảng Markdown chuẩn để trình bày

📌 3. PHÂN TÍCH ƯU ĐIỂM giải pháp cũ:
- Thừa nhận mặt tích cực (dễ thực hiện, đã đi vào nề nếp, chi phí thấp...)

📌 4. PHÂN TÍCH NHƯỢC ĐIỂM, BẤT CẬP (TRỌNG TÂM - viết KỸ NHẤT):
- Tính lạc hậu: Giải pháp cũ không còn phù hợp với chương trình mới/yêu cầu thực tế
- Tính hiệu quả thấp: Tốn thời gian, công sức nhưng kết quả không cao
- Sự nhàm chán: Cách làm cũ gây ra sự thụ động cho ${subjects}

📌 5. CHỐT VẤN ĐỀ:
- Từ những bất cập trên → khẳng định việc đưa ra "${userInfo.topic}" là CẤP THIẾT để khắc phục các tồn tại

${getPageLimitPrompt()}
${getSectionPagePrompt('Phần II (Mô tả giải pháp đã biết)', 'partII')}
`;

      case GenerationStep.PART_III_1:
        return `${context}
${SECTION_III_1_PROMPT}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
🚀 THỰC THI: PHẦN III.1 - NỘI DUNG GIẢI PHÁP (khoảng ${formatPages(alloc.partIII_1.pages)} trang)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

━━━━ ĐI THẲNG VÀO QUY TRÌNH THỰC HIỆN TỪNG GIẢI PHÁP ━━━━
⚠️ KHÔNG VIẾT: Mục tiêu giải pháp, Cơ sở khoa học, Điều kiện thực hiện, Lưu ý chung
⚠️ CHỈ VIẾT: Cách thực hiện cụ thể từng bước — NỔI BẬT, CHI TIẾT, THỰC TẾ

📌 QUY TẮC QUAN TRỌNG VỀ SỐ GIẢI PHÁP:
${userInfo.solutionCount > 0 ? `🚨 NGƯỜI DÙNG ĐÃ CHỌN CHÍNH XÁC ${userInfo.solutionCount} GIẢI PHÁP 🚨
- BẮT BUỘC viết ĐÚNG ${userInfo.solutionCount} giải pháp, KHÔNG ĐƯỢC viết nhiều hơn hoặc ít hơn!
- Phân bổ nội dung đều cho ${userInfo.solutionCount} giải pháp trong giới hạn trang của phần này` : `- TỐI ĐA 3 GIẢI PHÁP (có thể 2 nếu mỗi giải pháp cần viết sâu)
- Nếu đề tài đơn giản → 2 giải pháp, mỗi GP viết KỸ hơn
- Nếu đề tài phong phú → 3 giải pháp, mỗi GP viết vừa đủ`}

📌 CẤU TRÚC MỖI GIẢI PHÁP:
  🔹 Tên giải pháp: Đặt tên ẤN TƯỢNG, SÁNG TẠO (không chung chung)
  🔹 Các bước thực hiện: Viết CHI TIẾT từng bước
     - Mô tả CỤ THỂ cách làm (ai làm gì, ở đâu, khi nào, bằng công cụ gì)
     - Ví dụ minh họa (giáo án mẫu, tình huống, bài tập mẫu)
     - Sản phẩm/kết quả mong đợi sau mỗi bước (định tính; số liệu thật do giáo viên bổ sung)
  🔹 Điểm NỔI BẬT của giải pháp: 1-2 câu khẳng định tính ưu việt

💡 VÍ DỤ CẤU TRÚC:
### Giải pháp 1: [Tên sáng tạo]
**Bước 1: [Tên bước]**
Cách thực hiện chi tiết... Ví dụ cụ thể...
**Bước 2: [Tên bước]**
Cách thực hiện chi tiết... Ví dụ cụ thể...

### Giải pháp 2: [Tên sáng tạo]
...

🖼️ GỢI Ý HÌNH ẢNH MINH HỌA (BẮT BUỘC):
Gợi ý 2-3 vị trí nên đặt hình ảnh minh họa:
**[🖼️ GỢI Ý HÌNH ẢNH: Mô tả chi tiết - Đặt sau phần nào]**

${getPageLimitPrompt()}
${getSectionPagePrompt('Phần III.1 (Nội dung giải pháp)', 'partIII_1')}
`;

      case GenerationStep.PART_III_2:
        return `${context}
NHIỆM VỤ: Viết PHẦN III.2: TÍNH MỚI, TÍNH SÁNG TẠO (khoảng ${formatPages(alloc.partIII_2.pages)} trang).

━━━━ MỤC ĐÍCH: THUYẾT PHỤC HỘI ĐỒNG ĐÂY KHÔNG PHẢI SAO CHÉP ━━━━

📌 1. ĐIỂM MỚI - Sáng kiến có gì mà các giải pháp trước đây CHƯA CÓ?
- Ứng dụng công nghệ mới? Thay đổi quy trình? Cách tiếp cận đối tượng khác biệt?
- Liệt kê rõ ràng từng điểm mới

📌 2. TÍNH SÁNG TẠO:
- Cách kết hợp các phương pháp cũ để tạo ra hiệu quả mới
- Cách giải quyết vấn đề hóc búa bằng ý tưởng độc đáo

📌 3. TÍNH ƯU VIỆT - SO SÁNH TRỰC DIỆN VỚI PHẦN II:
⚠️ BẮT BUỘC so sánh với NHƯỢC ĐIỂM đã nêu ở Phần II (Mô tả giải pháp đã biết)
- Sử dụng các cụm từ: "Thay vì... như trước đây, giải pháp mới đã...", "Điểm đột phá của sáng kiến nằm ở chỗ..."
- Có thể dùng bảng so sánh Markdown: | Tiêu chí | Giải pháp cũ | Giải pháp mới |

${getPageLimitPrompt()}
${getSectionPagePrompt('Phần III.2 (Tính mới, tính sáng tạo)', 'partIII_2')}
`;

      case GenerationStep.PART_III_3:
        return `${context}
NHIỆM VỤ: Viết PHẦN III.3: PHẠM VI ẢNH HƯỞNG, KHẢ NĂNG ÁP DỤNG CỦA SÁNG KIẾN (khoảng ${formatPages(alloc.partIII_3.pages)} trang).

━━━━ CHỨNG MINH SÁNG KIẾN KHÔNG CHỈ CHO RIÊNG MÌNH ━━━━

📌 1. KHẢ NĂNG ÁP DỤNG:
- Khẳng định giải pháp KHÔNG CHỈ dùng cho lớp mình, trường mình
- Có thể áp dụng cho các đơn vị có đặc điểm tương đồng (cùng khối lớp, cùng quận/huyện, hoặc toàn tỉnh/thành phố ${userInfo.location})
- Nêu rõ CÁC ĐIỀU KIỆN CẦN THIẾT để đơn vị khác triển khai thành công (CSVC, nhân lực, kinh phí...)

📌 2. PHẠM VI ẢNH HƯỞNG:
- Tác động tích cực đến ĐỒNG NGHIỆP: thông qua các buổi chuyên đề, sinh hoạt chuyên môn, trao đổi kinh nghiệm
- Tác động đến ${subjects}: thay đổi thái độ, kỹ năng, kết quả học tập
- Tác động đến CỘNG ĐỒNG/PHỤ HUYNH (nếu có)
- Chỉ nêu việc đã báo cáo tại hội nghị/chuyên đề nếu người dùng cung cấp; nếu không, ghi [cần bổ sung nếu có]

${getPageLimitPrompt()}
${getSectionPagePrompt('Phần III.3 (Phạm vi ảnh hưởng)', 'partIII_3')}
`;

      case GenerationStep.PART_III_4:
        return `${context}
NHIỆM VỤ: Viết PHẦN III.4: HIỆU QUẢ, LỢI ÍCH THU ĐƯỢC TỪ SÁNG KIẾN (khoảng ${formatPages(alloc.partIII_4.pages)} trang).

━━━━ SO SÁNH TRƯỚC & SAU - ĐỊNH LƯỢNG + ĐỊNH TÍNH ━━━━

📌 1. HIỆU QUẢ ĐỊNH LƯỢNG (BẮT BUỘC CÓ BẢNG BIỂU):
- Bảng so sánh Markdown: | Tiêu chí | Trước khi áp dụng | Sau khi áp dụng | Mức tăng/giảm |
- Tiêu chí gợi ý: tỉ lệ ${subjects} đạt mức khá/giỏi, điểm khảo sát, số giờ tiết kiệm, kết quả kiểm tra...
- ⚠️ CHỈ điền số liệu người dùng cung cấp; ô chưa có dữ liệu ghi [...] và thêm ghi chú [cần điền số liệu thực tế] dưới bảng
- Mô tả ngắn cách thu thập số liệu (phiếu khảo sát, bài kiểm tra, thời điểm đo) để giáo viên tự thực hiện

📌 2. HIỆU QUẢ ĐỊNH TÍNH:
- Sự thay đổi về nhận thức, thái độ, không khí học tập/làm việc
- Sự hứng thú của ${subjects}
- Sự hài lòng của phụ huynh hoặc cấp trên (không bịa lời nhận xét cụ thể của người thật)

📌 3. LỢI ÍCH KINH TẾ - XÃ HỘI (nếu có):
- Tiết kiệm chi phí ngân sách
- Giá trị tinh thần tốt đẹp cho cộng đồng giáo dục

📌 4. MINH CHỨNG:
- Nhắc đến các phụ lục đính kèm: hình ảnh, video, sản phẩm của ${subjects}, phiếu nhận xét của đồng nghiệp
- Ghi chú: "(Xem Phụ lục 1, 2, 3...)"

${getPageLimitPrompt()}
${getSectionPagePrompt('Phần III.4 (Hiệu quả, lợi ích)', 'partIII_4')}
`;
    }
  };

  const buildContinuationPrompt = (originalPrompt: string, partial: string) => `${originalPrompt}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
PHẦN BẠN ĐÃ VIẾT (bị cắt do giới hạn độ dài đầu ra):
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
${partial.slice(-6000)}
[HẾT PHẦN ĐÃ VIẾT]

Hãy VIẾT TIẾP ngay từ chỗ bị cắt ở trên. KHÔNG lặp lại nội dung đã viết, KHÔNG viết lại tiêu đề, KHÔNG thêm lời dẫn.`;

  // ═══════════════════════════════════════════════════════════
  // GENERATION: chỉ ghi nhận bước khi stream HOÀN TẤT
  // ═══════════════════════════════════════════════════════════

  const runStep = async (
    targetStep: GenerationStep,
    prompt: string,
    options: { useSearch: boolean; onSuccess: (text: string) => void }
  ) => {
    if (!hasAiAccess) {
      setShowApiModal(true);
      return;
    }
    if (stateRef.current.isStreaming) return;

    const controller = createAbortController();
    updateApiKey(apiKeyRef.current, selectedModel, currentProvider);
    setState(prev => ({ ...prev, isStreaming: true, error: null, activeStep: targetStep, streamingText: '', failedStep: null }));

    let text = '';
    let lastFlush = 0;
    const FLUSH_INTERVAL = 150; // ms - throttle cập nhật UI
    const onChunk = (chunk: string) => {
      text += chunk;
      const now = Date.now();
      if (now - lastFlush >= FLUSH_INTERVAL) {
        lastFlush = now;
        const snapshot = text;
        setState(prev => ({ ...prev, streamingText: snapshot }));
      }
    };

    const shouldAutoContinue = (currentText: string, finishReason?: string): boolean => {
      const trimmed = currentText.trim();
      if (!trimmed) return false;
      const reason = (finishReason || '').toUpperCase();
      if (reason === 'MAX_TOKENS' || reason === 'LENGTH') return true;
      if (reason && reason !== 'STOP' && reason !== 'FINISH_REASON_UNSPECIFIED') return false;
      const fences = trimmed.match(/```/g);
      if (fences && fences.length % 2 === 1) return true;
      const lastLine = trimmed.split(/\r?\n/).filter(l => l.trim().length > 0).pop()?.trim() || '';
      if (/^\|[\s\-:|]+$/.test(lastLine)) return true;
      if (lastLine.startsWith('|') && !lastLine.endsWith('|')) return true;
      if (/[,;:(\[-–—]$/.test(lastLine)) return true;
      if (!reason && trimmed.length >= 250 && !/[.!?…"”»)\]*]$/.test(lastLine)) return true;
      return false;
    };

    try {
      let result: { text: string; finishReason?: string; model: string };
      try {
        result = await streamGenerate(prompt, onChunk, { signal: controller.signal, useSearch: options.useSearch });
      } catch (streamErr: any) {
        // Nếu bị ngắt giữa chừng (đứt mạng / không có finishReason) sau khi đã viết được đoạn đáng kể → thử tự nối tiếp 1 lượt trước khi báo lỗi
        if (
          streamErr instanceof PartialStreamError &&
          !controller.signal.aborted &&
          streamErr.partialText.trim().length >= 250
        ) {
          console.warn('⚠️ Luồng bị gián đoạn giữa chừng, tự động nối tiếp phần còn lại...');
          text = streamErr.partialText;
          setState(prev => ({ ...prev, streamingText: text }));
          result = await streamGenerate(buildContinuationPrompt(prompt, text), onChunk, { signal: controller.signal, useSearch: false });
        } else {
          throw streamErr;
        }
      }

      // Tự viết tiếp khi output bị cắt do hết token hoặc ngắt lửng câu/bảng (tối đa 2 lần)
      for (let round = 0; round < 2 && shouldAutoContinue(text, result.finishReason); round++) {
        console.log(`⚠️ Output bị cắt giữa chừng (finishReason=${result.finishReason || 'none'}), tự động viết tiếp lượt ${round + 1}/2...`);
        result = await streamGenerate(buildContinuationPrompt(prompt, text), onChunk, { signal: controller.signal, useSearch: false });
      }

      const finalText = text.trim();
      if (!finalText) {
        throw new Error('AI không trả về nội dung. Vui lòng thử lại hoặc chọn model khác.');
      }

      setFallbackNotice(null);
      options.onSuccess(finalText);
    } catch (error: any) {
      setFallbackNotice(null);
      const errorType = parseApiError(error);
      const partial = (error instanceof PartialStreamError ? error.partialText : text).trim();
      const message = errorType === 'ABORTED'
        ? '🛑 Đã hủy quá trình. Nội dung các phần đã hoàn tất vẫn được giữ nguyên.'
        : (error?.message || 'Không thể tạo nội dung.');

      setState(prev => {
        const next: GenerationState = {
          ...prev,
          isStreaming: false,
          activeStep: null,
          streamingText: '',
          failedStep: targetStep,
          error: partial && errorType !== 'ABORTED' ? `[AI dừng giữa chừng — phần dở dang được giữ để bạn xem] ${message}` : message
        };
        // Phần đã có bản cũ → giữ bản cũ; đang trống → giữ phần dở dang để người dùng xem rồi bấm "Thử lại"
        if (partial) {
          if (targetStep === GenerationStep.OUTLINE) {
            if (!prev.outline.trim()) next.outline = partial;
          } else if (isWrittenStep(targetStep) && !prev.sections[targetStep]?.trim()) {
            next.sections = { ...prev.sections, [targetStep]: partial };
          }
        }
        return next;
      });
    } finally {
      if (abortControllerRef.current === controller) abortControllerRef.current = null;
      setKeyPoolTick(t => t + 1);
    }
  };

  // Lập dàn ý mới từ form (không bật Google Search Grounding vì Free Tier giới hạn/chặn tool gây lỗi 400/403/429 trên mọi key)
  const startGeneration = async () => {
    lastActionRef.current = { kind: 'outline-new' };
    await runStep(GenerationStep.OUTLINE, buildOutlinePrompt(), {
      useSearch: false,
      onSuccess: (text) => {
        setAppendixDocument('');
        setState(prev => ({
          ...prev,
          isStreaming: false,
          activeStep: null,
          streamingText: '',
          error: null,
          failedStep: null,
          step: GenerationStep.OUTLINE,
          outline: text,
          sections: {},
          legacyBody: undefined
        }));
      }
    });
  };

  // Viết lại dàn ý theo góp ý — dàn ý cũ được giữ nguyên nếu lỗi
  const regenerateOutline = async (feedbackOverride?: string) => {
    const feedback = (feedbackOverride ?? outlineFeedback).trim();
    if (!feedback) return;
    lastActionRef.current = { kind: 'outline-regenerate', feedback };
    await runStep(GenerationStep.OUTLINE, buildRegenerateOutlinePrompt(stateRef.current.outline, feedback), {
      useSearch: false,
      onSuccess: (text) => {
        setOutlineFeedback('');
        setState(prev => ({
          ...prev,
          isStreaming: false,
          activeStep: null,
          streamingText: '',
          error: null,
          failedStep: null,
          step: Math.max(prev.step, GenerationStep.OUTLINE),
          outline: text
        }));
      }
    });
  };

  // Viết (hoặc viết lại) đúng một phần — chỉ thay nội dung của phần đó
  const generateSection = async (step: WrittenSectionStep) => {
    lastActionRef.current = { kind: 'section', step };
    await runStep(step, buildSectionPrompt(step, stateRef.current), {
      useSearch: false,
      onSuccess: (text) => {
        setState(prev => ({
          ...prev,
          isStreaming: false,
          activeStep: null,
          streamingText: '',
          error: null,
          failedStep: null,
          sections: { ...prev.sections, [step]: text },
          // III.4 là phần cuối → đánh dấu hoàn tất luôn, không gọi thêm API
          step: Math.max(prev.step, step === GenerationStep.PART_III_4 ? GenerationStep.COMPLETED : step)
        }));
      }
    });
  };

  const generateNextSection = () => {
    const current = stateRef.current;
    if (current.isStreaming) return;

    if (current.step === GenerationStep.OUTLINE) {
      // Chốt dàn ý: Phần I dựng từ form (không gọi API, không nối chuỗi nên không thể nhân đôi)
      setState(prev => ({ ...prev, step: GenerationStep.PART_I, error: null, failedStep: null }));
      generateSection(GenerationStep.PART_II);
      return;
    }
    if (current.step === GenerationStep.PART_I) {
      generateSection(GenerationStep.PART_II);
      return;
    }
    const nextStep = current.step + 1;
    if (isWrittenStep(nextStep)) {
      generateSection(nextStep);
    } else if (current.step === GenerationStep.PART_III_4) {
      setState(prev => ({ ...prev, step: GenerationStep.COMPLETED }));
    }
  };

  // Chạy lại đúng thao tác vừa lỗi (tự xoay key dự phòng hoặc reset cooldown, không mất dữ liệu đã viết)
  const retryLastAction = () => {
    const errorType = parseApiError({ message: stateRef.current.error || '' });
    let keyToUse = apiKeyRef.current || apiKey;

    if (currentProvider === 'gemini') {
      const statsNow = apiKeyManager.getKeyStats();
      const allKeysHardInvalid = statsNow.total > 0 && statsNow.error === statsNow.total;

      if (statsNow.total === 0 && !serverProxy.available) {
        setShowApiModal(true);
        return;
      }

      if (allKeysHardInvalid && !serverProxy.available) {
        setShowApiModal(true);
        return;
      }

      // Thử xoay sang key khả dụng kế tiếp; nếu tất cả đang tạm nghỉ cooldown thì mở lại cooldown để thử lại
      const rotation = apiKeyManager.rotateToNextKey('manual_retry');
      if (rotation.success && rotation.newKey) {
        keyToUse = rotation.newKey;
      } else if (statsNow.total > 0) {
        apiKeyManager.resetAllKeys();
        const freshKey = apiKeyManager.getNextAvailableKey() || apiKeyManager.getActiveKey();
        if (freshKey) keyToUse = freshKey;
      }
      setKeyPoolTick(t => t + 1);
    } else if (errorType === 'INVALID_API_KEY' || errorType === 'PERMISSION_DENIED') {
      setShowApiModal(true);
      return;
    } else {
      const manager = getKeyManager(currentProvider);
      if (!manager.hasAvailableKeys()) {
        manager.resetAllKeys();
        const freshKey = manager.getActiveKey();
        if (freshKey) keyToUse = freshKey;
      }
    }

    apiKeyRef.current = keyToUse;
    setApiKey(keyToUse);
    updateApiKey(keyToUse, selectedModel, currentProvider);

    const action = lastActionRef.current;
    setState(prev => ({ ...prev, error: null }));
    if (!action) {
      generateNextSection();
    } else if (action.kind === 'outline-new') {
      startGeneration();
    } else if (action.kind === 'outline-regenerate') {
      regenerateOutline(action.feedback);
    } else {
      generateSection(action.step);
    }
  };

  // Handle Input Changes
  const handleUserChange = (field: keyof UserInfo, value: string) => {
    setUserInfo(prev => {
      const updated = { ...prev, [field]: value };
      // Reset grade khi đổi cấp học giữa bậc phổ thông và bậc cao
      if (field === 'level') {
        const wasHigherEd = HIGHER_ED_LEVELS.includes(prev.level);
        const isHigherEdLevel = HIGHER_ED_LEVELS.includes(value as string);
        if (wasHigherEd !== isHigherEdLevel) {
          updated.grade = '';
        }
      }
      return updated;
    });
  };

  // Sửa tay dàn ý
  const handleOutlineUpdate = (newContent: string) => {
    setState(prev => ({ ...prev, outline: newContent }));
  };

  // Nhập dàn ý thủ công (bỏ qua bước AI lập dàn ý)
  const handleManualOutlineSubmit = (content: string) => {
    if (!hasAiAccess) {
      setShowApiModal(true);
      return;
    }
    setAppendixDocument('');
    setState({ ...INITIAL_STATE, step: GenerationStep.OUTLINE, outline: content });
  };

  // ═══════════════════════════════════════════════════════════
  // KIỂM TRA SỐ LIỆU & XUẤT FILE
  // ═══════════════════════════════════════════════════════════

  const bodyMarkdown = useMemo(() => composeBody(state, false), [state]);

  const integrityReport = useMemo(() => {
    if (state.isStreaming || !bodyMarkdown) return null;
    const sources = [
      ...Object.values(userInfo).filter((v): v is string => typeof v === 'string'),
      String(userInfo.pageLimit || ''),
    ];
    return checkDataIntegrity(bodyMarkdown, sources);
  }, [bodyMarkdown, state.isStreaming, userInfo]);

  const confirmIntegrityBeforeExport = (): boolean => {
    if (!integrityReport) return true;
    const { unverifiedNumbers, placeholderCount } = integrityReport;
    if (unverifiedNumbers.length === 0 && placeholderCount === 0) return true;

    const lines: string[] = [];
    if (unverifiedNumbers.length > 0) {
      const examples = unverifiedNumbers.slice(0, 5).map(item => item.value).join('; ');
      lines.push(`• ${unverifiedNumbers.length} số liệu không có trong thông tin bạn cung cấp (VD: ${examples}).`);
    }
    if (placeholderCount > 0) {
      lines.push(`• ${placeholderCount} chỗ trống [...] cần điền số liệu/nguồn thật.`);
    }
    return window.confirm(
      `⚠️ KIỂM TRA SỐ LIỆU TRƯỚC KHI NỘP\n\n${lines.join('\n')}\n\nHãy thay bằng số liệu, minh chứng thật của bạn trước khi nộp hội đồng.\n\nVẫn xuất file Word?`
    );
  };

  const exportToWord = async () => {
    try {
      const safeTopic = userInfo.topic.substring(0, 30).replace(/[^a-zA-Z0-9À-ỹ]/g, '_');
      const docx = await import('./services/docxExporter');
      if (!bodyMarkdown) {
        if (!state.outline.trim()) {
          alert('Chưa có nội dung để xuất.');
          return;
        }
        await docx.exportMarkdownToDocx(state.outline, `DanY_${safeTopic}.docx`);
        return;
      }
      if (!confirmIntegrityBeforeExport()) return;
      await docx.exportSKKNToDocx(bodyMarkdown, userInfo, `SangKien_${safeTopic}.docx`);
    } catch (error: any) {
      console.error('Export error:', error);
      alert('Có lỗi khi xuất file. Vui lòng thử lại.');
    }
  };

  // Tạo phụ lục — prompt tự chứa nội dung sáng kiến
  const generateAppendix = async () => {
    if (!hasAiAccess) {
      setShowApiModal(true);
      return;
    }

    try {
      setIsAppendixLoading(true);
      updateApiKey(apiKeyRef.current, selectedModel, currentProvider);

      const appendixPrompt = `
Dựa trên BẢN MÔ TẢ SÁNG KIẾN dưới đây, hãy tạo PHỤ LỤC bổ sung.
${buildProjectInfo()}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
NỘI DUNG SÁNG KIẾN ĐÃ VIẾT:
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
${truncateForPrompt(bodyMarkdown, 30000)}
[HẾT NỘI DUNG]

PHỤ LỤC CẦN CÓ:
1. Phiếu khảo sát (trước và sau áp dụng sáng kiến) — bộ câu hỏi để giáo viên dùng thật
2. Đề kiểm tra / Đề đánh giá (nếu phù hợp)
3. Bảng tổng hợp kết quả — MẪU BẢNG TRỐNG, các ô số liệu ghi [...] để giáo viên điền sau khi khảo sát
4. Ảnh minh họa (placeholder: [HÌNH ẢNH: mô tả])
5. Các biểu mẫu, công cụ hỗ trợ
${DATA_INTEGRITY_RULE}
Format: Markdown chuẩn, bảng biểu dùng | | |
`;

      let appendixText = "";
      let lastFlushAppendix = 0;
      await streamGenerate(appendixPrompt, (chunk) => {
        appendixText += chunk;
        const now = Date.now();
        if (now - lastFlushAppendix >= 150) {
          lastFlushAppendix = now;
          setAppendixDocument(appendixText);
        }
      }, { useSearch: false });
      setAppendixDocument(appendixText);
    } catch (error: any) {
      console.error('Appendix error:', error);
      alert(`Có lỗi khi tạo phụ lục: ${getFriendlyErrorMessage(error).message}`);
    } finally {
      setFallbackNotice(null);
      setIsAppendixLoading(false);
      setKeyPoolTick(t => t + 1);
    }
  };

  const exportAppendixToWord = async () => {
    try {
      const { exportMarkdownToDocx } = await import('./services/docxExporter');
      const filename = `PhuLuc_${userInfo.topic.substring(0, 20).replace(/[^a-zA-Z0-9À-ỹ]/g, '_')}.docx`;
      await exportMarkdownToDocx(appendixDocument, filename);
    } catch (error: any) {
      console.error('Export appendix error:', error);
      alert('Có lỗi khi xuất file phụ lục.');
    }
  };

  // ═══════════════════════════════════════════════════════════
  // RENDER
  // ═══════════════════════════════════════════════════════════

  // Nội dung xem trước = đúng nội dung sẽ xuất (Phần I + II → III.4); ở bước dàn ý thì hiện dàn ý
  const previewContent = (() => {
    if (state.isStreaming && state.activeStep === GenerationStep.OUTLINE) return state.streamingText;
    if (state.step <= GenerationStep.OUTLINE && !(state.isStreaming && state.activeStep !== null && state.activeStep > GenerationStep.OUTLINE)) {
      return state.outline;
    }
    const body = composeBody(state, true);
    return [buildPartIMarkdown(userInfo), body].filter(Boolean).join(SECTION_SEPARATOR);
  })();

  const showForm = state.step === GenerationStep.INPUT_FORM
    && state.activeStep === null
    && state.failedStep !== GenerationStep.OUTLINE;

  const progressStep = state.isStreaming && state.activeStep !== null ? state.activeStep : state.step;

  const handleStepClick = (stepNum: GenerationStep) => {
    if (state.isStreaming) return;
    if ((stepNum === GenerationStep.INPUT_FORM || stepNum === GenerationStep.OUTLINE) && stepNum < state.step) {
      setState(prev => ({ ...prev, step: stepNum, error: null, failedStep: null }));
      return;
    }
    if (isWrittenStep(stepNum) && stepNum <= state.step && state.sections[stepNum]) {
      if (confirm(`Viết lại ${STEPS_INFO[stepNum].label}? Nội dung hiện tại của phần này chỉ được thay thế khi AI viết xong.`)) {
        generateSection(stepNum);
      }
    }
  };

  const renderSidebar = () => {
    return (
      <div className="w-full lg:w-80 bg-gradient-to-b from-white to-sky-50 border-r border-sky-100 p-6 flex-shrink-0 flex flex-col h-full overflow-y-auto shadow-[4px_0_24px_rgba(56,189,248,0.08)]">
        <div className="mb-8">
          <h1 className="text-2xl font-extrabold text-transparent bg-clip-text bg-gradient-to-r from-blue-600 to-sky-500 flex items-center gap-2" style={{ fontFamily: 'Nunito, sans-serif' }}>
            <Wand2 className="h-6 w-6 text-blue-500" />
            SKKN 2026
          </h1>
          <p className="text-xs text-blue-800 font-medium mt-1.5 tracking-wide">✨ Trợ lý viết Sáng kiến thông minh</p>
        </div>

        {/* Progress Stepper */}
        <div className="space-y-6">
          {Object.entries(STEPS_INFO).map(([key, info]) => {
            const stepNum = parseInt(key) as GenerationStep;

            let statusColor = "text-gray-400 border-gray-200";
            let icon = <div className="w-2 h-2 rounded-full bg-gray-300" />;
            const isCompleted = stepNum <= state.step && (stepNum > GenerationStep.INPUT_FORM || state.step > GenerationStep.INPUT_FORM);

            if (state.error && state.failedStep === stepNum) {
              statusColor = "text-red-600 border-red-600 bg-red-50";
              icon = <AlertTriangle className="w-4 h-4 text-red-600" />;
            } else if (state.isStreaming && state.activeStep === stepNum) {
              statusColor = "text-sky-600 border-sky-600 bg-sky-50";
              icon = <div className="w-2 h-2 rounded-full bg-sky-500 animate-ping" />;
            } else if (isCompleted) {
              statusColor = "text-sky-800 border-sky-200";
              icon = <CheckCircle className="w-4 h-4 text-sky-600" />;
            } else if (stepNum === state.step + 1) {
              statusColor = "text-sky-600 border-sky-600 font-bold";
              icon = <div className="w-2 h-2 rounded-full bg-sky-600" />;
            }

            const canRewrite = isWrittenStep(stepNum) && stepNum <= state.step && !!state.sections[stepNum];
            const canGoBack = (stepNum === GenerationStep.INPUT_FORM || stepNum === GenerationStep.OUTLINE) && stepNum < state.step;
            const isClickable = !state.isStreaming && (canRewrite || canGoBack);

            return (
              <div
                key={key}
                onClick={() => isClickable && handleStepClick(stepNum)}
                title={canRewrite ? 'Bấm để viết lại phần này' : canGoBack ? 'Bấm để quay lại bước này' : undefined}
                className={`flex items-start pl-4 border-l-2 ${statusColor.includes('border-sky') ? 'border-sky-500' : statusColor.includes('border-red') ? 'border-red-500' : 'border-gray-200'} py-1 transition-all ${isClickable ? 'cursor-pointer hover:bg-sky-50 rounded-r-lg' : ''}`}
              >
                <div className="flex-1">
                  <h4 className={`text-sm ${statusColor.includes('text-sky') ? 'text-sky-900' : statusColor.includes('text-red') ? 'text-red-700' : 'text-gray-500'} font-medium`}>
                    {state.error && state.failedStep === stepNum ? "Đã dừng do lỗi" : info.label}
                  </h4>
                  <p className="text-xs text-gray-400">{info.description}</p>
                </div>
                <div className="ml-2 mt-1">
                  {icon}
                </div>
              </div>
            );
          })}
        </div>

        <div className="mt-auto pt-6 border-t border-gray-100">
          {state.step > GenerationStep.INPUT_FORM && (
            <div className="space-y-3">
              <div className="p-3 bg-gray-50 rounded text-xs text-gray-500 border border-gray-100">
                <span className="font-bold block text-gray-900">Đề tài:</span>
                {userInfo.topic}
              </div>

              {/* Session persistence buttons */}
              <div className="flex gap-2">
                <button
                  onClick={saveSession}
                  className="flex-1 flex items-center justify-center gap-1.5 px-3 py-2 bg-emerald-50 hover:bg-emerald-100 text-emerald-700 rounded-lg text-xs font-medium transition-colors border border-emerald-200"
                  title="Lưu phiên làm việc"
                >
                  <Save size={13} />
                  Lưu phiên
                </button>
                <button
                  onClick={() => {
                    if (confirm('Xóa phiên đã lưu? Bạn sẽ không thể khôi phục lại.')) {
                      clearSavedSession();
                    }
                  }}
                  className="flex items-center justify-center gap-1.5 px-3 py-2 bg-red-50 hover:bg-red-100 text-red-600 rounded-lg text-xs font-medium transition-colors border border-red-200"
                  title="Xóa phiên đã lưu"
                >
                  <Trash2 size={13} />
                </button>
              </div>
              {sessionSaveError ? (
                <p className="text-[11px] text-red-600 text-center">⚠️ {sessionSaveError}</p>
              ) : sessionSavedAt && (
                <p className="text-[10px] text-gray-400 text-center">
                  💾 Lưu lúc {sessionSavedAt}
                </p>
              )}

              {/* Controls */}
              {state.isStreaming ? (
                <Button disabled className="w-full" isLoading>Đang viết...</Button>
              ) : (
                state.step < GenerationStep.COMPLETED && (
                  <>
                    {/* Feedback / Review Section only for OUTLINE Step */}
                    {state.step === GenerationStep.OUTLINE && (
                      <div className="mb-2 space-y-2 border-t border-gray-100 pt-2">
                        <p className="text-sm font-semibold text-sky-700">Điều chỉnh:</p>

                        <div className="text-xs text-gray-500 italic mb-2">
                          💡 Mẹo: Bạn có thể sửa trực tiếp Dàn ý ở màn hình bên phải trước khi bấm "Chốt & Viết tiếp".
                        </div>

                        <textarea
                          value={outlineFeedback}
                          onChange={(e) => setOutlineFeedback(e.target.value)}
                          placeholder="Hoặc nhập yêu cầu để AI viết lại..."
                          className="w-full p-2 text-sm border border-gray-300 rounded focus:ring-sky-500 focus:border-sky-500"
                          rows={3}
                        />
                        <Button
                          variant="secondary"
                          onClick={() => regenerateOutline()}
                          disabled={!outlineFeedback.trim()}
                          className="w-full text-sm"
                          icon={<RefreshCw size={14} />}
                        >
                          Yêu cầu AI viết lại
                        </Button>
                      </div>
                    )}

                    <Button onClick={generateNextSection} className="w-full" icon={<ChevronRight size={16} />}>
                      {state.step === GenerationStep.OUTLINE ? 'Chốt Dàn ý & Viết tiếp' : 'Viết phần tiếp theo'}
                    </Button>
                  </>
                )
              )}

              {/* Nút xuất Word */}
              {(state.step >= GenerationStep.OUTLINE) && (
                <Button variant="secondary" onClick={exportToWord} className="w-full" icon={<Download size={16} />}>
                  {bodyMarkdown ? 'Xuất file Word' : 'Xuất Dàn ý (Word)'}
                </Button>
              )}

              {/* Sau khi hoàn thành: hiển thị các nút phụ lục */}
              {state.step >= GenerationStep.COMPLETED && (
                <>
                  <Button
                    onClick={generateAppendix}
                    isLoading={isAppendixLoading}
                    disabled={isAppendixLoading || state.isStreaming}
                    className="w-full bg-emerald-600 hover:bg-emerald-700"
                    icon={<FileText size={16} />}
                  >
                    {isAppendixLoading ? 'Đang tạo phụ lục...' : appendixDocument ? 'TẠO LẠI PHỤ LỤC' : 'TẠO PHỤ LỤC'}
                  </Button>
                  {appendixDocument && !isAppendixLoading && (
                    <Button
                      variant="secondary"
                      onClick={exportAppendixToWord}
                      className="w-full border-emerald-500 text-emerald-700 hover:bg-emerald-50"
                      icon={<Download size={16} />}
                    >
                      Xuất Word Phụ lục
                    </Button>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>
    );
  };

  if (checkingAuth) {
    return (
      <div className="h-screen w-screen bg-gradient-to-br from-sky-50 to-white flex flex-col items-center justify-center gap-3 text-sky-700">
        <RefreshCw className="w-8 h-8 animate-spin" />
        <p className="text-sm font-medium">Đang kiểm tra trạng thái đăng nhập...</p>
      </div>
    );
  }

  if (!isUnlocked) {
    return <LockScreen auth={authSnap} />;
  }

  return (
    <div className="min-h-screen bg-gradient-to-br from-sky-50 via-blue-50 to-indigo-50 flex flex-col lg:flex-row font-sans text-gray-900">
      <ApiKeyModal
        isOpen={showApiModal}
        onSave={(key, model, provider) => handleSaveApiKey(key, model, provider)}
        onClose={() => {
          if (currentProvider === 'gemini') {
            const latestPoolKey = apiKeyManager.getActiveKey(selectedModel) || '';
            apiKeyRef.current = latestPoolKey;
            setApiKey(latestPoolKey);
            updateApiKey(latestPoolKey, selectedModel, currentProvider);
          }
          setKeyPoolTick(t => t + 1);
          setShowApiModal(false);
        }}
        isDismissible={hasAiAccess}
      />

      {/* Session Restore Modal */}
      {showRestoreModal && pendingSessionData && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 backdrop-blur-sm">
          <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full mx-4 overflow-hidden">
            <div className="bg-gradient-to-r from-blue-500 to-sky-500 p-6 text-white">
              <div className="flex items-center gap-3">
                <div className="w-12 h-12 bg-white/20 rounded-xl flex items-center justify-center">
                  <Save className="w-6 h-6" />
                </div>
                <div>
                  <h3 className="text-lg font-bold">Khôi phục phiên làm việc</h3>
                  <p className="text-sm text-blue-100">Bạn có phiên làm việc chưa hoàn thành</p>
                </div>
              </div>
            </div>
            <div className="p-6">
              <div className="bg-sky-50 border border-sky-200 rounded-lg p-4 mb-4">
                <p className="text-sm text-gray-700">
                  <span className="font-semibold text-sky-800">Đề tài:</span>{' '}
                  {(pendingSessionData.userInfo as any).topic || 'Không rõ'}
                </p>
                <p className="text-xs text-gray-500 mt-1">
                  Đã lưu lúc: {new Date(pendingSessionData.savedAt).toLocaleString('vi-VN')}
                </p>
                <p className="text-xs text-gray-500 mt-1">
                  Tiến độ: {STEPS_INFO[Math.min(pendingSessionData.state.step, GenerationStep.COMPLETED) as keyof typeof STEPS_INFO]?.label}
                </p>
              </div>
              <div className="flex gap-3">
                <button
                  onClick={() => {
                    setShowRestoreModal(false);
                    clearSavedSession();
                    setPendingSessionData(null);
                  }}
                  className="flex-1 px-4 py-3 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-xl font-medium transition-colors text-sm"
                >
                  ✖ Bắt đầu mới
                </button>
                <button
                  onClick={() => {
                    restoreSession(pendingSessionData);
                    setShowRestoreModal(false);
                    setPendingSessionData(null);
                  }}
                  className="flex-1 px-4 py-3 bg-gradient-to-r from-blue-500 to-sky-500 hover:from-blue-600 hover:to-sky-600 text-white rounded-xl font-bold transition-colors text-sm shadow-lg"
                >
                  ✔ Tiếp tục làm
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Header Buttons for Account & Settings */}
      <div className="fixed top-4 right-4 z-50 flex items-center gap-2">
        <div className="flex items-center gap-1.5 px-3 py-2 bg-white/95 backdrop-blur-md rounded-xl shadow-lg border border-sky-100">
          <User size={15} className="text-sky-600 shrink-0" />
          <span
            className="text-xs font-medium text-gray-700 max-w-[130px] truncate hidden md:inline"
            title={authSnap.displayLabel}
          >
            {authSnap.displayLabel || 'Tài khoản'}
          </span>
          <button
            type="button"
            onClick={handleLogout}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-xs font-semibold text-gray-600 hover:text-red-600 hover:bg-red-50 transition-colors"
            title="Đăng xuất tài khoản"
          >
            <LogOut size={14} />
            <span className="hidden xl:inline">Đăng xuất</span>
          </button>
        </div>
        <button
          onClick={() => setShowApiModal(true)}
          className="flex items-center gap-2 px-4 py-2.5 bg-white/95 backdrop-blur-md rounded-xl shadow-lg border border-blue-100 hover:bg-blue-50 hover:border-blue-200 hover:shadow-xl transition-all duration-200"
          title="Cấu hình Model & Kho nhiều API Key xoay vòng"
        >
          <Settings size={18} className="text-blue-600" />
          <span className="text-blue-700 font-semibold text-sm hidden sm:inline">Cài đặt API Key</span>
          {currentProvider === 'gemini' && (keyStats.total > 0 || serverProxy.available) && (
            <span className={`text-[11px] font-bold px-2 py-0.5 rounded-full ${keyStats.active > 0 || serverProxy.available
              ? 'bg-emerald-100 text-emerald-700'
              : 'bg-amber-100 text-amber-700'
              }`}>
              {keyStats.total > 0
                ? `${keyStats.active}/${keyStats.total} key`
                : `Server (${serverProxy.keyCount})`}
            </span>
          )}
        </button>
      </div>

      {/* Sidebar (Desktop) */}
      <div className="hidden lg:block h-screen sticky top-0 z-20">
        {renderSidebar()}
      </div>

      {/* Main Content */}
      <div className="flex-1 p-4 lg:p-8 flex flex-col h-screen overflow-hidden relative">

        {/* Mobile Header */}
        <div className="lg:hidden mb-4 bg-gradient-to-r from-white to-sky-50 p-4 rounded-xl shadow-lg border border-sky-100 flex flex-col gap-2">
          <div className="flex justify-between items-center">
            <h1 className="font-extrabold text-transparent bg-clip-text bg-gradient-to-r from-blue-600 to-sky-500 text-xl" style={{ fontFamily: 'Nunito, sans-serif' }}>SKKN 2026</h1>
            <span className="text-xs bg-blue-100 text-blue-700 px-3 py-1 rounded-full font-medium">
              {STEPS_INFO[Math.min(progressStep, GenerationStep.COMPLETED) as keyof typeof STEPS_INFO].label}
            </span>
          </div>
          <p className="text-xs text-blue-700 font-medium">✨ Trợ lý viết Sáng kiến thông minh</p>
        </div>

        {/* Fallback Notice Banner */}
        {fallbackNotice && (
          <div role="status" aria-live="polite" className="mb-3 flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-800 shadow-sm">
            <Loader2 size={16} className="animate-spin text-amber-600 flex-shrink-0" />
            <span>{fallbackNotice}</span>
          </div>
        )}

        {state.error && (() => {
          const errorInfo = getFriendlyErrorMessage(state.error);
          const soonestCdMs = currentProvider === 'gemini' ? apiKeyManager.getSoonestCooldownMs(selectedModel) : null;
          const soonestCdSec = soonestCdMs && soonestCdMs > 0 ? Math.ceil(soonestCdMs / 1000) : 0;

          return (
            <div className="bg-gradient-to-r from-red-50 to-orange-50 border border-red-200 rounded-xl p-5 mb-4 shadow-sm overflow-y-auto max-h-[65vh]">
              <div className="flex items-start gap-3 mb-3">
                <div className="flex-shrink-0 w-10 h-10 bg-red-100 rounded-full flex items-center justify-center">
                  <AlertTriangle className="w-5 h-5 text-red-600" />
                </div>
                <div className="flex-1">
                  <h3 className="font-bold text-red-800 text-lg">{errorInfo.title}</h3>
                  <p className="text-red-700 text-sm mt-1">{errorInfo.message}</p>
                  {state.error.startsWith('[AI dừng giữa chừng') && (
                    <p className="text-red-600 text-xs mt-1">Phần đang viết bị dừng giữa chừng; bước này chưa được ghi nhận là hoàn tất.</p>
                  )}
                  <details className="mt-2">
                    <summary className="text-xs text-red-600/80 hover:text-red-700 cursor-pointer select-none">
                      Xem chi tiết lỗi kỹ thuật từ Google AI
                    </summary>
                    <pre className="mt-1.5 p-2.5 rounded-lg bg-white/80 border border-red-200 text-[11px] font-mono text-red-800 whitespace-pre-wrap break-words max-h-32 overflow-y-auto">
                      {sanitizeErrorForDisplay(state.error)}
                    </pre>
                  </details>
                  {currentProvider === 'gemini' && (
                    <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                      <span className="px-2.5 py-1 rounded-full bg-white border border-red-200 text-gray-700 font-semibold">
                        🔑 Kho key hiện tại: {keyStats.active}/{keyStats.total} sẵn sàng
                        {keyStats.cooldown > 0 ? ` • ${keyStats.cooldown} tạm nghỉ` : ''}
                        {keyStats.error > 0 ? ` • ${keyStats.error} lỗi` : ''}
                      </span>
                      {soonestCdSec > 0 && (
                        <span className="px-2.5 py-1 rounded-full bg-amber-100 text-amber-800 font-semibold">
                          ⏳ Key hồi phục sớm nhất sau ~{soonestCdSec >= 60 ? `${Math.ceil(soonestCdSec / 60)} phút` : `${soonestCdSec} giây`}
                        </span>
                      )}
                      {serverProxy.available && (
                        <span className="px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-800 font-semibold">
                          🛡️ Máy chủ dự phòng: {serverProxy.keyCount} key ẩn
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </div>

              <div className="bg-white/70 rounded-lg p-4 mt-3 border border-red-100">
                <p className="text-sm font-semibold text-gray-700 mb-2">💡 Gợi ý khắc phục:</p>
                <ul className="space-y-2">
                  {errorInfo.suggestions.map((suggestion, index) => (
                    <li key={index} className="text-sm text-gray-600 flex items-start gap-2">
                      <span className="text-gray-400">•</span>
                      {suggestion}
                    </li>
                  ))}
                </ul>
              </div>

              {state.step > GenerationStep.INPUT_FORM && (
                <div className="bg-gradient-to-r from-sky-50 to-emerald-50 rounded-lg p-4 mt-3 border border-sky-200">
                  <p className="text-sm font-bold text-sky-900 mb-2">📋 Bạn có 3 lựa chọn (không mất dữ liệu đã viết):</p>
                  <div className="space-y-1.5 text-sm text-gray-700">
                    <p><span className="font-semibold text-sky-700">1. Bấm "🔑 Thêm / Quản lý nhiều API Key"</span> — Dán thêm 2–5 API key từ các Gmail khác nhau rồi bấm Lưu, sau đó bấm Thử lại.</p>
                    <p><span className="font-semibold text-emerald-700">2. Bấm "🔄 Thử lại (đổi key / model)"</span> — App tự động xoay sang key hoặc model miễn phí khác (Gemini 4 Hydrogen, 3.8 Flash, 3.5 Flash-Lite...) và tiếp tục ngay.</p>
                    <p><span className="font-semibold text-amber-700">3. Bấm "💾 Lưu phiên" ở thanh bên trái</span> rồi tắt app. Hôm sau mở lại, quota sẽ được reset và bạn tiếp tục đúng chỗ đã dừng.</p>
                  </div>
                </div>
              )}

              <div className="flex flex-wrap gap-2 mt-4">
                <button
                  onClick={() => setState(prev => ({ ...prev, error: null }))}
                  className="px-4 py-2 bg-white border border-gray-300 rounded-lg text-sm font-medium text-gray-700 hover:bg-gray-50 transition-colors"
                >
                  ✕ Đóng thông báo
                </button>
                <button
                  onClick={() => setShowApiModal(true)}
                  className="px-4 py-2 bg-sky-600 text-white rounded-lg text-sm font-semibold hover:bg-sky-700 transition-colors"
                >
                  🔑 Thêm / Quản lý nhiều API Key
                </button>
                {state.failedStep !== null && (
                  <button
                    onClick={retryLastAction}
                    disabled={state.isStreaming}
                    className="px-4 py-2 bg-emerald-600 text-white rounded-lg text-sm font-semibold hover:bg-emerald-700 transition-colors flex items-center gap-2 disabled:opacity-50"
                  >
                    <RefreshCw size={16} />
                    🔄 Thử lại {STEPS_INFO[state.failedStep as keyof typeof STEPS_INFO]?.label} (đổi key / model)
                  </button>
                )}
                {state.failedStep === GenerationStep.OUTLINE && state.step === GenerationStep.INPUT_FORM && (
                  <button
                    onClick={() => setState(prev => ({ ...prev, error: null, failedStep: null }))}
                    className="px-4 py-2 bg-white border border-gray-300 rounded-lg text-sm font-medium text-gray-700 hover:bg-gray-50 transition-colors"
                  >
                    ← Quay lại form
                  </button>
                )}
                <a
                  href="https://aistudio.google.com/api-keys"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-4 py-2 bg-gray-600 text-white rounded-lg text-sm font-medium hover:bg-gray-700 transition-colors"
                >
                  📖 Lấy API Key miễn phí
                </a>
              </div>
            </div>
          );
        })()}

        {showForm ? (
          <div className="flex-1 flex items-start justify-center overflow-y-auto">
            <SKKNForm
              userInfo={userInfo}
              onChange={handleUserChange}
              onSubmit={startGeneration}
              onManualSubmit={handleManualOutlineSubmit}
              isSubmitting={state.isStreaming}
              apiKey={apiKey}
              selectedModel={selectedModel}
              provider={currentProvider}
              hasServerProxy={serverProxy.available}
            />
          </div>
        ) : (
          <div className="flex-1 flex flex-col min-h-0 relative">
            {/* Progress Bar + Cancel Button */}
            {state.isStreaming && (
              <div className="mb-3 bg-white/90 backdrop-blur-sm rounded-xl border border-sky-200 p-4 shadow-sm animate-in fade-in">
                <div className="flex items-center justify-between mb-2">
                  <div className="flex items-center gap-2">
                    <Loader2 size={16} className="text-sky-600 animate-spin" />
                    <span className="text-sm font-medium text-gray-700">
                      {STEP_PROGRESS[progressStep]?.label || 'Đang xử lý...'}
                    </span>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="text-xs font-bold text-sky-600">
                      {STEP_PROGRESS[progressStep]?.percent || 0}%
                    </span>
                    <button
                      onClick={cancelGeneration}
                      className="flex items-center gap-1 px-3 py-1.5 bg-red-50 hover:bg-red-100 text-red-600 rounded-lg text-xs font-medium transition-colors border border-red-200"
                      title="Hủy quá trình"
                    >
                      <XCircle size={14} />
                      Hủy
                    </button>
                  </div>
                </div>
                <div className="w-full bg-gray-200 rounded-full h-2 overflow-hidden">
                  <div
                    className="bg-gradient-to-r from-sky-400 to-sky-600 h-full transition-all duration-700 ease-out"
                    style={{ width: `${STEP_PROGRESS[progressStep]?.percent || 0}%` }}
                  />
                </div>
                <p className="text-xs text-gray-400 mt-1.5 text-center">
                  ⏱️ Quá trình có thể mất vài phút. Vui lòng không đóng tab.
                </p>
              </div>
            )}

            {/* Kiểm tra liêm chính số liệu */}
            {integrityReport && (integrityReport.unverifiedNumbers.length > 0 || integrityReport.placeholderCount > 0) && (
              <div className="mb-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 shadow-sm">
                <div className="flex items-start gap-2">
                  <ShieldAlert size={18} className="text-amber-600 flex-shrink-0 mt-0.5" />
                  <div className="flex-1">
                    <p>
                      <strong>Kiểm tra số liệu trước khi nộp:</strong>{' '}
                      {integrityReport.unverifiedNumbers.length > 0 && <>{integrityReport.unverifiedNumbers.length} số liệu không có trong thông tin bạn cung cấp. </>}
                      {integrityReport.placeholderCount > 0 && <>{integrityReport.placeholderCount} chỗ trống [...] cần điền số liệu/nguồn thật.</>}
                    </p>
                    {integrityReport.unverifiedNumbers.length > 0 && (
                      <button
                        onClick={() => setShowIntegrityDetails(v => !v)}
                        className="mt-1 text-xs font-semibold text-amber-700 underline"
                      >
                        {showIntegrityDetails ? 'Ẩn chi tiết' : 'Xem chi tiết'}
                      </button>
                    )}
                    {showIntegrityDetails && (
                      <ul className="mt-2 max-h-40 overflow-y-auto space-y-1 text-xs">
                        {integrityReport.unverifiedNumbers.map((item, index) => (
                          <li key={index}>
                            <span className="font-mono font-bold">{item.value}</span> — <span className="text-amber-800">{item.context}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              </div>
            )}

            <DocumentPreview
              content={previewContent}
              onUpdate={handleOutlineUpdate}
              isEditable={state.step === GenerationStep.OUTLINE && !state.isStreaming}
              isStreaming={state.isStreaming}
            />

            {/* Mobile Controls Floating */}
            <div className="lg:hidden absolute bottom-4 left-4 right-4 flex gap-2 shadow-lg">
              {!state.isStreaming && state.step >= GenerationStep.OUTLINE && state.step < GenerationStep.COMPLETED && (
                <Button onClick={generateNextSection} className="flex-1 shadow-xl">
                  {state.step === GenerationStep.OUTLINE ? 'Chốt & Tiếp tục' : 'Viết tiếp'}
                </Button>
              )}
              {state.step >= GenerationStep.OUTLINE && (
                <Button onClick={exportToWord} variant="secondary" className="bg-white shadow-xl text-sky-700">
                  <Download size={20} />
                </Button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default App;
