/**
 * Chuyển công thức LaTeX (tập con thường gặp trong SKKN) sang công thức Word (OMML) của thư viện docx.
 * Hỗ trợ: \frac, \sqrt[n]{}, ^, _, \int, \sum, \prod, \lim, chữ Hy Lạp, toán tử, \text{}, \mathbb{}, \vec{}, \overline{},
 * môi trường cases/matrix (hiển thị dạng dòng). Lệnh không nhận ra được giữ lại dưới dạng chữ.
 */

import {
  Math as DocxMath,
  MathRun,
  MathFraction,
  MathRadical,
  MathSuperScript,
  MathSubScript,
  MathSubSuperScript,
  MathIntegral,
  MathSum,
  MathComponent,
} from 'docx';

type Atom =
  | { t: 'text'; v: string }
  | { t: 'group'; v: Atom[] }
  | { t: 'frac'; num: Atom[]; den: Atom[] }
  | { t: 'sqrt'; body: Atom[]; deg?: Atom[] }
  | { t: 'script'; base: Atom[]; sub?: Atom[]; sup?: Atom[] }
  | { t: 'nary'; kind: 'int' | 'sum'; body: Atom[]; sub?: Atom[]; sup?: Atom[] };

const SYMBOLS: Record<string, string> = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε', zeta: 'ζ', eta: 'η',
  theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π',
  rho: 'ρ', sigma: 'σ', tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  times: '×', cdot: '·', div: '÷', pm: '±', mp: '∓', ast: '∗', star: '⋆', circ: '∘', bullet: '•',
  le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠', approx: '≈', equiv: '≡', sim: '∼', simeq: '≃',
  cong: '≅', propto: '∝', ll: '≪', gg: '≫',
  infty: '∞', partial: '∂', nabla: '∇', forall: '∀', exists: '∃', neg: '¬', lnot: '¬', land: '∧', lor: '∨',
  in: '∈', notin: '∉', ni: '∋', subset: '⊂', subseteq: '⊆', supset: '⊃', supseteq: '⊇', cup: '∪', cap: '∩',
  emptyset: '∅', varnothing: '∅', setminus: '∖',
  to: '→', rightarrow: '→', leftarrow: '←', leftrightarrow: '↔', Rightarrow: '⇒', Leftarrow: '⇐',
  Leftrightarrow: '⇔', implies: '⇒', iff: '⇔', mapsto: '↦', uparrow: '↑', downarrow: '↓',
  angle: '∠', perp: '⊥', parallel: '∥', triangle: '△', degree: '°', prime: '′',
  ldots: '…', cdots: '⋯', dots: '…', vdots: '⋮', ddots: '⋱', mid: '∣',
  langle: '⟨', rangle: '⟩', lbrace: '{', rbrace: '}', lfloor: '⌊', rfloor: '⌋', lceil: '⌈', rceil: '⌉',
  vert: '|', Vert: '‖', backslash: '\\',
  quad: ' ', qquad: '  ', ',': ' ', ';': ' ', ':': ' ', '!': '', ' ': ' ',
  '{': '{', '}': '}', '%': '%', '$': '$', '&': '&', '#': '#', '_': '_', '|': '‖', '\\': ' ',
};

const DOUBLE_STRUCK: Record<string, string> = { R: 'ℝ', N: 'ℕ', Z: 'ℤ', Q: 'ℚ', C: 'ℂ', P: 'ℙ' };

const FUNCTION_NAMES = new Set([
  'sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'arcsin', 'arccos', 'arctan', 'sinh', 'cosh', 'tanh',
  'log', 'ln', 'lg', 'exp', 'lim', 'max', 'min', 'sup', 'inf', 'det', 'gcd', 'deg', 'arg', 'dim',
]);

// Lệnh chỉ ảnh hưởng hiển thị — bỏ qua
const IGNORED = new Set([
  'left', 'right', 'big', 'Big', 'bigg', 'Bigg', 'bigl', 'bigr', 'Bigl', 'Bigr',
  'displaystyle', 'textstyle', 'scriptstyle', 'limits', 'nolimits',
]);

