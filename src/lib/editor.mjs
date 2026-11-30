/**
 * 代码编辑器的**纯逻辑**：缩进、自动配对、光标换算。
 *
 * 这里不碰 DOM、不碰 React，全部是「文本进、文本出」的函数，所以能直接
 * 单测。组件层（`CodeEditor`）只负责把键盘事件换算成这里的调用，再把结果
 * 交回 store 并复位光标。
 *
 * 为什么不用 Monaco / CodeMirror：插件运行时零依赖，只发一个 `main.js`，
 * 用户不跑 npm install。Monaco 压缩后也有几 MB，直接出局。能接受的代价是
 * 没有补全和跳转定义——那两项必须有语言服务，不是补几行代码能解决的。
 * 这里补的是「没有它就没法顺畅写代码」的那一层：Tab 缩进、回车保持缩进、
 * 括号闭合、行号、当前行。
 */

/** 一层缩进。力扣各语言模板都用 4 个空格（C 系也是空格不是 \t），
 *  统一 4 个，不按语言区分——多一份会漂的配置就多一处 bug。 */
export const INDENT = "    ";

/**
 * 按 `\n` 切行，行尾的 `\r` 保留在行内容里。
 *
 * 不能顺手把 `\r` 去掉：用户在 Windows 上粘贴的代码是 CRLF，改了就等于
 * 替他重写文件，提交上去和本地不一致。
 *
 * @param {string} text
 * @returns {string[]} 至少一项；结尾换行会产生一个空行，与编辑器显示一致
 */
export function splitLines(text) {
  return String(text == null ? "" : text).split("\n");
}

/**
 * 光标所在的行号（1 起）与列号（0 起）。
 *
 * @param {string} text
 * @param {number} caret
 * @returns {{ line: number, col: number }}
 */
export function caretPosition(text, caret) {
  const src = String(text || "");
  const pos = Math.max(0, Math.min(Number(caret) || 0, src.length));
  let line = 1;
  let last = -1;
  for (let i = 0; i < pos; i += 1) {
    if (src[i] === "\n") {
      line += 1;
      last = i;
    }
  }
  return { line, col: pos - last - 1 };
}

/**
 * 第 `line`（1 起）行的起始偏移。
 *
 * @param {string} text
 * @param {number} line
 * @returns {number}
 */
export function lineStartOffset(text, line) {
  const src = String(text || "");
  const target = Math.max(1, Number(line) || 1);
  let cur = 1;
  for (let i = 0; i < src.length; i += 1) {
    if (cur === target) return i;
    if (src[i] === "\n") cur += 1;
  }
  return src.length;
}

/** 一行的前导空白（空格与 tab 混合时原样保留）。 */
export function leadingWhitespace(line) {
  const m = /^[ \t]*/.exec(String(line || ""));
  return m ? m[0] : "";
}

/** 空白串的视觉宽度：tab 按 `tabSize` 折算，用于缩进对齐判断。 */
export function indentWidth(ws, tabSize) {
  const tab = tabSize || 4;
  let w = 0;
  for (const ch of String(ws || "")) w += ch === "\t" ? tab - (w % tab) : 1;
  return w;
}

/**
 * Tab / Shift+Tab：多行选区整体缩进或反缩进。
 *
 * 单行与多行走同一条路径——选中一行中间某处按 Tab，行为要和选中整行一致，
 * 否则用户得先精确选中行首才能缩进。
 *
 * @param {string} text
 * @param {number} start 选区起点
 * @param {number} end 选区终点
 * @param {boolean} outdent true 为 Shift+Tab
 * @returns {{ text: string, start: number, end: number }}
 */
