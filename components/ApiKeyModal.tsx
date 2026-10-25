import React, { useState } from 'react';
import { Button } from './Button';
import { Key, X, Zap, Cpu, Sparkles, ExternalLink, Cloud, Server, CheckCircle2, AlertCircle, Loader2 } from 'lucide-react';
import {
    MODEL_INFO,
    AiProvider,
    GEMINI_MODEL_STORAGE_KEY,
    getSelectableModels,
    getDefaultModel
} from '../constants';
import { isValidGoogleAiApiKey } from '../services/googleAiApiKey';
import { getKeyManager } from '../services/apiKeyManager';
import { validateApiKey } from '../services/geminiService';

interface ApiKeyModalProps {
    isOpen: boolean;
    // key rỗng = dùng key hệ thống (.env) của provider đó
    onSave: (key: string, selectedModel: string, provider: AiProvider) => void;
    onClose: () => void;
    isDismissible?: boolean;
}

const API_KEY_LINKS: Record<AiProvider, { url: string; label: string }> = {
    'gemini': { url: 'https://aistudio.google.com/apikey', label: 'Lấy Gemini API Key tại Google AI Studio' },
    'agent-platform': { url: 'https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/start/api-keys', label: 'Hướng dẫn tạo Agent Platform API Key' },
};

const USER_KEY_STORAGE: Record<AiProvider, string> = {
    'gemini': 'gemini_api_key',
    'agent-platform': 'agent_platform_api_key',
};

const ModelIcon: React.FC<{ modelId: string }> = ({ modelId }) => {
    if (modelId.includes('flash')) return <Zap className="w-5 h-5" />;
    if (modelId.includes('pro')) return <Sparkles className="w-5 h-5" />;
    return <Cpu className="w-5 h-5" />;
};

type CheckState = { status: 'idle' | 'checking' | 'ok' | 'error'; message?: string };

const readStoredProvider = (): AiProvider =>
    localStorage.getItem('google_ai_provider') === 'agent-platform' ? 'agent-platform' : 'gemini';

// Key người dùng đã lưu của đúng dịch vụ (không sao chép key giữa hai vùng lưu trữ, không đưa key .env vào ô nhập)
const readSavedUserKey = (provider: AiProvider): string => {
    const savedKey = localStorage.getItem(USER_KEY_STORAGE[provider]) || '';
    return getKeyManager(provider).isEnvKey(savedKey) ? '' : savedKey;
};

const readSavedModel = (provider: AiProvider): string => {
    const savedModel = localStorage.getItem(GEMINI_MODEL_STORAGE_KEY);
    return savedModel && getSelectableModels(provider).includes(savedModel) ? savedModel : getDefaultModel(provider);
};

// Chỉ mount nội dung khi mở → mỗi lần mở đọc lại cấu hình đã lưu
export const ApiKeyModal: React.FC<ApiKeyModalProps> = (props) =>
    props.isOpen ? <ApiKeyModalContent {...props} /> : null;

