/**
 * API Key Manager - Quản lý nhiều API key với cơ chế xoay vòng
 *
 * - Key người dùng tự nhập (source 'user') được lưu localStorage.
 * - Key hệ thống từ .env (source 'env') CHỈ giữ trong bộ nhớ, không bao giờ ghi xuống localStorage
 *   và không hiển thị giá trị trên giao diện (api.md mục VII.4).
 *   Lưu ý: biến VITE_* vẫn bị Vite đóng gói vào JS gửi xuống trình duyệt; muốn giấu key thật sự phải dùng proxy phía server.
 */

import { isValidGoogleAiApiKey, maskGoogleAiApiKey } from './googleAiApiKey';
import type { AiProvider } from '../constants';

// Trạng thái của một API key
export type ApiKeyStatus = 'active' | 'error' | 'cooldown';

// Thông tin một API key
export interface ApiKeyInfo {
    key: string;
    name: string;
    status: ApiKeyStatus;
    source: 'user' | 'env';
    lastError?: string;
    errorCount: number;
    cooldownUntil?: number; // Timestamp khi hết cooldown
    addedAt: number;
}

// Kết quả khi xoay key
export interface ApiKeyRotationResult {
    success: boolean;
    hasMoreKeys: boolean;
    newKey?: string;
    message: string;
}

// Callback khi có sự kiện
export type KeyRotationCallback = (info: { fromKey: string; toKey: string; reason: string }) => void;
export type AllKeysFailedCallback = () => void;

const MAX_USER_KEYS = 16;
const QUOTA_COOLDOWN = 10 * 60 * 1000; // 10 phút cho lỗi hết quota
const RATE_LIMIT_COOLDOWN = 60 * 1000; // 60 giây cho lỗi giới hạn tốc độ

// Đọc danh sách API key từ biến môi trường (.env)
const getEnvKeys = (envVarName: 'VITE_GEMINI_API_KEYS' | 'VITE_AGENT_PLATFORM_API_KEYS'): string[] => {
    const envKeys = import.meta.env[envVarName] || '';
    if (!envKeys) return [];
    return Array.from(new Set(
        envKeys
            .split(',')
            .map((k: string) => k.trim())
            .filter((k: string) => isValidGoogleAiApiKey(k))
    ));
};

class ApiKeyManager {
    private keys: ApiKeyInfo[] = [];
    private currentIndex: number = 0;
    private onKeyRotation?: KeyRotationCallback;
    private onAllKeysFailed?: AllKeysFailedCallback;
    private readonly storageKey: string;
    private readonly legacyKeyName: string;
    private readonly envKeys: string[];

    constructor(storageKey: string, legacyKeyName: string, envKeys: string[] = []) {
        this.storageKey = storageKey;
        this.legacyKeyName = legacyKeyName;
        this.envKeys = envKeys;
        this.loadFromStorage();
    }

    setOnKeyRotation(callback: KeyRotationCallback) {
        this.onKeyRotation = callback;
    }

    setOnAllKeysFailed(callback: AllKeysFailedCallback) {
        this.onAllKeysFailed = callback;
    }

