/**
 * Phân bổ trang cho Phần II → III.4 — nguồn DUY NHẤT về số trang cho mọi prompt.
 * Tôn trọng số trang người dùng chọn (giới hạn trong khoảng hợp lý), mặc định 10 trang.
 */

export const DEFAULT_PAGE_LIMIT = 10;
export const MIN_PAGE_LIMIT = 3;
export const MAX_PAGE_LIMIT = 60;

// Tỉ trọng chuẩn: II 2 | III.1 4 | III.2 2 | III.3 1 | III.4 1 (tổng 10)
export const SECTION_WEIGHTS = { partII: 2, partIII_1: 4, partIII_2: 2, partIII_3: 1, partIII_4: 1 };
export type SectionKey = keyof typeof SECTION_WEIGHTS;

const WORDS_PER_PAGE = 350;
const CHARS_PER_PAGE = 2500;

export interface SectionAllocation {
  pages: number;
  words: number;
  chars: number;
}

export type PageAllocation = { totalPages: number; wordsPerPage: number; charsPerPage: number } & Record<SectionKey, SectionAllocation>;

export const computePageAllocation = (pageLimit: number | '' | undefined | null): PageAllocation => {
  const requested = typeof pageLimit === 'number' && pageLimit > 0 ? pageLimit : DEFAULT_PAGE_LIMIT;
  const pages = Math.min(MAX_PAGE_LIMIT, Math.max(MIN_PAGE_LIMIT, requested));
  const totalWeight = Object.values(SECTION_WEIGHTS).reduce((sum, w) => sum + w, 0);
  const keys = Object.keys(SECTION_WEIGHTS) as SectionKey[];

  // Làm tròn tới 0,5 trang, mỗi phần tối thiểu 0,5 trang
  const pageCounts = {} as Record<SectionKey, number>;
  keys.forEach(key => {
    pageCounts[key] = Math.max(0.5, Math.round((pages * SECTION_WEIGHTS[key] / totalWeight) * 2) / 2);
  });
  // Phần chênh lệch do làm tròn dồn vào III.1 (trái tim sáng kiến)
  const allocated = keys.reduce((sum, key) => sum + pageCounts[key], 0);
  pageCounts.partIII_1 = Math.max(0.5, pageCounts.partIII_1 + (pages - allocated));

  const result = { totalPages: pages, wordsPerPage: WORDS_PER_PAGE, charsPerPage: CHARS_PER_PAGE } as PageAllocation;
  keys.forEach(key => {
    result[key] = {
      pages: pageCounts[key],
      words: Math.round(pageCounts[key] * WORDS_PER_PAGE),
      chars: Math.round(pageCounts[key] * CHARS_PER_PAGE),
    };
  });
  return result;
};

export const formatPages = (pages: number) => pages.toLocaleString('vi-VN', { maximumFractionDigits: 1 });