const RAW_TEXT_COMMANDS = new Set(['text', 'textrm', 'textit', 'textbf', 'mbox', 'mathrm', 'operatorname']);
const STYLE_COMMANDS = new Set(['mathbf', 'mathit', 'boldsymbol', 'bm', 'mathsf', 'mathcal', 'mathscr']);

const ENV_BRACKETS: Record<string, [string, string]> = {
  cases: ['{', ''], matrix: ['', ''], pmatrix: ['(', ')'], bmatrix: ['[', ']'], vmatrix: ['|', '|'],
  Vmatrix: ['‖', '‖'], array: ['', ''], aligned: ['', ''], align: ['', ''], gathered: ['', ''],
};

const text = (v: string): Atom => ({ t: 'text', v });

const flattenText = (atoms: Atom[]): string => atoms.map(a => {
  switch (a.t) {
    case 'text': return a.v;
    case 'group': return flattenText(a.v);
    case 'frac': return `(${flattenText(a.num)})/(${flattenText(a.den)})`;
    case 'sqrt': return `√(${flattenText(a.body)})`;
    case 'script': return flattenText(a.base) + (a.sub ? `_${flattenText(a.sub)}` : '') + (a.sup ? `^${flattenText(a.sup)}` : '');
    case 'nary': return (a.kind === 'int' ? '∫' : '∑') + flattenText(a.body);
  }
}).join('');

class LatexParser {
  private i = 0;
  private readonly envStack: string[] = [];

  constructor(private readonly s: string) { }

  parse(): Atom[] {
    return this.parseList(false);
  }

  // Đọc danh sách atom tới hết chuỗi hoặc tới dấu } đóng nhóm hiện tại
  private parseList(insideGroup: boolean): Atom[] {
    const atoms: Atom[] = [];
    while (this.i < this.s.length) {
      const c = this.s[this.i];
      if (c === '}') {
        this.i++;
        if (insideGroup) return atoms;
        continue;
      }
      if (c === '{') {
        this.i++;
        atoms.push({ t: 'group', v: this.parseList(true) });
        continue;
      }
      if (c === '^' || c === '_') {
        this.i++;
        this.applyScript(atoms, c);
        continue;
      }
      if (c === '&') {
        this.i++;
        atoms.push(text(' '));
        continue;
      }
      if (/\s/.test(c)) {
        this.i++;
        continue;
      }
      if (c === '\\') {
        const consumedRest = this.parseCommand(atoms, insideGroup);
        if (consumedRest) return atoms;
        continue;
      }
      atoms.push(text(c));
      this.i++;
    }
    return atoms;
  }

  private skipSpaces() {
    while (this.i < this.s.length && /\s/.test(this.s[this.i])) this.i++;
  }

  // Đọc một tham số: {nhóm}, một lệnh, hoặc một ký tự
  private parseArg(): Atom[] {
    this.skipSpaces();
    const c = this.s[this.i];
    if (c === undefined) return [];
    if (c === '{') {
      this.i++;
      return this.parseList(true);
    }
    if (c === '\\') {
      const temp: Atom[] = [];
      this.parseCommand(temp, false, true);
      return temp;
    }
    this.i++;
    return [text(c)];
  }

  private readRawGroup(): string {
    this.skipSpaces();
    if (this.s[this.i] !== '{') {
      const c = this.s[this.i] ?? '';
      this.i++;
      return c;
    }
    let depth = 0;
    const start = this.i + 1;
    for (; this.i < this.s.length; this.i++) {
      if (this.s[this.i] === '{') depth++;
      else if (this.s[this.i] === '}') {
        depth--;
        if (depth === 0) {
          const raw = this.s.slice(start, this.i);
          this.i++;
          return raw;
        }
      }
    }
    return this.s.slice(start);
  }

  private readOptional(): Atom[] | undefined {
    this.skipSpaces();
    if (this.s[this.i] !== '[') return undefined;
    const end = this.s.indexOf(']', this.i);
    if (end < 0) return undefined;
    const inner = this.s.slice(this.i + 1, end);
    this.i = end + 1;
    return new LatexParser(inner).parse();
  }

