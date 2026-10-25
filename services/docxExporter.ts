/**
 * DOCX Exporter Service
 * Chuyển đổi Markdown sang file .docx theo đúng mẫu BẢN MÔ TẢ SÁNG KIẾN
 */

import { fixVietnameseCapitalization } from './textProcessor';
import { latexToDocxMath } from './latexToDocx';

import {
  Document,
  Packer,
  Paragraph,
  ParagraphChild,
  TextRun,
  HeadingLevel,
  AlignmentType,
  Table,
  TableRow,
  TableCell,
  BorderStyle,
  WidthType,
  LevelFormat,
  ShadingType,
  Footer,
  PageNumber,
} from 'docx';

interface ParsedElement {
  type: 'heading' | 'paragraph' | 'list' | 'table' | 'code' | 'math';
  level?: number;
  content: string;
  items?: string[];
  isOrdered?: boolean;
  rows?: string[][];
}

// UserInfo interface (simplified for export)
interface ExportUserInfo {
  topic: string;
  subject: string;
  level: string;
  grade: string;
  school: string;
  location: string;
  authorName: string;
  authorDob: string;
  authorPosition: string;
  authorPhone: string;
  coAuthorName: string;
  coAuthorDob: string;
  coAuthorPosition: string;
  coAuthorPhone: string;
  applicationUnit: string;
  applicationAddress: string;
  applicationPhone: string;
  fieldOfApplication: string;
}

/**
 * Lọc bỏ các lệnh điều hướng và hướng dẫn của AI khỏi nội dung xuất Word.
 * Tham khảo từ SKKNPROTHT2025-main/services/docxExporter.ts
 */
