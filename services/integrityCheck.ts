/**
 * Kiểm tra liêm chính số liệu sau khi AI sinh nội dung.
 * Mọi con số thống kê (tỉ lệ %, phân số kiểu 31/45, ô số trong bảng) không tìm thấy trong
 * dữ liệu người dùng cung cấp đều được đánh dấu để giáo viên kiểm tra/thay bằng số liệu thật.
 */

export interface UnverifiedNumber {
  value: string;
  context: string;
}

export interface IntegrityReport {
  unverifiedNumbers: UnverifiedNumber[];
  placeholderCount: number;
}

const MAX_ISSUES = 50;

// Bỏ công thức LaTeX: số trong công thức toán là nội dung chuyên môn, không phải số liệu khảo sát
const stripMath = (text: string): string =>
  text.replace(/\$\$[\s\S]*?\$\$/g, ' ').replace(/\$[^$\n]+\$/g, ' ');

const normalizeNumber = (value: string): string =>
  value.replace(/\s+/g, '').replace(/%$/, '').replace(/,/g, '.').replace(/^0+(?=\d)/, '');

const PERCENT_PATTERN = /\d+(?:[.,]\d+)?\s?%/g;
const FRACTION_PATTERN = /(?<![\d/])(\d{1,4})\s?\/\s?(\d{1,4})(?![\d/])/g;
const NUMBER_PATTERN = /\d+(?:[.,]\d+)?/g;
const NUMERIC_CELL = /^[+-]?\d+(?:[.,]\d+)?\s?%?$/;

const isYearRange = (a: string, b: string) => Number(a) >= 1900 && Number(b) >= 1900;

// Tập số và phân số có trong dữ liệu nguồn (thông tin form, tài liệu tham khảo, yêu cầu người dùng)
const buildSourceIndex = (sources: string[]) => {
  const numbers = new Set<string>();
  const fractions = new Set<string>();
  const text = sources.filter(Boolean).join('\n');

  for (const match of text.matchAll(NUMBER_PATTERN)) {
    numbers.add(normalizeNumber(match[0]));
  }
  for (const match of text.matchAll(FRACTION_PATTERN)) {
    fractions.add(`${Number(match[1])}/${Number(match[2])}`);
  }
  return { numbers, fractions };
};

const getContext = (line: string, value: string): string => {
  const index = line.indexOf(value);
  const start = Math.max(0, index - 40);
  const end = Math.min(line.length, index + value.length + 40);
  return `${start > 0 ? '…' : ''}${line.slice(start, end).trim()}${end < line.length ? '…' : ''}`;
};

export const checkDataIntegrity = (document: string, sources: string[]): IntegrityReport => {
  const placeholderCount = (document.match(/\[(?:\.{3}|…)\]|\[cần[^\]\n]*\]/gi) || []).length;
  const { numbers, fractions } = buildSourceIndex(sources);
  const seen = new Set<string>();
  const unverifiedNumbers: UnverifiedNumber[] = [];

  const report = (value: string, line: string) => {
    const key = value.replace(/\s+/g, '');
    if (seen.has(key) || unverifiedNumbers.length >= MAX_ISSUES) return;
    seen.add(key);
    unverifiedNumbers.push({ value: value.trim(), context: getContext(line, value) });
  };

  for (const rawLine of stripMath(document).split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    for (const match of line.matchAll(PERCENT_PATTERN)) {
      if (!numbers.has(normalizeNumber(match[0]))) report(match[0], line);
    }

    for (const match of line.matchAll(FRACTION_PATTERN)) {
      const [whole, a, b] = match;
      if (isYearRange(a, b) || Number(b) === 0) continue;
      if (!fractions.has(`${Number(a)}/${Number(b)}`)) report(whole, line);
    }

    // Ô số trong bảng Markdown (bỏ cột đầu là tên tiêu chí)
    if (line.startsWith('|') && !/^\|[\s|:-]+\|?$/.test(line)) {
      const cells = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
      cells.slice(1).forEach(cell => {
        if (NUMERIC_CELL.test(cell) && !cell.includes('%') && !numbers.has(normalizeNumber(cell))) {
          report(cell, line);
        }
      });
    }
  }

  return { unverifiedNumbers, placeholderCount };
};
