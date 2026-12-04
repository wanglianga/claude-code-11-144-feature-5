// OCC 模式脚本 DSL 解析与精确整数校验（独立于锁模式解析器）。
//
// 语法（每行一条指令，# 开头为注释，空行忽略）：
//   BEGIN
//   GET  <整数键> -> <局部变量名>
//   PUT  <整数键> = <整数字面量>
//   PUT  <整数键> = <局部变量名> [+|-] <整数常数>
//   LET  <局部变量名> = <局部变量名> [+|-] <整数常数>   # 仅修改本地变量，不触表
//   COMMIT
//   ABORT
//
// 与锁模式的差异：新增 LET；其余指令沿用基础语义（解析层相同的表达式形式）。

import type { Expr, Instr, ScriptError, ScriptParse } from './types';

export const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
export const MIN_SAFE_INTEGER = Number.MIN_SAFE_INTEGER;

export function isSafeInteger(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= MIN_SAFE_INTEGER && n <= MAX_SAFE_INTEGER;
}

/** 精确加法：结果超出安全范围时返回错误而不是静默精度丢失 */
export function safeAdd(a: number, b: number): { ok: true; value: number } | { ok: false; message: string } {
  const v = a + b;
  if (!isSafeInteger(v)) {
    return {
      ok: false,
      message: `整数运算 ${a} + ${b} = ${v} 超出精确安全范围 [${MIN_SAFE_INTEGER}, ${MAX_SAFE_INTEGER}]，已拒绝`,
    };
  }
  return { ok: true, value: v };
}

const INT_TOKEN_RE = /^[+-]?\d+$/;

function parseIntegerToken(token: string): number | null {
  if (!INT_TOKEN_RE.test(token)) return null;
  const n = Number(token);
  if (!isSafeInteger(n)) return null;
  return n;
}

function normalizeLine(raw: string): string {
  return raw
    .replace(/#.*$/, '')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/\s*->\s*/g, ' -> ')
    .replace(/\s*=\s*/g, ' = ');
}

/** 解析脚本；errors 非空时调用方保留上一份有效脚本，不用于运行 */
export function parseScript(text: string): ScriptParse {
  const errors: ScriptError[] = [];
  const instructions: Instr[] = [];
  const lines = text.split(/\r?\n/);

  lines.forEach((rawLine, i) => {
    const lineNo = i + 1;
    const line = normalizeLine(rawLine);
    if (!line) return;

    const upper = line.toUpperCase();
    if (upper === 'BEGIN' || upper === 'COMMIT' || upper === 'ABORT') {
      instructions.push({ index: instructions.length, line: lineNo, kind: upper as Instr['kind'], raw: line });
      return;
    }

    // GET <key> -> <var>
    const getMatch = /^GET (-?\d+) -> ([A-Za-z_][A-Za-z0-9_]*)$/i.exec(line);
    if (getMatch) {
      const key = parseIntegerToken(getMatch[1]);
      if (key === null) {
        errors.push({ line: lineNo, message: `GET 的键 "${getMatch[1]}" 不是精确安全整数` });
        return;
      }
      instructions.push({
        index: instructions.length,
        line: lineNo,
        kind: 'GET',
        key,
        varName: getMatch[2],
        raw: line,
      });
      return;
    }

    // LET <var> = <var> [+|-] <const>   （仅修改本地变量）
    const letMatch = /^LET ([A-Za-z_][A-Za-z0-9_]*) = ([A-Za-z_][A-Za-z0-9_]*)\s*([+-])\s*(-?\d+)$/i.exec(line);
    if (letMatch) {
      const varName = letMatch[1];
      const refVar = letMatch[2];
      const sign = letMatch[3] === '-' ? -1 : 1;
      const constVal = parseIntegerToken(letMatch[4]);
      if (constVal === null) {
        errors.push({ line: lineNo, message: `LET 加法常数 "${letMatch[4]}" 不是精确安全整数` });
        return;
      }
      const delta = sign * constVal;
      if (!isSafeInteger(delta)) {
        errors.push({ line: lineNo, message: 'LET 加法常数超出精确安全整数范围' });
        return;
      }
      instructions.push({
        index: instructions.length,
        line: lineNo,
        kind: 'LET',
        varName,
        refVar,
        delta,
        raw: line,
      });
      return;
    }

    // PUT <key> = <rhs>
    const putMatch = /^PUT (-?\d+) = (.+)$/i.exec(line);
    if (putMatch) {
      const key = parseIntegerToken(putMatch[1]);
      if (key === null) {
        errors.push({ line: lineNo, message: `PUT 的键 "${putMatch[1]}" 不是精确安全整数` });
        return;
      }
      const rhs = putMatch[2].trim();

      if (INT_TOKEN_RE.test(rhs)) {
        const value = parseIntegerToken(rhs);
        if (value === null) {
          errors.push({ line: lineNo, message: `PUT 字面值 "${rhs}" 超出精确安全整数范围` });
          return;
        }
        const expr: Expr = { kind: 'lit', value };
        instructions.push({ index: instructions.length, line: lineNo, kind: 'PUT', key, expr, raw: line });
        return;
      }

      const addMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*([+-])\s*(-?\d+)$/.exec(rhs);
      if (addMatch) {
        const varName = addMatch[1];
        const sign = addMatch[2] === '-' ? -1 : 1;
        const constVal = parseIntegerToken(addMatch[3]);
        if (constVal === null) {
          errors.push({ line: lineNo, message: `加法常数 "${addMatch[3]}" 不是精确安全整数` });
          return;
        }
        const delta = sign * constVal;
        if (!isSafeInteger(delta)) {
          errors.push({ line: lineNo, message: '加法常数超出精确安全整数范围' });
          return;
        }
        const expr: Expr = { kind: 'add', varName, delta };
        instructions.push({ index: instructions.length, line: lineNo, kind: 'PUT', key, expr, raw: line });
        return;
      }

      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(rhs)) {
        const expr: Expr = { kind: 'add', varName: rhs, delta: 0 };
        instructions.push({ index: instructions.length, line: lineNo, kind: 'PUT', key, expr, raw: line });
        return;
      }

      errors.push({
        line: lineNo,
        message: `无法识别的 PUT 表达式 "${rhs}"：应为整数，或 局部变量 [+|-] 整数常数`,
      });
      return;
    }

    errors.push({ line: lineNo, message: `无法识别的指令："${line}"（支持 BEGIN / GET / PUT / LET / COMMIT / ABORT）` });
  });

  return { text, instructions, errors };
}

