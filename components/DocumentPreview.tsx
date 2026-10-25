import React, { useEffect, useState, useRef } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { Edit, Save, X, FileText } from 'lucide-react';
import { fixVietnameseCapitalization } from '../services/textProcessor';

const splitTableRow = (row: string): string[] =>
  row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());

/**
 * Lightweight: Chỉ hiển thị phần cuối document khi đang streaming
 * Tránh ReactMarkdown parse lại 15,000+ ký tự mỗi chunk
 */
function StreamingPreview({ content }: { content: string }) {
  const bottomRef = useRef<HTMLDivElement>(null);

  // Chỉ lấy ~4000 ký tự cuối để render nhẹ
  const TAIL_SIZE = 4000;
  const hasTruncated = content.length > TAIL_SIZE;
  const visibleContent = hasTruncated ? content.slice(-TAIL_SIZE) : content;

  // Auto-scroll xuống cuối
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'auto' });
  }, [visibleContent]);

  return (
    <div className="h-full overflow-y-auto max-h-[calc(100vh-140px)] custom-scrollbar p-8 md:p-12">
      <article className="prose prose-sky prose-lg max-w-none text-gray-900 pb-12">
        {hasTruncated && (
          <div className="text-center text-gray-400 text-sm mb-4 py-2 border-b border-dashed border-gray-200">
            ⬆️ Nội dung phía trên ({Math.round((content.length - TAIL_SIZE) / 1000)}k ký tự) sẽ hiển thị đầy đủ sau khi viết xong
          </div>
        )}
        {/* Render plain text với basic formatting + bảng kẻ trực quan */}
        <div className="whitespace-pre-wrap font-serif text-base leading-relaxed">
          {(() => {
            const lines = visibleContent.split('\n');
            const elements: React.ReactNode[] = [];
            let i = 0;
            let hasOutlineConfirmation = false;

            while (i < lines.length) {
              const trimmed = lines[i].trim();

              // Lọc bỏ bảng viền ASCII (┌─┐│└─┘━═) và đường kẻ trang trí dài
              if (/^[┌┐└┘│─━═╔╗╚╝║\s]+$/.test(trimmed) && trimmed.length >= 3) {
                // Detect nếu là hộp thoại đồng ý dàn ý
                if (trimmed.includes('Đồng ý') || trimmed.includes('Chỉnh sửa') || trimmed.includes('CHỈNH SỬA')) {
                  hasOutlineConfirmation = true;
                }
                i++;
                continue;
              }
              // Lọc dòng hộp thoại có nội dung (│ text │)
              if (/^[│║]/.test(trimmed) && /[│║]$/.test(trimmed)) {
                if (trimmed.includes('Đồng ý') || trimmed.includes('Chỉnh sửa') || trimmed.includes('CHỈNH SỬA')) {
                  hasOutlineConfirmation = true;
                }
                i++;
                continue;
              }
              // Lọc đường kẻ trang trí dài (━━━━, ─────, ═════)
              if (/^[━─═]{5,}/.test(trimmed)) {
                i++;
                continue;
              }
              // Lọc dòng text đồng ý / chỉnh sửa đứng riêng
              if (/^\s*(?:✅|✏️?)\s*(Đồng ý dàn ý|Bạn có thể\s*CHỈNH SỬA|Bạn có thể chỉnh sửa)/iu.test(trimmed)) {
                hasOutlineConfirmation = true;
                i++;
                continue;
              }
              if (/tiếp bằng nút\s*"Chỉnh sửa"/i.test(trimmed) || /nút\s*"Chỉnh sửa"/i.test(trimmed)) {
                hasOutlineConfirmation = true;
                i++;
                continue;
              }

              // Nhóm các dòng bảng liên tiếp → render HTML table
              if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
                const tableRows: string[][] = [];
                while (i < lines.length && lines[i].trim().startsWith('|')) {
                  const row = lines[i].trim();
                  // Bỏ dòng separator (|---|---|)
                  if (/^\|[\s\-:]+\|/.test(row) && row.replace(/[\s|\-:]/g, '').length === 0) {
                    i++;
                    continue;
                  }
                  // Giữ ô rỗng để không lệch cột; chỉ bỏ phần trước | đầu và sau | cuối
                  const cells = splitTableRow(row);
                  if (cells.some(c => c)) tableRows.push(cells);
                  i++;
                }
                if (tableRows.length > 0) {
                  elements.push(
                    <div key={`table-${i}`} className="my-3 overflow-x-auto">
                      <table className="w-full border-collapse border border-gray-400 text-sm">
                        <tbody>
                        {tableRows.map((row, ri) => (
                          <tr key={ri} className={ri === 0 ? 'bg-sky-100 font-semibold' : ri % 2 === 0 ? 'bg-gray-50' : ''}>
                            {row.map((cell, ci) => (
                              ri === 0 ? (
                                <th key={ci} className="border border-gray-400 px-3 py-2 text-left">{cell}</th>
                              ) : (
                                <td key={ci} className="border border-gray-400 px-3 py-2">{cell}</td>
                              )
                            ))}
                          </tr>
                        ))}
                        </tbody>
                      </table>
                    </div>
                  );
                }
                continue;
              }

              // Headings
              if (trimmed.startsWith('### ')) { elements.push(<h3 key={i} className="font-bold text-lg mt-4 mb-2">{trimmed.slice(4)}</h3>); i++; continue; }
              if (trimmed.startsWith('## ')) { elements.push(<h2 key={i} className="font-bold text-xl mt-5 mb-2">{trimmed.slice(3)}</h2>); i++; continue; }
              if (trimmed.startsWith('# ')) { elements.push(<h1 key={i} className="font-bold text-2xl mt-6 mb-3">{trimmed.slice(2)}</h1>); i++; continue; }
              // Separator
              if (trimmed === '---' || trimmed === '***') { elements.push(<hr key={i} className="my-4" />); i++; continue; }
              // Bold markers
              if (trimmed.startsWith('**') && trimmed.endsWith('**')) { elements.push(<p key={i} className="font-bold my-1">{trimmed.slice(2, -2)}</p>); i++; continue; }
              // List items
              if (trimmed.startsWith('- ') || trimmed.startsWith('• ')) { elements.push(<p key={i} className="ml-4 my-0.5">• {trimmed.slice(2)}</p>); i++; continue; }
              if (/^\d+\.\s/.test(trimmed)) { elements.push(<p key={i} className="ml-4 my-0.5">{trimmed}</p>); i++; continue; }
              // Empty line
              if (!trimmed) { elements.push(<div key={i} className="h-2" />); i++; continue; }
              // Normal text
              elements.push(<p key={i} className="my-0.5">{trimmed}</p>);
              i++;
            }

            // Render card đồng ý dàn ý đẹp thay cho bảng viền ASCII
            if (hasOutlineConfirmation || visibleContent.includes('Đồng ý dàn ý')) {
              elements.push(
                <div key="outline-confirm-card" className="mt-6 mx-auto max-w-lg">
                  <div className="bg-gradient-to-r from-emerald-50 to-sky-50 border-2 border-emerald-200 rounded-xl p-5 shadow-sm">
                    <div className="flex items-center gap-3 mb-3">
                      <span className="text-2xl">✅</span>
                      <span className="font-bold text-emerald-800 text-lg">Đồng ý dàn ý này?</span>
                    </div>
                    <p className="text-gray-600 text-sm leading-relaxed">
                      ✏️ Bạn có thể <strong className="text-sky-700">chỉnh sửa trực tiếp</strong> bằng nút{' '}
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 bg-sky-100 text-sky-700 rounded font-semibold text-xs">
                        ✏️ Chỉnh sửa dàn ý
                      </span>{' '}
                      ở phía trên, hoặc nhập yêu cầu để AI viết lại ở panel bên trái.
                    </p>
                  </div>
                </div>
              );
            }

            return elements;
          })()}
        </div>
        <div className="flex items-center gap-2 mt-4 text-green-600 animate-pulse">
          <div className="w-2 h-2 bg-green-500 rounded-full animate-bounce" />
          <span className="text-sm font-medium">Đang viết...</span>
        </div>
        <div ref={bottomRef} />
      </article>
    </div>
  );
}