export function cleanMarkdownForExport(markdown: string): string {
  if (!markdown) return markdown;

  let cleaned = markdown;

  // 0. Sanitize HTML tags từ AI output
  cleaned = cleaned.replace(/<br\s*\/?>/gi, '\n');
  cleaned = cleaned.replace(/<\/?(p|div|span|b|i|em|strong|u|s|del|ins|mark|sub|sup|small|big|center|blockquote|pre|code|h[1-6])(\s[^>]*)?>/gi, '');

  // 1. Hộp thoại viền ngắn (┌─┐ ... └─┘) chứa lời nhắc của AI — không xoá khung nội dung khác
  cleaned = cleaned.replace(/┌─+┐(?:\n[^\n]*){0,8}?\n[^\n]*└─+┘/g, (box) =>
    /Đồng ý|Chỉnh sửa|CHỈNH SỬA|Lệnh|MENU|Bước\s+\d+\s*[:(].*(?:Chờ|Đang thực hiện)/.test(box) ? '' : box
  );

  // 2. Block MENU NAVIGATION - xóa từ 📱 MENU đến hết các dòng Bước liền kề
  cleaned = cleaned.replace(/📱\s*\**\s*MENU\s+NAVIGATION\s*\**[^\n]*(?:\n[^\n]*(?:Bước|•|-|\*|\s*$)[^\n]*)*/g, '');

  // 3. Dòng trạng thái Bước của menu điều hướng — CHỈ khi có nhãn trạng thái dạng (…)/viết hoa/emoji,
  //    tránh xoá nhầm bước giải pháp hợp lệ như "Bước 3: Hoàn thành sản phẩm và nộp báo cáo"
  cleaned = cleaned.replace(/^[^\n]*Bước\s+\d+[^\n]*(?:\((?:Đang thực hiện|Chờ lệnh|Đợi lệnh|Hoàn thành)\)|CHỜ LỆNH|ĐANG THỰC HIỆN|🔵)[^\n]*$/gm, '');

  // 3b. Dòng sót chứa trạng thái bước bị tách dòng
  cleaned = cleaned.replace(/^[^\n]*\(Đang thực hiện[^)]*\)[^\n]*$/gm, '');
  cleaned = cleaned.replace(/^[^\n]*\((?:Chờ|Chờ lệnh|Đợi lệnh|Hoàn thành)\)[^\n]*$/gm, '');

  // 4. Câu hỏi xác nhận / đề nghị tiếp tục từ AI (mọi dòng chứa ❓)
  cleaned = cleaned.replace(/^[^\n]*❓[^\n]*$/gm, '');
  cleaned = cleaned.replace(/^[^\n]*Bạn đã sẵn sàng để tôi[^\n]*$/gm, '');
  cleaned = cleaned.replace(/^[^\n]*Bạn muốn tôi tiếp tục[^\n]*$/gm, '');
  cleaned = cleaned.replace(/^[^\n]*Bạn có muốn tôi[^\n]*$/gm, '');

  // 5. Đoạn "Lệnh tiếp theo của bạn:" — chỉ xoá đến hết đoạn (dòng trống kế tiếp)
  cleaned = cleaned.replace(/^[^\n]*Lệnh tiếp theo của bạn:?[^\n]*(?:\n(?!\s*\n)[^\n]*)*/gm, '');

  // 6. Xác nhận / hộp thoại đồng ý
  cleaned = cleaned.replace(/^[^\n]*✅\s*Đồng ý[^\n]*$/gm, '');
  cleaned = cleaned.replace(/^[^\n]*✏️\s*Bạn có thể[^\n]*$/gm, '');
  cleaned = cleaned.replace(/^[^\n]*\*\*Nếu bạn đồng ý[^\n]*$/gm, '');
  cleaned = cleaned.replace(/^[^\n]*tiếp bằng nút\s*"Chỉnh sửa"[^\n]*$/gm, '');
  cleaned = cleaned.replace(/^[^\n]*nút\s*"Chỉnh sửa"[^\n]*$/gm, '');

  // 7. Kết thúc giải pháp và hướng dẫn copy
  cleaned = cleaned.replace(/✅\s*KẾT THÚC GIẢI PHÁP[^\n]*/gm, '');
  cleaned = cleaned.replace(/📋\s*HƯỚNG DẪN COPY[\s\S]*?(?:font chữ.*?cỡ chữ\)?|$)/g, '');

  // 8. Đường kẻ trang trí dài (━━━, ───, ═══)
  cleaned = cleaned.replace(/^[━─═]{5,}\s*$/gm, '');

  // 9. Dấu phân cách ---
  cleaned = cleaned.replace(/^\s*---\s*$/gm, '');

  // 10. Lệnh prompt sót "BẮT ĐẦU phản hồi bằng MENU NAVIGATION"
  cleaned = cleaned.replace(/^[^\n]*BẮT ĐẦU phản hồi bằng MENU NAVIGATION[^\n]*$/gm, '');

  // 11. Emoji rác đơn lẻ đầu dòng
  cleaned = cleaned.replace(/^\s*[📱🔵]\s*$/gmu, '');

  // 12. Các pattern AI phổ biến khác đứng riêng một dòng
  cleaned = cleaned.replace(/^[^\n]*(?:Tôi sẽ tiếp tục|Tôi sẽ triển khai tiếp)[^\n]*$/gm, '');

  // 13. Dòng metadata phụ lục batch "📋 BƯỚC n: ..." — chỉ xoá chính dòng đó
  cleaned = cleaned.replace(/^[^\n]*[📋📎]\s*BƯỚC\s+\d+\s*:[^\n]*$/gmu, '');

  // 14. Dòng separator giữa các batch
  cleaned = cleaned.replace(/^[^\n]*---\s*HẾT PHẦN\s+\d+\/\d+[^\n]*$/gm, '');
  cleaned = cleaned.replace(/^[^\n]*TIẾP TỤC PHẦN\s+\d+[^\n]*$/gm, '');

  // 15. Dòng "HOÀN THÀNH TẠO TÀI LIỆU PHỤ LỤC"
  cleaned = cleaned.replace(/^[^\n]*✅\s*HOÀN THÀNH TẠO TÀI LIỆU PHỤ LỤC[^\n]*$/gm, '');

  // 16. Dòng metadata batch đơn lẻ
  cleaned = cleaned.replace(/^[^\n]*📎\s*(?:NHIỆM VỤ|TIẾP TỤC TẠO PHỤ LỤC)[^\n]*$/gm, '');

  // 17. Dòng "Dựa trên DANH SÁCH PHỤ LỤC đã liệt kê..."
  cleaned = cleaned.replace(/^Dựa trên (?:DANH SÁCH PHỤ LỤC|NỘI DUNG SKKN)[^\n]*$/gm, '');

  // 18. Dòng "Danh sách này bao gồm..." (metadata phân tích)
  cleaned = cleaned.replace(/^Danh sách này bao gồm[^\n]*$/gm, '');

  // 19. Emoji trang trí đơn lẻ đầu dòng kèm text metadata
  cleaned = cleaned.replace(/^[^\n]*(?:📎|⚠️?)\s*(?:QUAN TRỌNG|LƯU Ý|CHỈ VIẾT)[^\n]*$/gmu, '');

  // 20. Dọn dẹp khoảng trắng thừa: 3+ dòng trống → 2 dòng trống
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n').trim();

  return cleaned;
}

