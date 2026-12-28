// Извлечение текста из PDF без внешних зависимостей — для импорта банковских
// выписок прямо на устройстве.
//
// Поддерживается: PDF с текстовым слоем, FlateDecode, object streams,
// ToUnicode-CMap (bfchar/bfrange), кодировка Differences (Adobe glyph names,
// включая кириллицу afii100xx), операторы BT/ET, Tf, Tm, Td, TD, T*, TL,
// Tj, TJ, ', ", cm, q/Q.
//
// Не поддерживается (будет понятная ошибка/пустой текст): сканы без текстового
// слоя, зашифрованные PDF, фильтры кроме FlateDecode.
//
// API:
//   const { pages } = await extractPdfText(arrayBuffer);
//   pages: [{ index, items: [{ x, y, size, text }] }]
//   const rows = buildRows(page.items); // [{ y, cells: [{ x, text, size }] }]

const WS = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIM = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);

function toLatin1(bytes) {
  let out = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return out;
}

function fromLatin1(str) {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
  return out;
}

/**
 * FlateDecode через DecompressionStream (есть в WebView 103+ и в Node 18+).
 * Возвращает null, если поток распаковать не удалось (не роняем разбор).
 */
async function tryInflate(bytes, format) {
  const ds = new DecompressionStream(format);
  const writer = ds.writable.getWriter();
  writer.write(bytes).catch(() => {});
  writer.close().catch(() => {});
  const reader = ds.readable.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

async function inflate(bytes) {
  if (typeof DecompressionStream === "undefined") {
    throw new Error(
      "Не удалось распаковать PDF: нужен WebView 103 или новее (обновите Android System WebView)"
    );
  }
  try {
    return await tryInflate(bytes, "deflate");
  } catch (e) {
    try {
      return await tryInflate(bytes, "deflate-raw");
    } catch (e2) {
      return null;
    }
  }
}

/** Все объекты файла (включая распакованные из object streams). */
async function readObjects(src) {
  const objs = new Map();
  const re = /(\d+)\s+(\d+)\s+obj\b/g;
  let m;
  while ((m = re.exec(src))) {
    const num = Number(m[1]);
    const start = m.index + m[0].length;
    const end = src.indexOf("endobj", start);
    if (end < 0) break;
    objs.set(num, src.slice(start, end));
    re.lastIndex = end + 6;
  }

  // object streams (/Type/ObjStm): внутри лежат сжатые объекты
  for (const [, body] of [...objs]) {
    const d = dictOf(body);
    if (!/\/Type\s*\/ObjStm\b/.test(d)) continue;
    const data = await streamOf(d, body, objs);
    if (!data) continue;
    const text = toLatin1(data);
    const n = Number((/\/N\s+(\d+)/.exec(d) || [])[1] || 0);
    const first = Number((/\/First\s+(\d+)/.exec(d) || [])[1] || 0);
    const header = text.slice(0, first).trim().split(/\s+/).map(Number);
    const pairs = [];
    for (let i = 0; i + 1 < header.length && pairs.length < n; i += 2) {
      pairs.push([header[i], header[i + 1]]);
    }
    for (let i = 0; i < pairs.length; i++) {
      const [onum, off] = pairs[i];
      const a = first + off;
      const b = i + 1 < pairs.length ? first + pairs[i + 1][1] : text.length;
      if (!objs.has(onum)) objs.set(onum, text.slice(a, b));
    }
  }
  return objs;
}

function dictOf(body) {
  const i = body.indexOf("stream");
  return i < 0 ? body : body.slice(0, i);
}

/** Байты потока объекта (без распаковки). */
function rawStreamBytes(d, body, objs) {
  const m = /stream\r?\n/.exec(body);
  if (!m) return null;
  const start = m.index + m[0].length;
  let len = null;
  const indirect = /\/Length\s+(\d+)\s+0\s+R/.exec(d);
  if (indirect && objs) {
    const lbody = objs.get(Number(indirect[1]));
    if (lbody) {
      const n = Number(String(lbody).replace(/[^\d]/g, ""));
      if (Number.isFinite(n)) len = n;
    }
  }
  if (len === null) {
    const direct = /\/Length\s+(\d+)/.exec(d);
    if (direct) len = Number(direct[1]);
  }
  if (len !== null && len >= 0 && start + len <= body.length) {
    return fromLatin1(body.slice(start, start + len));
  }
  const end = body.indexOf("endstream", start);
  if (end < 0) return null;
  return fromLatin1(body.slice(start, end).replace(/\r?\n$/, ""));
}

/** Данные потока с учётом /Filter. */
async function streamOf(d, body, objs) {
  const raw = rawStreamBytes(d, body, objs);
  if (!raw) return null;
  if (/\/Filter/.test(d)) {
    if (!/\/FlateDecode/.test(d)) return null; // другие фильтры не поддерживаем
    return inflate(raw);
  }
  return raw;
}

// ---------- Шрифты и кодировки ----------

// Имена глифов (Adobe Glyph List): стандартные + кириллица afii100xx.
const GLYPHS = {
  space: " ", nbspace: " ", exclam: "!", quotedbl: '"', numbersign: "#", dollar: "$",
  percent: "%", ampersand: "&", quotesingle: "'", parenleft: "(", parenright: ")",
  asterisk: "*", plus: "+", comma: ",", hyphen: "-", minus: "−", period: ".", slash: "/",
  zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7",
  eight: "8", nine: "9", colon: ":", semicolon: ";", less: "<", equal: "=", greater: ">",
  question: "?", at: "@", bracketleft: "[", backslash: "\\", bracketright: "]",
  asciicircum: "^", underscore: "_", grave: "`", braceleft: "{", bar: "|",
  braceright: "}", asciitilde: "~", bullet: "•", endash: "–", emdash: "—",
  quoteleft: "‘", quoteright: "’", quotedblleft: "“", quotedblright: "”",
  ellipsis: "…", afii61352: "№", afii10023: "Ё", afii10071: "ё", rub: "₽",
};
// Кириллица в Adobe Glyph List: прописные afii10017…afii10049 (А…Я),
// строчные afii10065…afii10097 (а…я); буква «ё» — afii10023/afii10071 внутри ряда.
const CYR_UPPER = "АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ";
const CYR_LOWER = "абвгдеёжзийклмнопрстуфхцчшщъыьэюя";

function glyphToChar(name) {
  if (!name) return "";
  if (GLYPHS[name] !== undefined) return GLYPHS[name];
  if (name.length === 1) return name;
  const afii = /^afii(\d+)$/.exec(name);
  if (afii) {
    const n = Number(afii[1]);
    if (n >= 10017 && n <= 10049) return CYR_UPPER[n - 10017]; // А..Я
    if (n >= 10065 && n <= 10097) return CYR_LOWER[n - 10065]; // а..я
    return "";
  }
  const uni = /^uni([0-9A-Fa-f]{4})/.exec(name);
  if (uni) return String.fromCharCode(parseInt(uni[1], 16));
  const u = /^u([0-9A-Fa-f]{4,6})$/.exec(name);
  if (u) return String.fromCharCode(parseInt(u[1], 16));
  return "";
}

function parseDifferences(d) {
  const out = new Map();
  const block = /\/Differences\s*\[([\s\S]*?)\]/.exec(d);
  if (!block) return out;
  let code = 0;
  const re = /(\d+)|(\/[^\s/<>\[\]()]+)/g;
  let m;
  while ((m = re.exec(block[1]))) {
    if (m[1]) {
      code = Number(m[1]);
    } else {
      out.set(code, glyphToChar(m[2].slice(1)));
      code += 1;
    }
  }
  return out;
}

function parseToUnicode(text, cmap) {
  const hexToStr = (hex) => {
    let s = "";
    for (let i = 0; i + 3 < hex.length + 1; i += 4) {
      const code = parseInt(hex.slice(i, i + 4), 16);
      if (Number.isFinite(code)) s += String.fromCharCode(code);
    }
    return s;
  };
  for (const block of text.match(/beginbfchar([\s\S]*?)endbfchar/g) || []) {
    const re = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
    let m;
    while ((m = re.exec(block))) {
      cmap.set(parseInt(m[1], 16), hexToStr(m[2]));
    }
  }
  for (const block of text.match(/beginbfrange([\s\S]*?)endbfrange/g) || []) {
    const re = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]+)>|\[([\s\S]*?)\])/g;
    let m;
    while ((m = re.exec(block))) {
      const lo = parseInt(m[1], 16);
      const hi = parseInt(m[2], 16);
      if (m[3]) {
        const base = parseInt(m[3], 16);
        for (let c = lo; c <= hi && c - lo < 4096; c++) {
          cmap.set(c, String.fromCharCode(base + (c - lo)));
        }
      } else {
        const vals = m[4].match(/<([0-9A-Fa-f]+)>/g) || [];
        vals.forEach((v, i) => {
          const c = lo + i;
          if (c <= hi) cmap.set(c, hexToStr(v.slice(1, -1)));
        });
      }
    }
  }
}