    /**
     * Load danh sách key người dùng từ localStorage, sau đó nạp key hệ thống (.env) vào bộ nhớ.
     */
    loadFromStorage(): void {
        const envSet = new Set(this.envKeys);
        this.keys = [];
        this.currentIndex = 0;
        let removedEnvCopies = false;

        try {
            const stored = localStorage.getItem(this.storageKey);
            if (stored) {
                const data = JSON.parse(stored);
                const storedKeys: any[] = Array.isArray(data?.keys) ? data.keys : [];
                for (const item of storedKeys) {
                    const key = typeof item?.key === 'string' ? item.key.trim() : '';
                    if (!key || !isValidGoogleAiApiKey(key)) continue;
                    // Bản cũ từng chép key .env vào localStorage → loại bỏ bản sao đó
                    if (envSet.has(key) || item?.source === 'env') {
                        removedEnvCopies = true;
                        continue;
                    }
                    if (this.keys.some(k => k.key === key)) continue;
                    this.keys.push({
                        key,
                        name: typeof item.name === 'string' && item.name ? item.name : `Key ${this.keys.length + 1}`,
                        status: item.status === 'error' || item.status === 'cooldown' ? item.status : 'active',
                        source: 'user',
                        lastError: item.lastError,
                        errorCount: Number(item.errorCount) || 0,
                        cooldownUntil: item.cooldownUntil,
                        addedAt: Number(item.addedAt) || Date.now(),
                    });
                }
                if (Number.isInteger(data?.currentIndex)) {
                    this.currentIndex = data.currentIndex;
                }
            }

            // Migration: key đơn lẻ theo format cũ (gemini_api_key / agent_platform_api_key)
            const legacyKey = localStorage.getItem(this.legacyKeyName)?.trim();
            if (legacyKey && envSet.has(legacyKey)) {
                localStorage.removeItem(this.legacyKeyName);
            } else if (legacyKey && isValidGoogleAiApiKey(legacyKey) && !this.keys.some(k => k.key === legacyKey)) {
                this.keys.unshift(this.createKeyInfo(legacyKey, 'Key đã lưu', 'user'));
                this.currentIndex = 0;
            }
        } catch (e) {
            console.error('Lỗi load API keys:', e);
            this.keys = [];
            this.currentIndex = 0;
        }

        // Key hệ thống: chỉ trong bộ nhớ
        this.envKeys.forEach((key, i) => {
            if (!this.keys.some(k => k.key === key)) {
                this.keys.push(this.createKeyInfo(key, `Key hệ thống ${i + 1}`, 'env'));
            }
        });

        if (this.currentIndex >= this.keys.length || this.currentIndex < 0) {
            this.currentIndex = 0;
        }

        this.checkAndResetCooldowns();
        if (removedEnvCopies) this.saveToStorage();
    }

    private createKeyInfo(key: string, name: string, source: 'user' | 'env'): ApiKeyInfo {
        return { key, name, status: 'active', source, errorCount: 0, addedAt: Date.now() };
    }

    /**
     * Lưu danh sách key NGƯỜI DÙNG vào localStorage (không bao giờ ghi key .env)
     */
    saveToStorage(): void {
        try {
            const userKeys = this.keys.filter(k => k.source === 'user');
            localStorage.setItem(this.storageKey, JSON.stringify({
                keys: userKeys,
                currentIndex: this.currentIndex
            }));

            const current = this.keys[this.currentIndex];
            if (current?.source === 'user') {
                localStorage.setItem(this.legacyKeyName, current.key);
            } else if (userKeys.length === 0) {
                localStorage.removeItem(this.legacyKeyName);
            }
        } catch (e) {
            console.error('Lỗi lưu API keys:', e);
        }
    }

    /**
     * Kiểm tra và reset các key đã hết cooldown
     */
    private checkAndResetCooldowns(): void {
        const now = Date.now();
        let hasChanges = false;

        this.keys.forEach(keyInfo => {
            if (keyInfo.status === 'cooldown' && (!keyInfo.cooldownUntil || keyInfo.cooldownUntil <= now)) {
                keyInfo.status = 'active';
                keyInfo.errorCount = 0;
                keyInfo.cooldownUntil = undefined;
                hasChanges = true;
            }
        });

        if (hasChanges) {
            this.saveToStorage();
        }
    }

    /**
     * Thêm một API key mới (do người dùng nhập)
     */
    addKey(key: string, name?: string): { success: boolean; message: string } {
        const trimmedKey = key.trim();
        if (this.keys.filter(k => k.source === 'user').length >= MAX_USER_KEYS) {
            return { success: false, message: `Đã đạt giới hạn ${MAX_USER_KEYS} key` };
        }
        if (this.keys.some(k => k.key === trimmedKey)) {
            return { success: false, message: 'Key này đã tồn tại' };
        }
        if (!isValidGoogleAiApiKey(trimmedKey)) {
            return { success: false, message: 'Key không hợp lệ. Key phải bắt đầu bằng "AIzaSy..." hoặc "AQ..."' };
        }

        this.keys.push(this.createKeyInfo(trimmedKey, name?.trim() || `Key ${this.keys.length + 1}`, 'user'));
        this.saveToStorage();
        return { success: true, message: 'Đã thêm key thành công' };
    }

