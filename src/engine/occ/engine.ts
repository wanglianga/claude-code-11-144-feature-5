// 乐观并发控制（OCC）模拟器 —— 纯 TypeScript 状态机（无 React / 无 DOM / 无锁）。
//
// 设计要点：
// - 所有状态为可序列化纯数据；applyAction 是唯一状态迁移入口，UI 与重放共用。
// - 事务全程不持读写锁：GET 读已提交当前值或自己的私写，PUT 只写私有集，写集不提前发布。
// - 版本表每键一条 KeyVersion：从未创建（独立标记，版本号视为 0）或带单调版本号的整数。
// - GET 首次外部读记录读版本；同键重读若版本已变，锁存读集不一致且不覆盖首次记录。
// - COMMIT 在一个不可交错动作内：逐项核读集 + 查冲突锁存；全过才原子发布私写，
//   每个被写键（含同值写、缺失新建）都分配新版本；不过则中止且不发布任何写。
// - backward：只在本事务提交时反向校验。
// - forward：提交合格后立即扫描其他活动事务的读集，把读过本次写键旧版本者前向中止；
//   盲写私写键重叠、尚未读过该键、以及提交后才读新版本的事务都不受影响。
// - 重启产生新执行编号，沿用逻辑事务开始戳；局部变量、私写、读集、读日志全部清空，
//   旧执行的读值与中止原因留在历史，任何旧事件都不能推进新执行。

import { parseScript, safeAdd } from './script';
import type {
  AbortKind,
  CellValue,
  CommitRecord,
  CommitWrite,
  CreateOccExperimentInput,
  Execution,
  ForwardAbortInfo,
  ForwardScanRecord,
  Instr,
  KeyVersion,
  OccExperimentState,
  OccSession,
  ReadObservation,
  ReadSetEntry,
  ReadSource,
  StepOutcome,
  TraceEvent,
  TraceKind,
  UserAction,
  ValidationItem,
  ValidationReport,
} from './types';

export const OCC_SESSION_COLORS = ['#4f8cff', '#e08a2e', '#3aa76d', '#a05cf0', '#d9576b', '#0ea5b7'];

export function emit(
  s: OccExperimentState,
  kind: TraceKind,
  message: string,
  extra?: { sessionId?: string; execId?: number; key?: number; data?: unknown },
): TraceEvent {
  const ev: TraceEvent = {
    seq: ++s.seq.event,
    kind,
    message,
    sessionId: extra?.sessionId,
    execId: extra?.execId,
    key: extra?.key,
    data: extra?.data,
  };
  s.trajectory.push(ev);
  return ev;
}

export function findSession(s: OccExperimentState, sessionId: string): OccSession | undefined {
  return s.sessions.find((x) => x.id === sessionId);
}

export function currentExec(s: OccExperimentState, session: OccSession): Execution | undefined {
  if (session.currentExecId == null) return undefined;
  return s.executions[session.currentExecId];
}

function modeLabel(m: OccExperimentState['mode']): string {
  return m === 'backward' ? '反向校验（仅提交时核读集）' : '前向中止（提交后立即扫描活动读集）';
}

function declaredKeySet(s: OccExperimentState): Set<string> {
  return new Set(s.declaredKeys.map((k) => String(k)));
}

// ---------------------------------------------------------------------------
// 实验创建
// ---------------------------------------------------------------------------

export function createExperiment(input: CreateOccExperimentInput): OccExperimentState {
  const declared = [...input.declaredKeys].sort((a, b) => a - b);
  const versions: Record<string, KeyVersion> = {};
  for (const key of declared) {
    const k = String(key);
    if (Object.prototype.hasOwnProperty.call(input.initialTable, k)) {
      // 初表整数视为版本 #1（提交 #0 的初始版本）
      versions[k] = { kind: 'versioned', version: 1, value: input.initialTable[k], lastCommitSeq: 0, lastExecId: 0 };
    } else {
      versions[k] = { kind: 'never-created' };
    }
  }
  const s: OccExperimentState = {
    id: input.id,
    name: input.name,
    templateId: input.templateId,
    mode: input.mode,
    declaredKeys: declared,
    initialTable: { ...input.initialTable },
    keyLabels: { ...input.keyLabels },
    versions,
    commits: [],
    commitSeq: 0,
    sessions: [],
    executions: {},
    forwardScans: [],
    trajectory: [],
    actionLog: [],
    seq: { exec: 0, stamp: 0, commit: 0, event: 0, session: 0 },
  };
  const keyDesc = declared
    .map((k) => {
      const label = s.keyLabels[String(k)] ? `${s.keyLabels[String(k)]}(键${k})` : `键${k}`;
      const v = versions[String(k)];
      return v.kind === 'versioned' ? `${label}=${v.value}@v1` : `${label}=从未创建`;
    })
    .join('，');
  emit(
    s,
    'experiment-created',
    `OCC 实验「${s.name}」已创建。机制：${modeLabel(s.mode)}。BEGIN 前声明的完整有限键集（运行中不增删）：${keyDesc || '（空）'}。` +
      `事务全程不持读写锁，写集提交前不发布；可串行顺序以实际提交顺序解释，读过程本身不是固定快照。数据表为虚构整数键映射，不连接任何真实数据库。`,
    { data: { mode: s.mode, declaredKeys: declared, initialTable: s.initialTable, versions: s.versions } },
  );
  return s;
}