const FONT = 'Times New Roman';
const SIZE_14 = 28; // 14pt
const SIZE_13 = 26; // 13pt
const SIZE_16 = 32; // 16pt
const LINE_SPACING = 276; // 1.15 line spacing (240 = single)

// Khổ A4 (twip), lề 2cm trên/dưới/phải, 3cm trái → vùng chữ rộng 11906 - 1134 - 1701 = 9071
const PAGE_A4 = { width: 11906, height: 16838 };
const PAGE_MARGIN = { top: 1134, right: 1134, bottom: 1134, left: 1701 };
const CONTENT_WIDTH = PAGE_A4.width - PAGE_MARGIN.left - PAGE_MARGIN.right;

const INLINE_MATH_PATTERN = /\$\$([^$]+?)\$\$|\$([^$\n]+?)\$/g;

/**
 * Parse inline formatting: công thức $...$ → công thức Word; phần chữ → bold/italic/code
 */
function parseInlineFormatting(text: string, defaultSize: number = SIZE_14): ParagraphChild[] {
  const children: ParagraphChild[] = [];
  let lastIndex = 0;
  for (const match of text.matchAll(INLINE_MATH_PATTERN)) {
    const index = match.index ?? 0;
    if (index > lastIndex) children.push(...parseTextFormatting(text.slice(lastIndex, index), defaultSize));
    children.push(latexToDocxMath(match[1] ?? match[2] ?? ''));
    lastIndex = index + match[0].length;
  }
  if (lastIndex < text.length) children.push(...parseTextFormatting(text.slice(lastIndex), defaultSize));
  return children.length > 0 ? children : [new TextRun({ text: '', font: FONT, size: defaultSize })];
}

function parseTextFormatting(text: string, defaultSize: number): TextRun[] {
  const runs: TextRun[] = [];
  // Remove emojis/icons from text for clean Word output
  // Ký tự nối (ZWJ, biến thể FE0x, keycap 20E3) để ngoài lớp ký tự, tránh ghép nhầm với ký tự đứng trước
  const cleanText = text.replace(/(?:[\u{1F300}-\u{1F9FF}\u{2600}-\u{27BF}\u{1F600}-\u{1F6FF}\u{E0020}-\u{E007F}━╔╗╚╝║┌┐└┘│─]|\u{FE0E}|\u{FE0F}|\u{200D}|\u{20E3})+/gu, '');
  if (!cleanText.trim()) return runs;

  const regex = /(\*\*|__)(.*?)\1|(\*|_)(.*?)\3|`([^`]+)`|([^*_`]+|[*_`])/g;
  let match;

  while ((match = regex.exec(cleanText)) !== null) {
    if (match[2]) {
      runs.push(new TextRun({ text: match[2], bold: true, font: FONT, size: defaultSize }));
    } else if (match[4]) {
      runs.push(new TextRun({ text: match[4], italics: true, font: FONT, size: defaultSize }));
    } else if (match[5]) {
      runs.push(new TextRun({ text: match[5], font: 'Consolas', size: SIZE_13 }));
    } else if (match[6]) {
      runs.push(new TextRun({ text: match[6], font: FONT, size: defaultSize }));
    }
  }

  if (runs.length === 0) {
    runs.push(new TextRun({ text: cleanText, font: FONT, size: defaultSize }));
  }

  return runs;
}

/**
 * Parse Markdown thành các elements
 */
export function parseMarkdown(markdown: string): ParsedElement[] {
  const lines = markdown.split('\n');
  const elements: ParsedElement[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i].trim();

    if (!line || line.match(/^[-━═─┌┐└┘│]+$/) || line.match(/^(?:🚨|⚠️?|✅|📌|📊|🚫|📝|🖼️?|💡)*$/u)) {
      i++;
      continue;
    }

    // Skip lines that are just decorative/prompt artifacts
    if (line.startsWith('━') || line.startsWith('╔') || line.startsWith('╚') || line.startsWith('┌') || line.startsWith('└')) {
      i++;
      continue;
    }

    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      elements.push({ type: 'heading', level: headingMatch[1].length, content: headingMatch[2] });
      i++;
      continue;
    }

    if (/^\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^\d+\.\s+/, ''));
        i++;
      }
      elements.push({ type: 'list', content: '', items, isOrdered: true });
      continue;
    }

    if (/^[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*+]\s+/, ''));
        i++;
      }
      elements.push({ type: 'list', content: '', items, isOrdered: false });
      continue;
    }

    // Công thức riêng dòng: $$...$$ trên một dòng hoặc khối $$ ... $$ nhiều dòng
    const singleLineMath = line.match(/^\$\$([\s\S]+)\$\$$/);
    if (singleLineMath) {
      elements.push({ type: 'math', content: singleLineMath[1] });
      i++;
      continue;
    }
    if (line === '$$') {
      const mathLines: string[] = [];
      i++;
      while (i < lines.length && lines[i].trim() !== '$$') {
        mathLines.push(lines[i].trim());
        i++;
      }
      i++;
      elements.push({ type: 'math', content: mathLines.join(' ') });
      continue;
    }

    // Bảng Markdown: chỉ nhận khi dòng bắt đầu bằng | (câu văn có ký tự | không bị coi là bảng)
    if (line.startsWith('|')) {
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        const rawRow = lines[i].trim();
        i++;
        // Bỏ dòng phân cách |---|:---:|
        if (/^\|[\s|:-]+\|?$/.test(rawRow)) continue;
        // Giữ ô rỗng để không lệch cột
        rows.push(rawRow.replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim()));
      }
      if (rows.length > 0) elements.push({ type: 'table', content: '', rows });
      continue;
    }

    if (line.startsWith('```')) {
      let codeContent = '';
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeContent += lines[i] + '\n';
        i++;
      }
      i++;
      elements.push({ type: 'code', content: codeContent.trim() });
      continue;
    }

    elements.push({ type: 'paragraph', content: line });
    i++;
  }

  return elements;
}