/** 把指令序列序列化回文本 */
export function serializeScript(instructions: Instr[]): string {
  return instructions
    .map((ins) => {
      switch (ins.kind) {
        case 'BEGIN':
        case 'COMMIT':
        case 'ABORT':
          return ins.kind;
        case 'GET':
          return `GET ${ins.key} -> ${ins.varName}`;
        case 'LET': {
          const d = ins.delta ?? 0;
          const sign = d >= 0 ? '+' : '-';
          return `LET ${ins.varName} = ${ins.refVar} ${sign} ${Math.abs(d)}`;
        }
        case 'PUT': {
          const e = ins.expr!;
          if (e.kind === 'lit') return `PUT ${ins.key} = ${e.value}`;
          if (e.delta === 0) return `PUT ${ins.key} = ${e.varName}`;
          const sign = e.delta > 0 ? '+' : '-';
          return `PUT ${ins.key} = ${e.varName} ${sign} ${Math.abs(e.delta)}`;
        }
      }
    })
    .join('\n');
}

/** 脚本的人类可读摘要（UI 行内展示） */
export function describeInstr(ins: Instr): string {
  switch (ins.kind) {
    case 'BEGIN':
      return '开启事务，分配执行编号与开始戳；OCC 模式不申请任何锁';
    case 'COMMIT':
      return '在不可交错动作内核读集，通过则原子发布全部私写并分配新版本';
    case 'ABORT':
      return '中止事务，丢弃私有写与局部变量（历史保留），不发布任何写';
    case 'GET':
      return `读取键 ${ins.key} 到局部变量 ${ins.varName}（先看自写，否则读已提交当前值并记录读版本）`;
    case 'LET': {
      const d = ins.delta ?? 0;
      const op = d >= 0 ? `+ ${d}` : `- ${Math.abs(d)}`;
      return `仅修改本地变量：${ins.varName} = ${ins.refVar} ${op}，不触表、不产生读写集条目`;
    }
    case 'PUT': {
      const e = ins.expr!;
      if (e.kind === 'lit') return `把键 ${ins.key} 写为整数 ${e.value}（无锁，仅写私有集；盲写也允许）`;
      const op = e.delta >= 0 ? `+ ${e.delta}` : `- ${Math.abs(e.delta)}`;
      return `把键 ${ins.key} 写为局部变量 ${e.varName} ${op} 的结果（无锁，仅写私有集）`;
    }
  }
}

/** 键的展示名：优先别名，否则字符串本身 */
export function keyLabel(key: number, labels: Record<string, string>): string {
  return labels[String(key)] ?? String(key);
}
