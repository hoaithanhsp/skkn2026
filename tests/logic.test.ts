import './setup';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import { parseApiError, isFallbackableError, isKeyRelatedError, getOrderedModels, sanitizeErrorForDisplay } from '../services/geminiService';
import { apiKeyManager, agentPlatformApiKeyManager } from '../services/apiKeyManager';
import { normalizeGoogleAiApiKey, isValidGoogleAiApiKey } from '../services/googleAiApiKey';
import { checkDataIntegrity } from '../services/integrityCheck';
import { fixVietnameseCapitalization } from '../services/textProcessor';
import { latexToPlainText, latexToDocxMath } from '../services/latexToDocx';
import { cleanMarkdownForExport, parseMarkdown, removeLeadingPartI } from '../services/docxExporter';
import { computePageAllocation } from '../services/pageAllocation';
import { sha256Hex, verifyLogin, hasValidAuthSession, saveAuthSession } from '../services/auth';
import {
  SYSTEM_INSTRUCTION,
  SECTION_III_1_PROMPT,
  FALLBACK_MODELS,
  GEMINI_FALLBACK_MODELS,
  AGENT_PLATFORM_MODELS,
  DEFAULT_GEMINI_MODEL,
  GEMINI_MODEL_STORAGE_KEY,
  LEGACY_GEMINI_MODEL_STORAGE_KEYS,
  isGemini3Or4,
  getModelConfigSafe
} from '../constants';