// ---------------------------------------------------------------------------
// 执行生命周期
// ---------------------------------------------------------------------------

function createExecution(s: OccExperimentState, session: OccSession, restartOf: number | null): Execution {
  const execId = ++s.seq.exec;
  let startStamp: number;
  if (session.startStamp == null) {
    startStamp = ++s.seq.stamp;
    session.startStamp = startStamp;
  } else {
    startStamp = session.startStamp; // 重启保留逻辑事务原开始戳
  }
  const exec: Execution = {
    execId,
    sessionId: session.id,
    logicalId: session.logicalId,
    startStamp,
    restartOf,
    script: structuredClone(session.script),
    scriptVersion: session.scriptVersion,
    mode: s.mode, // 模式快照：运行中切换机制不影响已开始的执行
    status: 'ready',
    pc: 0,
    locals: {},
    writeSet: {},
    readSet: {},
    readLog: [],
    begun: false,
    createdAtEvent: s.seq.event,
    stepsExecuted: 0,
    eventSeqs: [],
  };
  s.executions[execId] = exec;
  session.currentExecId = execId;
  return exec;
}

function restartAction(s: OccExperimentState, sessionId: string): StepOutcome {
  const session = findSession(s, sessionId);
  if (!session) return { ok: false, kind: 'error', sessionId, message: `会话 ${sessionId} 不存在` };
  const old = currentExec(s, session);
  if (!old) {
    return { ok: false, kind: 'noop', sessionId, message: '该会话还没有运行过，请直接点击「单步」从 BEGIN 开始' };
  }
  if (old.status !== 'aborted' && old.status !== 'committed') {
    return {
      ok: false,
      kind: 'error',
      sessionId,
      execId: old.execId,
      message: `执行 #${old.execId} 仍处于 ${old.status} 状态，不能重启；请先中止或等待其结束`,
    };
  }
  const oldId = old.execId;
  const next = createExecution(s, session, oldId);
  emit(
    s,
    'restart',
    `会话「${session.name}」手动重试：旧执行 #${oldId}（${old.abortReason ? `中止：${old.abortReason}` : '已提交'}）→ 新执行 #${next.execId}。` +
      `沿用逻辑事务原始开始戳 t=${old.startStamp}；新执行清空全部局部变量、私有写集、读集与逐读日志，PC 回到 0 从 BEGIN 重做。` +
      `旧执行的读值、读版本与中止原因保留在历史中；旧执行已终态，其界面按钮不可能提前结束新执行 #${next.execId}。`,
    { sessionId, execId: next.execId, data: { oldExecId: oldId, newExecId: next.execId, startStamp: next.startStamp, mode: next.mode } },
  );
  return {
    ok: true,
    kind: 'executed',
    sessionId,
    execId: next.execId,
    message: `已创建新执行 #${next.execId}（沿用 t=${next.startStamp}，机制=${next.mode === 'backward' ? '反向' : '前向'}），局部变量与私写已清空，请从 BEGIN 开始单步`,
  };
}

// ---------------------------------------------------------------------------
// 中止
// ---------------------------------------------------------------------------

interface AbortOptions {
  reason: string;
  kind: AbortKind;
  validation?: ValidationReport;
  forward?: ForwardAbortInfo;
}

function abortExecInPlace(s: OccExperimentState, sessionId: string, opts: AbortOptions): StepOutcome {
  const session = findSession(s, sessionId);
  if (!session) return { ok: false, kind: 'error', sessionId, message: `会话 ${sessionId} 不存在` };
  const exec = currentExec(s, session);
  if (!exec) return { ok: false, kind: 'noop', sessionId, message: '该会话没有运行中的执行' };
  if (exec.status === 'committed' || exec.status === 'aborted') {
    return { ok: false, kind: 'noop', sessionId, execId: exec.execId, message: `执行 #${exec.execId} 已终态（${exec.status}），不能再次中止` };
  }

  const localDesc = Object.values(exec.locals).map((v) => {
    const val = v.value.kind === 'int' ? String(v.value.value) : '缺失';
    return `${v.name}=${val}`;
  });
  const writeDesc = Object.values(exec.writeSet).map((w) => `键${w.key}→${w.value}`);
  const readDesc = Object.values(exec.readSet).map((r) => `键${r.key}@v${r.firstVersion}${r.conflict ? '(重读已变)' : ''}`);

  exec.status = 'aborted';
  exec.abortKind = opts.kind;
  exec.abortReason = opts.reason;
  if (opts.validation) exec.validation = opts.validation;
  exec.finishedEvent = s.seq.event;

  const kindLabel: Record<AbortKind, string> = {
    validation: '提交读集校验失败',
    forward: '前向中止（活动读集扫描）',
    manual: '用户主动中止',
    script: '脚本 ABORT',
  };
  emit(
    s,
    opts.kind === 'forward' ? 'occ-forward-abort' : 'occ-abort',
    `执行 #${exec.execId}（会话「${session.name}」，t=${exec.startStamp}）中止：${kindLabel[opts.kind]}。原因：${opts.reason} ` +
      `中止前实际完成 ${exec.stepsExecuted} 条局部指令；读集 ${readDesc.join('，') || '无'}；局部变量 ${localDesc.join('，') || '无'}；` +
      `私有写 ${writeDesc.join('，') || '无'}。这些私写绝不发布，版本表不变。`,
    {
      sessionId,
      execId: exec.execId,
      data: {
        reason: opts.reason,
        abortKind: opts.kind,
        stepsExecuted: exec.stepsExecuted,
        readSet: exec.readSet,
        readLog: exec.readLog,
        locals: exec.locals,
        writeSet: exec.writeSet,
        validation: opts.validation ?? null,
        forward: opts.forward ?? null,
      },
    },
  );

  return {
    ok: true,
    kind: 'aborted',
    sessionId,
    execId: exec.execId,
    reason: opts.reason,
    abortKind: opts.kind,
    message: `执行 #${exec.execId} 已中止（${kindLabel[opts.kind]}）：${opts.reason} 可点「重新启动」以新执行编号手动重试（沿用 t=${exec.startStamp}）。`,
  };
}