    /**
     * Thêm key (nếu chưa có) và chọn làm key đang dùng; kích hoạt lại nếu đang lỗi/cooldown.
     */
    useKey(key: string): { success: boolean; message: string } {
        const trimmedKey = key.trim();
        if (!isValidGoogleAiApiKey(trimmedKey)) {
            return { success: false, message: 'Key không hợp lệ. Key phải bắt đầu bằng "AIzaSy..." hoặc "AQ..."' };
        }
        let index = this.keys.findIndex(k => k.key === trimmedKey);
        if (index === -1) {
            this.keys.unshift(this.createKeyInfo(trimmedKey, 'Key của bạn', 'user'));
            index = 0;
        }
        return this.setActiveKey(index);
    }

    /**
     * Xóa một API key người dùng (key hệ thống không xóa được)
     */
    removeKey(key: string): { success: boolean; message: string } {
        const index = this.keys.findIndex(k => k.key === key && k.source === 'user');
        if (index === -1) {
            return { success: false, message: 'Không tìm thấy key' };
        }

        this.keys.splice(index, 1);
        if (index < this.currentIndex || this.currentIndex >= this.keys.length) {
            this.currentIndex = Math.max(0, this.currentIndex - 1);
        }
        this.saveToStorage();
        return { success: true, message: 'Đã xóa key' };
    }

    /**
     * Lấy key đang dùng; bỏ qua key đang 'error' hoặc 'cooldown'
     */
    getActiveKey(): string | null {
        this.checkAndResetCooldowns();
        if (this.keys.length === 0) return null;

        for (let i = 0; i < this.keys.length; i++) {
            const idx = (this.currentIndex + i) % this.keys.length;
            if (this.keys[idx].status === 'active') {
                this.currentIndex = idx;
                return this.keys[idx].key;
            }
        }
        return null;
    }

    /**
     * Đánh dấu key bị lỗi (chỉ với lỗi gắn với KEY) và xoay sang key tiếp theo.
     * Lỗi tạm thời của model/máy chủ/mạng không phải lỗi của key → giữ nguyên trạng thái.
     */
    markKeyError(key: string, errorType: string): ApiKeyRotationResult {
        const keyInfo = this.keys.find(k => k.key === key);
        if (!keyInfo) {
            return this.rotateToNextKey(errorType);
        }

        keyInfo.lastError = errorType;

        if (errorType === 'QUOTA_EXCEEDED' || errorType === 'RATE_LIMIT') {
            const duration = errorType === 'RATE_LIMIT' ? RATE_LIMIT_COOLDOWN : QUOTA_COOLDOWN;
            keyInfo.status = 'cooldown';
            keyInfo.errorCount++;
            keyInfo.cooldownUntil = Date.now() + duration;
            console.log(`⏸️ Key ${this.maskKey(key)} cooldown ${Math.round(duration / 1000)} giây do ${errorType}`);
        } else if (errorType === 'INVALID_API_KEY' || errorType === 'PERMISSION_DENIED') {
            keyInfo.status = 'error';
            keyInfo.errorCount++;
            console.log(`❌ Key ${this.maskKey(key)} bị đánh dấu lỗi (${errorType})`);
        } else {
            // Không phải lỗi của key: không khóa key
            this.saveToStorage();
            return {
                success: false,
                hasMoreKeys: this.hasAvailableKeys(),
                message: 'Lỗi tạm thời không do API key; key vẫn được giữ hoạt động.'
            };
        }

        this.saveToStorage();
        return this.rotateToNextKey(errorType);
    }

    /**
     * Xoay sang key tiếp theo còn hoạt động
     */
    rotateToNextKey(reason: string = 'manual'): ApiKeyRotationResult {
        this.checkAndResetCooldowns();
        const fromKey = this.keys[this.currentIndex]?.key;

        for (let i = 1; i <= this.keys.length; i++) {
            const nextIndex = (this.currentIndex + i) % this.keys.length;
            const nextKey = this.keys[nextIndex];
            if (nextKey.status === 'active' && nextKey.key !== fromKey) {
                this.currentIndex = nextIndex;
                this.saveToStorage();
                if (this.onKeyRotation && fromKey) {
                    this.onKeyRotation({
                        fromKey: this.maskKey(fromKey),
                        toKey: this.maskKey(nextKey.key),
                        reason
                    });
                }
                return {
                    success: true,
                    hasMoreKeys: true,
                    newKey: nextKey.key,
                    message: `Đã chuyển sang key: ${nextKey.name}`
                };
            }
        }

        if (this.onAllKeysFailed) this.onAllKeysFailed();
        return { success: false, hasMoreKeys: false, message: 'Tất cả API key đều không khả dụng' };
    }