async function loadFonts(objs) {
  const fonts = new Map();
  for (const [num, body] of objs) {
    const d = dictOf(body);
    if (!/\/Type\s*\/Font\b/.test(d)) continue;
    const subtype = (/\/Subtype\s*\/(\w+)/.exec(d) || [])[1] || "";
    if (/^CIDFontType/.test(subtype)) continue; // вложенный CID-шрифт, не самостоятельный
    const two = subtype === "Type0" || /\/Identity-[HV]/.test(d);
    const cmap = new Map();
    const tu = /\/ToUnicode\s+(\d+)\s+0\s+R/.exec(d);
    if (tu) {
      const tbody = objs.get(Number(tu[1]));
      if (tbody) {
        const data = await streamOf(dictOf(tbody), tbody, objs);
        if (data) parseToUnicode(toLatin1(data), cmap);
      }
    }
    fonts.set(num, {
      two,
      cmap,
      glyphs: parseDifferences(d),
      base: (/\/BaseFont\s*\/([^\s/<>[\]()]+)/.exec(d) || [])[1] || "",
    });
  }
  return fonts;
}

/** Порядок страниц из дерева /Pages. */
function collectPages(objs) {
  let root = null;
  for (const [, body] of objs) {
    const d = dictOf(body);
    if (/\/Type\s*\/Catalog\b/.test(d)) {
      const m = /\/Pages\s+(\d+)\s+0\s+R/.exec(d);
      if (m) {
        root = Number(m[1]);
        break;
      }
    }
  }
  const pages = [];
  const seen = new Set();
  const walk = (num) => {
    if (seen.has(num)) return;
    seen.add(num);
    const body = objs.get(num);
    if (!body) return;
    const d = dictOf(body);
    const kids = /\/Kids\s*\[([\s\S]*?)\]/.exec(d);
    if (kids) {
      const re = /(\d+)\s+0\s+R/g;
      let m;
      while ((m = re.exec(kids[1]))) walk(Number(m[1]));
    } else if (/\/Type\s*\/Page\b/.test(d)) {
      pages.push(num);
    }
  };
  if (root !== null) walk(root);
  return pages;
}