function manualAbortAction(s: OccExperimentState, sessionId: string): StepOutcome {
  const session = findSession(s, sessionId);
  if (!session) return { ok: false, kind: 'error', sessionId, message: `会话 ${sessionId} 不存在` };
  const exec = currentExec(s, session);
  if (!exec) return { ok: false, kind: 'noop', sessionId, message: '该会话尚未开始执行' };
  if (exec.status === 'committed' || exec.status === 'aborted') {
    return { ok: false, kind: 'noop', sessionId, execId: exec.execId, message: `执行 #${exec.execId} 已结束，无需中止` };
  }
  return abortExecInPlace(s, sessionId, { reason: 'manual-user-abort：用户手动主动中止', kind: 'manual' });
}

// ---------------------------------------------------------------------------
// 表达式求值与版本表读取
// ---------------------------------------------------------------------------

type EvalResult = { ok: true; value: number } | { ok: false; message: string };

function evaluateExpr(expr: Instr['expr'], locals: Record<string, Execution['locals'][string]>): EvalResult {
  if (!expr) return { ok: false, message: 'PUT 指令缺少表达式' };
  if (expr.kind === 'lit') {
    return Number.isSafeInteger(expr.value)
      ? { ok: true, value: expr.value }
      : { ok: false, message: `字面值 ${expr.value} 超出精确安全整数范围` };
  }
  const lv = locals[expr.varName];
  if (!lv) {
    return { ok: false, message: `局部变量 ${expr.varName} 尚未由 GET/LET 赋值，不能参与加法` };
  }
  if (lv.value.kind === 'missing') {
    return {
      ok: false,
      message: `变量 ${expr.varName} 持有“缺失值”（其所读键在表中从未创建）。缺失是独立状态，不能当作 0 参与加法；该 PUT 被拒绝。`,
    };
  }
  const r = safeAdd(lv.value.value, expr.delta);
  if (!r.ok) return { ok: false, message: r.message };
  return { ok: true, value: r.value };
}

function readVersioned(s: OccExperimentState, key: number): { value: CellValue; version: number; source: ReadSource } {
  const kv = s.versions[String(key)];
  if (kv && kv.kind === 'versioned') {
    const source: ReadSource =
      kv.lastCommitSeq === 0
        ? { kind: 'initial', key }
        : { kind: 'committed', key, version: kv.version, commitSeq: kv.lastCommitSeq, execId: kv.lastExecId };
    return { value: { kind: 'int', value: kv.value }, version: kv.version, source };
  }
  return { value: { kind: 'missing' }, version: 0, source: { kind: 'missing', key } };
}

// ---------------------------------------------------------------------------
// 单步执行
// ---------------------------------------------------------------------------

function executedOutcome(sessionId: string, exec: Execution, message: string): StepOutcome {
  return { ok: true, kind: 'executed', sessionId, execId: exec.execId, message };
}

