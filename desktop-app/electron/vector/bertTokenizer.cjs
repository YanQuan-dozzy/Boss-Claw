// electron/vector/bertTokenizer.cjs —— BERT WordPiece 分词（bge-small-zh-v1.5 专用，零依赖）
//
// 为什么手写而不用 transformers.js：官方词表 + 固定 4 行规则就能还原 BERT 的 basic + wordpiece
// 两步分词（中文按字切、英文小写后按词表贪心最长匹配），比引入 transformers.js 的 393MB 依赖闭包
// 划算得多；回归脚本用固定样例锁住输出，换模型时只要换 vocab.txt 与 SPECIAL 常量。
//
// 口径（与 HuggingFace BertTokenizer, do_lower_case=true 一致）：
//   · 全角 ASCII → 半角；控制字符删除；空白归一为单个空格；
//   · 中文/日文汉字逐字切开；英文数字按词；标点单独成 token；
//   · 小写化；词表查不到时按最长前缀 + "##" 贪心切分，仍查不到落 [UNK]；
//   · 输出 [CLS] + tokens(≤ maxLen-2) + [SEP]。
'use strict';

const fs = require('node:fs');

const CLS_ID = 101;
const SEP_ID = 102;
const UNK_ID = 100;
const PAD_ID = 0;

function isCjk(cp) {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x20000 && cp <= 0x2a6df) ||
    (cp >= 0x2a700 && cp <= 0x2b73f) ||
    (cp >= 0x2b740 && cp <= 0x2b81f) ||
    (cp >= 0x2b820 && cp <= 0x2ceaf) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x2f800 && cp <= 0x2fa1f)
  );
}

/** 标点判定：沿用 BERT `_is_punctuation` 的 ASCII 区间 + 常见全角/中文/通用标点区 */
function isPunctuation(cp) {
  return (
    (cp >= 33 && cp <= 47) ||
    (cp >= 58 && cp <= 64) ||
    (cp >= 91 && cp <= 96) ||
    (cp >= 123 && cp <= 126) ||
    (cp >= 0x2000 && cp <= 0x206f) ||
    (cp >= 0x3000 && cp <= 0x303f) ||
    (cp >= 0xff00 && cp <= 0xff0f) ||
    (cp >= 0xff1a && cp <= 0xff20) ||
    (cp >= 0xff3b && cp <= 0xff40) ||
    (cp >= 0xff5b && cp <= 0xff65)
  );
}

function isControl(cp) {
  if (cp === 0x09 || cp === 0x0a || cp === 0x0d) return false;
  return (cp >= 0x00 && cp <= 0x1f) || (cp >= 0x7f && cp <= 0x9f);
}

function isWhitespace(cp) {
  return (
    cp === 0x20 ||
    cp === 0x09 ||
    cp === 0x0a ||
    cp === 0x0d ||
    (cp >= 0x200b && cp <= 0x200f) ||
    cp === 0xfeff
  );
}

/** basic tokenizer：返回词数组（还没查词表） */
function basicTokenize(text) {
  let norm = '';
  // 全角 ASCII（！-～）转半角；小写化；中文逐字两侧留空格
  const lower = String(text == null ? '' : text).toLowerCase();
  for (const ch of lower) {
    const cp = ch.codePointAt(0);
    if (isControl(cp)) continue;
    if (isWhitespace(cp) || cp === 0x3000) {
      norm += ' ';
      continue;
    }
    if (cp >= 0xff01 && cp <= 0xff5e) {
      norm += String.fromCharCode(cp - 0xfee0);
      continue;
    }
    if (isCjk(cp)) {
      norm += ` ${ch} `;
      continue;
    }
    norm += ch;
  }
  const tokens = [];
  for (const word of norm.split(/\s+/)) {
    if (!word) continue;
    let buf = '';
    for (const ch of word) {
      if (isPunctuation(ch.codePointAt(0))) {
        if (buf) {
          tokens.push(buf);
          buf = '';
        }
        tokens.push(ch);
      } else {
        buf += ch;
      }
    }
    if (buf) tokens.push(buf);
  }
  return tokens;
}

/**
 * 加载词表并返回 tokenizer。词表缺失/为空时抛错（调用方转为「向量运行时不可用」）。
 */
function createTokenizer(vocabPath) {
  const raw = fs.readFileSync(vocabPath, 'utf8');
  const lines = raw.split(/\r?\n/);
  // 词表最后一行常带换行，split 后为空串，不能占 id（否则全错位）
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  if (lines.length < 1000) throw new Error(`词表异常（${lines.length} 行）：${vocabPath}`);
  const vocab = new Map();
  for (let i = 0; i < lines.length; i += 1) {
    if (!vocab.has(lines[i])) vocab.set(lines[i], i);
  }
  for (const [tok, id] of [['[CLS]', CLS_ID], ['[SEP]', SEP_ID], ['[UNK]', UNK_ID], ['[PAD]', PAD_ID]]) {
    if (vocab.get(tok) !== id) {
      throw new Error(`词表特殊 token 位置不符：${tok} 期望 ${id}，实际 ${vocab.get(tok)}`);
    }
  }
  const unkId = vocab.get('[UNK]');

  function wordpiece(word) {
    const direct = vocab.get(word);
    if (direct !== undefined) return [direct];
    const out = [];
    let start = 0;
    while (start < word.length) {
      let end = word.length;
      let id;
      while (start < end) {
        const sub = start > 0 ? `##${word.slice(start, end)}` : word.slice(start, end);
        const hit = vocab.get(sub);
        if (hit !== undefined) {
          id = hit;
          break;
        }
        end -= 1;
      }
      if (id === undefined) return [unkId];
      out.push(id);
      start = end;
    }
    return out;
  }

  function encode(text, maxLen = 512) {
    const limit = Math.max(4, Math.min(512, Number(maxLen) || 512));
    const ids = [CLS_ID];
    for (const word of basicTokenize(text)) {
      const pieces = wordpiece(word);
      for (const id of pieces) {
        ids.push(id);
        // 预留 [SEP] 一位：内容最多 limit-2 个 token
        if (ids.length >= limit - 1) {
          ids.push(SEP_ID);
          return ids;
        }
      }
    }
    ids.push(SEP_ID);
    return ids;
  }

  return { vocabSize: lines.length, encode, basicTokenize, wordpiece };
}

module.exports = { createTokenizer, basicTokenize, CLS_ID, SEP_ID, UNK_ID, PAD_ID };