/** Байты всех content-потоков страницы (склеенные). */
async function pageContent(objs, pageNum) {
  const body = objs.get(pageNum);
  if (!body) return null;
  const d = dictOf(body);
  const contents = /\/Contents\s*(\[[\s\S]*?\]|\d+\s+0\s+R)/.exec(d);
  if (!contents) return null;
  const refs = [];
  const re = /(\d+)\s+0\s+R/g;
  let m;
  while ((m = re.exec(contents[1]))) refs.push(Number(m[1]));
  const parts = [];
  for (const ref of refs) {
    const cbody = objs.get(ref);
    if (!cbody) continue;
    const data = await streamOf(dictOf(cbody), cbody, objs);
    if (data) parts.push(toLatin1(data));
  }
  return parts.length ? parts.join("\n") : null;
}

// ---------- Разбор content-потока ----------

function tokenize(src) {
  const tokens = [];
  const n = src.length;
  let i = 0;
  while (i < n) {
    const c = src[i];
    if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === "\f" || c === "\0") {
      i += 1;
      continue;
    }
    if (c === "%") {
      const j = src.indexOf("\n", i);
      i = j < 0 ? n : j + 1;
      continue;
    }
    // inline image: BI … ID <binary> EI — пропускаем
    if (c === "B" && src[i + 1] === "I" && (i + 2 >= n || /[\s/]/.test(src[i + 2]))) {
      const k = src.indexOf("EI", i + 2);
      i = k < 0 ? n : k + 2;
      continue;
    }
    if (c === "(") {
      let depth = 1;
      let j = i + 1;
      let buf = "";
      while (j < n && depth > 0) {
        const ch = src[j];
        if (ch === "\\") {
          const nx = src[j + 1];
          if (nx === "n") buf += "\n";
          else if (nx === "r") buf += "\r";
          else if (nx === "t") buf += "\t";
          else if (nx === "b") buf += "\b";
          else if (nx === "f") buf += "\f";
          else if (nx === "\n") buf += "";
          else if (nx >= "0" && nx <= "7") {
            const oct = /^[0-7]{1,3}/.exec(src.slice(j + 1, j + 4));
            buf += String.fromCharCode(parseInt(oct[0], 8) & 0xff);
            j += oct[0].length;
          } else if (nx !== undefined) buf += nx;
          j += 2;
          continue;
        }
        if (ch === "(") depth += 1;
        else if (ch === ")") {
          depth -= 1;
          if (depth === 0) {
            j += 1;
            break;
          }
        }
        buf += ch;
        j += 1;
      }
      tokens.push({ t: "str", v: buf });
      i = j;
      continue;
    }
    if (c === "<" && src[i + 1] !== "<") {
      const j = src.indexOf(">", i);
      let hx = src.slice(i + 1, j).replace(/[^0-9A-Fa-f]/g, "");
      if (hx.length % 2) hx += "0";
      let buf = "";
      for (let k = 0; k < hx.length; k += 2) {
        buf += String.fromCharCode(parseInt(hx.slice(k, k + 2), 16));
      }
      tokens.push({ t: "str", v: buf });
      i = j + 1;
      continue;
    }
    if (c === "<" || c === ">") {
      i += src[i + 1] === c ? 2 : 1; // << >> — игнорируем
      continue;
    }
    if (c === "[" || c === "]") {
      i += 1;
      continue;
    }
    if (c === "/") {
      let j = i + 1;
      while (j < n && !/[\s/<>[\]()%{}]/.test(src[j])) j += 1;
      tokens.push({ t: "name", v: src.slice(i + 1, j) });
      i = j;
      continue;
    }
    const num = /^[-+]?(?:\d+\.?\d*|\.\d+)/.exec(src.slice(i, i + 24));
    if (num) {
      tokens.push({ t: "num", v: Number(num[0]) });
      i += num[0].length;
      continue;
    }
    const op = /^[A-Za-z*'"]+/.exec(src.slice(i, i + 16));
    if (op) {
      tokens.push({ t: "op", v: op[0] });
      i += op[0].length;
      continue;
    }
    i += 1;
  }
  return tokens;
}