function stepInPlace(s: OccExperimentState, sessionId: string): StepOutcome {
  const session = findSession(s, sessionId);
  if (!session) return { ok: false, kind: 'error', sessionId, message: `会话 ${sessionId} 不存在` };

  let exec = currentExec(s, session);
  if (!exec) exec = createExecution(s, session, null);
  if (exec.status === 'committed') {
    return { ok: false, kind: 'noop', sessionId, execId: exec.execId, message: `执行 #${exec.execId} 已提交（提交 #${exec.commitSeq}），重复单步不会再次提交；如需重跑请点「重新启动」` };
  }
  if (exec.status === 'aborted') {
    return { ok: false, kind: 'noop', sessionId, execId: exec.execId, message: `执行 #${exec.execId} 已中止，不能继续；请点「重新启动」生成新执行编号（旧执行的按钮不会作用于新执行）` };
  }

  const ins = exec.script[exec.pc];
  if (!ins) {
    return { ok: false, kind: 'error', sessionId, execId: exec.execId, message: '脚本已全部执行完，但没有 COMMIT/ABORT 收尾' };
  }

  let outcome: StepOutcome = { ok: false, kind: 'error', sessionId, message: '未处理的指令' };

  switch (ins.kind) {
    case 'BEGIN': {
      exec.begun = true;
      exec.status = 'running';
      exec.instructionError = undefined;
      const ev = emit(
        s,
        'begin',
        `执行 #${exec.execId} 执行 BEGIN：分配执行编号 #${exec.execId}，逻辑事务开始戳 t=${exec.startStamp}${exec.restartOf != null ? `（重启自 #${exec.restartOf}，沿用原戳）` : ''}，` +
          `机制=${exec.mode === 'backward' ? '反向校验' : '前向中止'}。OCC 不申请任何读写锁；PC 前进到第 ${ins.index + 2} 条指令。`,
        { sessionId, execId: exec.execId },
      );
      exec.eventSeqs.push(ev.seq);
      exec.pc += 1;
      exec.stepsExecuted += 1;
      outcome = executedOutcome(sessionId, exec, `BEGIN 完成：执行 #${exec.execId}，t=${exec.startStamp}，无锁`);
      break;
    }

    case 'ABORT': {
      outcome = abortExecInPlace(s, sessionId, { reason: 'script-abort：按脚本中的 ABORT 指令结束', kind: 'script' });
      break;
    }

    case 'GET': {
      outcome = handleGet(s, session, exec, ins);
      break;
    }

    case 'LET': {
      outcome = handleLet(s, session, exec, ins);
      break;
    }

    case 'PUT': {
      outcome = handlePut(s, session, exec, ins);
      break;
    }

    case 'COMMIT': {
      outcome = handleCommit(s, session, exec);
      break;
    }
  }

  if (outcome.kind === 'executed' || outcome.kind === 'committed') {
    exec.instructionError = undefined;
  }
  return outcome;
}

function handleGet(s: OccExperimentState, session: OccSession, exec: Execution, ins: Instr): StepOutcome {
  const key = ins.key!;
  const varName = ins.varName!;
  const sessionId = session.id;

  if (!declaredKeySet(s).has(String(key))) {
    const msg = `GET 键 ${key} 被拒绝：该键不在 BEGIN 前声明的有限键集 [${s.declaredKeys.join(', ')}] 内；本模式运行中不允许增删键。`;
    exec.instructionError = { instrIndex: ins.index, message: msg };
    emit(s, 'expr-rejected', msg, { sessionId, execId: exec.execId, key });
    return { ok: false, kind: 'error', sessionId, execId: exec.execId, message: msg };
  }

  // 1) 读自己的私写：不触版本表、不进读集/读日志
  const selfWrite = exec.writeSet[String(key)];
  if (selfWrite) {
    const source: ReadSource = { kind: 'self', key, execId: exec.execId };
    const ev = emit(
      s,
      'occ-get-self',
      `GET 键 ${key} → 变量 ${varName}：命中本事务私有写集（未提交值 ${selfWrite.value}），直接读自写；不记录读版本、不读版本表。`,
      { sessionId, execId: exec.execId, key, data: { var: varName, value: selfWrite.value } },
    );
    exec.locals[varName] = { name: varName, value: { kind: 'int', value: selfWrite.value }, source, atEvent: ev.seq };
    exec.eventSeqs.push(ev.seq);
    exec.pc += 1;
    exec.stepsExecuted += 1;
    return executedOutcome(sessionId, exec, `GET ${key}→${varName}：读自写 ${selfWrite.value}`);
  }

  // 2) 外部读：取当下已提交版本（读已提交当前值，不是固定快照）
  const read = readVersioned(s, key);
  const obsSeq = exec.readLog.length + 1;
  const observation: ReadObservation = {
    seq: obsSeq,
    atEvent: s.seq.event + 1, // 事件尚未 emit，先占位，emit 后回填
    pc: ins.index,
    key,
    varName,
    version: read.version,
    wasMissing: read.value.kind === 'missing',
    value: read.value,
    source: read.source,
  };

  const existing = exec.readSet[String(key)];
  let conflictNow = false;
  if (existing) {
    // 首次记录不可覆盖；仅在变化时锁存冲突
    if (read.version !== existing.firstVersion) {
      existing.conflict = true;
      conflictNow = true;
      existing.conflictDetail =
        existing.conflictDetail ??
        `第 ${obsSeq} 次外部读键 ${key} 时版本已从首次记录的 v${existing.firstVersion} 变为 v${read.version}（提交顺序中有事务改写了该键）；冲突已锁存，首次读记录 v${existing.firstVersion} 保留不覆盖。`;
    }
    existing.observations.push(obsSeq);
  } else {
    const entry: ReadSetEntry = {
      key,
      firstVersion: read.version,
      firstReadSeq: obsSeq,
      observations: [obsSeq],
      conflict: false,
    };
    exec.readSet[String(key)] = entry;
  }
  exec.readLog.push(observation);

  const evKind: TraceKind = read.value.kind === 'missing' ? 'occ-get-missing' : 'occ-get-committed';
  const committedSrc = read.source.kind === 'committed' ? read.source : undefined;
  const sourceText = read.source.kind === 'initial'
    ? '初表版本 v1（提交 #0）'
    : read.source.kind === 'missing'
      ? '从未创建标记（读版本 v0）'
      : committedSrc
        ? `提交 #${committedSrc.commitSeq}（执行 #${committedSrc.execId}）的版本 v${committedSrc.version}`
        : '私有/推导来源';
  const ev = emit(
    s,
    conflictNow ? 'occ-reread-conflict' : evKind,
    conflictNow
      ? `重复读不一致已锁存：执行 #${exec.execId} 第 ${obsSeq} 次外部读键 ${key} → 变量 ${varName}，当下版本 v${read.version} 与首次记录 v${existing!.firstVersion} 不同；` +
          `读集首次记录保持 v${existing!.firstVersion} 不被覆盖，本次执行已标记读集不一致，提交必然失败。本次读到 ${read.value.kind === 'missing' ? '缺失' : read.value.value}（来源：${sourceText}）。`
      : `GET 键 ${key} → 变量 ${varName}：${read.value.kind === 'missing' ? `读到独立“缺失值”（不是 0），记录读版本 v0（从未创建标记）` : `读已提交当前值 ${read.value.value}，记录读版本 v${read.version}（来源：${sourceText}）`}。` +
          `本事务不持锁，其他事务此刻仍可写该键；${existing ? '同键重读版本未变，读集条目沿用首次记录。' : '读集新增该键的首次读版本。'}`,
    {
      sessionId,
      execId: exec.execId,
      key,
      data: {
        var: varName,
        version: read.version,
        value: read.value,
        source: read.source,
        observationSeq: obsSeq,
        conflictLatched: !!exec.readSet[String(key)]?.conflict,
        readSet: exec.readSet[String(key)],
      },
    },
  );
  observation.atEvent = ev.seq;
  exec.locals[varName] = { name: varName, value: read.value, source: read.source, atEvent: ev.seq };
  exec.eventSeqs.push(ev.seq);
  exec.instructionError = undefined;
  exec.pc += 1;
  exec.stepsExecuted += 1;
  const shown = read.value.kind === 'int' ? String(read.value.value) : '缺失';
  return executedOutcome(
    sessionId,
    exec,
    `GET ${key}→${varName}：读到 ${shown}（v${read.version}）${conflictNow ? '；重复读变化已锁存冲突' : existing ? '；版本未变' : '；首次读版本已记录'}`,
  );
}