/**
 * Format content để đảm bảo xuống dòng đúng cách
 * BẢO TOÀN các bảng markdown (|...|)
 */
function formatContent(text: string): string {
  if (!text) return text;

  // Lọc bỏ đường kẻ trang trí dài và bảng viền ASCII trước khi format
  let cleanedText = text;
  // Đường kẻ trang trí (━━━, ─────, ═════)
  cleanedText = cleanedText.replace(/^[━─═]{5,}\s*$/gm, '');
  // Hộp thoại viền (┌─┐ ... └─┘) — chỉ xoá hộp ngắn chứa lời nhắc xác nhận, không xoá khung nội dung khác
  cleanedText = cleanedText.replace(/┌─+┐(?:\n[^\n]*){0,8}?\n[^\n]*└─+┘/g, (box) =>
    /Đồng ý|Chỉnh sửa|CHỈNH SỬA/.test(box) ? '' : box
  );
  // Dòng viền đơn lẻ
  cleanedText = cleanedText.replace(/^[┌┐└┘│─━═╔╗╚╝║\s]+$/gm, '');
  // Xác nhận / hộp thoại đồng ý
  cleanedText = cleanedText.replace(/^[^\n]*✅\s*Đồng ý[^\n]*$/gm, '');
  cleanedText = cleanedText.replace(/^[^\n]*✏️\s*Bạn có thể[^\n]*$/gm, '');
  cleanedText = cleanedText.replace(/^[^\n]*tiếp bằng nút\s*"Chỉnh sửa"[^\n]*$/gm, '');
  // Dọn khoảng trắng thừa
  cleanedText = cleanedText.replace(/\n{3,}/g, '\n\n');

  const lines = cleanedText.split('\n');
  const processedLines: string[] = [];
  let inTable = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmedLine = line.trim();
    const isTableLine = /^\|.*\|$/.test(trimmedLine) || /^\|[\s\-:]+\|/.test(trimmedLine);

    if (isTableLine) {
      if (!inTable) {
        if (processedLines.length > 0) {
          const lastLine = processedLines[processedLines.length - 1];
          if (lastLine && lastLine.trim() !== '') processedLines.push('');
        }
        inTable = true;
      }
      processedLines.push(line);
    } else {
      if (inTable) {
        inTable = false;
        if (trimmedLine !== '') processedLines.push('');
      }
      processedLines.push(line);
    }
  }

  const formatted = processedLines.join('\n');

  const segments: { isTable: boolean; content: string }[] = [];
  const tablePattern = /((?:^[ \t]*\|.*\|[ \t]*$[\r\n]*)+)/gm;
  let lastIndex = 0;
  let match;

  while ((match = tablePattern.exec(formatted)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ isTable: false, content: formatted.slice(lastIndex, match.index) });
    }
    segments.push({ isTable: true, content: match[1] });
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < formatted.length) {
    segments.push({ isTable: false, content: formatted.slice(lastIndex) });
  }
  if (segments.length === 0) {
    segments.push({ isTable: false, content: formatted });
  }

  const result = segments.map(segment => {
    if (segment.isTable) return segment.content;

    // Chỉ tách dòng khi nhãn bước/trạm/gạch đầu dòng đứng SAU dấu kết câu — không bẻ câu giữa đoạn
    // (ví dụ "...năm 2024. Thực tế" hay "thực hiện qua Bước 2: ..." phải giữ nguyên)
    let content = segment.content;
    content = content.replace(/([.!?:;])[ \t]+((?:•\s*)?Bước\s+\d+\s*:)/g, '$1\n\n$2');
    content = content.replace(/([.!?:;])[ \t]+(Trạm\s+\d+\s*:)/g, '$1\n\n$2');
    content = content.replace(/([.!?:;])[ \t]+•\s+/g, '$1\n\n• ');
    content = content.replace(/\n{4,}/g, '\n\n\n');
    return content;
  }).join('');

  return result;
}