export function indentSelection(text, start, end, outdent) {
  const src = String(text || "");
  let s = Math.max(0, Math.min(Number(start) || 0, src.length));
  let e = Math.max(0, Math.min(Number(end) || 0, src.length));
  if (s > e) {
    const t = s;
    s = e;
    e = t;
  }

  // 选区终点正好停在换行符上时，那一行不该被算进来——否则选中到行尾按
  // Tab，会连**下一行**一起缩进。
  let blockEnd = e;
  if (blockEnd > s && src[blockEnd - 1] === "\n") blockEnd -= 1;
  const blockStart = src.lastIndexOf("\n", s - 1) + 1;
  const block = src.slice(blockStart, Math.max(blockEnd, blockStart));

  const lines = block.split("\n");
  const out = [];
  // 每行的插入位置（相对 blockStart）与插入长度。锚点只要在插入位置之后，
  // 就按这个长度平移——比「算行号再累加」简单，也不会在行尾这种边界上
  // 算错（之前 e 落在最后一行行尾时被挪进了下一行中间）。
  const edits = [];
  let consumed = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    let changed = line;
    let delta = 0;
    if (outdent) {
      // 反缩进：优先吃掉一个 tab，否则最多吃掉一层空格。
      if (line.startsWith("\t")) {
        changed = line.slice(1);
        delta = -1;
      } else if (line.startsWith(INDENT)) {
        changed = line.slice(INDENT.length);
        delta = -INDENT.length;
      } else {
        const ws = /^ {1,4}/.exec(line);
        if (ws) {
          changed = line.slice(ws[0].length);
          delta = -ws[0].length;
        }
      }
    } else {
      // 空行不缩进：给空行加空格，下次在那里回车会多出一层缩进，越滚越深。
      if (line.trim() !== "") {
        changed = INDENT + line;
        delta = INDENT.length;
      }
    }
    if (delta !== 0) edits.push({ at: blockStart + consumed, delta });
    out.push(changed);
    consumed += line.length + 1;
  }

  const nextText = src.slice(0, blockStart) + out.join("\n") + src.slice(blockStart + block.length);

  const shift = (anchor) => {
    let n = anchor;
    for (const ed of edits) if (ed.at <= anchor) n += ed.delta;
    return clamp(n, 0, nextText.length);
  };

  return { text: nextText, start: shift(s), end: shift(e) };
}

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(n, hi));
}

/**
 * 回车时的自动缩进。
 *
 * 新行沿用当前行的前导空白；如果当前行以开括号或冒号结尾，再多缩进一层。
 * 另外，光标正好夹在 `{}` `()` `[]` 中间时，要把右括号换到下一行并单独
 * 缩进一层——这是写代码时回车频率最高的一种情况。
 *
 * @param {string} text
 * @param {number} caret
 * @param {number} [selectionEnd] 有选区时先删选区
 * @returns {{ text: string, caret: number }}
 */