function handleLet(s: OccExperimentState, session: OccSession, exec: Execution, ins: Instr): StepOutcome {
  const sessionId = session.id;
  const varName = ins.varName!;
  const refVar = ins.refVar!;
  const delta = ins.delta ?? 0;
  const ref = exec.locals[refVar];
  if (!ref) {
    const msg = `LET 被拒绝：来源局部变量 ${refVar} 尚未由 GET/LET 赋值。`;
    exec.instructionError = { instrIndex: ins.index, message: msg };
    const ev = emit(s, 'expr-rejected', `LET ${varName} = ${refVar} … 被拒绝：${msg}`, { sessionId, execId: exec.execId });
    exec.eventSeqs.push(ev.seq);
    return { ok: false, kind: 'error', sessionId, execId: exec.execId, message: msg };
  }
  if (ref.value.kind === 'missing') {
    const msg = `LET 被拒绝：变量 ${refVar} 持有缺失值，缺失不能当作 0 参与加法。`;
    exec.instructionError = { instrIndex: ins.index, message: msg };
    const ev = emit(s, 'expr-rejected', msg, { sessionId, execId: exec.execId });
    exec.eventSeqs.push(ev.seq);
    return { ok: false, kind: 'error', sessionId, execId: exec.execId, message: msg };
  }
  const r = safeAdd(ref.value.value, delta);
  if (!r.ok) {
    exec.instructionError = { instrIndex: ins.index, message: r.message };
    emit(s, 'expr-rejected', `LET 被拒绝：${r.message}`, { sessionId, execId: exec.execId });
    return { ok: false, kind: 'error', sessionId, execId: exec.execId, message: r.message };
  }
  const source: ReadSource = { kind: 'let', fromVar: refVar, base: ref.source ?? { kind: 'missing', key: 0 } };
  const ev = emit(
    s,
    'occ-let',
    `LET ${varName} = ${refVar} ${delta >= 0 ? '+' : '-'} ${Math.abs(delta)}：仅修改本地变量（${refVar}=${ref.value.value} → ${varName}=${r.value}）；不触版本表、不新增读集或写集条目。`,
    { sessionId, execId: exec.execId, data: { var: varName, refVar, delta, value: r.value } },
  );
  exec.locals[varName] = { name: varName, value: { kind: 'int', value: r.value }, source, atEvent: ev.seq, viaLet: true };
  exec.eventSeqs.push(ev.seq);
  exec.pc += 1;
  exec.stepsExecuted += 1;
  return executedOutcome(sessionId, exec, `LET ${varName}=${refVar}${delta >= 0 ? '+' : '-'}${Math.abs(delta)} → ${r.value}（仅本地）`);
}