/** Имена ресурсов шрифтов (/F1, /F2, …) → шрифт. */
function resolveFontMap(objs, fonts) {
  const map = new Map();
  const addPairs = (text) => {
    const re = /\/([A-Za-z0-9_.+-]+)\s+(\d+)\s+0\s+R/g;
    let m;
    while ((m = re.exec(text))) {
      const fnum = Number(m[2]);
      if (fonts.has(fnum)) map.set(m[1], fonts.get(fnum));
    }
  };
  for (const [, body] of objs) {
    const d = dictOf(body);
    let i = d.indexOf("/Font");
    while (i >= 0) {
      const rest = d.slice(i + 5);
      const direct = /^\s*<<([\s\S]*?)>>/.exec(rest);
      if (direct) {
        addPairs(direct[1]);
      } else {
        const indirect = /^\s+(\d+)\s+0\s+R/.exec(rest);
        if (indirect) {
          const target = objs.get(Number(indirect[1]));
          if (target) {
            const td = dictOf(target);
            const inner = /<<([\s\S]*?)>>/.exec(td);
            addPairs(inner ? inner[1] : td);
          }
        }
      }
      i = d.indexOf("/Font", i + 5);
    }
  }
  return map;
}

function decodeStr(buf, font) {
  let out = "";
  if (font && font.two) {
    for (let i = 0; i + 1 < buf.length; i += 2) {
      const code = (buf.charCodeAt(i) << 8) | buf.charCodeAt(i + 1);
      if (font.cmap.has(code)) out += font.cmap.get(code);
      else out += "?";
    }
    return out;
  }
  for (let i = 0; i < buf.length; i++) {
    const code = buf.charCodeAt(i);
    if (font && font.cmap.has(code)) out += font.cmap.get(code);
    else if (font && font.glyphs && font.glyphs.has(code)) out += font.glyphs.get(code);
    else if (code >= 32 && code < 127) out += String.fromCharCode(code);
    else out += "?";
  }
  return out;
}