/**
 * Chuyển đổi parsed elements thành docx children
 */
function elementsToDocxChildren(elements: ParsedElement[], numberingConfig: any[]): any[] {
  const children: any[] = [];
  let listCounter = 0;

  for (const element of elements) {
    switch (element.type) {
      case 'heading': {
        const headingLevel = element.level === 1 ? HeadingLevel.HEADING_1 :
          element.level === 2 ? HeadingLevel.HEADING_2 :
            element.level === 3 ? HeadingLevel.HEADING_3 :
              HeadingLevel.HEADING_4;
        children.push(new Paragraph({
          heading: headingLevel,
          children: parseInlineFormatting(element.content),
          spacing: { before: 240, after: 120, line: LINE_SPACING }
        }));
        break;
      }

      case 'paragraph':
        children.push(new Paragraph({
          children: parseInlineFormatting(element.content),
          spacing: { after: 80, line: LINE_SPACING },
          alignment: AlignmentType.JUSTIFIED,
          indent: { firstLine: 720 } // Thụt đầu dòng chuẩn
        }));
        break;

      case 'list': {
        const refName = element.isOrdered ? `numbered-${listCounter}` : `bullet-${listCounter}`;
        numberingConfig.push({
          reference: refName,
          levels: [{
            level: 0,
            format: element.isOrdered ? LevelFormat.DECIMAL : LevelFormat.BULLET,
            text: element.isOrdered ? '%1.' : '•',
            alignment: AlignmentType.LEFT,
            style: { paragraph: { indent: { left: 720, hanging: 360 } } }
          }]
        });
        for (const item of element.items || []) {
          children.push(new Paragraph({
            numbering: { reference: refName, level: 0 },
            children: parseInlineFormatting(item),
            spacing: { after: 60, line: LINE_SPACING }
          }));
        }
        listCounter++;
        break;
      }

      case 'math':
        children.push(new Paragraph({
          alignment: AlignmentType.CENTER,
          children: [latexToDocxMath(element.content)],
          spacing: { before: 60, after: 100, line: LINE_SPACING }
        }));
        break;

      case 'table':
        if (element.rows && element.rows.length > 0) {
          const maxColCount = Math.max(...element.rows.map(row => row.length));
          const colWidth = Math.floor(CONTENT_WIDTH / maxColCount);
          const tableBorder = { style: BorderStyle.SINGLE, size: 1, color: '000000' };
          const cellBorders = { top: tableBorder, bottom: tableBorder, left: tableBorder, right: tableBorder };

          const tableRows = element.rows.map((row, rowIndex) => {
            const normalizedRow = [...row];
            while (normalizedRow.length < maxColCount) normalizedRow.push('');
            return new TableRow({
              tableHeader: rowIndex === 0,
              children: normalizedRow.map(cell =>
                new TableCell({
                  borders: cellBorders,
                  width: { size: colWidth, type: WidthType.DXA },
                  shading: rowIndex === 0 ? { fill: 'D5E8F0', type: ShadingType.CLEAR } : undefined,
                  children: [new Paragraph({
                    children: parseInlineFormatting(cell, SIZE_13),
                    alignment: AlignmentType.CENTER,
                    spacing: { before: 40, after: 40 }
                  })]
                })
              )
            });
          });

          children.push(new Table({ columnWidths: Array(maxColCount).fill(colWidth), rows: tableRows }));
          children.push(new Paragraph({ spacing: { after: 80 } })); // Space after table
        }
        break;

      case 'code': {
        const codeLines = element.content.split('\n');
        for (const codeLine of codeLines) {
          children.push(new Paragraph({
            children: [new TextRun({ text: codeLine, font: 'Consolas', size: 20 })],
            shading: { fill: 'F5F5F5' },
            spacing: { after: 0 }
          }));
        }
        children.push(new Paragraph({ spacing: { after: 80 } }));
        break;
      }
    }
  }

  return children;
}