function handlePut(s: OccExperimentState, session: OccSession, exec: Execution, ins: Instr): StepOutcome {
  const sessionId = session.id;
  const key = ins.key!;
  const expr = ins.expr!;

  if (!declaredKeySet(s).has(String(key))) {
    const msg = `PUT 键 ${key} 被拒绝：该键不在 BEGIN 前声明的有限键集 [${s.declaredKeys.join(', ')}] 内；本模式运行中不允许增删键。`;
    exec.instructionError = { instrIndex: ins.index, message: msg };
    emit(s, 'expr-rejected', msg, { sessionId, execId: exec.execId, key });
    return { ok: false, kind: 'error', sessionId, execId: exec.execId, message: msg };
  }

  const evaluated = evaluateExpr(expr, exec.locals);
  if (!evaluated.ok) {
    exec.instructionError = { instrIndex: ins.index, message: evaluated.message };
    const ev = emit(s, 'expr-rejected', `PUT 键 ${key} 被拒绝：${evaluated.message}`, {
      sessionId,
      execId: exec.execId,
      key,
      data: { instrIndex: ins.index, expr, error: evaluated.message },
    });
    exec.eventSeqs.push(ev.seq);
    return { ok: false, kind: 'error', sessionId, execId: exec.execId, message: evaluated.message };
  }
  const value = evaluated.value;
  const current = s.versions[String(key)];
  const baseVersion = current.kind === 'versioned' ? current.version : 0;
  const blind = !Object.prototype.hasOwnProperty.call(exec.readSet, String(key));
  const previousPrivate = exec.writeSet[String(key)]?.value ?? null;

  const ev = emit(
    s,
    'occ-put-private',
    `PUT 键 ${key} = ${value}：无锁写入本事务私有写集（${previousPrivate != null ? `覆盖旧私有值 ${previousPrivate}` : '该键首写'}）；` +
      `写集提交前绝不发布，其他事务仍读版本表旧值。${blind ? `本执行此前未读过键 ${key}，这是盲写（不产生读集条目，私写键重叠本身不算读冲突）。` : `本执行读过该键（读集记录 v${exec.readSet[String(key)].firstVersion}）。`}`,
    { sessionId, execId: exec.execId, key, data: { value, expr, blind, baseVersion, previousPrivate } },
  );
  exec.writeSet[String(key)] = { key, value, expr, atEvent: ev.seq, baseVersion, blind };
  exec.eventSeqs.push(ev.seq);
  exec.pc += 1;
  exec.stepsExecuted += 1;
  return executedOutcome(sessionId, exec, `PUT ${key}=${value}：已写入私有写集（未发布）${blind ? '，盲写' : ''}`);
}

// ---------------------------------------------------------------------------
// 读集校验与原子提交
// ---------------------------------------------------------------------------

/**
 * 在不可交错动作内核本事务读集：
 * - 每个非自写读取键：当下版本表版本必须等于首次记录版本；
 * - 任一键曾锁存重复读不一致（conflict）即整体失败；
 * 两项条件同时满足才算通过。读自写的键不在读集中，由私有写直接保证。
 */
function validateReadSet(s: OccExperimentState, exec: Execution, atCommit: boolean): ValidationReport {
  const items: ValidationItem[] = Object.values(exec.readSet)
    .sort((a, b) => a.key - b.key)
    .map((entry) => {
      const cur = s.versions[String(entry.key)];
      const currentVersion = cur.kind === 'versioned' ? cur.version : 0;
      const ok = currentVersion === entry.firstVersion && !entry.conflict;
      let reason: string;
      if (entry.conflict) {
        reason = `失败：执行期重复读键 ${entry.key} 已观测到版本变化并锁存（首次 v${entry.firstVersion}，当下 v${currentVersion}），首次记录未被覆盖。`;
      } else if (currentVersion !== entry.firstVersion) {
        reason = `失败：首次读记录 v${entry.firstVersion}，提交当下版本表为 v${currentVersion}（期间有其他事务提交改写），读资格不再成立。`;
      } else {
        reason = `通过：首次读记录 v${entry.firstVersion} 与提交当下版本一致，且执行期无重复读变化。`;
      }
      return { key: entry.key, recordedVersion: entry.firstVersion, currentVersion, ok, reason };
    });

  const conflictLock = Object.values(exec.readSet).some((r) => r.conflict);
  const passed = !conflictLock && items.every((i) => i.ok);
  const rule =
    'OCC 提交校验（不可交错动作）：① 每个非自写读取键的当下版本号必须等于 GET 首次记录的读版本（缺失键记录 v0=从未创建标记）；' +
    '② 执行期同键重读若曾观测到版本变化，冲突已锁存，直接失败。两条全过才原子发布全部私写；任一不过即中止且不发布任何写。';
  return { atCommit, passed, conflictLock, items, rule };
}