function mul(m1, m2) {
  const [a1, b1, c1, d1, e1, f1] = m1;
  const [a2, b2, c2, d2, e2, f2] = m2;
  return [
    a1 * a2 + b1 * c2,
    a1 * b2 + b1 * d2,
    c1 * a2 + d1 * c2,
    c1 * b2 + d1 * d2,
    e1 * a2 + f1 * c2 + e2,
    e1 * b2 + f1 * d2 + f2,
  ];
}

/** Текстовые фрагменты одного content-потока с координатами. */
function extractItems(content, fontmap) {
  const items = [];
  let ctm = [1, 0, 0, 1, 0, 0];
  let tm = [1, 0, 0, 1, 0, 0];
  let tlm = [1, 0, 0, 1, 0, 0];
  let leading = 0;
  let font = null;
  let size = 10;
  const stack = [];
  let operands = [];

  const show = (text) => {
    if (!text || !text.trim()) return;
    const pos = mul(ctm, tm);
    items.push({
      x: Math.round(pos[4] * 10) / 10,
      y: Math.round(pos[5] * 10) / 10,
      size,
      text,
    });
  };

  for (const tok of tokenize(content)) {
    if (tok.t !== "op") {
      operands.push(tok);
      continue;
    }
    const op = tok.v;
    const nums = operands.filter((o) => o.t === "num").map((o) => o.v);
    if (op === "q") {
      stack.push(ctm.slice());
    } else if (op === "Q") {
      if (stack.length) ctm = stack.pop();
    } else if (op === "cm" && nums.length >= 6) {
      ctm = mul(ctm, nums.slice(-6));
    } else if (op === "BT") {
      tm = [1, 0, 0, 1, 0, 0];
      tlm = [1, 0, 0, 1, 0, 0];
    } else if (op === "Tf" && operands.length >= 2) {
      const nameTok = operands.find((o) => o.t === "name");
      if (nameTok) font = fontmap.get(nameTok.v) || null;
      if (nums.length) size = nums[nums.length - 1];
    } else if (op === "Tm" && nums.length >= 6) {
      tm = nums.slice(-6);
      tlm = tm.slice();
    } else if (op === "Td" || op === "TD") {
      if (nums.length >= 2) {
        const [tx, ty] = nums.slice(-2);
        if (op === "TD") leading = -ty;
        tlm = mul([1, 0, 0, 1, tx, ty], tlm);
        tm = tlm.slice();
      }
    } else if (op === "TL" && nums.length) {
      leading = nums[nums.length - 1];
    } else if (op === "T*") {
      tlm = mul([1, 0, 0, 1, 0, -leading], tlm);
      tm = tlm.slice();
    } else if (op === "Tj" || op === "'" || op === '"') {
      if (op !== "Tj") {
        tlm = mul([1, 0, 0, 1, 0, -leading], tlm);
        tm = tlm.slice();
      }
      const s = operands.filter((o) => o.t === "str").pop();
      if (s) show(decodeStr(s.v, font));
    } else if (op === "TJ") {
      let text = "";
      for (const o of operands) {
        if (o.t === "str") text += decodeStr(o.v, font);
      }
      show(text);
    }
    operands = [];
  }
  return items;
}

