# 📋 ĐỒNG BỘ TÀI LIỆU CHUẨN GEMINI API & AGENT PLATFORM API (v5.0 — 24/11/2026)

> Tài liệu chuẩn đầy đủ đã được cập nhật tập trung tại [`api.md`](./api.md) (phiên bản **5.0 — 24/11/2026**).
> Tóm tắt nhanh các quy chuẩn đang áp dụng trong dự án **SKKN 2026**:

## 1. Model mặc định & Chuỗi Fallback Free Tier (Gemini API)
- **Model mặc định:** `gemini-4-hydrogen` (GA 12/11/2026, Free Tier)
- **Storage key:** `GEMINI_MODEL_STORAGE_KEY = 'gemini_model_id_v4'` (tự xóa `gemini_model_id_v38`, `GEMINI_MODEL_ID`, `selected_model`)
- **Chuỗi `FALLBACK_MODELS` (6 model Free Tier độc lập, không còn deprecated/auto-route):**
  1. `gemini-4-hydrogen`
  2. `gemini-3.8-flash`
  3. `gemini-3.5-flash-lite`
  4. `gemini-3.6-flash`
  5. `gemini-3.1-flash-lite`
  6. `gemini-3-flash-preview`
- **Đã xóa khỏi chuỗi fallback Gemini API:** `gemini-3.7-flash`, `gemini-3.5-flash`, `gemini-2.5-flash`, `gemini-2.5-pro`, `gemini-flash-latest`.

## 2. Agent Platform API (Google Cloud Express Mode)
- **Model hỗ trợ:** `gemini-3-flash-preview`, `gemini-2.5-flash`, `gemini-2.5-flash-lite`, `gemini-2.5-pro`, `gemini-3.1-pro-preview`.
- **Chuỗi fallback:** `gemini-3-flash-preview` → `gemini-2.5-flash` → `gemini-2.5-flash-lite`.
- Lưu tách biệt key (`agent_platform_api_keys` / `agent_platform_api_key`) và provider (`google_ai_provider`).

## 3. Tham số Gemini 4 & Gemini 3 (`isGemini3Or4`)
- Nhận diện bằng `/^gemini-[34]/`.
- Tuyệt đối không gửi `temperature`, `topP`, `topK`, `thinkingBudget` cho cả dòng 3 và dòng 4.
- Dùng `thinkingLevel: MEDIUM` cho tác vụ chính, `LOW` cho tác vụ phụ trợ (bỏ `thinkingLevel` cho model `*-lite`).

## 4. Xoay vòng nhiều API Key + Cooldown theo `(key, model)` + Server Proxy `/api/gemini`
- Hỗ trợ tối đa 30 API key, dán hàng loạt (`addKeysBulk`), chuẩn hóa tiền tố `GEMINI_API_KEY=` / `key=` và dấu ngoặc kép.
- Cooldown riêng từng cặp `(key, model)` phân biệt RPM (~65s / theo `retryDelay`) và RPD (15 phút).
- Xoay toàn bộ kho key trên cùng model → thử Server Proxy `/api/gemini` (biến `GEMINI_API_KEYS` ẩn phía server Vercel) → chuyển sang model Free Tier kế tiếp → chờ ngắn tự động nếu dính RPM `<= 35s`.
- Riêng `testApiKey` tắt xoay key và tắt Server Proxy để kiểm tra chính xác đúng 1 API key.
