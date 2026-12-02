import React, { useState, useRef, useEffect, useMemo } from 'react';
import { UserInfo, SKKNTemplate, TitleAnalysisResult } from '../types';
import { Button } from './Button';
import { InputWithHistory } from './InputWithHistory';
import { saveFormToHistory } from '../services/inputHistory';
import { HIGHER_ED_LEVELS, HIGHER_ED_GRADES, type AiProvider } from '../constants';
import { analyzeDocumentForSKKN, extractSKKNStructure, analyzeTitleSKKN, TEMPLATE_STRUCTURE_CHAR_LIMIT } from '../services/geminiService';
import { apiKeyManager } from '../services/apiKeyManager';
import TitleAnalysisPanel from './TitleAnalysisPanel';
import { BookOpen, School, GraduationCap, PenTool, MapPin, Calendar, Users, Cpu, Target, Monitor, FileUp, Sparkles, ClipboardPaste, Loader2, FileText, Search, X, CheckCircle, Save, Phone, Building2, User } from 'lucide-react';
import * as mammoth from 'mammoth';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.js?url';

// Worker PDF.js đóng gói cùng ứng dụng (đúng phiên bản thư viện, không phụ thuộc CDN, hợp CSP worker-src 'self')
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface Props {
  userInfo: UserInfo;
  onChange: (field: keyof UserInfo, value: string) => void;
  onSubmit: () => void;
  onManualSubmit: (content: string) => void;
  isSubmitting: boolean;
  apiKey?: string;  // Thêm API key để gọi AI phân tích
  selectedModel?: string;  // Model đang sử dụng
  provider?: AiProvider;
  hasServerProxy?: boolean;
}

interface InputGroupProps {
  label: string;
  icon: any;
  required?: boolean;
  children: React.ReactNode;
}

const InputGroup: React.FC<InputGroupProps> = ({ label, icon: Icon, required, children }) => (
  <div className="w-full">
    <label className="block text-sm font-semibold text-gray-900 mb-1">
      {label} {required && <span className="text-red-500">*</span>}
    </label>
    <div className="relative rounded-md shadow-sm">
      <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
        <Icon className="h-5 w-5 text-gray-400" />
      </div>
      {children}
    </div>
  </div>
);

const MAX_FILE_SIZE = 100 * 1024 * 1024; // 100MB