/** 前向机制：合格提交后扫描其他活动事务的读集（只看读集，不看私写重叠） */
function forwardScan(s: OccExperimentState, writer: Execution, commitSeq: number, writtenKeys: number[]): ForwardScanRecord {
  const active = Object.values(s.executions).filter(
    (e) => e.execId !== writer.execId && e.begun && (e.status === 'running' || e.status === 'ready'),
  );
  const aborted: ForwardAbortInfo[] = [];
  const spared: ForwardScanRecord['spared'] = [];

  for (const victim of active) {
    const hitKey = writtenKeys.find((k) => Object.prototype.hasOwnProperty.call(victim.readSet, String(k)));
    if (hitKey == null) {
      const privateOverlap = writtenKeys.filter((k) => Object.prototype.hasOwnProperty.call(victim.writeSet, String(k)));
      spared.push({
        execId: victim.execId,
        reason:
          privateOverlap.length > 0
            ? `未读过本次任何写键；仅私有写集与键 ${privateOverlap.join(',')} 重叠，盲写/私写重叠不算读冲突，不前向中止`
            : '未读过本次任何写键，读集与本次发布无交集',
      });
      continue;
    }
    const entry = victim.readSet[String(hitKey)]!;
    const cur = s.versions[String(hitKey)];
    const newVersion = cur.kind === 'versioned' ? cur.version : 0;
    const info: ForwardAbortInfo = {
      victimExecId: victim.execId,
      victimSessionId: victim.sessionId,
      key: hitKey,
      writerExecId: writer.execId,
      writerCommitSeq: commitSeq,
      victimReadVersion: entry.firstVersion,
      newVersion,
      reason: `执行 #${victim.execId} 读过键 ${hitKey} 的旧版本 v${entry.firstVersion}，提交 #${commitSeq}（执行 #${writer.execId}）已把该键推进到 v${newVersion}；其读资格失效，前向中止以免它继续做废工后再在提交时回退。`,
    };
    aborted.push(info);
    // 真正终止该执行：状态置 aborted，后续单步只能 noop，不能让旧执行继续
    abortExecInPlace(s, victim.sessionId, { reason: info.reason, kind: 'forward', forward: info });
  }

  const record: ForwardScanRecord = {
    commitSeq,
    writerExecId: writer.execId,
    writtenKeys,
    scannedActive: active.map((e) => e.execId),
    aborted,
    spared,
  };
  s.forwardScans.push(record);
  s.lastForwardScan = record;
  emit(
    s,
    'info',
    `前向活动读集扫描（提交 #${commitSeq} 后，不可交错动作的一部分）：扫描活动执行 [${record.scannedActive.join(', ') || '无'}]；` +
      `前向中止 [${aborted.map((a) => `#${a.victimExecId}`).join(', ') || '无'}]；放行 [${spared.map((x) => `#${x.execId}`).join(', ') || '无'}]。` +
      `规则：只有“已读过本次写键旧版本”的活动事务才中止；尚未读该键、仅有盲写私写重叠、以及本次提交之后才读新版本的事务都不受牵连。`,
    { execId: writer.execId, data: record },
  );
  return record;
}