  private applyScript(atoms: Atom[], kind: '^' | '_') {
    const arg = this.parseArg();
    const last = atoms.pop();
    if (last && last.t === 'nary') {
      if (kind === '_' && !last.sub) last.sub = arg;
      else if (kind === '^' && !last.sup) last.sup = arg;
      atoms.push(last);
      return;
    }
    if (last && last.t === 'script' && (kind === '_' ? !last.sub : !last.sup)) {
      if (kind === '_') last.sub = arg; else last.sup = arg;
      atoms.push(last);
      return;
    }
    const base = last ? [last] : [text('')];
    atoms.push(kind === '_' ? { t: 'script', base, sub: arg } : { t: 'script', base, sup: arg });
  }

  // Trả về true nếu lệnh đã đọc hết phần còn lại của nhóm hiện tại (\int, \sum)
  private parseCommand(atoms: Atom[], insideGroup: boolean, singleArg = false): boolean {
    this.i++; // bỏ dấu \
    const rest = this.s.slice(this.i);
    const nameMatch = rest.match(/^[a-zA-Z]+/);
    const name = nameMatch ? nameMatch[0] : (rest[0] ?? '');
    this.i += name.length || 1;

    if (IGNORED.has(name)) {
      // \left. hoặc \right. → bỏ dấu chấm
      if ((name === 'left' || name === 'right') && this.s[this.i] === '.') this.i++;
      return false;
    }

    switch (name) {
      case 'frac': case 'dfrac': case 'tfrac': case 'cfrac': {
        const num = this.parseArg();
        const den = this.parseArg();
        atoms.push({ t: 'frac', num, den });
        return false;
      }
      case 'sqrt': {
        const deg = this.readOptional();
        atoms.push({ t: 'sqrt', body: this.parseArg(), deg });
        return false;
      }
      case 'int': case 'iint': case 'iiint': case 'oint': case 'sum': case 'prod': case 'bigcup': case 'bigcap': {
        if (name === 'prod' || name === 'bigcup' || name === 'bigcap') {
          atoms.push(text(name === 'prod' ? '∏' : name === 'bigcup' ? '⋃' : '⋂'));
          return false;
        }
        const node: Atom = { t: 'nary', kind: name === 'sum' ? 'sum' : 'int', body: [] };
        // Đọc cận ngay sau ký hiệu
        for (let k = 0; k < 2; k++) {
          this.skipSpaces();
          const c = this.s[this.i];
          if (c === '_' || c === '^') {
            this.i++;
            const arg = this.parseArg();
            if (c === '_') node.sub = arg; else node.sup = arg;
          }
        }
        if (singleArg) {
          atoms.push(node);
          return false;
        }
        // Biểu thức dưới dấu tích phân/tổng: phần còn lại của nhóm hiện tại
        node.body = this.parseList(insideGroup);
        atoms.push(node);
        return true;
      }
      case 'begin': {
        const env = this.readRawGroup().replace(/\*$/, '');
        if (env === 'array') this.readRawGroup(); // bỏ khai báo cột {cc}
        this.envStack.push(env);
        const open = ENV_BRACKETS[env]?.[0] ?? '';
        if (open) atoms.push(text(open));
        return false;
      }
      case 'end': {
        const env = this.readRawGroup().replace(/\*$/, '');
        this.envStack.pop();
        const close = ENV_BRACKETS[env]?.[1] ?? '';
        if (close) atoms.push(text(close));
        return false;
      }
      case 'mathbb': {
        const raw = this.readRawGroup();
        atoms.push(text(Array.from(raw).map(ch => DOUBLE_STRUCK[ch] ?? ch).join('')));
        return false;
      }
      case 'vec': case 'overrightarrow': {
        atoms.push(text(flattenText(this.parseArg()) + '⃗'));
        return false;
      }
      case 'overline': case 'bar': {
        atoms.push(text(Array.from(flattenText(this.parseArg())).map(ch => ch + '̅').join('')));
        return false;
      }
      case 'hat': case 'widehat': {
        atoms.push(text(flattenText(this.parseArg()) + '̂'));
        return false;
      }
      case 'tilde': case 'widetilde': {
        atoms.push(text(flattenText(this.parseArg()) + '̃'));
        return false;
      }
      case 'dot': {
        atoms.push(text(flattenText(this.parseArg()) + '̇'));
        return false;
      }
    }

    if (RAW_TEXT_COMMANDS.has(name)) {
      atoms.push(text(this.readRawGroup()));
      return false;
    }
    if (STYLE_COMMANDS.has(name)) {
      atoms.push({ t: 'group', v: this.parseArg() });
      return false;
    }
    if (name === '\\') {
      // Xuống dòng trong môi trường cases/matrix
      atoms.push(text(this.envStack.length > 0 ? '; ' : ' '));
      return false;
    }
    if (FUNCTION_NAMES.has(name)) {
      atoms.push(text(name));
      return false;
    }
    if (SYMBOLS[name] !== undefined) {
      atoms.push(text(SYMBOLS[name]));
      return false;
    }
    // Lệnh không hỗ trợ: giữ tên để người dùng còn sửa được
    atoms.push(text(name));
    return false;
  }
}