interface Props {
  content: string;
  onUpdate?: (newContent: string) => void;
  isEditable?: boolean;
  isStreaming?: boolean;
}

export const DocumentPreview: React.FC<Props> = ({ content, onUpdate, isEditable = false, isStreaming = false }) => {
  const [isEditing, setIsEditing] = useState(false);
  const [tempContent, setTempContent] = useState(content);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  const handleSave = () => {
    if (onUpdate) onUpdate(tempContent);
    setIsEditing(false);
  };

  const handleCancel = () => {
    setTempContent(content);
    setIsEditing(false);
  };

  const toggleEdit = () => {
    if (isEditing) {
      handleCancel();
    } else {
      // Bắt đầu sửa từ nội dung mới nhất
      setTempContent(content);
      setIsEditing(true);
      setTimeout(() => {
        if (textareaRef.current) {
          textareaRef.current.focus();
          textareaRef.current.scrollTop = textareaRef.current.scrollHeight;
        }
      }, 100);
    }
  };

  // Format + chuẩn hóa viết hoa khi KHÔNG streaming
  // Dùng debounce thay vì useMemo để tránh block main thread trên document lớn (>30KB)
  // Khi streaming, StreamingPreview hiển thị trực tiếp nên không cần format.
  const [formatted, setFormatted] = useState<{ source: string; text: string }>({ source: '', text: '' });

  useEffect(() => {
    if (isStreaming) return;
    // Debounce 100ms: cho phép main thread render trước, xử lý formatting sau
    const timer = setTimeout(() => {
      setFormatted({ source: content, text: fixVietnameseCapitalization(formatContent(content)) });
    }, 100);
    return () => clearTimeout(timer);
  }, [content, isStreaming]);

  // Bản format cũ không còn khớp nội dung → tạm hiện nội dung gốc cho tới khi format xong
  const formattedContent = formatted.source === content ? formatted.text : content;

  return (
    <div className="bg-white shadow-xl rounded-xl border border-gray-200 min-h-[600px] h-full overflow-hidden flex flex-col relative">
      {/* Header */}
      <div className="bg-gray-50 border-b border-gray-200 px-6 py-3 flex justify-between items-center flex-shrink-0 z-10">
        <div className="flex items-center space-x-3">
          <div className="flex space-x-2">
            <div className="w-3 h-3 rounded-full bg-red-400"></div>
            <div className="w-3 h-3 rounded-full bg-yellow-400"></div>
            <div className="w-3 h-3 rounded-full bg-green-400"></div>
          </div>
          <span className="text-gray-500 text-sm font-medium flex items-center gap-2">
            <FileText size={14} />
            Bản thảo SKKN.docx
            {isStreaming && <span className="text-green-600 animate-pulse text-xs ml-2">● Đang viết</span>}
          </span>
        </div>
      </div>

      {/* Nút Chỉnh sửa - chính giữa, nổi bật, không bị che */}
      {isEditable && !isStreaming && (
        <div className="flex justify-center py-2 bg-sky-50/80 border-b border-sky-100 z-20">
          {isEditing ? (
            <div className="flex gap-3">
              <button
                onClick={handleCancel}
                className="flex items-center gap-1.5 px-4 py-2 text-sm font-medium text-gray-600 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 transition-colors shadow-sm"
              >
                <X size={15} /> Hủy
              </button>
              <button
                onClick={handleSave}
                className="flex items-center gap-1.5 px-5 py-2 text-sm font-semibold text-white bg-green-600 border border-transparent rounded-lg hover:bg-green-700 transition-colors shadow-md"
              >
                <Save size={15} /> Lưu thay đổi
              </button>
            </div>
          ) : (
            <button
              onClick={toggleEdit}
              className="flex items-center gap-1.5 px-5 py-2 text-sm font-semibold text-sky-700 bg-white border-2 border-sky-300 rounded-lg hover:bg-sky-100 hover:border-sky-400 transition-all shadow-sm"
            >
              <Edit size={15} /> ✏️ Chỉnh sửa dàn ý
            </button>
          )}
        </div>
      )}

      {/* Content Area */}
      <div className="flex-1 overflow-hidden relative">
        {isEditing ? (
          <textarea
            ref={textareaRef}
            value={tempContent}
            onChange={(e) => setTempContent(e.target.value)}
            className="w-full h-full p-8 md:p-12 resize-none focus:outline-none font-mono text-sm leading-relaxed text-gray-800 bg-gray-50 overflow-y-auto custom-scrollbar"
            placeholder="Nhập nội dung tại đây..."
            spellCheck={false}
          />
        ) : isStreaming ? (
          /* Khi streaming: dùng lightweight renderer - KHÔNG dùng ReactMarkdown */
          <StreamingPreview content={content} />
        ) : (
          /* Khi xong: full ReactMarkdown render */
          <div className="h-full overflow-y-auto max-h-[calc(100vh-140px)] custom-scrollbar p-8 md:p-12">
            {content ? (
              <article className="prose prose-sky prose-lg max-w-none text-gray-900 pb-12">
                <ReactMarkdown
                  remarkPlugins={[remarkGfm, remarkMath]}
                  rehypePlugins={[rehypeKatex]}
                >
                  {formattedContent}
                </ReactMarkdown>
                <div ref={bottomRef} />
              </article>
            ) : (
              <div className="h-full flex flex-col items-center justify-center text-gray-400 space-y-4">
                <div className="w-16 h-16 border-4 border-gray-200 border-t-sky-500 rounded-full animate-spin"></div>
                <p>Đang chờ nội dung từ chuyên gia AI...</p>
              </div>
            )}
          </div>
        )}

        {isEditing && (
          <div className="absolute bottom-4 right-6 bg-black/75 text-white text-xs px-3 py-1.5 rounded-full pointer-events-none backdrop-blur-sm">
            Nhấn "Lưu thay đổi" để cập nhật nội dung cho AI
          </div>
        )}
      </div>
    </div>
  );
};