export const SKKNForm: React.FC<Props> = ({
  userInfo,
  onChange,
  onSubmit,
  onManualSubmit,
  isSubmitting,
  apiKey,
  selectedModel,
  provider = 'gemini',
  hasServerProxy = false,
}) => {
  const canCallAi = Boolean(apiKey) || (provider === 'gemini' && (hasServerProxy || apiKeyManager.getKeyStats().total > 0));
  const [mode, setMode] = useState<'ai' | 'manual'>('ai');
  const [manualContent, setManualContent] = useState('');
  const [isProcessingFile, setIsProcessingFile] = useState(false);
  const [isProcessingRefFiles, setIsProcessingRefFiles] = useState(false);
  const [isProcessingTemplateFile, setIsProcessingTemplateFile] = useState(false);
  const [refFileNames, setRefFileNames] = useState<string[]>(() => {
    // Khôi phục danh sách file từ sessionStorage
    try {
      const saved = sessionStorage.getItem('skkn_ref_file_names');
      return saved ? JSON.parse(saved) : [];
    } catch { return []; }
  }); // Danh sách tên file đã tải
  const [templateFileName, setTemplateFileName] = useState<string>(''); // Tên file mẫu SKKN
  // State cho phân tích tài liệu
  const [isAnalyzingRef, setIsAnalyzingRef] = useState(false);
  const [isAnalyzingTemplate, setIsAnalyzingTemplate] = useState(false);
  const [refAnalysisResult, setRefAnalysisResult] = useState('');
  const [templateAnalysisResult, setTemplateAnalysisResult] = useState('');
  const [showAnalysisModal, setShowAnalysisModal] = useState<'ref' | 'template' | null>(null);

  // State cho phân tích tên đề tài
  const [isAnalyzingTitle, setIsAnalyzingTitle] = useState(false);
  const [titleAnalysis, setTitleAnalysis] = useState<TitleAnalysisResult | null>(null);

  // State cho tiến trình xử lý file
  const [fileProgress, setFileProgress] = useState('');

  const fileInputRef = useRef<HTMLInputElement>(null);
  const refFileInputRef = useRef<HTMLInputElement>(null);
  const templateFileInputRef = useRef<HTMLInputElement>(null);

  const handleChange = (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
    onChange(e.target.name as keyof UserInfo, e.target.value);
  };

  // Wrapper để lưu lịch sử trước khi submit
  const handleSubmitWithHistory = () => {
    // Lưu tất cả thông tin vào lịch sử
    saveFormToHistory(userInfo as unknown as Record<string, string>);
    // Gọi submit gốc
    onSubmit();
  };

  // Lưu refFileNames vào sessionStorage khi thay đổi
  useEffect(() => {
    try {
      sessionStorage.setItem('skkn_ref_file_names', JSON.stringify(refFileNames));
    } catch { /* ignore */ }
  }, [refFileNames]);

  // Trích xuất text từ PDF - hỗ trợ file lớn bằng cách xử lý theo batch
  const extractTextFromPdf = async (arrayBuffer: ArrayBuffer, onProgress?: (msg: string) => void): Promise<string> => {
    const BATCH_SIZE = 10; // Số trang xử lý mỗi batch

    // Copy arrayBuffer vì pdfjs có thể transfer ownership
    const dataCopy = new Uint8Array(arrayBuffer);

    const loadingTask = pdfjsLib.getDocument({
      data: dataCopy,
      // Tối ưu cho file lớn
      disableAutoFetch: true,
      disableStream: false,
    });

    const pdf = await loadingTask.promise;
    const totalPages = pdf.numPages;
    let fullText = '';

    onProgress?.(`Đang đọc PDF: 0/${totalPages} trang...`);

    // Xử lý từng batch để tránh tràn bộ nhớ
    for (let batchStart = 1; batchStart <= totalPages; batchStart += BATCH_SIZE) {
      const batchEnd = Math.min(batchStart + BATCH_SIZE - 1, totalPages);

      for (let i = batchStart; i <= batchEnd; i++) {
        try {
          const page = await pdf.getPage(i);
          const textContent = await page.getTextContent();
          const pageText = textContent.items
            .map((item: any) => item.str)
            .join(' ');
          fullText += pageText + '\n\n';
          // Giải phóng tài nguyên trang
          page.cleanup();
        } catch (pageError) {
          console.warn(`Không thể đọc trang ${i}:`, pageError);
          fullText += `[Không đọc được trang ${i}]\n\n`;
        }
      }

      onProgress?.(`Đang đọc PDF: ${batchEnd}/${totalPages} trang...`);

      // Cho phép UI cập nhật giữa các batch
      await new Promise(resolve => setTimeout(resolve, 0));
    }

    // Giải phóng tài nguyên PDF  
    pdf.cleanup();
    pdf.destroy();

    return fullText;
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (file.size > MAX_FILE_SIZE) {
      alert(`File "${file.name}" có dung lượng ${(file.size / 1024 / 1024).toFixed(1)}MB, vượt quá giới hạn 100MB. Vui lòng chọn file nhỏ hơn.`);
      return;
    }

    setIsProcessingFile(true);
    setFileProgress(`Đang đọc file ${file.name} (${(file.size / 1024 / 1024).toFixed(1)}MB)...`);
    try {
      const arrayBuffer = await file.arrayBuffer();
      let extractedText = '';

      if (file.type === 'application/pdf') {
        extractedText = await extractTextFromPdf(arrayBuffer, setFileProgress);
      } else if (
        file.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
        file.name.endsWith('.docx')
      ) {
        const result = await mammoth.extractRawText({ arrayBuffer });
        extractedText = result.value;
        if (result.messages.length > 0) {
          console.warn("Mammoth messages:", result.messages);
        }
      } else {
        // Fallback for text files
        extractedText = await new Promise<string>((resolve) => {
          const reader = new FileReader();
          reader.onload = (e) => resolve(e.target?.result as string);
          reader.readAsText(file);
        });
      }

      setManualContent(prev => prev ? prev + '\n\n' + extractedText : extractedText);
    } catch (error) {
      console.error("Error reading file:", error);
      alert("Không thể đọc file. Vui lòng thử lại hoặc copy nội dung thủ công.");
    } finally {
      setIsProcessingFile(false);
      setFileProgress('');
      // Reset input value to allow re-uploading the same file if needed
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  // Handle Reference Documents Upload (Multiple PDFs)
  const handleRefFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;

    // Kiểm tra kích thước từng file
    for (let i = 0; i < files.length; i++) {
      if (files[i].size > MAX_FILE_SIZE) {
        alert(`File "${files[i].name}" có dung lượng ${(files[i].size / 1024 / 1024).toFixed(1)}MB, vượt quá giới hạn 100MB. Vui lòng chọn file nhỏ hơn.`);
        return;
      }
    }

    setIsProcessingRefFiles(true);
    try {
      let allExtractedText = userInfo.referenceDocuments || '';
      const newFileNames: string[] = [];

      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        setFileProgress(`Đang đọc file ${i + 1}/${files.length}: ${file.name} (${(file.size / 1024 / 1024).toFixed(1)}MB)...`);

        try {
          const arrayBuffer = await file.arrayBuffer();
          let extractedText = '';

          if (file.type === 'application/pdf') {
            extractedText = await extractTextFromPdf(arrayBuffer, (msg) => {
              setFileProgress(`File ${i + 1}/${files.length} - ${msg}`);
            });
          } else if (
            file.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
            file.name.endsWith('.docx')
          ) {
            const result = await mammoth.extractRawText({ arrayBuffer });
            extractedText = result.value;
          } else {
            // Fallback for text files
            extractedText = await new Promise<string>((resolve) => {
              const reader = new FileReader();
              reader.onload = (e) => resolve(e.target?.result as string);
              reader.readAsText(file);
            });
          }

          if (extractedText.trim()) {
            allExtractedText += `\n\n=== TÀI LIỆU: ${file.name} ===\n${extractedText}`;
            newFileNames.push(file.name);
          }
        } catch (fileError) {
          console.error(`Error reading file ${file.name}:`, fileError);
          // Tiếp tục với file khác thay vì dừng hết
          alert(`Không thể đọc file "${file.name}" (${(file.size / 1024 / 1024).toFixed(1)}MB). File này sẽ bị bỏ qua.`);
        }
      }

      onChange('referenceDocuments', allExtractedText);
      setRefFileNames(prev => [...prev, ...newFileNames]);
    } catch (error) {
      console.error("Error reading reference files:", error);
      alert("Không thể đọc một số file tài liệu. Vui lòng thử lại.");
    } finally {
      setIsProcessingRefFiles(false);
      setFileProgress('');
      if (refFileInputRef.current) {
        refFileInputRef.current.value = '';
      }
    }
  };

  // Handle SKKN Template Upload - Tự động trích xuất cấu trúc
  const [isExtractingStructure, setIsExtractingStructure] = useState(false);
  const [templateNotice, setTemplateNotice] = useState<{ type: 'info' | 'warning'; text: string } | null>(null);

  // Cấu trúc mẫu lấy từ userInfo (được giữ khi quay lại form hoặc khôi phục phiên)
  const parsedTemplate = useMemo<SKKNTemplate | null>(() => {
    if (!userInfo.customTemplate) return null;
    try {
      const template: SKKNTemplate = JSON.parse(userInfo.customTemplate);
      return Array.isArray(template.sections) && template.sections.length > 0 ? template : null;
    } catch {
      return null;
    }
  }, [userInfo.customTemplate]);

  const handleTemplateUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (file.size > MAX_FILE_SIZE) {
      alert(`File "${file.name}" có dung lượng ${(file.size / 1024 / 1024).toFixed(1)}MB, vượt quá giới hạn 100MB. Vui lòng chọn file nhỏ hơn.`);
      return;
    }

    setIsProcessingTemplateFile(true);
    setTemplateNotice(null);
    onChange('customTemplate' as keyof UserInfo, ''); // Bỏ cấu trúc của mẫu cũ
    setFileProgress(`Đang đọc mẫu ${file.name} (${(file.size / 1024 / 1024).toFixed(1)}MB)...`);
    try {
      const arrayBuffer = await file.arrayBuffer();
      let extractedText = '';

      if (file.type === 'application/pdf') {
        extractedText = await extractTextFromPdf(arrayBuffer, setFileProgress);
      } else if (
        file.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
        file.name.endsWith('.docx')
      ) {
        const result = await mammoth.extractRawText({ arrayBuffer });
        extractedText = result.value;
      } else {
        // Fallback for text files
        extractedText = await new Promise<string>((resolve) => {
          const reader = new FileReader();
          reader.onload = (e) => resolve(e.target?.result as string);
          reader.readAsText(file);
        });
      }

      if (!extractedText.trim()) {
        setTemplateNotice({ type: 'warning', text: 'Không đọc được chữ trong file mẫu (có thể là PDF dạng ảnh scan). Hãy dùng file Word hoặc PDF có chữ.' });
        return;
      }

      onChange('skknTemplate', extractedText);
      setTemplateFileName(file.name);

      if (!canCallAi) {
        setTemplateNotice({ type: 'info', text: 'Chưa có API Key nên chưa trích xuất cấu trúc mục; AI sẽ đọc toàn văn mẫu khi lập dàn ý.' });
        return;
      }

      // TỰ ĐỘNG TRÍCH XUẤT CẤU TRÚC
      setIsExtractingStructure(true);
      setFileProgress('Đang trích xuất cấu trúc mục từ mẫu...');
      try {
        const sections = await extractSKKNStructure(apiKey || '', extractedText, selectedModel, provider);
        if (sections.length > 0) {
          const customTemplate: SKKNTemplate = {
            name: file.name,
            sections,
            rawContent: extractedText
          };
          onChange('customTemplate', JSON.stringify(customTemplate) as any);
          setTemplateNotice(extractedText.length > TEMPLATE_STRUCTURE_CHAR_LIMIT
            ? { type: 'warning', text: `Mẫu dài ${extractedText.length.toLocaleString('vi-VN')} ký tự; AI chỉ đọc ${TEMPLATE_STRUCTURE_CHAR_LIMIT.toLocaleString('vi-VN')} ký tự đầu để trích xuất. Hãy đối chiếu danh sách mục bên dưới với mẫu gốc.` }
            : null);
        } else {
          setTemplateNotice({ type: 'warning', text: 'Không trích xuất được cấu trúc mục; AI sẽ đọc toàn văn mẫu khi lập dàn ý. Bạn có thể tải lại hoặc thử model khác.' });
        }
      } finally {
        setIsExtractingStructure(false);
      }
    } catch (error) {
      console.error("Error reading template file:", error);
      alert("Không thể đọc file mẫu SKKN. Vui lòng thử lại.");
    } finally {
      setIsProcessingTemplateFile(false);
      setFileProgress('');
      if (templateFileInputRef.current) {
        templateFileInputRef.current.value = '';
      }
    }
  };

  // Clear all reference documents
  const clearRefDocuments = () => {
    onChange('referenceDocuments', '');
    setRefFileNames([]);
    try {
      sessionStorage.removeItem('skkn_ref_docs');
      sessionStorage.removeItem('skkn_ref_file_names');
    } catch { /* ignore */ }
  };

  // Clear template
  const clearTemplate = () => {
    onChange('skknTemplate', '');
    onChange('customTemplate' as keyof UserInfo, '');
    setTemplateFileName('');
    setTemplateNotice(null);
  };

  // Hàm phân tích tài liệu tham khảo bằng AI
  const handleAnalyzeRefDocs = async () => {
    if (!userInfo.referenceDocuments || !canCallAi) {
      alert('Vui lòng tải lên tài liệu và đảm bảo đã cấu hình API Key.');
      return;
    }
    setIsAnalyzingRef(true);
    try {
      const result = await analyzeDocumentForSKKN(
        apiKey || '',
        userInfo.referenceDocuments,
        'reference',
        selectedModel,
        provider
      );
      setRefAnalysisResult(result);
      setShowAnalysisModal('ref');
    } catch (error: any) {
      alert('Lỗi khi phân tích tài liệu: ' + (error.message || 'Vui lòng thử lại.'));
    } finally {
      setIsAnalyzingRef(false);
    }
  };

  // Hàm phân tích mẫu SKKN bằng AI
  const handleAnalyzeTemplate = async () => {
    if (!userInfo.skknTemplate || !canCallAi) {
      alert('Vui lòng tải lên mẫu SKKN và đảm bảo đã cấu hình API Key.');
      return;
    }
    setIsAnalyzingTemplate(true);
    try {
      const result = await analyzeDocumentForSKKN(
        apiKey || '',
        userInfo.skknTemplate,
        'template',
        selectedModel,
        provider
      );
      setTemplateAnalysisResult(result);
      setShowAnalysisModal('template');
    } catch (error: any) {
      alert('Lỗi khi phân tích mẫu: ' + (error.message || 'Vui lòng thử lại.'));
    } finally {
      setIsAnalyzingTemplate(false);
    }
  };

  // Hàm phân tích tên đề tài bằng AI
  const handleAnalyzeTitle = async () => {
    if (!userInfo.topic.trim()) {
      alert('Vui lòng nhập tên đề tài trước khi phân tích.');
      return;
    }
    if (!canCallAi) {
      alert('Vui lòng cấu hình API Key trước.');
      return;
    }
    setIsAnalyzingTitle(true);
    try {
      const result = await analyzeTitleSKKN(
        apiKey || '',
        userInfo.topic,
        userInfo.subject,
        userInfo.level,
        selectedModel,
        provider
      );
      setTitleAnalysis(result);
    } catch (error: any) {
      alert('Lỗi phân tích đề tài: ' + error.message);
    } finally {
      setIsAnalyzingTitle(false);
    }
  };

  // Callback khi chọn gợi ý đề tài
  const handleSelectTitle = (title: string) => {
    onChange('topic', title);
    setTitleAnalysis(null);
  };

  // Check valid based on mode - chỉ check các field là string
  const requiredFields: (keyof UserInfo)[] = ['topic', 'subject', 'level', 'grade', 'school', 'location', 'facilities'];
  const isInfoValid = requiredFields.every(key => {
    const value = userInfo[key];
    return typeof value === 'string' && value.trim() !== '';
  });
  const isManualValid = manualContent.trim().length > 50; // Minimum length check

  return (
    <div className="w-full max-w-4xl mx-auto bg-white rounded-xl shadow-xl border border-sky-100 overflow-hidden my-8">
      <div className="bg-sky-600 p-6 text-white text-center">
        <h2 className="text-3xl font-bold mb-2">Thiết lập Thông tin Sáng kiến</h2>
        <p className="text-sky-100 opacity-90">Cung cấp thông tin chính xác để AI tạo ra bản thảo chất lượng nhất</p>
      </div>

      <div className="p-8 space-y-8">

        {/* SECTION 1: REQUIRED INFO */}
        <div>
          <h3 className="text-lg font-bold text-sky-800 border-b border-sky-100 pb-2 mb-4 uppercase tracking-wide">
            1. Thông tin bắt buộc
          </h3>

          <div className="space-y-5">
            <InputGroup label="Tên đề tài SKKN" icon={PenTool} required>
              <div className="flex gap-3 items-center">
                <div className="flex-1">
                  <InputWithHistory
                    name="topic"
                    value={userInfo.topic}
                    onChange={handleChange}
                    className="bg-gray-50 focus:bg-white focus:ring-sky-500 focus:border-sky-500 block w-full pl-10 text-sm border-gray-300 rounded-md p-3 border text-gray-900 placeholder-gray-500"
                    placeholder='VD: "Ứng dụng AI để nâng cao hiệu quả dạy học môn Toán THPT"'
                    required
                  />
                </div>
                <button
                  type="button"
                  onClick={handleAnalyzeTitle}
                  disabled={isAnalyzingTitle || !userInfo.topic.trim()}
                  className={`px-3 py-3 rounded-lg font-medium text-white flex items-center gap-2 transition-all whitespace-nowrap ${isAnalyzingTitle || !userInfo.topic.trim()
                    ? 'bg-gray-400 cursor-not-allowed'
                    : 'bg-purple-600 hover:bg-purple-700 hover:shadow-lg'
                    }`}
                  title="Phân tích tên đề tài"
                >
                  {isAnalyzingTitle ? (
                    <Loader2 size={18} className="animate-spin" />
                  ) : (
                    <Search size={18} />
                  )}
                  <span className="hidden sm:inline">Phân tích</span>
                </button>
              </div>
            </InputGroup>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
              <InputGroup label="Môn học" icon={BookOpen} required>
                <InputWithHistory
                  name="subject"
                  value={userInfo.subject}
                  onChange={handleChange}
                  className="bg-gray-50 focus:bg-white focus:ring-sky-500 focus:border-sky-500 block w-full pl-10 text-sm border-gray-300 rounded-md p-3 border text-gray-900 placeholder-gray-500"
                  placeholder="VD: Toán, Ngữ văn, Tiếng Anh..."
                  required
                />
              </InputGroup>

              <div className="grid grid-cols-2 gap-3">
                <InputGroup label="Cấp học" icon={GraduationCap} required>
                  <select
                    name="level"
                    value={userInfo.level}
                    onChange={handleChange}
                    className="bg-gray-50 focus:bg-white focus:ring-sky-500 focus:border-sky-500 block w-full pl-10 text-sm border-gray-300 rounded-md p-3 border appearance-none text-gray-900"
                  >
                    <option value="">Chọn cấp...</option>
                    <option value="Mầm non">Mầm non</option>
                    <option value="Tiểu học">Tiểu học</option>
                    <option value="THCS">THCS</option>
                    <option value="THPT">THPT</option>
                    <option value="GDTX">GDTX</option>
                    <option value="Trung cấp">Trung cấp</option>
                    <option value="Cao đẳng">Cao đẳng</option>
                    <option value="Đại học">Đại học</option>
                  </select>
                </InputGroup>
                <InputGroup label="Khối lớp" icon={GraduationCap} required>
                  {HIGHER_ED_LEVELS.includes(userInfo.level) ? (
                    <select
                      name="grade"
                      value={userInfo.grade}
                      onChange={handleChange}
                      className="bg-gray-50 focus:bg-white focus:ring-sky-500 focus:border-sky-500 block w-full pl-10 text-sm border-gray-300 rounded-md p-3 border appearance-none text-gray-900"
                    >
                      <option value="">Chọn đối tượng...</option>
                      {HIGHER_ED_GRADES.map(g => (
                        <option key={g} value={g}>{g}</option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type="text"
                      name="grade"
                      value={userInfo.grade}
                      onChange={handleChange}
                      className="bg-gray-50 focus:bg-white focus:ring-sky-500 focus:border-sky-500 block w-full pl-10 text-sm border-gray-300 rounded-md p-3 border text-gray-900 placeholder-gray-500"
                      placeholder="VD: Lớp 12, Khối 6-9"
                    />
                  )}
                </InputGroup>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
              <InputGroup label="Tên trường / Đơn vị" icon={School} required>
                <InputWithHistory
                  name="school"
                  value={userInfo.school}
                  onChange={handleChange}
                  className="bg-gray-50 focus:bg-white focus:ring-sky-500 focus:border-sky-500 block w-full pl-10 text-sm border-gray-300 rounded-md p-3 border text-gray-900 placeholder-gray-500"
                  placeholder="VD: Trường THPT Nguyễn Du"
                  required
                />
              </InputGroup>

              <InputGroup label="Địa điểm (Huyện, Tỉnh)" icon={MapPin} required>
                <InputWithHistory
                  name="location"
                  value={userInfo.location}
                  onChange={handleChange}
                  className="bg-gray-50 focus:bg-white focus:ring-sky-500 focus:border-sky-500 block w-full pl-10 text-sm border-gray-300 rounded-md p-3 border text-gray-900 placeholder-gray-500"
                  placeholder="VD: Quận 1, TP.HCM"
                  required
                />
              </InputGroup>
            </div>

            <InputGroup label="Điều kiện CSVC (Tivi, Máy chiếu, WiFi...)" icon={Monitor} required>
              <input
                type="text"
                name="facilities"
                value={userInfo.facilities}
                onChange={handleChange}
                className="bg-gray-50 focus:bg-white focus:ring-sky-500 focus:border-sky-500 block w-full pl-10 text-sm border-gray-300 rounded-md p-3 border text-gray-900 placeholder-gray-500"
                placeholder="VD: Phòng máy chiếu, Tivi thông minh, Internet ổn định..."
              />
            </InputGroup>
          </div>
        </div>

        {/* SECTION 1B: THÔNG TIN TÁC GIẢ */}
        <div>
          <h3 className="text-lg font-bold text-sky-800 border-b border-sky-100 pb-2 mb-4 uppercase tracking-wide flex items-center">
            1b. Thông tin tác giả
            <span className="ml-2 text-xs bg-emerald-100 text-emerald-800 py-1 px-2 rounded-full font-normal capitalize normal-case tracking-normal">
              (Dùng cho Phần I - Thông tin chung)
            </span>
          </h3>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            <InputGroup label="Họ và tên tác giả" icon={User}>
              <input
                type="text"
                name="authorName"
                value={userInfo.authorName}
                onChange={handleChange}
                className="bg-gray-50 focus:bg-white focus:ring-sky-500 focus:border-sky-500 block w-full pl-10 text-sm border-gray-300 rounded-md p-3 border text-gray-900 placeholder-gray-500"
                placeholder="VD: Nguyễn Văn A"
              />
            </InputGroup>

            <InputGroup label="Ngày tháng năm sinh" icon={Calendar}>
              <input
                type="text"
                name="authorDob"
                value={userInfo.authorDob}
                onChange={handleChange}
                className="bg-gray-50 focus:bg-white focus:ring-sky-500 focus:border-sky-500 block w-full pl-10 text-sm border-gray-300 rounded-md p-3 border text-gray-900 placeholder-gray-500"
                placeholder="VD: 15/03/1985"
              />
            </InputGroup>

            <InputGroup label="Chức vụ, đơn vị công tác" icon={Building2}>
              <input
                type="text"
                name="authorPosition"
                value={userInfo.authorPosition}
                onChange={handleChange}
                className="bg-gray-50 focus:bg-white focus:ring-sky-500 focus:border-sky-500 block w-full pl-10 text-sm border-gray-300 rounded-md p-3 border text-gray-900 placeholder-gray-500"
                placeholder="VD: Giáo viên - Trường THPT Nguyễn Du"
              />
            </InputGroup>

            <InputGroup label="Điện thoại tác giả" icon={Phone}>
              <input
                type="text"
                name="authorPhone"
                value={userInfo.authorPhone}
                onChange={handleChange}
                className="bg-gray-50 focus:bg-white focus:ring-sky-500 focus:border-sky-500 block w-full pl-10 text-sm border-gray-300 rounded-md p-3 border text-gray-900 placeholder-gray-500"
                placeholder="VD: 0912345678"
              />
            </InputGroup>
          </div>

          {/* Đồng tác giả (collapsible) */}
          <details className="mt-5 bg-sky-50 rounded-lg border border-sky-200">
            <summary className="p-4 cursor-pointer text-sm font-semibold text-sky-700 hover:text-sky-900 select-none flex items-center gap-2">
              <Users size={16} />
              👥 Thêm đồng tác giả (nếu có)
            </summary>
            <div className="p-4 pt-0 grid grid-cols-1 md:grid-cols-2 gap-4">
              <InputGroup label="Họ tên đồng tác giả" icon={User}>
                <input
                  type="text"
                  name="coAuthorName"
                  value={userInfo.coAuthorName}
                  onChange={handleChange}
                  className="bg-white focus:ring-sky-500 focus:border-sky-500 block w-full pl-10 text-sm border-gray-300 rounded-md p-3 border text-gray-900 placeholder-gray-500"
                  placeholder="VD: Trần Thị B"
                />
              </InputGroup>

              <InputGroup label="Ngày sinh đồng tác giả" icon={Calendar}>
                <input
                  type="text"
                  name="coAuthorDob"
                  value={userInfo.coAuthorDob}
                  onChange={handleChange}
                  className="bg-white focus:ring-sky-500 focus:border-sky-500 block w-full pl-10 text-sm border-gray-300 rounded-md p-3 border text-gray-900 placeholder-gray-500"
                  placeholder="VD: 20/07/1990"
                />
              </InputGroup>

              <InputGroup label="Chức vụ đồng tác giả" icon={Building2}>
                <input
                  type="text"
                  name="coAuthorPosition"
                  value={userInfo.coAuthorPosition}
                  onChange={handleChange}
                  className="bg-white focus:ring-sky-500 focus:border-sky-500 block w-full pl-10 text-sm border-gray-300 rounded-md p-3 border text-gray-900 placeholder-gray-500"
                  placeholder="VD: Giáo viên - Trường THPT Nguyễn Du"
                />
              </InputGroup>

              <InputGroup label="Điện thoại đồng tác giả" icon={Phone}>
                <input
                  type="text"
                  name="coAuthorPhone"
                  value={userInfo.coAuthorPhone}
                  onChange={handleChange}
                  className="bg-white focus:ring-sky-500 focus:border-sky-500 block w-full pl-10 text-sm border-gray-300 rounded-md p-3 border text-gray-900 placeholder-gray-500"
                  placeholder="VD: 0987654321"
                />
              </InputGroup>
            </div>
          </details>
        </div>

        {/* SECTION 1C: ĐƠN VỊ ÁP DỤNG & LĨNH VỰC */}
        <div>
          <h3 className="text-lg font-bold text-sky-800 border-b border-sky-100 pb-2 mb-4 uppercase tracking-wide flex items-center">
            1c. Đơn vị áp dụng & Lĩnh vực
            <span className="ml-2 text-xs bg-emerald-100 text-emerald-800 py-1 px-2 rounded-full font-normal capitalize normal-case tracking-normal">
              (Dùng cho Phần I - Thông tin chung)
            </span>
          </h3>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            <InputGroup label="Tên đơn vị áp dụng sáng kiến" icon={School}>
              <input
                type="text"
                name="applicationUnit"
                value={userInfo.applicationUnit}
                onChange={handleChange}
                className="bg-gray-50 focus:bg-white focus:ring-sky-500 focus:border-sky-500 block w-full pl-10 text-sm border-gray-300 rounded-md p-3 border text-gray-900 placeholder-gray-500"
                placeholder="VD: Trường THPT Nguyễn Du (để trống = dùng Tên trường ở trên)"
              />
            </InputGroup>

            <InputGroup label="Địa chỉ đơn vị" icon={MapPin}>
              <input
                type="text"
                name="applicationAddress"
                value={userInfo.applicationAddress}
                onChange={handleChange}
                className="bg-gray-50 focus:bg-white focus:ring-sky-500 focus:border-sky-500 block w-full pl-10 text-sm border-gray-300 rounded-md p-3 border text-gray-900 placeholder-gray-500"
                placeholder="VD: 123 Đường ABC, Quận 1, TP.HCM (để trống = dùng Địa điểm ở trên)"
              />
            </InputGroup>

            <InputGroup label="Điện thoại đơn vị" icon={Phone}>
              <input
                type="text"
                name="applicationPhone"
                value={userInfo.applicationPhone}
                onChange={handleChange}
                className="bg-gray-50 focus:bg-white focus:ring-sky-500 focus:border-sky-500 block w-full pl-10 text-sm border-gray-300 rounded-md p-3 border text-gray-900 placeholder-gray-500"
                placeholder="VD: 028.12345678"
              />
            </InputGroup>

            <InputGroup label="Lĩnh vực áp dụng sáng kiến" icon={Target}>
              <input
                type="text"
                name="fieldOfApplication"
                value={userInfo.fieldOfApplication}
                onChange={handleChange}
                className="bg-gray-50 focus:bg-white focus:ring-sky-500 focus:border-sky-500 block w-full pl-10 text-sm border-gray-300 rounded-md p-3 border text-gray-900 placeholder-gray-500"
                placeholder="VD: Giáo dục (để trống = dùng Môn học ở trên)"
              />
            </InputGroup>
          </div>
        </div>

        {/* SECTION 2: OPTIONAL INFO */}
        <div>
          <h3 className="text-lg font-bold text-sky-800 border-b border-sky-100 pb-2 mb-4 uppercase tracking-wide flex items-center">
            2. Thông tin bổ sung
            <span className="ml-2 text-xs bg-sky-100 text-sky-800 py-1 px-2 rounded-full font-normal capitalize normal-case tracking-normal">
              (Khuyên dùng để tăng chi tiết)
            </span>
          </h3>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            <InputGroup label="Sách giáo khoa" icon={BookOpen}>
              <input
                type="text"
                name="textbook"
                value={userInfo.textbook}
                onChange={handleChange}
                className="bg-white focus:ring-sky-500 focus:border-sky-500 block w-full pl-10 text-sm border-gray-300 rounded-md p-3 border text-gray-900 placeholder-gray-500"
                placeholder="VD: Kết nối tri thức, Cánh diều..."
              />
            </InputGroup>

            <InputGroup label="Đối tượng nghiên cứu" icon={Users}>
              <input
                type="text"
                name="researchSubjects"
                value={userInfo.researchSubjects}
                onChange={handleChange}
                className="bg-white focus:ring-sky-500 focus:border-sky-500 block w-full pl-10 text-sm border-gray-300 rounded-md p-3 border text-gray-900 placeholder-gray-500"
                placeholder="VD: 45 HS lớp 12A (thực nghiệm)..."
              />
            </InputGroup>

            <InputGroup label="Thời gian thực hiện" icon={Calendar}>
              <input
                type="text"
                name="timeframe"
                value={userInfo.timeframe}
                onChange={handleChange}
                className="bg-white focus:ring-sky-500 focus:border-sky-500 block w-full pl-10 text-sm border-gray-300 rounded-md p-3 border text-gray-900 placeholder-gray-500"
                placeholder="VD: Năm học 2024-2025"
              />
            </InputGroup>

            <InputGroup label="Ứng dụng AI/Công nghệ" icon={Cpu}>
              <input
                type="text"
                name="applyAI"
                value={userInfo.applyAI}
                onChange={handleChange}
                className="bg-white focus:ring-sky-500 focus:border-sky-500 block w-full pl-10 text-sm border-gray-300 rounded-md p-3 border text-gray-900 placeholder-gray-500"
                placeholder="VD: Sử dụng ChatGPT, Canva, Padlet..."
              />
            </InputGroup>

            <div className="md:col-span-2">
              <InputGroup label="Đặc thù / Trọng tâm đề tài" icon={Target}>
                <input
                  type="text"
                  name="focus"
                  value={userInfo.focus}
                  onChange={handleChange}
                  className="bg-white focus:ring-sky-500 focus:border-sky-500 block w-full pl-10 text-sm border-gray-300 rounded-md p-3 border text-gray-900 placeholder-gray-500"
                  placeholder="VD: Phát triển năng lực tự học, Chuyển đổi số..."
                />
              </InputGroup>
            </div>
          </div>
        </div>

        {/* SECTION 3: REFERENCE DOCUMENTS & TEMPLATE */}
        <div>
          <h3 className="text-lg font-bold text-sky-800 border-b border-sky-100 pb-2 mb-4 uppercase tracking-wide flex items-center">
            3. Tài liệu tham khảo
            <span className="ml-2 text-xs bg-sky-100 text-sky-800 py-1 px-2 rounded-full font-normal capitalize normal-case tracking-normal">
              (Tùy chọn - Giúp AI bám sát nội dung)
            </span>
          </h3>

          <div className="bg-gray-50 p-4 rounded-lg border border-gray-200 relative">
            {isProcessingRefFiles && (
              <div className="absolute inset-0 bg-white/80 flex items-center justify-center z-10 backdrop-blur-sm rounded-lg">
                <div className="flex flex-col items-center gap-2">
                  <Loader2 className="w-8 h-8 text-sky-600 animate-spin" />
                  <p className="text-sm font-medium text-sky-700">{fileProgress || 'Đang đọc tài liệu...'}</p>
                </div>
              </div>
            )}

            <div className="flex justify-between items-start mb-3">
              <label className="text-sm font-semibold text-gray-700">
                Tải lên tài liệu PDF/Word để AI tham khảo:
              </label>
              <div className="flex gap-2 flex-shrink-0">
                {refFileNames.length > 0 && (
                  <button
                    onClick={clearRefDocuments}
                    className="text-xs font-semibold text-red-600 bg-red-50 px-2 py-1 rounded hover:bg-red-100 transition-colors border border-red-100"
                  >
                    Xóa
                  </button>
                )}
                <input
                  type="file"
                  ref={refFileInputRef}
                  onChange={handleRefFileUpload}
                  className="hidden"
                  accept=".pdf,.docx,.txt"
                  multiple
                />
                <button
                  onClick={() => refFileInputRef.current?.click()}
                  className="text-xs font-semibold text-sky-600 bg-sky-50 px-2 py-1 rounded hover:bg-sky-100 transition-colors flex items-center gap-1 border border-sky-100"
                >
                  <FileUp size={12} /> Tải lên
                </button>
              </div>
            </div>

            {refFileNames.length > 0 ? (
              <div className="space-y-2">
                <p className="text-xs text-gray-500 mb-2">Đã tải ({refFileNames.length} file):</p>
                <div className="flex flex-wrap gap-1">
                  {refFileNames.map((name, index) => (
                    <span key={index} className="inline-flex items-center gap-1 px-2 py-1 bg-sky-100 text-sky-800 text-xs rounded-full">
                      <FileText size={10} />
                      {name.length > 20 ? name.substring(0, 20) + '...' : name}
                    </span>
                  ))}
                </div>
                {/* Hiển thị thông tin kích thước text đã extract */}
                {userInfo.referenceDocuments && (
                  <div className={`mt-2 p-2 rounded text-xs ${userInfo.referenceDocuments.length > 80000
                    ? 'bg-amber-50 border border-amber-200 text-amber-700'
                    : 'bg-green-50 border border-green-200 text-green-700'
                    }`}>
                    <p className="font-medium">
                      📊 {(userInfo.referenceDocuments.length / 1000).toFixed(0)}K ký tự
                      (~{Math.round(userInfo.referenceDocuments.length / 2500)} trang A4)
                    </p>
                    {userInfo.referenceDocuments.length > 80000 && (
                      <p className="mt-1 text-[11px]">
                        ⚠️ Nội dung lớn sẽ được tóm tắt (~80K ký tự đầu) khi gửi AI để đảm bảo chất lượng xử lý.
                      </p>
                    )}
                  </div>
                )}
                {/* Nút Phân tích sơ bộ */}
                <button
                  onClick={handleAnalyzeRefDocs}
                  disabled={isAnalyzingRef || !canCallAi}
                  className="mt-3 w-full text-xs font-semibold text-emerald-700 bg-emerald-50 px-3 py-2 rounded-lg hover:bg-emerald-100 disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2 border border-emerald-200 transition-colors"
                >
                  {isAnalyzingRef ? (
                    <>
                      <Loader2 size={14} className="animate-spin" />
                      Đang phân tích...
                    </>
                  ) : (
                    <>
                      <Search size={14} />
                      🔍 Phân tích sơ bộ bằng AI
                    </>
                  )}
                </button>
              </div>
            ) : (
              <div className="text-center py-3 text-gray-500">
                <FileUp size={24} className="mx-auto mb-2 opacity-50" />
                <p className="text-xs font-medium text-gray-600 mb-2">Chưa có tài liệu</p>
                <div className="text-xs text-left bg-white p-2 rounded border border-gray-100">
                  <p className="font-semibold text-sky-700 mb-1">💡 Gợi ý:</p>
                  <ul className="space-y-0.5 text-gray-600 text-[11px]">
                    <li>• SGK/Sách giáo viên</li>
                    <li>• Tài liệu chuyên môn</li>
                    <li>• Đề kiểm tra/Bài tập</li>
                    <li>• Văn bản pháp quy</li>
                  </ul>
                </div>
              </div>
            )}
          </div>

          {/* Mẫu SKKN của Sở/Phòng: AI lập dàn ý theo đúng cấu trúc mục của mẫu */}
          <div className="mt-4 bg-indigo-50/60 p-4 rounded-lg border border-indigo-200 relative">
            {(isProcessingTemplateFile || isExtractingStructure) && (
              <div className="absolute inset-0 bg-white/80 flex items-center justify-center z-10 backdrop-blur-sm rounded-lg">
                <div className="flex flex-col items-center gap-2">
                  <Loader2 className="w-8 h-8 text-indigo-600 animate-spin" />
                  <p className="text-sm font-medium text-indigo-700">{fileProgress || 'Đang xử lý mẫu SKKN...'}</p>
                </div>
              </div>
            )}

            <div className="flex justify-between items-start mb-3 gap-2">
              <label className="text-sm font-semibold text-gray-700">
                Mẫu SKKN của Sở/Phòng GD&amp;ĐT (nếu có):
                <span className="block text-xs font-normal text-gray-500 mt-0.5">AI sẽ lập dàn ý theo đúng các mục của mẫu thay cho mẫu chuẩn.</span>
              </label>
              <div className="flex gap-2 flex-shrink-0">
                {userInfo.skknTemplate && (
                  <button
                    type="button"
                    onClick={clearTemplate}
                    className="text-xs font-semibold text-red-600 bg-red-50 px-2 py-1 rounded hover:bg-red-100 transition-colors border border-red-100"
                  >
                    Xóa
                  </button>
                )}
                <input
                  type="file"
                  ref={templateFileInputRef}
                  onChange={handleTemplateUpload}
                  className="hidden"
                  accept=".pdf,.docx,.txt"
                  aria-label="Tải lên mẫu SKKN"
                />
                <button
                  type="button"
                  onClick={() => templateFileInputRef.current?.click()}
                  disabled={isProcessingTemplateFile || isExtractingStructure}
                  className="text-xs font-semibold text-indigo-600 bg-white px-2 py-1 rounded hover:bg-indigo-100 transition-colors flex items-center gap-1 border border-indigo-200 disabled:opacity-50"
                >
                  <FileUp size={12} /> {userInfo.skknTemplate ? 'Tải mẫu khác' : 'Tải lên mẫu'}
                </button>
              </div>
            </div>

            {templateNotice && (
              <p className={`mb-2 p-2 rounded text-xs border ${templateNotice.type === 'warning' ? 'bg-amber-50 border-amber-200 text-amber-800' : 'bg-sky-50 border-sky-200 text-sky-800'}`}>
                {templateNotice.type === 'warning' ? '⚠️ ' : 'ℹ️ '}{templateNotice.text}
              </p>
            )}

            {userInfo.skknTemplate ? (
              <div className="space-y-2">
                <p className="text-xs text-gray-600 flex items-center gap-1">
                  <FileText size={12} className="text-indigo-600" />
                  <span className="font-medium">{templateFileName || parsedTemplate?.name || 'Mẫu đã tải'}</span>
                  <span className="text-gray-400">· {userInfo.skknTemplate.length.toLocaleString('vi-VN')} ký tự</span>
                </p>

                {parsedTemplate ? (
                  <div className="bg-white rounded border border-indigo-100 p-2">
                    <p className="text-xs font-semibold text-indigo-800 mb-1 flex items-center gap-1">
                      <CheckCircle size={12} /> Đã trích xuất {parsedTemplate.sections.length} mục — AI sẽ lập dàn ý theo cấu trúc này:
                    </p>
                    <ul className="max-h-40 overflow-y-auto text-[11px] text-gray-700 space-y-0.5">
                      {parsedTemplate.sections.map((section, index) => (
                        <li key={`${section.id}-${index}`} style={{ paddingLeft: `${Math.max(0, section.level - 1) * 12}px` }}>
                          {section.level === 1 ? <strong>{section.title}</strong> : section.title}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : (
                  <p className="text-xs text-gray-500 italic">Chưa có cấu trúc mục — AI sẽ đọc toàn văn mẫu khi lập dàn ý.</p>
                )}

                <button
                  type="button"
                  onClick={handleAnalyzeTemplate}
                  disabled={isAnalyzingTemplate || !canCallAi}
                  className="w-full text-xs font-semibold text-indigo-700 bg-white px-3 py-2 rounded-lg hover:bg-indigo-100 disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2 border border-indigo-200 transition-colors"
                >
                  {isAnalyzingTemplate ? (
                    <>
                      <Loader2 size={14} className="animate-spin" />
                      Đang phân tích mẫu...
                    </>
                  ) : (
                    <>
                      <Search size={14} />
                      🔍 Phân tích yêu cầu của mẫu bằng AI
                    </>
                  )}
                </button>
              </div>
            ) : (
              <p className="text-xs text-gray-500 text-center py-2">
                Chưa có mẫu — ứng dụng dùng mẫu Bản mô tả sáng kiến chuẩn (I, II, III.1–III.4).
              </p>
            )}
          </div>
        </div>

        {/* SECTION 4: SPECIAL REQUIREMENTS */}
        <div>
          <h3 className="text-lg font-bold text-sky-800 border-b border-sky-100 pb-2 mb-4 uppercase tracking-wide flex items-center">
            4. Yêu cầu khác
            <span className="ml-2 text-xs bg-purple-100 text-purple-800 py-1 px-2 rounded-full font-normal capitalize normal-case tracking-normal">
              (Tùy chọn - AI sẽ tuân thủ nghiêm ngặt)
            </span>
          </h3>




          {/* Các tùy chọn yêu cầu chi tiết */}
          <div className="bg-purple-50 p-4 rounded-lg border border-purple-200 space-y-4">
            {/* 1. Số trang giới hạn */}
            <div className="flex items-center gap-4">
              <label className="text-sm font-medium text-gray-700 w-64 flex items-center gap-2">
                📄 Số trang SKKN cần giới hạn:
              </label>
              <input
                type="number"
                name="pageLimit"
                value={userInfo.pageLimit || ''}
                onChange={(e) => onChange('pageLimit', e.target.value === '' ? '' : parseInt(e.target.value) as any)}
                placeholder="10"
                min={3}
                max={60}
                className="w-24 p-2 border border-purple-200 rounded-lg text-sm focus:ring-purple-500 focus:border-purple-500 bg-white text-center"
              />
              <span className="text-xs text-gray-500">(Số trang Phần II–III.4; để trống = 10 trang. Mẫu Bản mô tả sáng kiến thường quy định 8–12 trang)</span>
            </div>

            {/* 1b. Số lượng giải pháp */}
            <div className="flex items-center gap-4 flex-wrap">
              <label className="text-sm font-medium text-gray-700 w-64 flex items-center gap-2">
                🎯 Số lượng giải pháp:
              </label>
              <div className="flex gap-2">
                {([0, 1, 2, 3] as const).map((count) => {
                  const labels: Record<number, string> = {
                    0: '🤖 Tự động',
                    1: '1 giải pháp',
                    2: '2 giải pháp',
                    3: '3 giải pháp',
                  };
                  const isSelected = (userInfo as any).solutionCount === count;
                  return (
                    <button
                      key={count}
                      type="button"
                      onClick={() => onChange('solutionCount', count as any)}
                      className={`px-3 py-1.5 rounded-lg text-sm font-medium transition-all border ${isSelected
                          ? 'bg-purple-600 text-white border-purple-600 shadow-md'
                          : 'bg-white text-gray-600 border-purple-200 hover:bg-purple-50 hover:border-purple-300'
                        }`}
                    >
                      {labels[count]}
                    </button>
                  );
                })}
              </div>
            </div>
            {(userInfo as any).solutionCount > 0 && (
              <p className="text-xs text-purple-600 ml-[17rem] -mt-2">
                ✅ AI sẽ viết chính xác <strong>{(userInfo as any).solutionCount} giải pháp</strong> trong dàn ý và Phần III.1
              </p>
            )}

            {/* 2. Thêm bài toán thực tế */}
            <div className="flex items-center gap-3">
              <input
                type="checkbox"
                id="includePracticalExamples"
                name="includePracticalExamples"
                checked={userInfo.includePracticalExamples || false}
                onChange={(e) => onChange('includePracticalExamples', e.target.checked as any)}
                className="w-5 h-5 text-purple-600 border-gray-300 rounded focus:ring-purple-500 cursor-pointer"
              />
              <label htmlFor="includePracticalExamples" className="text-sm font-medium text-gray-700 cursor-pointer select-none">
                📊 Thêm nhiều <strong className="text-purple-700">bài toán thực tế, ví dụ minh họa</strong>
              </label>
            </div>

            {/* 3. Bổ sung bảng biểu */}
            <div className="flex items-center gap-3">
              <input
                type="checkbox"
                id="includeStatistics"
                name="includeStatistics"
                checked={userInfo.includeStatistics || false}
                onChange={(e) => onChange('includeStatistics', e.target.checked as any)}
                className="w-5 h-5 text-purple-600 border-gray-300 rounded focus:ring-purple-500 cursor-pointer"
              />
              <label htmlFor="includeStatistics" className="text-sm font-medium text-gray-700 cursor-pointer select-none">
                📈 Bổ sung <strong className="text-purple-700">bảng biểu, số liệu thống kê</strong>
              </label>
            </div>

            {/* 4. Textarea cho yêu cầu bổ sung */}
            <div>
              <label className="text-sm font-medium text-gray-700 mb-2 block">
                ✏️ Yêu cầu bổ sung khác (tùy ý):
              </label>
              <textarea
                name="specialRequirements"
                value={userInfo.specialRequirements || ''}
                onChange={handleChange}
                placeholder="Nhập các yêu cầu đặc biệt khác của bạn. Ví dụ:
• Viết ngắn gọn phần cơ sở lý luận (khoảng 3 trang)
• Tập trung vào giải pháp ứng dụng AI
• Viết theo phong cách học thuật nghiêm túc..."
                className="w-full h-24 p-3 border border-purple-200 rounded-lg text-sm focus:ring-purple-500 focus:border-purple-500 bg-white placeholder-gray-400 resize-none"
              />
            </div>

            {/* Nút xác nhận lưu yêu cầu */}
            <div className="pt-3 border-t border-purple-200">
              <button
                onClick={() => onChange('requirementsConfirmed', !userInfo.requirementsConfirmed as any)}
                className={`w-full py-3 px-4 rounded-lg font-semibold transition-all flex items-center justify-center gap-2 ${userInfo.requirementsConfirmed
                  ? 'bg-green-600 text-white hover:bg-green-700 shadow-md'
                  : 'bg-purple-600 text-white hover:bg-purple-700 shadow-md'
                  }`}
              >
                {userInfo.requirementsConfirmed ? (
                  <>
                    <CheckCircle size={20} />
                    ✅ Đã xác nhận lưu yêu cầu - Bấm để sửa lại
                  </>
                ) : (
                  <>
                    <Save size={20} />
                    💾 Xác nhận lưu các yêu cầu này
                  </>
                )}
              </button>
              {userInfo.requirementsConfirmed && (
                <p className="mt-2 text-xs text-green-700 text-center font-medium">
                  ✅ Các yêu cầu đã được lưu! AI sẽ tuân thủ NGHIÊM NGẶT khi viết SKKN.
                </p>
              )}
              {!userInfo.requirementsConfirmed && (
                <p className="mt-2 text-xs text-purple-600 text-center">
                  💡 Hãy xác nhận để AI biết chính xác yêu cầu của bạn.
                </p>
              )}
            </div>
          </div>
        </div>

        {/* SECTION 5: MODE SELECTION */}
        <div className="pt-4 border-t border-gray-100">
          <h3 className="text-lg font-bold text-sky-800 mb-4">Tùy chọn khởi tạo</h3>

          <div className="flex space-x-4 mb-6">
            <button
              onClick={() => setMode('ai')}
              className={`flex-1 py-3 px-4 rounded-lg border-2 flex items-center justify-center gap-2 transition-all ${mode === 'ai'
                ? 'border-sky-500 bg-sky-50 text-sky-700 font-bold shadow-sm'
                : 'border-gray-200 text-gray-500 hover:border-gray-300'
                }`}
            >
              <Sparkles size={20} />
              AI Lập Dàn Ý Chi Tiết
            </button>
            <button
              onClick={() => setMode('manual')}
              className={`flex-1 py-3 px-4 rounded-lg border-2 flex items-center justify-center gap-2 transition-all ${mode === 'manual'
                ? 'border-sky-500 bg-sky-50 text-sky-700 font-bold shadow-sm'
                : 'border-gray-200 text-gray-500 hover:border-gray-300'
                }`}
            >
              <FileUp size={20} />
              Sử Dụng Dàn Ý Có Sẵn
            </button>
          </div>

          {mode === 'ai' ? (
            <div className="space-y-4 animate-fadeIn">
              <div className="bg-blue-50 p-4 rounded-lg text-sm text-blue-800 flex items-start gap-2">
                <Sparkles className="w-5 h-5 flex-shrink-0 mt-0.5" />
                <p>Hệ thống AI sẽ tự động phân tích đề tài và tạo ra dàn ý chi tiết gồm 6 phần chuẩn Bộ GD&ĐT. Bạn có thể chỉnh sửa lại sau khi tạo xong.</p>
              </div>
              <Button
                onClick={handleSubmitWithHistory}
                disabled={!isInfoValid || isSubmitting}
                isLoading={isSubmitting}
                className="w-full py-4 text-lg font-bold shadow-sky-500/30 shadow-lg"
              >
                {isSubmitting ? 'Đang khởi tạo...' : '🚀 Bắt đầu lập dàn ý ngay'}
              </Button>
            </div>
          ) : (
            <div className="space-y-4 animate-fadeIn">
              <div className="bg-gray-50 p-4 rounded-lg border border-gray-200 relative">
                {isProcessingFile && (
                  <div className="absolute inset-0 bg-white/80 flex items-center justify-center z-10 backdrop-blur-sm rounded-lg">
                    <div className="flex flex-col items-center gap-2">
                      <Loader2 className="w-8 h-8 text-sky-600 animate-spin" />
                      <p className="text-sm font-medium text-sky-700">{fileProgress || 'Đang đọc tài liệu...'}</p>
                    </div>
                  </div>
                )}
                <div className="flex justify-between items-center mb-2">
                  <label className="text-sm font-semibold text-gray-700">Nội dung dàn ý của bạn:</label>
                  <div>
                    <input
                      type="file"
                      ref={fileInputRef}
                      onChange={handleFileUpload}
                      className="hidden"
                      accept=".txt,.md,.docx,.pdf"
                    />
                    <button
                      onClick={() => fileInputRef.current?.click()}
                      className="text-xs font-semibold text-sky-600 bg-sky-50 px-3 py-1.5 rounded hover:bg-sky-100 transition-colors flex items-center gap-1.5 border border-sky-100"
                    >
                      <FileUp size={14} /> Upload (.docx, .pdf, .txt)
                    </button>
                  </div>
                </div>
                <textarea
                  value={manualContent}
                  onChange={(e) => setManualContent(e.target.value)}
                  placeholder="Nội dung sẽ xuất hiện ở đây sau khi upload file, hoặc bạn có thể dán (paste) trực tiếp..."
                  className="w-full h-64 p-3 border border-gray-300 rounded-md text-sm focus:ring-sky-500 focus:border-sky-500 font-mono"
                />
              </div>
              <Button
                onClick={() => onManualSubmit(manualContent)}
                disabled={!isInfoValid || !isManualValid || isProcessingFile}
                className="w-full py-4 text-lg font-bold bg-green-600 hover:bg-green-700 shadow-green-500/30 shadow-lg"
                icon={<ClipboardPaste size={20} />}
              >
                Sử dụng Dàn ý này & Tiếp tục
              </Button>
              {!isManualValid && (
                <p className="text-center text-xs text-gray-500">Vui lòng nhập nội dung dàn ý (tối thiểu 50 ký tự)</p>
              )}
            </div>
          )}

          {!isInfoValid && (
            <p className="text-center text-red-500 text-sm mt-4">Vui lòng điền đầy đủ các thông tin bắt buộc (*) ở phần trên trước khi tiếp tục.</p>
          )}
        </div>
      </div>

      {/* Modal hiển thị kết quả phân tích */}
      {showAnalysisModal && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4 backdrop-blur-sm">
          <div className="bg-white rounded-2xl max-w-2xl w-full max-h-[85vh] overflow-hidden shadow-2xl animate-in fade-in zoom-in duration-200">
            {/* Header */}
            <div className="p-4 bg-gradient-to-r from-emerald-600 to-teal-600 text-white flex justify-between items-center">
              <h3 className="font-bold text-lg flex items-center gap-2">
                <Search size={20} />
                📊 Kết quả phân tích sơ bộ
                <span className="text-xs bg-white/20 px-2 py-0.5 rounded-full">
                  {showAnalysisModal === 'ref' ? 'Tài liệu tham khảo' : 'Mẫu SKKN'}
                </span>
              </h3>
              <button
                onClick={() => setShowAnalysisModal(null)}
                className="p-1 hover:bg-white/20 rounded-lg transition-colors"
              >
                <X size={20} />
              </button>
            </div>

            {/* Content */}
            <div className="p-5 overflow-y-auto max-h-[65vh] prose prose-sm prose-emerald max-w-none">
              <div className="whitespace-pre-wrap text-gray-700 leading-relaxed">
                {showAnalysisModal === 'ref' ? refAnalysisResult : templateAnalysisResult}
              </div>
            </div>

            {/* Footer */}
            <div className="p-4 border-t border-gray-100 bg-gray-50 flex justify-end gap-3">
              <button
                onClick={() => setShowAnalysisModal(null)}
                className="px-4 py-2 text-sm font-medium text-gray-600 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 transition-colors"
              >
                Đóng
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Title Analysis Panel */}
      {titleAnalysis && (
        <TitleAnalysisPanel
          result={titleAnalysis}
          onClose={() => setTitleAnalysis(null)}
          onSelectTitle={handleSelectTitle}
        />
      )}
    </div>
  );
};