/**
 * Извлекает текст из PDF: страницы с фрагментами {x, y, size, text}.
 * Координаты — в пунктах PDF (начало внизу слева, y больше = выше).
 */
export async function extractPdfText(arrayBuffer) {
  const bytes = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
  if (!bytes.length) throw new Error("Пустой файл");
  const src = toLatin1(bytes);
  if (!src.startsWith("%PDF-")) throw new Error("Файл не является PDF");
  if (/\/Encrypt\s+\d+\s+0\s+R/.test(src) || /\/Encrypt\s*<</.test(src)) {
    throw new Error("PDF защищён паролем — сохраните выписку без пароля");
  }

  const objs = await readObjects(src);
  const fonts = await loadFonts(objs);
  const fontmap = resolveFontMap(objs, fonts);

  const pageNums = collectPages(objs);
  const pages = [];
  if (pageNums.length) {
    for (let i = 0; i < pageNums.length; i++) {
      const content = await pageContent(objs, pageNums[i]);
      pages.push({ index: i, items: content ? extractItems(content, fontmap) : [] });
    }
  } else {
    // Fallback: дерева страниц нет — берём все потоки с текстовыми операторами
    let idx = 0;
    for (const [, body] of objs) {
      const data = await streamOf(dictOf(body), body, objs);
      if (!data) continue;
      const content = toLatin1(data);
      if (!/\bBT\b/.test(content)) continue;
      pages.push({ index: idx++, items: extractItems(content, fontmap) });
    }
  }

  const total = pages.reduce((sum, p) => sum + p.items.length, 0);
  if (!total) {
    throw new Error(
      "В PDF нет текстового слоя (похоже на скан или картинку). Загрузите выписку, сохранённую из интернет-банка"
    );
  }
  return { pages };
}

/**
 * Группирует фрагменты в строки: [{ y, cells: [{ x, text, size }] }].
 * Строки — сверху вниз (y по убыванию), ячейки — слева направо.
 */
export function buildRows(items, tol = 2.5) {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const rows = [];
  for (const it of sorted) {
    const last = rows[rows.length - 1];
    if (last && Math.abs(last.y - it.y) <= tol) last.cells.push(it);
    else rows.push({ y: it.y, cells: [it] });
  }
  for (const row of rows) row.cells.sort((a, b) => a.x - b.x);
  return rows;
}

/** Склеивает ячейки строки в текст: «близкие» — без разделителя. */
export function rowText(row, gap = 6) {
  let out = "";
  let prevEnd = null;
  for (const c of row.cells) {
    if (prevEnd !== null && c.x - prevEnd > gap) out += "  ";
    out += c.text;
    prevEnd = c.x + c.text.length * c.size * 0.45;
  }
  return out.trim();
}
