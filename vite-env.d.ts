/// <reference types="vite/client" />

interface ImportMetaEnv {
    // Danh sách key cách nhau bằng dấu phẩy. Lưu ý: biến VITE_* bị đóng gói vào JS công khai.
    readonly VITE_GEMINI_API_KEYS?: string;
    readonly VITE_AGENT_PLATFORM_API_KEYS?: string;
}

interface ImportMeta {
    readonly env: ImportMetaEnv;
}