    getAllKeys(): ApiKeyInfo[] {
        this.checkAndResetCooldowns();
        return [...this.keys];
    }

    getKeyStats(): { total: number; active: number; error: number; cooldown: number } {
        this.checkAndResetCooldowns();
        return {
            total: this.keys.length,
            active: this.keys.filter(k => k.status === 'active').length,
            error: this.keys.filter(k => k.status === 'error').length,
            cooldown: this.keys.filter(k => k.status === 'cooldown').length
        };
    }

    /**
     * Số key hệ thống (.env) — không lộ giá trị
     */
    getEnvKeyCount(): number {
        return this.envKeys.length;
    }

    isEnvKey(key: string): boolean {
        return this.envKeys.includes(key.trim());
    }

    resetKey(key: string): { success: boolean; message: string } {
        const keyInfo = this.keys.find(k => k.key === key);
        if (!keyInfo) {
            return { success: false, message: 'Không tìm thấy key' };
        }
        keyInfo.status = 'active';
        keyInfo.errorCount = 0;
        keyInfo.cooldownUntil = undefined;
        keyInfo.lastError = undefined;
        this.saveToStorage();
        return { success: true, message: 'Đã kích hoạt lại key' };
    }

    updateKeyName(key: string, newName: string): { success: boolean; message: string } {
        const keyInfo = this.keys.find(k => k.key === key);
        if (!keyInfo) {
            return { success: false, message: 'Không tìm thấy key' };
        }
        keyInfo.name = newName.trim() || keyInfo.name;
        this.saveToStorage();
        return { success: true, message: 'Đã cập nhật tên key' };
    }

    maskKey(key: string): string {
        return maskGoogleAiApiKey(key);
    }

    hasAvailableKeys(): boolean {
        this.checkAndResetCooldowns();
        return this.keys.some(k => k.status === 'active');
    }

    getCurrentIndex(): number {
        return this.currentIndex;
    }

    /**
     * Đặt key cụ thể làm active (theo index hoặc key string)
     */
    setActiveKey(keyOrIndex: string | number): { success: boolean; message: string } {
        const index = typeof keyOrIndex === 'number'
            ? keyOrIndex
            : this.keys.findIndex(k => k.key === keyOrIndex);

        if (index < 0 || index >= this.keys.length) {
            return { success: false, message: 'Key không tồn tại' };
        }

        const keyInfo = this.keys[index];
        keyInfo.status = 'active';
        keyInfo.errorCount = 0;
        keyInfo.cooldownUntil = undefined;
        keyInfo.lastError = undefined;

        this.currentIndex = index;
        this.saveToStorage();
        return { success: true, message: `Đã chuyển sang key: ${keyInfo.name}` };
    }

    resetAllKeys(): { success: boolean; message: string } {
        let resetCount = 0;
        this.keys.forEach(keyInfo => {
            if (keyInfo.status !== 'active') {
                keyInfo.status = 'active';
                keyInfo.errorCount = 0;
                keyInfo.cooldownUntil = undefined;
                keyInfo.lastError = undefined;
                resetCount++;
            }
        });
        this.saveToStorage();
        return { success: true, message: `Đã reset ${resetCount} key` };
    }
}

// Export singleton instance — mỗi provider một vùng key riêng
export const apiKeyManager = new ApiKeyManager('gemini_api_keys', 'gemini_api_key', getEnvKeys('VITE_GEMINI_API_KEYS'));
export const agentPlatformApiKeyManager = new ApiKeyManager('agent_platform_api_keys', 'agent_platform_api_key', getEnvKeys('VITE_AGENT_PLATFORM_API_KEYS'));

export const getKeyManager = (provider: AiProvider) =>
    provider === 'agent-platform' ? agentPlatformApiKeyManager : apiKeyManager;
