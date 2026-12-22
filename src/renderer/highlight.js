'use strict';
/**
 * Syntax colouring for the desktop reply renderer. Kept in step with web/public/js/highlight.js; no third-party code.
 *
 *   window.exyleHighlight(code, lang) -> html
 *
 * The result is the code, escaped, with <span class="hl-..."> around comments, strings, numbers, keywords
 * and so on (colours are in styles.css). An unknown language, or anything going wrong, gives back the plain
 * escaped code, so a code block is never lost to a colouring bug.
 */
(function () {
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const span = (cls, text) => (text ? `<span class="hl-${cls}">${esc(text)}</span>` : '');
  const words = (s) => new Set(s.split(/\s+/).filter(Boolean));
  /** The match of a sticky pattern at exactly position i, or ''. */
  function at(re, code, i) {
    re.lastIndex = i;
    const m = re.exec(code);
    return m ? m[0] : '';
  }

  const NUM = /0[xX][\da-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?[a-zA-Z]*/y;
  const WORD = /[A-Za-z_$][\w$]*/y;
  const DASHED = /[A-Za-z_]\w*(?:-\w+)*/y; // shell and PowerShell words: apt-get, Get-ChildItem
  const VAR = /\$(?:\{[^}\n]*\}|[A-Za-z_][\w:]*|[0-9@#?*!$-])/y;
  const FLAG = /--?[A-Za-z][\w-]*/y;
  const AT = /@[A-Za-z_][\w.]*/y;
  const DIRECTIVE = /#[ \t]*[A-Za-z_]+/y;
  const CHAR = /'(?:\\[^\n']{1,8}|[^'\\\n])'/y;
  const LIFETIME = /'[A-Za-z_]\w*/y;

  // ---------------------------------------------------------------- languages the general scanner handles

  const C_BLOCK = [['/*', '*/']];
  const LANGS = {
    js: {
      kw: words('abstract as async await break case catch class const continue debugger declare default delete do else enum export extends finally for from function get if implements import in infer instanceof interface is keyof let namespace new of package private protected public readonly return satisfies set static super switch this throw try type typeof var void while with yield'),
      lit: words('true false null undefined NaN Infinity'),
      types: words('string number boolean any never unknown object symbol bigint'),
      line: ['//'], block: C_BLOCK, str: ['"', "'", '`'], multi: '`', at: true, caps: true,
    },
    json: { kw: words(''), lit: words('true false null'), line: ['//'], block: C_BLOCK, str: ['"'], keys: true },
    python: {
      kw: words('and as assert async await break case class continue def del elif else except finally for from global if import in is lambda match nonlocal not or pass raise return try while with yield'),
      lit: words('True False None'), special: words('self cls'),
      line: ['#'], str: ['"', "'"], triple: true, at: true, caps: true,
    },
    bash: {
      kw: words('if then else elif fi for while until do done case esac in function select return exit break continue local export readonly declare typeset unset source'),
      next: words('if then else elif while until do sudo env xargs exec time nohup command builtin'),
      line: ['#'], str: ['"', "'"], multi: '"\'', vars: true, shell: true,
    },
    powershell: {
      kw: words('begin break catch class continue data do dynamicparam else elseif end enum exit filter finally for foreach from function hidden if in param process return static switch throw trap try until using while'),
      next: words('if elseif else do try'),
      line: ['#'], block: [['<#', '#>']], str: ['"', "'"], multi: '"\'', vars: true, shell: true, ci: true,
    },
    sql: {
      kw: words('add all alter analyze and as asc begin between bigint blob boolean by case char check column commit constraint create cross database date decimal default delete desc distinct double drop else end except exists explain float foreign from full function grant group having if in index inner insert int integer intersect into is join json jsonb key left like limit natural not null numeric offset on or order outer over partition pragma primary procedure real recursive references returning revoke right rollback schema select serial set smallint table text then time timestamp to transaction trigger union unique update using uuid vacuum values varchar view when where window with'),
      lit: words('true false'),
      line: ['--'], block: C_BLOCK, str: ["'", '"', '`'], rawQuotes: true, ci: true,
    },
    go: {
      kw: words('break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var'),
      lit: words('true false nil iota'),
      types: words('any bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr'),
      line: ['//'], block: C_BLOCK, str: ['"', "'", '`'], multi: '`', caps: true,
    },
    rust: {
      kw: words('as async await break const continue crate dyn else enum extern fn for if impl in let loop macro_rules match mod move mut pub ref return self Self static struct super trait type unsafe use where while'),
      lit: words('true false None Some Ok Err'),
      types: words('bool char f32 f64 i8 i16 i32 i64 i128 isize str u8 u16 u32 u64 u128 usize'),
      line: ['//'], block: C_BLOCK, str: ['"'], multi: '"', lifetimes: true, bang: true, caps: true,
    },
    java: {
      kw: words('abstract assert break case catch class const continue default do else enum extends final finally for goto if implements import instanceof interface native new package permits private protected public record return sealed static strictfp super switch synchronized this throw throws transient try var void volatile while yield'),
      lit: words('true false null'),
      types: words('boolean byte char double float int long short'),
      line: ['//'], block: C_BLOCK, str: ['"', "'"], at: true, caps: true,
    },
    c: {
      kw: words('alignas alignof auto break case catch class concept const consteval constexpr constinit const_cast continue co_await co_return co_yield decltype default delete do dynamic_cast else enum explicit export extern final for friend goto if inline mutable namespace new noexcept operator override private protected public register reinterpret_cast requires restrict return sizeof static static_assert static_cast struct switch template this thread_local throw try typedef typeid typename union using virtual volatile while'),
      lit: words('true false nullptr NULL'),
      types: words('bool char char8_t char16_t char32_t double float int long short signed unsigned void wchar_t size_t ssize_t int8_t int16_t int32_t int64_t uint8_t uint16_t uint32_t uint64_t'),
      line: ['//'], block: C_BLOCK, str: ['"', "'"], directive: true, caps: true,
    },
    csharp: {
      kw: words('abstract as async await base break case catch checked class const continue default delegate do else enum event explicit extern finally fixed for foreach get goto if implicit in init interface internal is lock namespace new operator out override params partial private protected public readonly record ref required return sealed set sizeof stackalloc static struct switch this throw try typeof unchecked unsafe using var virtual volatile when where while yield'),
      lit: words('true false null'),
      types: words('bool byte char decimal double dynamic float int long nint nuint object sbyte short string uint ulong ushort void'),
      line: ['//'], block: C_BLOCK, str: ['"', "'"], directive: true, caps: true,
    },
  };

  function scan(code, L) {
    let out = '';
    let plain = '';
    const put = (cls, text) => {
      if (plain) {
        out += esc(plain);
        plain = '';
      }
      out += span(cls, text);
    };
    const n = code.length;
    let i = 0;
    let lineStart = true; // nothing but white space since the last line break
    let cmd = true; // shell: the next word is a command
    while (i < n) {
      const ch = code[i];
      if (ch === '\n') {
        plain += ch;
        i += 1;
        lineStart = true;
        cmd = true;
        continue;
      }
      if (ch === ' ' || ch === '\t' || ch === '\r') {
        plain += ch;
        i += 1;
        continue;
      }
      const first = lineStart;
      lineStart = false;

      // comments
      let end = -1;
      if (L.block) {
        for (const [a, b] of L.block) {
          if (!code.startsWith(a, i)) continue;
          const e = code.indexOf(b, i + a.length);
          end = e < 0 ? n : e + b.length;
          break;
        }
      }
      if (end < 0 && L.line) {
        for (const a of L.line) {
          if (!code.startsWith(a, i)) continue;
          if (a === '#' && L.shell && i > 0 && !/\s/.test(code[i - 1])) continue; // "$#" or "a#b" is not a comment
          const e = code.indexOf('\n', i);
          end = e < 0 ? n : e;
          break;
        }
      }
      if (end >= 0) {
        put('com', code.slice(i, end));
        i = end;
        continue;
      }

      // "#include", "#define", "#region" at the start of a line
      if (L.directive && ch === '#' && first) {
        const d = at(DIRECTIVE, code, i);
        if (d) {
          put('meta', d);
          i += d.length;
          continue;
        }
      }

      // strings
      if (L.triple && (code.startsWith('"""', i) || code.startsWith("'''", i))) {
        const e = code.indexOf(code.substr(i, 3), i + 3);
        const stop = e < 0 ? n : e + 3;
        put('str', code.slice(i, stop));
        i = stop;
        continue;
      }
      if (L.lifetimes && ch === "'") {
        const c = at(CHAR, code, i);
        const l = c ? '' : at(LIFETIME, code, i);
        if (c || l) {
          put(c ? 'str' : 'type', c || l);
          i += (c || l).length;
        } else {
          plain += ch;
          i += 1;
        }
        continue;
      }
      if (L.str && L.str.includes(ch)) {
        const multi = L.multi && L.multi.includes(ch);
        let j = i + 1;
        while (j < n) {
          const c = code[j];
          if (c === '\\' && !L.rawQuotes) {
            j += 2;
            continue;
          }
          if (c === ch) {
            if (L.rawQuotes && code[j + 1] === ch) {
              j += 2;
              continue;
            }
            j += 1;
            break;
          }
          if (c === '\n' && !multi) break;
          j += 1;
        }
        j = Math.min(j, n);
        let cls = 'str';
        if (L.keys) {
          let k = j;
          while (k < n && (code[k] === ' ' || code[k] === '\t')) k += 1;
          if (code[k] === ':') cls = 'prop';
        }
        put(cls, code.slice(i, j));
        i = j;
        cmd = false;
        continue;
      }

      if (L.vars && ch === '$') {
        const v = at(VAR, code, i);
        if (v) {
          put('var', v);
          i += v.length;
          cmd = false;
          continue;
        }
      }
      if (L.at && ch === '@') {
        const a = at(AT, code, i);
        if (a) {
          put('meta', a);
          i += a.length;
          continue;
        }
      }
      if (L.shell && ch === '-' && (i === 0 || /\s/.test(code[i - 1]))) {
        const f = at(FLAG, code, i);
        if (f) {
          put('prop', f);
          i += f.length;
          continue;
        }
      }
      if (ch >= '0' && ch <= '9') {
        const m = at(NUM, code, i);
        if (m) {
          put('num', m);
          i += m.length;
          cmd = false;
          continue;
        }
      }

      const w = at(L.shell ? DASHED : WORD, code, i);
      if (w) {
        const key = L.ci ? w.toLowerCase() : w;
        const after = code[i + w.length];
        let cls = '';
        if (L.kw.has(key)) cls = 'kw';
        else if (L.lit && L.lit.has(key)) cls = 'lit';
        else if (L.types && L.types.has(key)) cls = 'type';
        else if (L.special && L.special.has(key)) cls = 'var';
        else if (L.shell) cls = cmd ? (after === '=' ? 'var' : 'fn') : '';
        else if (after === '(' || (L.bang && after === '!' && code[i + w.length + 1] !== '=')) cls = 'fn';
        else if (L.caps && /^[A-Z][A-Za-z0-9]*[a-z][A-Za-z0-9]*$/.test(w)) cls = 'type';
        if (L.shell) cmd = L.next.has(key);
        if (cls) put(cls, w);
        else plain += w;
        i += w.length;
        continue;
      }

      if (L.shell && (ch === '|' || ch === '&' || ch === ';' || ch === '(' || ch === '`' || ch === '{')) cmd = true;
      plain += ch;
      i += 1;
    }
    if (plain) out += esc(plain);
    return out;
  }

  // ---------------------------------------------------------------- languages with their own shape

  function css(code) {
    const NUMU = /[-+]?(?:\d+\.?\d*|\.\d+)(?:%|[a-zA-Z]+)?/y;
    const HEX = /#[0-9a-fA-F]{3,8}\b/y;
    const ID = /-{0,2}[A-Za-z_][\w-]*/y;
    const RULE = /@[\w-]+/y;
    const IMPORTANT = /![ \t]*important/y;
    let out = '';
    let i = 0;
    let depth = 0;
    let value = false; // inside a declaration, after its ":"
    const n = code.length;
    while (i < n) {
      const ch = code[i];
      if (code.startsWith('/*', i)) {
        const e = code.indexOf('*/', i + 2);
        const stop = e < 0 ? n : e + 2;
        out += span('com', code.slice(i, stop));
        i = stop;
        continue;
      }
      if (ch === '"' || ch === "'") {
        let j = i + 1;
        while (j < n && code[j] !== ch && code[j] !== '\n') j += code[j] === '\\' ? 2 : 1;
        j = Math.min(n, j + 1);
        out += span('str', code.slice(i, j));
        i = j;
        continue;
      }
      if (ch === '{' || ch === '}' || ch === ';') {
        if (ch === '{') depth += 1;
        if (ch === '}') depth = Math.max(0, depth - 1);
        value = false;
        out += ch;
        i += 1;
        continue;
      }
      if (ch === '@') {
        const a = at(RULE, code, i);
        if (a) {
          out += span('kw', a);
          i += a.length;
          continue;
        }
      }
      if (value) {
        const hex = ch === '#' ? at(HEX, code, i) : '';
        const num = !hex && /[\d.+-]/.test(ch) ? at(NUMU, code, i) : '';
        const imp = ch === '!' ? at(IMPORTANT, code, i) : '';
        if (hex || (num && /\d/.test(num)) || imp) {
          const t = hex || num || imp;
          out += span(imp ? 'kw' : 'num', t);
          i += t.length;
          continue;
        }
        const w = at(ID, code, i);
        if (w) {
          out += code[i + w.length] === '(' ? span('fn', w) : esc(w);
          i += w.length;
          continue;
        }
      } else {
        const w = at(ID, code, i);
        if (w) {
          let k = i + w.length;
          while (k < n && (code[k] === ' ' || code[k] === '\t')) k += 1;
          let isProp = false;
          if (depth > 0 && code[k] === ':') {
            // a declaration ends at ";" or "}"; a selector like "a:hover" runs on to a "{"
            const rest = code.slice(k, k + 400);
            const stop = rest.search(/[;{}]/);
            isProp = stop < 0 || rest[stop] !== '{';
          }
          if (isProp) {
            out += span('prop', w) + esc(code.slice(i + w.length, k + 1));
            i = k + 1;
            value = true;
          } else {
            out += span('tag', w);
            i += w.length;
          }
          continue;
        }
      }
      out += esc(ch);
      i += 1;
    }
    return out;
  }

  function tagHtml(tag) {
    const m = /^(<\/?|<[!?])([\w:.-]*)/.exec(tag);
    if (!m) return esc(tag);
    const rest = tag.slice(m[0].length);
    return (
      esc(m[1]) +
      span('tag', m[2]) +
      rest.replace(/("[^"]*"?|'[^']*'?)|([^\s"'=<>/]+)|([\s\S])/g, (all, str, name, other) => (str ? span('str', str) : name ? span('prop', name) : esc(other)))
    );
  }

  function html(code) {
    let out = '';
    let i = 0;
    const n = code.length;
    while (i < n) {
      if (code.startsWith('<!--', i)) {
        const e = code.indexOf('-->', i + 4);
        const stop = e < 0 ? n : e + 3;
        out += span('com', code.slice(i, stop));
        i = stop;
        continue;
      }
      if (code[i] === '<' && /[A-Za-z/!?]/.test(code[i + 1] || '')) {
        let e = i + 1;
        let quote = '';
        while (e < n) {
          const c = code[e];
          if (quote) {
            if (c === quote) quote = '';
          } else if (c === '"' || c === "'") quote = c;
          else if (c === '>') break;
          e += 1;
        }
        e = Math.min(n, e + 1);
        const tag = code.slice(i, e);
        out += tagHtml(tag);
        i = e;
        const raw = /^<(script|style)\b/i.exec(tag);
        if (raw && !/\/>$/.test(tag)) {
          const rest = code.slice(i);
          const close = new RegExp(`</${raw[1]}\\s*>`, 'i').exec(rest);
          const inner = close ? rest.slice(0, close.index) : rest;
          out += raw[1].toLowerCase() === 'script' ? scan(inner, LANGS.js) : css(inner);
          i += inner.length;
        }
        continue;
      }
      let j = code.indexOf('<', i + 1);
      if (j < 0) j = n;
      out += esc(code.slice(i, j));
      i = j;
    }
    return out;
  }

  function yamlValue(v) {
    let comment = '';
    if (!/^\s*["']/.test(v)) {
      const c = v.search(/(^|\s)#/);
      if (c >= 0) {
        comment = v.slice(c);
        v = v.slice(0, c);
      }
    }
    const t = v.trim();
    let out;
    if (!t) out = esc(v);
    else if (/^(["']).*\1$/.test(t)) out = span('str', v);
    else if (/^(true|false|null|yes|no|on|off|~)$/i.test(t)) out = span('lit', v);
    else if (/^[-+]?(\d[\d_]*\.?\d*(e[-+]?\d+)?|0x[\da-f]+)$/i.test(t)) out = span('num', v);
    else if (/^[&*][\w-]+$/.test(t) || /^[|>][-+]?$/.test(t)) out = span('kw', v);
    else out = esc(v);
    return out + span('com', comment);
  }

  function yaml(code) {
    return code
      .split('\n')
      .map((line) => {
        if (/^\s*#/.test(line)) return span('com', line);
        if (/^(---|\.\.\.)\s*$/.test(line)) return span('meta', line);
        const key = /^(\s*(?:-\s+)*)("[^"]*"|'[^']*'|[^\s#:'"-][^:#]*?)(:)(\s+|$)(.*)$/.exec(line);
        if (key) return esc(key[1]) + span('prop', key[2]) + key[3] + esc(key[4]) + yamlValue(key[5]);
        const item = /^(\s*(?:-\s+)+)(.*)$/.exec(line);
        if (item) return esc(item[1]) + yamlValue(item[2]);
        return yamlValue(line);
      })
      .join('\n');
  }

  function diff(code) {
    return code
      .split('\n')
      .map((l) => {
        if (/^(\+\+\+|---|diff |index |new file|deleted file|similarity |rename )/.test(l)) return span('meta', l);
        if (l.startsWith('@@')) return span('kw', l);
        if (l.startsWith('+')) return span('add', l);
        if (l.startsWith('-')) return span('del', l);
        return esc(l);
      })
      .join('\n');
  }

  // ---------------------------------------------------------------- names people write after ```

  const ALIAS = {};
  const alias = (key, names) => {
    for (const name of names.split(' ')) ALIAS[name] = key;
  };
  alias('js', 'js javascript jsx ts typescript tsx mjs cjs node');
  alias('json', 'json jsonc json5 jsonl');
  alias('python', 'python py python3 py3');
  alias('bash', 'bash sh shell zsh console terminal shellscript');
  alias('powershell', 'powershell ps1 pwsh ps');
  alias('html', 'html htm xml svg vue xhtml');
  alias('css', 'css scss less');
  alias('sql', 'sql mysql postgres postgresql psql sqlite plsql tsql');
  alias('go', 'go golang');
  alias('rust', 'rust rs');
  alias('java', 'java');
  alias('c', 'c cpp c++ cc cxx h hpp');
  alias('csharp', 'csharp cs c#');
  alias('yaml', 'yaml yml');
  alias('diff', 'diff patch');
  const SPECIAL = { html, css, yaml, diff };

  function highlight(code, lang) {
    const text = String(code == null ? '' : code);
    const key = ALIAS[String(lang || '').toLowerCase()];
    if (!key || text.length > 120000) return esc(text);
    try {
      return SPECIAL[key] ? SPECIAL[key](text) : scan(text, LANGS[key]);
    } catch {
      return esc(text);
    }
  }

  window.exyleHighlight = highlight;
  window.exyleHighlight.languages = Object.keys(ALIAS);
})();