const ApiKeyModalContent: React.FC<ApiKeyModalProps> = ({ onSave, onClose, isDismissible = true }) => {
    const [provider, setProvider] = useState<AiProvider>(readStoredProvider);
    const [selectedModel, setSelectedModel] = useState(() => readSavedModel(readStoredProvider()));
    const [apiKey, setApiKey] = useState(() => readSavedUserKey(readStoredProvider()));
    const [error, setError] = useState('');
    const [check, setCheck] = useState<CheckState>({ status: 'idle' });

    const envKeyCount = getKeyManager(provider).getEnvKeyCount();
    const hasEnvKeys = envKeyCount > 0;
    const availableModels = getSelectableModels(provider);

    const selectProvider = (nextProvider: AiProvider) => {
        if (nextProvider === provider) return;
        setProvider(nextProvider);
        setApiKey(readSavedUserKey(nextProvider));
        setSelectedModel(readSavedModel(nextProvider));
        setCheck({ status: 'idle' });
        setError('');
    };

    const resolveKey = (): string | null => {
        const trimmedKey = apiKey.trim();
        if (trimmedKey) {
            if (!isValidGoogleAiApiKey(trimmedKey)) {
                setError('API Key không hợp lệ. Key phải bắt đầu bằng "AIzaSy..." hoặc "AQ..." và không chứa dấu cách.');
                return null;
            }
            return trimmedKey;
        }
        if (hasEnvKeys) return getKeyManager(provider).getActiveKey();
        setError('Vui lòng cấu hình API Key trước khi sử dụng tính năng này.');
        return null;
    };

    const handleCheckKey = async () => {
        setError('');
        const key = resolveKey();
        if (!key) return;
        setCheck({ status: 'checking' });
        const result = await validateApiKey(key, provider, selectedModel);
        if (result.ok) {
            if (result.workingModel && result.workingModel !== selectedModel && availableModels.includes(result.workingModel)) {
                setSelectedModel(result.workingModel);
                setCheck({ status: 'ok', message: `${result.message} Đã chọn model này vì model trước không gọi được.` });
            } else {
                setCheck({ status: 'ok', message: result.message });
            }
        } else {
            setCheck({ status: 'error', message: result.message });
        }
    };

    const handleSave = () => {
        setError('');
        const trimmedKey = apiKey.trim();
        if (!resolveKey()) return;
        // Key rỗng → App dùng key hệ thống; key .env không bao giờ được ghi xuống localStorage
        onSave(trimmedKey, selectedModel, provider);
    };

    return (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
            <div className="bg-white rounded-xl shadow-2xl w-full max-w-lg max-h-[90vh] overflow-hidden flex flex-col relative">
                {/* Header */}
                <div className="p-6 border-b border-gray-100 flex-shrink-0">
                    {isDismissible && (
                        <button
                            onClick={onClose}
                            className="absolute top-4 right-4 text-gray-400 hover:text-gray-600 transition-colors"
                            aria-label="Đóng"
                        >
                            <X size={20} />
                        </button>
                    )}

                    <div className="flex items-center gap-3 mb-4">
                        <div className="p-3 bg-sky-100 rounded-lg">
                            <Key className="w-6 h-6 text-sky-600" />
                        </div>
                        <div>
                            <h2 className="text-xl font-bold text-gray-900">Thiết lập Model & API Key</h2>
                            <p className="text-sm text-gray-500">Kết nối với AI Services</p>
                        </div>
                    </div>
                </div>

                {/* Body - Scrollable */}
                <div className="flex-1 overflow-y-auto p-6 space-y-6">

                    {/* Provider Selection */}
                    <div>
                        <label className="block text-sm font-medium text-gray-700 mb-3">
                            Chọn dịch vụ AI
                        </label>
                        <div className="grid grid-cols-2 gap-3">
                            <button
                                onClick={() => selectProvider('gemini')}
                                className={`relative flex items-center gap-3 p-4 rounded-xl border-2 transition-all text-left ${provider === 'gemini'
                                    ? 'border-sky-500 bg-sky-50 shadow-sm'
                                    : 'border-gray-200 bg-white hover:border-sky-200 hover:bg-gray-50'
                                    }`}
                            >
                                <div className={`p-2.5 rounded-lg ${provider === 'gemini' ? 'bg-sky-500 text-white' : 'bg-gray-100 text-gray-500'}`}>
                                    <Cloud className="w-5 h-5" />
                                </div>
                                <div>
                                    <div className={`font-semibold text-sm ${provider === 'gemini' ? 'text-sky-700' : 'text-gray-900'}`}>
                                        Gemini API
                                    </div>
                                    <div className="text-xs text-gray-500 mt-0.5">Google AI Studio</div>
                                </div>
                            </button>
                            <button
                                onClick={() => selectProvider('agent-platform')}
                                className={`relative flex items-center gap-3 p-4 rounded-xl border-2 transition-all text-left ${provider === 'agent-platform'
                                    ? 'border-purple-500 bg-purple-50 shadow-sm'
                                    : 'border-gray-200 bg-white hover:border-purple-200 hover:bg-gray-50'
                                    }`}
                            >
                                <div className={`p-2.5 rounded-lg ${provider === 'agent-platform' ? 'bg-purple-500 text-white' : 'bg-gray-100 text-gray-500'}`}>
                                    <Server className="w-5 h-5" />
                                </div>
                                <div>
                                    <div className={`font-semibold text-sm ${provider === 'agent-platform' ? 'text-purple-700' : 'text-gray-900'}`}>
                                        Agent Platform API
                                    </div>
                                    <div className="text-xs text-gray-500 mt-0.5">Google Cloud</div>
                                </div>
                            </button>
                        </div>
                    </div>

                    {/* Model Selection */}
                    <div>
                        <label className="block text-sm font-medium text-gray-700 mb-3">
                            Chọn Model AI {provider === 'agent-platform' && <span className="text-purple-600 font-medium">(Agent Platform)</span>}
                        </label>
                        <div className="grid grid-cols-1 gap-3">
                            {availableModels.map((modelId) => {
                                const info = MODEL_INFO[modelId];
                                const isSelected = selectedModel === modelId;
                                const isDefault = modelId === getDefaultModel(provider);
                                return (
                                    <button
                                        key={modelId}
                                        onClick={() => setSelectedModel(modelId)}
                                        className={`relative flex items-center gap-3 p-4 rounded-xl border-2 transition-all text-left ${isSelected ? (provider === 'agent-platform' ? 'border-purple-500 bg-purple-50 shadow-sm' : 'border-sky-500 bg-sky-50 shadow-sm') : 'border-gray-200 bg-white hover:border-gray-300 hover:bg-gray-50'}`}
                                    >
                                        <div className={`p-2.5 rounded-lg ${isSelected ? (provider === 'agent-platform' ? 'bg-purple-500 text-white' : 'bg-sky-500 text-white') : 'bg-gray-100 text-gray-600'}`}>
                                            <ModelIcon modelId={modelId} />
                                        </div>
                                        <div className="flex-1">
                                            <div className="flex items-center gap-2">
                                                <span className={`font-semibold ${isSelected ? (provider === 'agent-platform' ? 'text-purple-700' : 'text-sky-700') : 'text-gray-900'}`}>
                                                    {info?.name || modelId}
                                                </span>
                                                {isDefault && (
                                                    <span className="px-2 py-0.5 text-xs font-medium bg-green-100 text-green-700 rounded-full">
                                                        Default
                                                    </span>
                                                )}
                                            </div>
                                            <p className="text-xs text-gray-500 mt-0.5">
                                                {info?.description || ''}
                                            </p>
                                        </div>
                                        {isSelected && (
                                            <div className={`w-5 h-5 rounded-full flex items-center justify-center ${provider === 'agent-platform' ? 'bg-purple-500' : 'bg-sky-500'}`}>
                                                <svg className="w-3 h-3 text-white" fill="currentColor" viewBox="0 0 20 20">
                                                    <path fillRule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clipRule="evenodd" />
                                                </svg>
                                            </div>
                                        )}
                                    </button>
                                );
                            })}
                        </div>
                        <p className="text-xs text-gray-500 mt-2 italic">
                            💡 Nếu model đang chọn bị lỗi/quá tải, hệ thống sẽ tự động thử các model khác theo thứ tự.
                        </p>
                    </div>

                    {/* API Key Input */}
                    <div className="border-t pt-6">
                        <label className="block text-sm font-medium text-gray-700 mb-2">
                            🔑 API Key {hasEnvKeys && <span className="text-green-600 font-normal">(Tùy chọn - đã có key hệ thống)</span>}
                        </label>
                        <input
                            type="password"
                            value={apiKey}
                            autoComplete="off"
                            onChange={(e) => {
                                setApiKey(e.target.value);
                                setError('');
                                setCheck({ status: 'idle' });
                            }}
                            placeholder={hasEnvKeys ? "Để trống để dùng key hệ thống, hoặc nhập key riêng (AIzaSy... hoặc AQ...)" : "Nhập API Key (AIzaSy... hoặc AQ...)"}
                            className="w-full px-4 py-3 rounded-lg border border-gray-300 focus:ring-2 focus:ring-sky-500 focus:border-transparent outline-none text-sm font-mono"
                        />

                        <div className="mt-2 flex items-center gap-2">
                            <button
                                type="button"
                                onClick={handleCheckKey}
                                disabled={check.status === 'checking'}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-sky-300 text-sky-700 bg-white hover:bg-sky-50 disabled:opacity-60"
                            >
                                {check.status === 'checking' ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
                                {check.status === 'checking' ? 'Đang kiểm tra...' : 'Kiểm tra key'}
                            </button>
                            {check.status === 'ok' && (
                                <span className="text-xs text-green-700 flex items-center gap-1"><CheckCircle2 size={14} /> {check.message}</span>
                            )}
                            {check.status === 'error' && (
                                <span className="text-xs text-red-700 flex items-center gap-1"><AlertCircle size={14} /> {check.message}</span>
                            )}
                        </div>

                        {error && (
                            <div className="mt-2 p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700">
                                ⚠️ {error}
                            </div>
                        )}

                        {hasEnvKeys && (
                            <div className="mt-3 p-3 bg-green-50 border border-green-200 rounded-lg text-sm text-green-700">
                                ✅ Hệ thống đã có <strong>{envKeyCount} API Key</strong> được cấu hình sẵn cho {provider === 'gemini' ? 'Gemini API' : 'Agent Platform API'}. Bạn có thể bỏ trống ô trên để dùng, ứng dụng sẽ tự xoay key khi hết lượt.
                            </div>
                        )}

                        {/* Help text */}
                        <div className="mt-4 p-4 bg-amber-50 border border-amber-200 rounded-lg">
                            <p className="text-sm font-semibold text-amber-800 mb-2">
                                📖 Hướng dẫn lấy API Key:
                            </p>
                            <ol className="text-sm text-amber-700 space-y-1 list-decimal list-inside">
                                <li>{provider === 'gemini' ? 'Truy cập Google AI Studio' : 'Mở Google Cloud Console của dự án'}</li>
                                <li>Đăng nhập bằng tài khoản Google</li>
                                <li>{provider === 'gemini' ? 'Nhấn "Create API Key"' : 'Bật Agent Platform API và tạo API key'}</li>
                                <li>Copy key và dán vào ô trên</li>
                            </ol>
                            <a
                                href={API_KEY_LINKS[provider].url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="mt-3 inline-flex items-center gap-2 px-4 py-2 bg-amber-600 text-white rounded-lg hover:bg-amber-700 transition-colors text-sm font-medium"
                            >
                                <ExternalLink size={16} />
                                {API_KEY_LINKS[provider].label}
                            </a>
                        </div>

                        <div className="mt-3 text-xs text-gray-500">
                            <p>💡 API Key bạn nhập được lưu trên trình duyệt này và chỉ gửi tới Google AI. Không dùng máy tính chung để lưu key.</p>
                        </div>
                    </div>
                </div>

                {/* Footer */}
                <div className="p-6 border-t border-gray-100 flex justify-end gap-3 flex-shrink-0">
                    {isDismissible && (
                        <Button variant="secondary" onClick={onClose}>
                            Đóng
                        </Button>
                    )}
                    <Button onClick={handleSave}>
                        Lưu cấu hình
                    </Button>
                </div>
            </div>
        </div>
    );
};