/**
 * Tạo dòng thông tin có nhãn + dấu chấm
 */
function createInfoLine(label: string, value: string, indent: number = 720): Paragraph {
  return new Paragraph({
    children: [
      new TextRun({ text: `${label}: `, font: FONT, size: SIZE_14 }),
      new TextRun({ text: value || '............................................................', font: FONT, size: SIZE_14, italics: !value }),
    ],
    spacing: { after: 60, line: LINE_SPACING },
    indent: { left: indent }
  });
}

/**
 * Tạo Phần I: THÔNG TIN CHUNG VỀ SÁNG KIẾN
 */
function buildPartI(userInfo: ExportUserInfo): Paragraph[] {
  const paragraphs: Paragraph[] = [];

  // I. THÔNG TIN CHUNG VỀ SÁNG KIẾN
  paragraphs.push(new Paragraph({
    children: [new TextRun({ text: 'I. THÔNG TIN CHUNG VỀ SÁNG KIẾN', bold: true, font: FONT, size: SIZE_14 })],
    spacing: { before: 200, after: 120, line: LINE_SPACING }
  }));

  // 1. Tên sáng kiến
  paragraphs.push(new Paragraph({
    children: [
      new TextRun({ text: '1. Tên sáng kiến: ', bold: true, font: FONT, size: SIZE_14 }),
      new TextRun({ text: userInfo.topic || '...', font: FONT, size: SIZE_14 }),
    ],
    spacing: { after: 80, line: LINE_SPACING },
    indent: { firstLine: 360 }
  }));

  // 2. Lĩnh vực áp dụng sáng kiến
  paragraphs.push(new Paragraph({
    children: [
      new TextRun({ text: '2. Lĩnh vực áp dụng sáng kiến: ', bold: true, font: FONT, size: SIZE_14 }),
      new TextRun({ text: userInfo.fieldOfApplication || userInfo.subject || '...', font: FONT, size: SIZE_14 }),
    ],
    spacing: { after: 40, line: LINE_SPACING },
    indent: { firstLine: 360 }
  }));
  paragraphs.push(new Paragraph({
    children: [new TextRun({
      text: '(đề nghị ghi rõ lĩnh vực: cải cách hành chính, kinh tế - xã hội, kỹ thuật, công tác xây dựng đảng, đoàn thể )',
      font: FONT, size: SIZE_14, italics: true
    })],
    spacing: { after: 80, line: LINE_SPACING },
    indent: { firstLine: 360 }
  }));

  // 3. Tác giả
  paragraphs.push(new Paragraph({
    children: [new TextRun({ text: '3. Tác giả:', bold: true, font: FONT, size: SIZE_14 })],
    spacing: { after: 60, line: LINE_SPACING },
    indent: { firstLine: 360 }
  }));
  paragraphs.push(createInfoLine('Họ và tên', userInfo.authorName));
  paragraphs.push(createInfoLine('Ngày tháng/năm sinh', userInfo.authorDob));
  paragraphs.push(createInfoLine('Chức vụ, đơn vị công tác', userInfo.authorPosition));
  paragraphs.push(createInfoLine('Điện thoại', userInfo.authorPhone));

  // 4. Đồng tác giả
  paragraphs.push(new Paragraph({
    children: [new TextRun({ text: '4. Đồng tác giả ', bold: true, font: FONT, size: SIZE_14 }),
    new TextRun({ text: '(nếu có):', font: FONT, size: SIZE_14 })],
    spacing: { after: 60, line: LINE_SPACING },
    indent: { firstLine: 360 }
  }));
  if (userInfo.coAuthorName) {
    paragraphs.push(createInfoLine('Họ và tên', userInfo.coAuthorName));
    paragraphs.push(createInfoLine('Ngày tháng/năm sinh', userInfo.coAuthorDob));
    paragraphs.push(createInfoLine('Chức vụ, đơn vị công tác', userInfo.coAuthorPosition));
    paragraphs.push(createInfoLine('Điện thoại', userInfo.coAuthorPhone));
  } else {
    paragraphs.push(createInfoLine('Họ và tên', ''));
    paragraphs.push(createInfoLine('Ngày tháng/năm sinh', ''));
    paragraphs.push(createInfoLine('Chức vụ, đơn vị công tác', ''));
    paragraphs.push(createInfoLine('Điện thoại', ''));
  }

  // 5. Đơn vị áp dụng sáng kiến
  paragraphs.push(new Paragraph({
    children: [new TextRun({ text: '5. Đơn vị áp dụng sáng kiến:', bold: true, font: FONT, size: SIZE_14 })],
    spacing: { after: 60, line: LINE_SPACING },
    indent: { firstLine: 360 }
  }));
  paragraphs.push(createInfoLine('Tên đơn vị', userInfo.applicationUnit || userInfo.school));
  paragraphs.push(createInfoLine('Địa chỉ', userInfo.applicationAddress || userInfo.location));
  paragraphs.push(createInfoLine('Điện thoại', userInfo.applicationPhone));

  return paragraphs;
}

