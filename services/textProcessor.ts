/**
 * Vietnamese Text Processor
 * Chuẩn hóa viết hoa/thường tiếng Việt trong output AI — chế độ THẬN TRỌNG:
 * - Chỉ sửa lỗi gõ kiểu "KHông", "KHối" và viết hoa chữ cái đầu câu.
 * - KHÔNG hạ chữ thường từ viết hoa toàn bộ (có thể là viết tắt: mã trường, mã lớp...)
 *   và KHÔNG hạ từ viết hoa chữ đầu giữa câu (có thể là tên riêng một từ: "bạn Nam").
 * - Bỏ qua công thức LaTeX ($...$, $$...$$), mã `...`, khối ``` và bảng/heading Markdown.
 */

const ROMAN_NUMERALS = /^(I|II|III|IV|V|VI|VII|VIII|IX|X|XI|XII|XIII|XIV|XV|XVI|XVII|XVIII|XIX|XX)$/;

// Regex phát hiện marker đầu dòng
const MARKER_REGEX = /^([-+*•]|\+\)|\d+[.)]|[a-zA-Z][.)]|[IVXLCDM]+[.)])$/;

// Từ viết tắt có dấu chấm — không coi là kết câu
const ABBREVIATIONS = new Set(['v.v.', 'tr.', 'tp.', 'ts.', 'ths.', 'pgs.', 'gs.', 'th.s.', 'ks.', 'bs.', 'đ/c.', 'tt.', 'nxb.']);

const isUpper = (ch: string) => ch !== ch.toLowerCase();
const isLower = (ch: string) => ch !== ch.toUpperCase();

// Đúng 2 chữ hoa đầu rồi toàn chữ thường, ví dụ "KHông" (lỗi giữ phím Shift)
const isTypoMixedCase = (word: string) => {
    const chars = Array.from(word);
    return chars.length >= 4 && isUpper(chars[0]) && isUpper(chars[1]) && chars.slice(2).every(isLower);
};

const isMarker = (word: string) => MARKER_REGEX.test(word);
const hasEndPunctuation = (word: string) => /[.!?]$/.test(word) && !ABBREVIATIONS.has(word.toLowerCase());

const PROTECTED_PATTERN = /\$\$[\s\S]*?\$\$|\$[^$\n]+\$|`[^`\n]+`/g;
// Ký tự vùng dùng riêng (Private Use Area) làm dấu giữ chỗ — không xuất hiện trong văn bản thường
const PLACEHOLDER_MARK = '';
const placeholderFor = (index: number) => `${PLACEHOLDER_MARK}${index}${PLACEHOLDER_MARK}`;
const PLACEHOLDER_PATTERN = /(\d+)/g;

/**
 * Xử lý 1 dòng text: sửa viết hoa/thường theo quy tắc tiếng Việt
 */
function processLine(line: string): string {
    if (!line.trim()) return line;

    const indentMatch = line.match(/^(\s+)/);
    const indent = indentMatch ? indentMatch[1] : '';
    const content = line.trim();

    // Heading và bảng Markdown → giữ nguyên
    if (/^#{1,6}\s/.test(content)) return line;
    if (/^\|.*\|$/.test(content)) return line;

    const words = content.split(/\s+/);
    const correctedWords: string[] = [];

    for (let i = 0; i < words.length; i++) {
        const word = words[i];

        // Tách từ và dấu câu
        const punctuationMatch = word.match(/^([^\wÀ-ỹ]*)([\wÀ-ỹ]+)([^\wÀ-ỹ]*)$/);
        if (!punctuationMatch || word.includes(PLACEHOLDER_MARK)) {
            correctedWords.push(word);
            continue;
        }

        const [, prePunct, coreWord, postPunct] = punctuationMatch;
        let fixedCoreWord = coreWord;

        if (ROMAN_NUMERALS.test(coreWord)) {
            correctedWords.push(word);
            continue;
        }

        const isStartOfSentence = i === 0 || hasEndPunctuation(words[i - 1]) || isMarker(words[i - 1]);

        // Lỗi gõ Mixed Case: "KHông", "KHối" → về chữ thường
        if (isTypoMixedCase(coreWord)) {
            fixedCoreWord = coreWord.toLowerCase();
        }

        // Viết hoa đầu câu — chỉ với từ toàn chữ thường (tránh làm hỏng "iPad", biến x, số...)
        if (isStartOfSentence && /^\p{L}+$/u.test(fixedCoreWord) && fixedCoreWord === fixedCoreWord.toLowerCase()) {
            fixedCoreWord = fixedCoreWord.charAt(0).toUpperCase() + fixedCoreWord.slice(1);
        }

        correctedWords.push(prePunct + fixedCoreWord + postPunct);
    }

    return indent + correctedWords.join(' ');
}

/**
 * Chuẩn hóa viết hoa/thường cho văn bản tiếng Việt (bảo toàn công thức, mã, bảng, heading)
 */
export function fixVietnameseCapitalization(text: string): string {
    if (!text) return '';

    const protectedSegments: string[] = [];
    const masked = text.replace(PROTECTED_PATTERN, (segment) => {
        protectedSegments.push(segment);
        return placeholderFor(protectedSegments.length - 1);
    });

    let inCodeFence = false;
    const processed = masked.split('\n').map(line => {
        if (line.trim().startsWith('```')) {
            inCodeFence = !inCodeFence;
            return line;
        }
        return inCodeFence ? line : processLine(line);
    }).join('\n');

    return processed.replace(PLACEHOLDER_PATTERN, (_, index) => protectedSegments[Number(index)] ?? '');
}