const toComponents = (atoms: Atom[]): MathComponent[] => {
  const out: MathComponent[] = [];
  let buffer = '';
  const flush = () => {
    if (buffer) {
      out.push(new MathRun(buffer));
      buffer = '';
    }
  };
  const nonEmpty = (items: Atom[] | undefined): MathComponent[] => {
    const comps = toComponents(items || []);
    return comps.length > 0 ? comps : [new MathRun('')];
  };

  for (const atom of atoms) {
    if (atom.t === 'text') {
      buffer += atom.v;
      continue;
    }
    if (atom.t === 'group') {
      flush();
      out.push(...toComponents(atom.v));
      continue;
    }
    flush();
    switch (atom.t) {
      case 'frac':
        out.push(new MathFraction({ numerator: nonEmpty(atom.num), denominator: nonEmpty(atom.den) }));
        break;
      case 'sqrt':
        out.push(new MathRadical({ children: nonEmpty(atom.body), ...(atom.deg ? { degree: nonEmpty(atom.deg) } : {}) }));
        break;
      case 'script': {
        const base = nonEmpty(atom.base);
        if (atom.sub && atom.sup) {
          out.push(new MathSubSuperScript({ children: base, subScript: nonEmpty(atom.sub), superScript: nonEmpty(atom.sup) }));
        } else if (atom.sub) {
          out.push(new MathSubScript({ children: base, subScript: nonEmpty(atom.sub) }));
        } else {
          out.push(new MathSuperScript({ children: base, superScript: nonEmpty(atom.sup) }));
        }
        break;
      }
      case 'nary': {
        const options = {
          children: nonEmpty(atom.body),
          ...(atom.sub ? { subScript: nonEmpty(atom.sub) } : {}),
          ...(atom.sup ? { superScript: nonEmpty(atom.sup) } : {}),
        };
        out.push(atom.kind === 'sum' ? new MathSum(options) : new MathIntegral(options));
        break;
      }
    }
  }
  flush();
  return out;
};

/**
 * LaTeX → đối tượng Math của docx. Lỗi phân tích → công thức dạng chữ (không làm hỏng file).
 */
export const latexToDocxMath = (latex: string): DocxMath => {
  try {
    const components = toComponents(new LatexParser(latex.trim()).parse());
    return new DocxMath({ children: components.length > 0 ? components : [new MathRun(latex)] });
  } catch (error) {
    console.warn('Không chuyển được công thức LaTeX, giữ dạng chữ:', latex, error);
    return new DocxMath({ children: [new MathRun(latex)] });
  }
};

// Dùng cho kiểm thử: dạng chữ của công thức sau khi phân tích
export const latexToPlainText = (latex: string): string => flattenText(new LatexParser(latex.trim()).parse());