/**
 * Tạo khối chữ ký cuối văn bản
 */
function buildSignatureBlock(userInfo: ExportUserInfo): Paragraph[] {
  const paragraphs: Paragraph[] = [];
  const noBorder = { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' };
  const noBorders = { top: noBorder, bottom: noBorder, left: noBorder, right: noBorder };

  // Spacer
  paragraphs.push(new Paragraph({ spacing: { before: 400 } }));

  // Bảng 2 cột: CƠ QUAN ĐƠN VỊ | TÁC GIẢ SÁNG KIẾN
  paragraphs.push(new Paragraph({ spacing: { after: 0 } })); // placeholder

  const halfWidth = Math.floor(CONTENT_WIDTH / 2);
  const signatureTable = new Table({
    columnWidths: [halfWidth, halfWidth],
    rows: [
      // Row 1: Headers
      new TableRow({
        children: [
          new TableCell({
            borders: noBorders,
            width: { size: halfWidth, type: WidthType.DXA },
            children: [
              new Paragraph({
                alignment: AlignmentType.CENTER,
                children: [new TextRun({ text: 'CƠ QUAN ĐƠN VỊ', bold: true, font: FONT, size: SIZE_14 })],
                spacing: { after: 0 }
              }),
              new Paragraph({
                alignment: AlignmentType.CENTER,
                children: [new TextRun({ text: 'ÁP DỤNG SÁNG KIẾN', bold: true, font: FONT, size: SIZE_14 })],
                spacing: { after: 80 }
              }),
            ]
          }),
          new TableCell({
            borders: noBorders,
            width: { size: halfWidth, type: WidthType.DXA },
            children: [
              new Paragraph({
                alignment: AlignmentType.CENTER,
                children: [new TextRun({ text: 'TÁC GIẢ SÁNG KIẾN', bold: true, font: FONT, size: SIZE_14 })],
                spacing: { after: 0 }
              }),
              new Paragraph({
                alignment: AlignmentType.CENTER,
                children: [new TextRun({ text: '(Ghi rõ họ và tên, ký tên)', font: FONT, size: SIZE_14, italics: true })],
                spacing: { after: 80 }
              }),
            ]
          }),
        ]
      }),
      // Row 2: Content
      new TableRow({
        children: [
          new TableCell({
            borders: noBorders,
            width: { size: halfWidth, type: WidthType.DXA },
            children: [
              new Paragraph({
                children: [new TextRun({ text: 'Xác nhận sáng kiến đã được áp dụng', font: FONT, size: SIZE_14 })],
                spacing: { after: 20 }
              }),
              new Paragraph({
                children: [new TextRun({ text: '(hoặc áp dụng thử) từ ...ngày đến ..........', font: FONT, size: SIZE_14 })],
                spacing: { after: 20 }
              }),
              new Paragraph({
                children: [new TextRun({ text: 'Ngày...... và mang lại hiệu quả thực', font: FONT, size: SIZE_14 })],
                spacing: { after: 20 }
              }),
              new Paragraph({
                children: [new TextRun({ text: 'hiện tại......... theo đúng như các nội', font: FONT, size: SIZE_14 })],
                spacing: { after: 20 }
              }),
              new Paragraph({
                children: [new TextRun({ text: 'dung đã nêu trong thuyết minh.', font: FONT, size: SIZE_14 })],
                spacing: { after: 120 }
              }),
              new Paragraph({
                alignment: AlignmentType.CENTER,
                children: [new TextRun({ text: '(Ký tên, đóng dấu)', font: FONT, size: SIZE_14, italics: true })],
                spacing: { after: 200 }
              }),
            ]
          }),
          new TableCell({
            borders: noBorders,
            width: { size: halfWidth, type: WidthType.DXA },
            children: [
              // Khoảng trống cho chữ ký tác giả
              new Paragraph({ spacing: { after: 200 } }),
              new Paragraph({ spacing: { after: 200 } }),
              new Paragraph({ spacing: { after: 200 } }),
              new Paragraph({
                alignment: AlignmentType.CENTER,
                children: [new TextRun({ text: userInfo.authorName || '......................', font: FONT, size: SIZE_14 })],
                spacing: { after: 120 }
              }),
              // Đồng tác giả
              new Paragraph({ spacing: { before: 200, after: 0 } }),
              new Paragraph({
                alignment: AlignmentType.CENTER,
                children: [new TextRun({ text: 'ĐỒNG TÁC GIẢ SÁNG KIẾN (nếu có)', bold: true, font: FONT, size: SIZE_14 })],
                spacing: { after: 0 }
              }),
              new Paragraph({
                alignment: AlignmentType.CENTER,
                children: [new TextRun({ text: '(Ghi rõ họ và tên, ký tên)', font: FONT, size: SIZE_14, italics: true })],
                spacing: { after: 200 }
              }),
              new Paragraph({
                alignment: AlignmentType.CENTER,
                children: [new TextRun({ text: userInfo.coAuthorName || '......................', font: FONT, size: SIZE_14 })],
                spacing: { after: 0 }
              }),
            ]
          }),
        ]
      }),
    ]
  });

  paragraphs.push(signatureTable as any);

  return paragraphs;
}

/**
 * Xuất SKKN sang file .docx theo đúng mẫu BẢN MÔ TẢ SÁNG KIẾN
 */
/**
 * Nếu AI vẫn tự viết Phần I ở đầu nội dung thì bỏ đi (Phần I đã dựng từ form).
 * Nhận cả tiêu đề dạng heading "#" lẫn dạng in đậm "**...**"; chỉ cắt khi tìm thấy tiêu đề Phần II phía sau.
 */
export function removeLeadingPartI(markdown: string): string {
  const partIHeading = /^\s*(?:#{1,4}\s*|\*\*\s*)(?:PHẦN\s+I\b|I\.\s*THÔNG TIN CHUNG)/i;
  if (!partIHeading.test(markdown)) return markdown;
  const partIIIndex = markdown.search(/^\s*(?:#{1,4}\s*|\*\*\s*)(?:PHẦN\s+II\b|II\.)/im);
  return partIIIndex > 0 ? markdown.slice(partIIIndex).trimStart() : markdown;
}

const buildPageFooter = () => new Footer({
  children: [new Paragraph({
    alignment: AlignmentType.CENTER,
    children: [new TextRun({ children: [PageNumber.CURRENT], font: FONT, size: SIZE_13 })]
  })]
});

const SECTION_PAGE_PROPERTIES = {
  page: {
    size: PAGE_A4,
    margin: PAGE_MARGIN // 2cm trên/dưới/phải, 3cm trái
  }
};

async function downloadDocx(doc: Document, filename: string) {
  const blob = await Packer.toBlob(doc);
  const url = window.URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.URL.revokeObjectURL(url);
}

/**
 * Xuất SKKN sang file .docx theo đúng mẫu BẢN MÔ TẢ SÁNG KIẾN.
 * markdown: nội dung Phần II → III.4 (Phần I được dựng từ thông tin form).
 */
export async function exportSKKNToDocx(markdown: string, userInfo: ExportUserInfo, filename: string): Promise<void> {
  // Lọc bỏ lệnh AI trước khi xử lý
  let cleanedMarkdown = removeLeadingPartI(cleanMarkdownForExport(markdown));
  // Chuẩn hóa viết hoa/thường tiếng Việt (chế độ thận trọng, bỏ qua công thức)
  cleanedMarkdown = fixVietnameseCapitalization(cleanedMarkdown);

  const elements = parseMarkdown(cleanedMarkdown);
  const numberingConfig: any[] = [];
  const contentChildren = elementsToDocxChildren(elements, numberingConfig);

  // Build full document
  const allChildren: any[] = [];

  // === TIÊU ĐỀ ===
  allChildren.push(new Paragraph({
    alignment: AlignmentType.CENTER,
    children: [new TextRun({ text: 'BẢN MÔ TẢ SÁNG KIẾN', bold: true, font: FONT, size: SIZE_16 })],
    spacing: { after: 40, line: LINE_SPACING }
  }));
  allChildren.push(new Paragraph({
    alignment: AlignmentType.CENTER,
    children: [new TextRun({ text: '(Toàn bộ bản mô tả sáng kiến viết từ 8-12 trang)', font: FONT, size: SIZE_14, italics: true })],
    spacing: { after: 200, line: LINE_SPACING }
  }));

  // === PHẦN I: THÔNG TIN CHUNG ===
  allChildren.push(...buildPartI(userInfo));

  // === NỘI DUNG AI (Phần II → III.4) ===
  allChildren.push(...contentChildren);

  // === KHỐI CHỮ KÝ ===
  allChildren.push(...buildSignatureBlock(userInfo));

  const doc = new Document({
    styles: {
      default: {
        document: {
          run: { font: FONT, size: SIZE_14 }
        }
      },
      paragraphStyles: [
        {
          id: 'Heading1', name: 'Heading 1', basedOn: 'Normal', next: 'Normal', quickFormat: true,
          run: { size: SIZE_14, bold: true, font: FONT },
          paragraph: { spacing: { before: 240, after: 120 } }
        },
        {
          id: 'Heading2', name: 'Heading 2', basedOn: 'Normal', next: 'Normal', quickFormat: true,
          run: { size: SIZE_14, bold: true, font: FONT },
          paragraph: { spacing: { before: 200, after: 100 } }
        },
        {
          id: 'Heading3', name: 'Heading 3', basedOn: 'Normal', next: 'Normal', quickFormat: true,
          run: { size: SIZE_14, bold: true, font: FONT, italics: true },
          paragraph: { spacing: { before: 160, after: 80 } }
        }
      ]
    },
    numbering: { config: numberingConfig },
    sections: [{
      properties: SECTION_PAGE_PROPERTIES,
      footers: { default: buildPageFooter() },
      children: allChildren
    }]
  });

  await downloadDocx(doc, filename);
}

/**
 * Xuất Markdown sang file .docx (backward compatible - dùng cho phụ lục)
 */
export async function exportMarkdownToDocx(markdown: string, filename: string): Promise<void> {
  // Lọc bỏ lệnh AI trước khi xử lý
  const cleanedMarkdown = cleanMarkdownForExport(markdown);
  const elements = parseMarkdown(cleanedMarkdown);
  const numberingConfig: any[] = [];
  const children = elementsToDocxChildren(elements, numberingConfig);

  const doc = new Document({
    styles: {
      default: {
        document: { run: { font: FONT, size: SIZE_14 } }
      },
      paragraphStyles: [
        { id: 'Heading1', name: 'Heading 1', basedOn: 'Normal', next: 'Normal', quickFormat: true, run: { size: SIZE_16, bold: true, font: FONT }, paragraph: { spacing: { before: 240, after: 120 } } },
        { id: 'Heading2', name: 'Heading 2', basedOn: 'Normal', next: 'Normal', quickFormat: true, run: { size: SIZE_14, bold: true, font: FONT }, paragraph: { spacing: { before: 200, after: 100 } } },
        { id: 'Heading3', name: 'Heading 3', basedOn: 'Normal', next: 'Normal', quickFormat: true, run: { size: SIZE_14, bold: true, font: FONT }, paragraph: { spacing: { before: 160, after: 80 } } },
      ]
    },
    numbering: { config: numberingConfig },
    sections: [{
      properties: SECTION_PAGE_PROPERTIES,
      footers: { default: buildPageFooter() },
      children
    }]
  });

  await downloadDocx(doc, filename);
}
