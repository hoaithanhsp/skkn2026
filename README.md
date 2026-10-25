# SKKN 2026 — Trợ lý viết Sáng kiến kinh nghiệm

Ứng dụng web (React 19 + Vite + Gemini) hỗ trợ giáo viên lập dàn ý và viết **Bản mô tả sáng kiến** theo từng phần (I → III.4), xuất file Word.

> ⚠️ **Nguyên tắc trung thực:** ứng dụng không tự tạo số liệu khảo sát, kết quả hay tài liệu trích dẫn. Chỗ nào thiếu dữ liệu thật, AI để trống `[...]` để giáo viên tự điền. Trước khi xuất Word, ứng dụng cảnh báo các con số không có trong thông tin bạn nhập.

## Chạy trên máy

Yêu cầu: Node.js 20+.

```bash
npm install
npm run dev        # http://localhost:3000
```

Các lệnh khác:

| Lệnh | Việc làm |
|---|---|
| `npm run build` | Kiểm tra kiểu (`tsc --noEmit`) rồi build ra `dist/` |
| `npm test` | Chạy bộ kiểm thử logic (phân loại lỗi API, xoay key, liêm chính số liệu, xuất Word, đăng nhập...) |
| `npm run lint` | ESLint |

## API key

Người dùng tự nhập key trong **⚙️ Cài đặt API Key** (lưu trên trình duyệt của họ), chọn **Gemini API** hoặc **Agent Platform API**. Chấp nhận key dạng `AIzaSy...` và `AQ...`. Có nút **Kiểm tra key**.

Key hệ thống (tùy chọn) đặt trong `.env` theo mẫu `.env.example`:

```
VITE_GEMINI_API_KEYS=key1,key2
VITE_AGENT_PLATFORM_API_KEYS=
```

⚠️ Mọi biến `VITE_*` đều bị đóng gói vào file JS công khai — ai mở DevTools cũng đọc được. Chỉ dùng khi chấp nhận rủi ro này; cách an toàn là chuyển lời gọi Gemini sang serverless function giữ key ở server.

Cơ chế gọi AI (theo `api.md`): model mặc định `gemini-3.8-flash`; lỗi quá tải/không khả dụng tự chuyển model; hết quota thì thử model khác rồi mới xoay sang key dự phòng cùng dịch vụ; AI đã trả một phần mà lỗi thì không chuyển model (tránh nhân đôi nội dung) và bước đó không được ghi nhận, có nút **Thử lại** đúng bước lỗi.

## Tài khoản đăng nhập

`data/accounts.ts` chỉ chứa **mã băm** (SHA-256 có salt) của tên đăng nhập + mật khẩu, không chứa email/mật khẩu dạng chữ.

```bash
# Thêm tài khoản: in ra một dòng mã băm để dán vào data/accounts.ts
node scripts/hash-account.mjs <tên đăng nhập> <mật khẩu>
```

Xóa tài khoản: chạy lệnh trên với đúng tài khoản đó rồi xóa dòng mã băm trùng khớp. Tên đăng nhập không phân biệt hoa/thường.

⚠️ Đây vẫn là kiểm tra phía trình duyệt — chỉ ngăn truy cập thông thường. Muốn bảo vệ thật cần xác thực phía server (Firebase Auth, Supabase, hoặc serverless + cookie httpOnly).

## Triển khai Vercel

`vercel.json` đã có rewrite SPA và các header bảo mật (CSP, `X-Frame-Options`, `Referrer-Policy`...). Không commit `dist/` và `.env` (đã có trong `.gitignore`).

## Cấu trúc chính

| Đường dẫn | Vai trò |
|---|---|
| `App.tsx` | Luồng sinh từng phần, lưu/khôi phục phiên, xuất file |
| `constants.ts` | Danh sách model, prompt hệ thống, `DATA_INTEGRITY_RULE` |
| `services/geminiService.ts` | Gọi Gemini/Agent Platform, phân loại lỗi, fallback model, xoay key, kiểm tra key |
| `services/apiKeyManager.ts` | Danh sách key theo từng dịch vụ, cooldown |
| `services/pageAllocation.ts` | Phân bổ số trang cho từng phần (nguồn duy nhất) |
| `services/integrityCheck.ts` | Quét số liệu không có nguồn trước khi xuất |
| `services/docxExporter.ts`, `services/latexToDocx.ts` | Xuất Word A4, công thức LaTeX → công thức Word |
| `services/auth.ts`, `data/accounts.ts` | Đăng nhập bằng mã băm |
| `tests/` | Kiểm thử logic (`npm test`) |