function handleCommit(s: OccExperimentState, session: OccSession, exec: Execution): StepOutcome {
  const sessionId = session.id;
  const writes = Object.values(exec.writeSet).sort((a, b) => a.key - b.key);
  const validation = validateReadSet(s, exec, true);
  exec.validation = validation;
  s.lastValidation = validation;

  emit(
    s,
    'occ-validation',
    `执行 #${exec.execId} 在 COMMIT 的不可交错动作内核读集（${validation.items.length} 个读键，冲突锁存=${validation.conflictLock}）：` +
      (validation.passed ? '全部通过，准备原子发布私写。' : '存在失败项，本次提交将中止且不发布任何写。') +
      ` 逐项：${validation.items.map((i) => `键${i.key}[记录v${i.recordedVersion}→当下v${i.currentVersion},${i.ok ? '过' : '败'}]`).join(' ') || '（无外部读，空读集自动通过）'}`,
    { sessionId, execId: exec.execId, data: validation },
  );

  if (!validation.passed) {
    const failed = validation.items.filter((i) => !i.ok);
    const reason =
      (validation.conflictLock ? '读集存在重复读版本变化的锁存冲突；' : '') +
      failed.map((f) => `键 ${f.key} 记录 v${f.recordedVersion} 但当下 v${f.currentVersion}`).join('；') ||
      '读集校验未通过';
    return abortExecInPlace(s, sessionId, { reason: `validation-abort：${reason}`, kind: 'validation', validation });
  }

  // —— 原子发布：同步状态机内一次性写完所有私写，每个写键都分配新版本 ——
  const commitSeq = ++s.seq.commit;
  s.commitSeq = commitSeq;
  const commitWrites: CommitWrite[] = [];
  for (const w of writes) {
    const k = String(w.key);
    const cur = s.versions[k];
    const fromVersion = cur.kind === 'versioned' ? cur.version : 0;
    const from = cur.kind === 'versioned' ? cur.value : null;
    const toVersion = fromVersion + 1; // 同值写、缺失新建同样产生新版本
    const sameValue = cur.kind === 'versioned' && cur.value === w.value;
    s.versions[k] = { kind: 'versioned', version: toVersion, value: w.value, lastCommitSeq: commitSeq, lastExecId: exec.execId };
    commitWrites.push({ key: w.key, from, to: w.value, fromVersion, toVersion, sameValue });
  }

  const ev = emit(
    s,
    'occ-commit',
    `执行 #${exec.execId}（会话「${session.name}」，t=${exec.startStamp}）COMMIT 通过校验并原子发布 ${writes.length} 项私写 —— ` +
      commitWrites.map((w) => `键${w.key}: ${w.from === null ? '从未创建(v0)' : `v${w.fromVersion}=${w.from}`} → v${w.toVersion}=${w.to}${w.sameValue ? '（同值写仍产生新版本）' : ''}`).join('，') +
      (writes.length === 0 ? '（空写集提交，仅占提交序号）' : '') +
      ` 提交编号 #${commitSeq}；实际提交顺序即本实验的可串行顺序，读过程本身不声称是固定快照。`,
    { sessionId, execId: exec.execId, data: { commitSeq, writes: commitWrites, validation } },
  );

  const record: CommitRecord = {
    commitSeq,
    execId: exec.execId,
    sessionId,
    startStamp: exec.startStamp,
    eventSeq: ev.seq,
    writes: commitWrites,
    validation,
  };

  // 前向机制：发布后立即扫描其他活动事务读集（反向机制不做此扫描）
  if (exec.mode === 'forward') {
    const scan = forwardScan(s, exec, commitSeq, writes.map((w) => w.key));
    record.forwardScan = scan;
  }
  s.commits.push(record);

  exec.status = 'committed';
  exec.commitSeq = commitSeq;
  exec.finishedEvent = ev.seq;
  exec.pc = exec.script.length;
  exec.eventSeqs.push(ev.seq);

  const forwardAborted = record.forwardScan?.aborted.map((a) => a.victimExecId) ?? [];
  return {
    ok: true,
    kind: 'committed',
    sessionId,
    execId: exec.execId,
    commitSeq,
    validation,
    forwardAborted,
    message:
      `COMMIT 成功：提交 #${commitSeq}，${writes.length} 项私写已原子发布并各自分配新版本（同值写也升版本）。` +
      (forwardAborted.length ? ` 前向扫描已中止活动事务 ${forwardAborted.map((x) => `#${x}`).join('、')}（其读键被本次发布改写）。` : ''),
  };
}

// ---------------------------------------------------------------------------
// 唯一 Action 入口（UI 与重放共用）
// ---------------------------------------------------------------------------

export function applyAction(prev: OccExperimentState, action: UserAction): OccExperimentState {
  const s: OccExperimentState = structuredClone(prev);
  s.lastOutcome = undefined;

  switch (action.t) {
    case 'create-session': {
      const parsed = parseScript(action.text);
      const session: OccSession = {
        id: action.id,
        name: action.name,
        scriptText: action.text,
        script: parsed.errors.length === 0 ? parsed.instructions : [],
        scriptVersion: 1,
        logicalId: action.id,
        startStamp: null,
        currentExecId: null,
        createdAt: 0,
        color: action.color ?? OCC_SESSION_COLORS[s.sessions.length % OCC_SESSION_COLORS.length],
      };
      s.sessions.push(session);
      s.seq.session += 1;
      emit(
        s,
        'session-created',
        `创建会话「${session.name}」（id=${session.id}，颜色 ${session.color}），脚本 ${parsed.instructions.length} 条有效指令${parsed.errors.length ? `，${parsed.errors.length} 处语法错误（暂不能运行）` : ''}。`,
        { sessionId: session.id, data: { script: session.script, errors: parsed.errors } },
      );
      if (parsed.errors.length > 0) {
        parsed.errors.forEach((e) => emit(s, 'info', `脚本第 ${e.line} 行错误：${e.message}`, { sessionId: session.id }));
      }
      break;
    }

    case 'rename-session': {
      const session = findSession(s, action.sessionId);
      if (session) session.name = action.name;
      break;
    }

    case 'edit-script': {
      const session = findSession(s, action.sessionId);
      if (!session) break;
      session.scriptText = action.text;
      const parsed = parseScript(action.text);
      if (parsed.errors.length === 0) {
        session.script = parsed.instructions;
        session.scriptVersion += 1;
        const cur = currentExec(s, session);
        emit(
          s,
          'script-edited',
          `脚本已保存为 v${session.scriptVersion}（${parsed.instructions.length} 条指令）。` +
            (cur
              ? `当前执行 #${cur.execId} 仍使用启动时的脚本快照 v${cur.scriptVersion}（PC=${cur.pc}），修改不篡改已运行指令；新脚本只在下次执行（重启/新会话）生效。`
              : '该脚本将用于首次单步启动的执行。'),
          { sessionId: session.id, data: { scriptVersion: session.scriptVersion } },
        );
      }
      break;
    }

    case 'set-mode': {
      if (s.mode !== action.mode) {
        const oldMode = s.mode;
        s.mode = action.mode;
        emit(
          s,
          'info',
          `冲突处置机制切换为「${modeLabel(action.mode)}」（原：${modeLabel(oldMode)}）。只影响之后新 BEGIN 的执行；已存在执行保留各自的机制快照，读集、私写与轨迹不变。`,
          { data: { mode: action.mode } },
        );
      }
      break;
    }

    case 'step':
      s.lastOutcome = stepInPlace(s, action.sessionId);
      break;

    case 'abort':
      s.lastOutcome = manualAbortAction(s, action.sessionId);
      break;

    case 'restart':
      s.lastOutcome = restartAction(s, action.sessionId);
      break;
  }

  s.actionLog.push(action);
  return s;
}

/** 连续单步直到该会话终态（OCC 无阻塞；“运行到结束”按钮用，最多 maxSteps 条） */
export function runSessionToEnd(s: OccExperimentState, sessionId: string, maxSteps = 128): StepOutcome | undefined {
  let outcome: StepOutcome | undefined;
  for (let i = 0; i < maxSteps; i++) {
    const session = findSession(s, sessionId);
    if (!session) break;
    const exec = currentExec(s, session);
    if (exec && (exec.status === 'committed' || exec.status === 'aborted')) break;
    outcome = stepInPlace(s, sessionId);
    if (!outcome.ok || outcome.kind === 'committed' || outcome.kind === 'aborted') break;
  }
  return outcome;
}

export { modeLabel };