let passed = 0;
let failed = 0;
const test = (name: string, fn: () => void) => {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (error: any) {
    failed++;
    console.log(`  ✗ ${name}\n      ${error?.message || error}`);
  }
};
const eq = (actual: unknown, expected: unknown, label = '') => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${label} mong đợi ${JSON.stringify(expected)}, nhận ${JSON.stringify(actual)}`);
  }
};
const ok = (cond: unknown, label: string) => { if (!cond) throw new Error(label); };

const apiError = (status: number, statusText: string, message: string, reason?: string) => {
  const error: any = new Error(JSON.stringify({ error: { code: status, message, status: statusText, ...(reason ? { details: [{ reason }] } : {}) } }));
  error.status = status;
  return error;
};

console.log('\n📌 Phân loại lỗi API (api.md v5.0)');
test('Key sai dạng 400 INVALID_ARGUMENT + API_KEY_INVALID → INVALID_API_KEY', () => {
  eq(parseApiError(apiError(400, 'INVALID_ARGUMENT', 'API key not valid. Please pass a valid API key.', 'API_KEY_INVALID')), 'INVALID_API_KEY');
});
test('429 → QUOTA_EXCEEDED, được thử model khác và là lỗi của key', () => {
  const t = parseApiError(apiError(429, 'RESOURCE_EXHAUSTED', 'You exceeded your current quota'));
  eq(t, 'QUOTA_EXCEEDED');
  ok(isFallbackableError(t) && isKeyRelatedError(t), 'phải fallback và xoay key');
});
test('503 high demand → MODEL_OVERLOADED, không phải lỗi key', () => {
  const t = parseApiError(apiError(503, 'UNAVAILABLE', 'This model is currently experiencing high demand.'));
  eq(t, 'MODEL_OVERLOADED');
  ok(!isKeyRelatedError(t), 'không được khóa key');
});
test('404 → MODEL_NOT_FOUND; 403 → PERMISSION_DENIED', () => {
  eq(parseApiError(apiError(404, 'NOT_FOUND', 'models/x is not found')), 'MODEL_NOT_FOUND');
  eq(parseApiError(apiError(403, 'PERMISSION_DENIED', 'denied')), 'PERMISSION_DENIED');
});
test('Lỗi mạng → NETWORK_ERROR (không chuyển model)', () => {
  const t = parseApiError(new TypeError('Failed to fetch'));
  eq(t, 'NETWORK_ERROR');
  ok(!isFallbackableError(t), 'không fallback');
});
test('Chuỗi số trong thông báo (15000, 4000 ký tự) không bị hiểu nhầm thành 500/400', () => {
  eq(parseApiError(new Error('Nội dung dài 15000 ký tự, đã cắt còn 4000')), 'UNKNOWN');
});
test('"deadline exceeded" là lỗi máy chủ tạm thời, không phải hết quota', () => {
  eq(parseApiError(apiError(504, 'DEADLINE_EXCEEDED', 'Deadline exceeded')), 'TRANSIENT_SERVER_ERROR');
});
test('Hủy và hết thời gian chờ', () => {
  eq(parseApiError(new DOMException('Đã hủy bỏ quá trình.', 'AbortError')), 'ABORTED');
  eq(parseApiError(new Error('⏰ Hết thời gian chờ phản hồi từ AI.')), 'TIMEOUT');
});

console.log('\n📌 Model (api.md v5.0)');
test('Model mặc định gemini-4-hydrogen, storage v4, chuỗi 6 model Free Tier sạch', () => {
  eq(DEFAULT_GEMINI_MODEL, 'gemini-4-hydrogen');
  eq(GEMINI_MODEL_STORAGE_KEY, 'gemini_model_id_v4');
  ok(LEGACY_GEMINI_MODEL_STORAGE_KEYS.includes('gemini_model_id_v38'), 'thiếu khóa di trú v38');
  eq(FALLBACK_MODELS, [
    'gemini-4-hydrogen',
    'gemini-3.8-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.6-flash',
    'gemini-3.1-flash-lite',
    'gemini-3-flash-preview',
  ]);
  for (const deprecated of ['gemini-3.7-flash', 'gemini-3.5-flash', 'gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.0-flash']) {
    ok(!GEMINI_FALLBACK_MODELS.includes(deprecated), `còn model deprecated: ${deprecated}`);
  }
  ok(AGENT_PLATFORM_MODELS.includes('gemini-3-flash-preview'), 'Agent Platform thiếu gemini-3-flash-preview');
});
test('isGemini3Or4 & getModelConfigSafe chặn temperature/topP/topK/thinkingBudget trên Gemini 3 & 4', () => {
  ok(isGemini3Or4('gemini-4-hydrogen') && isGemini3Or4('gemini-3.8-flash') && !isGemini3Or4('gemini-2.5-flash'), 'isGemini3Or4 sai');
  const cfg4 = getModelConfigSafe('gemini-4-hydrogen');
  ok(cfg4.temperature === undefined && cfg4.topP === undefined && cfg4.topK === undefined && cfg4.thinkingBudget === undefined, 'lộ tham số deprecated trên Gemini 4');
  eq(cfg4.thinkingLevel, 'MEDIUM');
  const cfgLite = getModelConfigSafe('gemini-3.5-flash-lite');
  ok(cfgLite.thinkingLevel === undefined, 'Flash-Lite không nên gửi thinkingLevel');
});
test('Model người dùng chọn đứng đầu, danh sách không trùng', () => {
  const models = getOrderedModels('gemini-3.6-flash', 'gemini');
  eq(models[0], 'gemini-3.6-flash');
  eq(new Set(models).size, models.length, 'trùng model');
});

console.log('\n📌 Quản lý API key');
test('normalizeGoogleAiApiKey làm sạch tiền tố GEMINI_API_KEY=/key= và dấu ngoặc kép', () => {
  eq(normalizeGoogleAiApiKey('  "GEMINI_API_KEY=AIzaSyABC1234567890"  '), 'AIzaSyABC1234567890');
  eq(normalizeGoogleAiApiKey("key='AQ.1234567890123'"), 'AQ.1234567890123');
  ok(isValidGoogleAiApiKey('GEMINI_API_KEY="AIzaSyABC1234567890"'), 'phải nhận diện key hợp lệ sau chuẩn hóa');
  ok(isValidGoogleAiApiKey('AQ.1234567890123'), 'phải chấp nhận key AQ');
});
test('Key hệ thống (.env) không bị ghi xuống localStorage', () => {
  eq(apiKeyManager.getEnvKeyCount(), 2);
  ok(apiKeyManager.getActiveKey(), 'phải có key hệ thống');
  apiKeyManager.saveToStorage();
  const stored = localStorage.getItem('gemini_api_keys') || '';
  ok(!stored.includes('TEST_ENV_KEY'), 'key .env bị ghi vào localStorage');
  ok(!(localStorage.getItem('gemini_api_key') || '').includes('TEST_ENV_KEY'), 'key .env bị ghi vào gemini_api_key');
});
test('Key cooldown (429) không được trả lại; lỗi 503 không khóa key; cooldown riêng từng model', () => {
  apiKeyManager.resetAllKeys();
  const first = apiKeyManager.getActiveKey()!;
  apiKeyManager.markKeyError(first, 'MODEL_OVERLOADED');
  eq(apiKeyManager.getActiveKey(), first, 'key bị khóa do 503');

  // Cooldown riêng trên gemini-4-hydrogen: key vẫn khả dụng cho gemini-3.8-flash!
  apiKeyManager.markKeyModelQuotaError(first, 'gemini-4-hydrogen', 'QUOTA_EXCEEDED');
  ok(!apiKeyManager.isKeyModelAvailable(first, 'gemini-4-hydrogen'), 'key phải bị cooldown trên gemini-4-hydrogen');
  ok(apiKeyManager.isKeyModelAvailable(first, 'gemini-3.8-flash'), 'key phải vẫn dùng được trên gemini-3.8-flash');
  ok(Object.keys(apiKeyManager.getActiveModelCooldowns(first)).includes('gemini-4-hydrogen'), 'thiếu model cooldown');
  apiKeyManager.resetAllKeys();

  // PERMISSION_DENIED theo 1 model cụ thể không khóa key trên 5 model Free Tier còn lại!
  apiKeyManager.markKeyError(first, 'PERMISSION_DENIED', 'gemini-4-hydrogen');
  ok(!apiKeyManager.isKeyModelAvailable(first, 'gemini-4-hydrogen'), 'key phải tạm nghỉ trên gemini-4-hydrogen khi 403');
  ok(apiKeyManager.isKeyModelAvailable(first, 'gemini-3.8-flash'), 'key phải vẫn thử được gemini-3.8-flash khi model khác 403');
  apiKeyManager.resetAllKeys();

  const rotation = apiKeyManager.markKeyError(first, 'QUOTA_EXCEEDED');
  ok(rotation.success && rotation.newKey !== first, 'không xoay sang key khác');
  ok(apiKeyManager.getActiveKey() !== first, 'trả lại key đang cooldown');
  apiKeyManager.resetAllKeys();
});
test('sanitizeErrorForDisplay ẩn mọi chuỗi API key (AIza/AQ)', () => {
  const sanitized = sanitizeErrorForDisplay('Failed with key AIzaSySecretKey1234567890 and AQ.SecretToken9876543210');
  ok(!sanitized.includes('SecretKey1234567890') && !sanitized.includes('SecretToken9876543210'), sanitized);
  ok(sanitized.includes('AIzaSy...7890') && sanitized.includes('AQ...3210'), sanitized);
});
test('addKeysBulk thêm nhiều key, bỏ trùng/lỗi và clearAllUserKeys giữ key env', () => {
  const bulk = apiKeyManager.addKeysBulk('GEMINI_API_KEY="AIzaSyBULK_KEY_00000000000001",\nAQ.BULK_KEY_00000000000002\ninvalid_key');
  eq(bulk.added, 2);
  eq(bulk.invalid, 1);
  apiKeyManager.clearAllUserKeys();
  eq(apiKeyManager.getUserKeys().length, 0);
  eq(apiKeyManager.getHiddenEnvKeyCount(), 2);
});
test('Key người dùng lưu riêng theo từng provider', () => {
  apiKeyManager.useKey('AIzaSyUSER_GEMINI_KEY_00000000000001');
  agentPlatformApiKeyManager.useKey('AQ.USER_AGENT_KEY_0000000000000001');
  eq(localStorage.getItem('gemini_api_key'), 'AIzaSyUSER_GEMINI_KEY_00000000000001');
  eq(localStorage.getItem('agent_platform_api_key'), 'AQ.USER_AGENT_KEY_0000000000000001');
  ok(!(localStorage.getItem('gemini_api_keys') || '').includes('AQ.USER_AGENT'), 'key Agent Platform lẫn vào Gemini');
});

console.log('\n📌 Kiểm tra liêm chính số liệu');
test('Số liệu không có trong dữ liệu người dùng bị đánh dấu', () => {
  const report = checkDataIntegrity('Kết quả khảo sát: 31/45 em (68,9%) hứng thú.', ['Lớp 10A1 có 45 học sinh']);
  eq(report.unverifiedNumbers.map(i => i.value), ['68,9%', '31/45']);
});
test('Số liệu do người dùng cung cấp không bị đánh dấu; ngày tháng và công thức bỏ qua', () => {
  const report = checkDataIntegrity('Có 31/45 em (68,9%) đạt. Khảo sát ngày 10/10/2024. Ví dụ $\\frac{1}{2} = 50\\%$.', ['31/45 em, 68.9%']);
  eq(report.unverifiedNumbers.length, 0);
});
test('Đếm chỗ trống [...] cần điền và ô số trong bảng', () => {
  const report = checkDataIntegrity('| Tiêu chí | Trước | Sau |\n|---|---|---|\n| Điểm TB | 6,5 | [...] |\n\n[cần điền số liệu khảo sát thực tế]', []);
  eq(report.placeholderCount, 2);
  eq(report.unverifiedNumbers.map(i => i.value), ['6,5']);
});

console.log('\n📌 Chuẩn hóa chữ hoa');
test('Không làm hỏng công thức, tên riêng một từ, từ viết tắt', () => {
  const input = 'Theo định luật $F = ma$ của bạn Nam tại trường THPT ABC theo mô hình Living Lab.';
  eq(fixVietnameseCapitalization(input), input);
});
test('Vẫn sửa lỗi "KHông" và viết hoa đầu câu', () => {
  eq(fixVietnameseCapitalization('học sinh KHông hứng thú. em thích học.'), 'Học sinh không hứng thú. Em thích học.');
});
test('Giữ nguyên tên riêng có dấu như "Đông" giữa câu', () => {
  eq(fixVietnameseCapitalization('Trường ở xã Đông Hưng.'), 'Trường ở xã Đông Hưng.');
});

console.log('\n📌 LaTeX → công thức Word');
test('Phân số, mũ, căn, tích phân', () => {
  eq(latexToPlainText('\\frac{a}{b}'), '(a)/(b)');
  eq(latexToPlainText('x^2 + y_1'), 'x^2+y_1');
  eq(latexToPlainText('\\sqrt{x}'), '√(x)');
  eq(latexToPlainText('\\int_0^1 x\\,dx'), '∫x dx');
  eq(latexToPlainText('\\alpha \\le \\beta'), 'α≤β');
});
test('Công thức lạ không làm hỏng việc xuất file', () => {
  ok(latexToDocxMath('\\unknown{{x}^{'), 'phải trả về đối tượng Math');
  ok(latexToDocxMath('\\begin{cases} x & 1 \\\\ y & 2 \\end{cases}'), 'cases');
});

console.log('\n📌 Xuất Word');
test('Bước giải pháp hợp lệ "Bước 3: Hoàn thành..." không bị xóa', () => {
  const md = '**Bước 3: Hoàn thành sản phẩm và nộp báo cáo**\nHọc sinh hoàn thiện sản phẩm.';
  ok(cleanMarkdownForExport(md).includes('Bước 3: Hoàn thành sản phẩm'), 'mất bước giải pháp');
});
test('Dòng trạng thái menu điều hướng vẫn được xóa', () => {
  ok(!cleanMarkdownForExport('Bước 2: Viết Phần II (Đang thực hiện)\nNội dung').includes('Đang thực hiện'), 'còn dòng trạng thái');
});
test('"📋 BƯỚC 1:" chỉ xóa đúng một dòng, không nuốt nội dung phía sau', () => {
  const cleaned = cleanMarkdownForExport('📋 BƯỚC 1: Tạo phụ lục\n\nNội dung phụ lục quan trọng');
  ok(cleaned.includes('Nội dung phụ lục quan trọng') && !cleaned.includes('BƯỚC 1'), cleaned);
});
test('Bảng giữ ô trống, không lệch cột; câu có ký tự | không bị coi là bảng', () => {
  const elements = parseMarkdown('| A | B | C |\n|---|---|---|\n| 1 |  | 3 |\n\nLựa chọn a | b trong câu văn.');
  eq(elements[0].type, 'table');
  eq(elements[0].rows, [['A', 'B', 'C'], ['1', '', '3']]);
  eq(elements[1].type, 'paragraph');
});
test('Khối công thức $$ được nhận diện', () => {
  eq(parseMarkdown('$$\n\\int_0^1 x dx\n$$')[0].type, 'math');
});
test('Bỏ Phần I do AI tự viết (kể cả tiêu đề dạng in đậm) để không bị lặp', () => {
  const md = '**I. THÔNG TIN CHUNG VỀ SÁNG KIẾN**\nTên: X\n\n**II. MÔ TẢ GIẢI PHÁP ĐÃ BIẾT**\nNội dung';
  ok(removeLeadingPartI(md).startsWith('**II. MÔ TẢ'), removeLeadingPartI(md));
});

console.log('\n📌 Phân bổ trang (một nguồn duy nhất)');
test('Mặc định 10 trang: 2 | 4 | 2 | 1 | 1', () => {
  const a = computePageAllocation('');
  eq([a.partII.pages, a.partIII_1.pages, a.partIII_2.pages, a.partIII_3.pages, a.partIII_4.pages], [2, 4, 2, 1, 1]);
});
test('Tôn trọng số trang người dùng chọn (8 và 15 trang)', () => {
  for (const pages of [8, 15]) {
    const a = computePageAllocation(pages);
    const sum = a.partII.pages + a.partIII_1.pages + a.partIII_2.pages + a.partIII_3.pages + a.partIII_4.pages;
    eq(a.totalPages, pages, 'tổng trang');
    eq(sum, pages, `tổng phân bổ ${pages}`);
  }
});

console.log('\n📌 Prompt');
const root = process.env.SKKN_ROOT || '.';
const appSource = readFileSync(join(root, 'App.tsx'), 'utf8');
test('Không còn yêu cầu "vượt AI detection" hay tự sinh "số lẻ tự nhiên"', () => {
  const all = SYSTEM_INSTRUCTION + SECTION_III_1_PROMPT + appSource;
  for (const banned of ['VƯỢT AI DETECTION', 'GPTZero', 'Turnitin', 'số lẻ tự nhiên', 'SỐ LIỆU LẺ TỰ NHIÊN', 'khảo sát ngày 10/10/2024', 'Hải Phòng']) {
    ok(!all.includes(banned), `còn "${banned}"`);
  }
});
test('LaTeX trong prompt không bị escape hai lần', () => {
  ok(SYSTEM_INSTRUCTION.includes('$$\\int_a^b') && !SYSTEM_INSTRUCTION.includes('\\\\int'), 'LaTeX sai');
});
test('Không còn yêu cầu xuống dòng sau mỗi câu', () => {
  ok(!SECTION_III_1_PROMPT.includes('SAU MỖI CÂU: Xuống dòng'), 'còn quy tắc xuống dòng');
});
test('Không ép bật Google Search Grounding (useSearch: true) gây lỗi Free Tier', () => {
  ok(!appSource.includes('useSearch: true'), 'App.tsx không nên ép useSearch: true');
  ok(!appSource.includes('useSearch: step === GenerationStep.PART_II'), 'App.tsx không nên ép useSearch ở PART_II');
});
test('vercel.json CSP cho phép Firebase Auth, VietQR/SePay và Google AI', () => {
  const vercelRaw = readFileSync(join(root, 'vercel.json'), 'utf8');
  for (const domain of ['https://www.gstatic.com', 'https://img.vietqr.io', 'https://qr.sepay.vn', 'https://generativelanguage.googleapis.com', 'https://firestore.googleapis.com']) {
    ok(vercelRaw.includes(domain), `CSP thiếu ${domain}`);
  }
});

console.log('\n📌 Đăng nhập');
test('SHA-256 thuần JS khớp Node crypto', () => {
  for (const s of ['', 'abc', 'Tiếng Việt có dấu', 'x'.repeat(200)]) {
    eq(sha256Hex(s), createHash('sha256').update(s, 'utf8').digest('hex'), s.slice(0, 10));
  }
});
test('Đăng nhập đúng/sai; tên đăng nhập không phân biệt hoa thường', () => {
  ok(verifyLogin('admin', 'admin123'), 'admin phải đăng nhập được');
  ok(verifyLogin('ADMIN', 'admin123'), 'không phân biệt hoa thường');
  eq(verifyLogin('admin', 'sai-mat-khau'), null);
});
test('Cờ cũ skkn_app_unlocked=true không còn mở khóa được', () => {
  localStorage.setItem('skkn_app_unlocked', 'true');
  eq(hasValidAuthSession(), false);
  saveAuthSession(verifyLogin('admin', 'admin123')!);
  eq(hasValidAuthSession(), true);
  localStorage.setItem('skkn_auth_token', 'gia-mao');
  eq(hasValidAuthSession(), false);
});
test('Mã nguồn tài khoản không còn email/mật khẩu dạng chữ', () => {
  const accounts = readFileSync(join(root, 'data', 'accounts.ts'), 'utf8');
  ok(!accounts.includes('@') && !accounts.includes('password'), 'còn dữ liệu dạng chữ');
});

console.log('\n📌 File Word xuất ra (mở file .docx kiểm tra XML)');
{
  // Giả lập phần tải file của trình duyệt để bắt lại blob
  let captured: Blob | null = null;
  (globalThis as any).window = { URL: { createObjectURL: (b: Blob) => { captured = b; return 'blob:test'; }, revokeObjectURL: () => { } } };
  (globalThis as any).document = { createElement: () => ({ click() { } }), body: { appendChild() { }, removeChild() { } } };

  const body = [
    '## II. MÔ TẢ GIẢI PHÁP ĐÃ BIẾT',
    'Thực trạng tại trường với công thức $\\frac{a}{b} + x^2$.',
    '| Tiêu chí | Trước | Sau |', '|---|---|---|', '| Điểm TB | [...] |  |',
    '## III.1. NỘI DUNG GIẢI PHÁP',
    '**Bước 3: Hoàn thành sản phẩm và nộp báo cáo**',
    '$$', '\\int_0^1 x\\,dx', '$$',
  ].join('\n');
  const userInfo: any = { topic: 'Đề tài thử', subject: 'Toán', level: 'THPT', grade: '10', school: 'Trường A', location: 'Tỉnh B', authorName: 'Tác giả', authorDob: '', authorPosition: '', authorPhone: '', coAuthorName: '', coAuthorDob: '', coAuthorPosition: '', coAuthorPhone: '', applicationUnit: '', applicationAddress: '', applicationPhone: '', fieldOfApplication: '' };

  const { exportSKKNToDocx } = await import('../services/docxExporter');
  const JSZip = (await import('jszip')).default;
  await exportSKKNToDocx(body, userInfo, 'test.docx');
  const zip = await JSZip.loadAsync(await captured!.arrayBuffer());
  const xml = await zip.file('word/document.xml')!.async('string');
  const footerFiles = Object.keys(zip.files).filter(name => /word\/footer\d*\.xml/.test(name));
  const footerXml = footerFiles.length ? await zip.file(footerFiles[0])!.async('string') : '';
  const plain = xml.replace(/<[^>]+>/g, '');

  test('Công thức xuất thành công thức Word (m:oMath, phân số, tích phân), không còn dấu $', () => {
    ok(xml.includes('<m:oMath') && xml.includes('<m:f>') && xml.includes('<m:nary>'), 'thiếu OMML');
    ok(!plain.includes('$') && !plain.includes('\\frac'), 'còn LaTeX thô');
  });
  test('Khổ A4 và có số trang ở chân trang', () => {
    ok(xml.includes('w:w="11906"') && xml.includes('w:h="16838"'), 'không phải A4');
    ok(footerXml.includes('PAGE'), 'thiếu số trang');
  });
  test('Phần I xuất đúng một lần; bước giải pháp hợp lệ còn nguyên', () => {
    eq((plain.match(/THÔNG TIN CHUNG VỀ SÁNG KIẾN/g) || []).length, 1, 'Phần I');
    ok(plain.includes('Bước 3: Hoàn thành sản phẩm và nộp báo cáo'), 'mất bước 3');
  });
  test('Bảng giữ đủ 3 cột kể cả ô trống', () => {
    const firstTable = xml.split('<w:tbl>')[1] || '';
    const rows = firstTable.split('</w:tr>').filter(r => r.includes('<w:tc>'));
    eq(rows.map(r => (r.match(/<w:tc>/g) || []).length).slice(0, 2), [3, 3]);
  });
}

console.log(`\n${failed === 0 ? '✅' : '❌'} ${passed} đạt, ${failed} lỗi\n`);
if (failed > 0) process.exit(1);