export function indentOnEnter(text, caret, selectionEnd) {
  const src = String(text || "");
  const pos = clamp(Number(caret) || 0, 0, src.length);
  const selEnd = selectionEnd == null ? pos : clamp(Number(selectionEnd) || 0, 0, src.length);
  const selStart = Math.min(pos, selEnd);

  // 有选区时回车等价于「删掉选区再换行」，和浏览器默认行为一致。
  const base = src.slice(0, selStart) + src.slice(Math.max(pos, selEnd));
  const at = selStart;

  const lineBegin = base.lastIndexOf("\n", at - 1) + 1;
  const lineEndRaw = base.indexOf("\n", at);
  const lineEnd = lineEndRaw === -1 ? base.length : lineEndRaw;
  const before = base.slice(lineBegin, at);
  const after = base.slice(at, lineEnd);
  const ws = leadingWhitespace(base.slice(lineBegin, lineEnd));

  // 光标夹在成对括号中间：`{|}` → 拆成三行，中间那行多缩进一层。
  const prevCh = before.slice(-1);
  const nextCh = after.slice(0, 1);
  if ((prevCh === "{" && nextCh === "}") || (prevCh === "(" && nextCh === ")") || (prevCh === "[" && nextCh === "]")) {
    const inner = ws + INDENT;
    const insert = "\n" + inner + "\n" + ws;
    const next = base.slice(0, at) + insert + base.slice(at);
    return { text: next, caret: at + 1 + inner.length };
  }

  // 行尾是开括号 / 冒号（Python 的 `:`、C 系的 `{`）：多缩一层。
  const trimmed = before.replace(/[ \t]+$/, "");
  const opensBlock = /[{([]$/.test(trimmed) || (trimmed.endsWith(":") && !trimmed.endsWith("::"));
  const inner = opensBlock ? ws + INDENT : ws;
  const insert = "\n" + inner;
  return { text: base.slice(0, at) + insert + base.slice(at), caret: at + insert.length };
}

/**
 * 输入收尾括号或引号时的「跳过」判断：光标右边正好是同一个字符，就不再插一个。
 *
 * @param {string} text
 * @param {number} caret
 * @param {string} char 即将输入的单个字符
 * @returns {number|null} 需要跳到的光标位置；null 表示按普通输入处理
 */
export function skipOverClose(text, caret, char) {
  const src = String(text || "");
  const pos = clamp(Number(caret) || 0, 0, src.length);
  return src[pos] === char ? pos + 1 : null;
}

/** 开括号 → 闭括号。只收这三种，引号要按「前面是不是标识符」判断，另走一条。 */
export const PAIRS = Object.freeze({ "(": ")", "[": "]", "{": "}" });

/** 引号字符集合。 */
export const QUOTES = Object.freeze(['"', "'", "`"]);

/**
 * 自动补全配对字符。
 *
 * 只在「后面没有可以抢的字符」时补——否则在 `foo|bar` 里打括号会得到
 * `foo(|)bar` 之外还夹一个不该有的右边，写代码时非常烦。
 *
 * @param {string} text
 * @param {number} caret
 * @param {string} char
 * @returns {{ text: string, caret: number }|null} null 表示不处理
 */
export function autoPair(text, caret, char) {
  const src = String(text || "");
  const pos = clamp(Number(caret) || 0, 0, src.length);

  if (PAIRS[char]) {
    const next = src[pos] || "";
    // 右边已经是可配对字符时，说明用户在「重复输入」，不补——否则
    // 已经有 `)` 的位置再打 `(` 会变成 `())`。这一点和「右边是标识符」
    // 同理：凡是右边有内容能接住，就让用户自己打。
    if (next && /[\w$'"`()[\]{}]/.test(next)) return null;
    const close = PAIRS[char];
    return { text: src.slice(0, pos) + char + close + src.slice(pos), caret: pos + 1 };
  }

  if (QUOTES.includes(char)) {
    const next = src[pos] || "";
    const prev = src[pos - 1] || "";
    // 已经在引号里、或紧跟在词后面（别名字符串之类）时不补。
    if (next && /[\w$]/.test(next)) return null;
    if (prev && /[\w$]/.test(prev)) return null;
    // 单引号在 C 系里是字符字面量，在 Python 里是字符串，两者都该成对补。
    return { text: src.slice(0, pos) + char + char + src.slice(pos), caret: pos + 1 };
  }

  return null;
}

/**
 * 计算行号列：每行一个条目，带是否当前行。
 *
 * @param {number} lineCount
 * @param {number} activeLine 1 起；0 表示没有（失焦时）
 * @returns {Array<{ n: number, active: boolean }>}
 */
export function lineMarkers(lineCount, activeLine) {
  const n = Math.max(1, Number(lineCount) || 1);
  const out = new Array(n);
  for (let i = 0; i < n; i += 1) out[i] = { n: i + 1, active: i + 1 === activeLine };
  return out;
}

/**
 * 编辑后要恢复的选区。
 *
 * 受控 textarea 每次 `value` 变化都会把光标甩到末尾，所以组件要显式记住
 * 「下一次渲染后光标应该在哪」。这里统一成 `{ start, end }`，没有选中时
 * 两者相等。
 */
export function caretRange(start, end) {
  const a = Math.max(0, Number(start) || 0);
  const b = end == null ? a : Math.max(0, Number(end) || 0);
  return { start: Math.min(a, b), end: Math.max(a, b) };
}
