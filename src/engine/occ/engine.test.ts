// OCC 引擎核心测试：固定时序（反向/前向）、写偏斜、盲写、同值写、缺失新建、
// 读自写、重复读锁存、无冲突、前向边界、重启隔离、声明键集、持久化、重放与独立核验。
// 运行：npm test（vitest run）

import { describe, expect, it } from 'vitest';
import { applyAction } from './engine';
import { createCustomExperiment, createStateFromScenario, getScenario } from './scenarios';
import { buildExport, parseExportJson, replayWithReport, verifySerializability } from './replay';
import { parseScript } from './script';
import { MemoryKV } from '../../persistence/kv';
import { loadOccExperiment, saveOccExperiment } from '../../persistence/occ-idb';
import type { OccExperimentState, UserAction } from './types';

function step(s: OccExperimentState, sessionId: string): OccExperimentState {
  return applyAction(s, { t: 'step', sessionId });
}

function act(s: OccExperimentState, action: UserAction): OccExperimentState {
  return applyAction(s, action);
}

function steps(s: OccExperimentState, sid: string, n: number): OccExperimentState {
  for (let i = 0; i < n; i++) s = step(s, sid);
  return s;
}

function seed(tplId: string): OccExperimentState {
  return createStateFromScenario(getScenario(tplId)!);
}

function execOf(s: OccExperimentState, sid: string) {
  const session = s.sessions.find((x) => x.id === sid)!;
  return s.executions[session.currentExecId!];
}

/** 取已版本化键条目（测试中调用处该键必然已创建） */
function ver(s: OccExperimentState, key: number) {
  const kv = s.versions[String(key)];
  if (kv.kind !== 'versioned') throw new Error(`键 ${key} 仍为 never-created`);
  return kv;
}

/** 经 applyAction 跑到终态：每一步都进入 actionLog，导出重放才能完整复现 */
function runToEnd(s: OccExperimentState, sid: string, max = 128): OccExperimentState {
  for (let i = 0; i < max; i++) {
    const sess = s.sessions.find((x) => x.id === sid)!;
    const e = sess.currentExecId != null ? s.executions[sess.currentExecId] : undefined;
    if (e && (e.status === 'committed' || e.status === 'aborted')) break;
    s = applyAction(s, { t: 'step', sessionId: sid });
    const out = s.lastOutcome!;
    if (!out.ok || out.kind === 'committed' || out.kind === 'aborted') break;
  }
  return s;
}

function exportAndReplay(s: OccExperimentState) {
  const bundle = buildExport(s, '2026-12-04T00:00:00.000Z');
  return replayWithReport(parseExportJson(JSON.stringify(bundle)));
}

// ---------------------------------------------------------------------------
// DSL
// ---------------------------------------------------------------------------

describe('OCC DSL 解析（含 LET）', () => {
  it('解析 GET/PUT/LET/COMMIT 并保留行号', () => {
    const p = parseScript('BEGIN\nGET 1 -> a\nLET b = a + 5\nPUT 1 = b - 2\nCOMMIT\n');
    expect(p.errors).toEqual([]);
    expect(p.instructions.map((i) => i.kind)).toEqual(['BEGIN', 'GET', 'LET', 'PUT', 'COMMIT']);
    expect(p.instructions[2]).toMatchObject({ kind: 'LET', varName: 'b', refVar: 'a', delta: 5 });
    expect(p.instructions[3].expr).toEqual({ kind: 'add', varName: 'b', delta: -2 });
    expect(p.instructions[1].line).toBe(2);
  });

  it('拒绝未声明来源变量以外的语法错误', () => {
    expect(parseScript('FOO\nLET a = b + x').errors.length).toBe(2);
    expect(parseScript('PUT 1 = a + 9007199254740992').errors.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 固定时序 · 反向校验
// ---------------------------------------------------------------------------

describe('固定时序 T/U/R · 反向校验', () => {
  it('T 拿旧值做完 20 条 LET，U 先提交后 T 在自己 COMMIT 时才回退；R 不受牵连', () => {
    let s = seed('occ-fixed-backward');
    // T: BEGIN + GET A + 20 LET
    s = steps(s, 'T', 22);
    const tBefore = execOf(s, 'T');
    expect(tBefore.status).toBe('running');
    expect(tBefore.readSet['1'].firstVersion).toBe(1); // 初表 A=0 → v1
    expect(tBefore.locals.t20.value).toEqual({ kind: 'int', value: 20 });
    expect(tBefore.stepsExecuted).toBe(22);

    // U: BEGIN / 盲写 A=77 / COMMIT
    s = steps(s, 'U', 3);
    expect(s.lastOutcome?.kind).toBe('committed');
    expect(s.versions['1']).toMatchObject({ kind: 'versioned', version: 2, value: 77 });
    // 反向机制不扫描活动事务：T 仍在运行
    expect(execOf(s, 'T').status).toBe('running');
    expect(s.forwardScans).toHaveLength(0);

    // T: PUT 私写 + COMMIT
    s = step(s, 'T'); // PUT A=20 私写
    expect(execOf(s, 'T').writeSet['1'].value).toBe(20);
    expect(ver(s, 1).value).toBe(77); // 私写未发布
    s = step(s, 'T'); // COMMIT → 末尾反向校验失败
    expect(s.lastOutcome?.kind).toBe('aborted');
    const tAborted = execOf(s, 'T');
    expect(tAborted.status).toBe('aborted');
    expect(tAborted.abortKind).toBe('validation');
    expect(tAborted.validation?.passed).toBe(false);
    expect(tAborted.validation?.items[0]).toMatchObject({ key: 1, recordedVersion: 1, currentVersion: 2, ok: false });
    expect(tAborted.stepsExecuted).toBe(23); // 中止前实际完成的局部指令全部留痕
    // 私写不发布
    expect(ver(s, 1).value).toBe(77);
    expect(s.commits.some((c) => c.execId === tAborted.execId)).toBe(false);

    // R 只读 B：正常提交，不受 U 写 A 牵连
    s = runToEnd(s, 'R');
    expect(execOf(s, 'R').status).toBe('committed');
    expect(s.commits.some((c) => c.sessionId === 'R')).toBe(true);

    // 旧执行再点单步只能 noop
    s = step(s, 'T');
    expect(s.lastOutcome?.ok).toBe(false);
    expect(s.lastOutcome?.kind).toBe('noop');

    const { report } = exportAndReplay(s);
    expect(report.consistent).toBe(true);
    expect(report.serializability.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 固定时序 · 前向中止
// ---------------------------------------------------------------------------

describe('固定时序 T/U/R · 前向中止', () => {
  it('U 一提交 T 立即被前向终止（真终止），R 放行；扫描记录含中止依赖与放行原因', () => {
    let s = seed('occ-fixed-forward');
    s = steps(s, 'T', 22); // BEGIN GET A + 20 LET
    expect(execOf(s, 'T').readSet['1'].firstVersion).toBe(1);

    s = steps(s, 'U', 3); // U 提交 A v1→v2
    expect(s.lastOutcome?.kind).toBe('committed');
    const t = execOf(s, 'T');
    expect(t.status).toBe('aborted');
    expect(t.abortKind).toBe('forward');

    const scan = s.forwardScans[0];
    expect(scan).toBeTruthy();
    expect(scan.writtenKeys).toEqual([1]);
    const info = scan.aborted.find((a) => a.victimExecId === t.execId)!;
    expect(info).toMatchObject({ key: 1, victimReadVersion: 1, newVersion: 2, writerCommitSeq: 1 });
    // R 此刻尚未 BEGIN，不在活动扫描名单；中止名单只能有 T，不能牵连 R
    expect(scan.aborted.map((a) => a.victimExecId)).toEqual([t.execId]);
    expect(scan.scannedActive).not.toContain(3);

    // 真终止：再点单步/提交只 noop，旧执行不能继续
    s = step(s, 'T');
    expect(s.lastOutcome?.ok).toBe(false);
    expect(s.lastOutcome?.kind).toBe('noop');
    expect(execOf(s, 'T').status).toBe('aborted');

    // R 之后才开始读 B（U 写的是 A），正常提交、无人能前向中止它
    s = runToEnd(s, 'R');
    const r = execOf(s, 'R');
    expect(r.status).toBe('committed');
    expect(scan.aborted.some((a) => a.victimExecId === r.execId)).toBe(false);
  });

  it('重启后的 T 读到新版本再提交：前向不能中止“提交后才读新版本”的事务', () => {
    let s = seed('occ-fixed-forward');
    s = steps(s, 'T', 22);
    s = steps(s, 'U', 3); // T 被前向中止
    const oldId = execOf(s, 'T').execId;

    s = act(s, { t: 'restart', sessionId: 'T' });
    const t2 = execOf(s, 'T');
    expect(t2.execId).not.toBe(oldId);
    expect(t2.startStamp).toBe(execOf(s, 'U').startStamp === 2 ? 1 : t2.startStamp); // T 沿用 t=1
    expect(t2.startStamp).toBe(1);
    expect(Object.keys(t2.locals)).toHaveLength(0);
    expect(t2.writeSet).toEqual({});
    expect(t2.readSet).toEqual({});
    expect(t2.readLog).toEqual([]);

    // 新执行 GET A 直接读到 U 发布的新版本 v2=77
    s = steps(s, 'T', 2); // BEGIN + GET
    expect(execOf(s, 'T').locals.a.value).toEqual({ kind: 'int', value: 77 });
    expect(execOf(s, 'T').readSet['1'].firstVersion).toBe(2);
    // 跑完剩余 LET/PUT/COMMIT 应成功（再没有事务写 A）
    s = runToEnd(s, 'T');
    expect(execOf(s, 'T').status).toBe('committed');
    expect(ver(s, 1).version).toBe(3);
  });

  it('盲写私写键重叠本身不算读冲突：两个盲写者互不前向中止', () => {
    let s = createCustomExperiment({
      id: 'occ-blind',
      name: '盲写重叠',
      mode: 'forward',
      declaredKeys: [1],
      initialTable: { '1': 0 },
      keyLabels: { '1': 'A' },
    });
    s = act(s, { t: 'create-session', id: 'p', name: 'P', text: 'BEGIN\nPUT 1 = 1\nCOMMIT' });
    s = act(s, { t: 'create-session', id: 'q', name: 'Q', text: 'BEGIN\nPUT 1 = 2\nCOMMIT' });
    s = steps(s, 'p', 2); // BEGIN + PUT（私写 A=1）
    s = steps(s, 'q', 2); // BEGIN + PUT（私写 A=2，与 P 私写重叠但双方都没读过 A）
    s = step(s, 'p'); // P 提交
    expect(execOf(s, 'p').status).toBe('committed');
    // Q 未被前向中止（读集为空）
    expect(execOf(s, 'q').status).toBe('running');
    expect(s.forwardScans[0].spared.some((x) => x.execId === execOf(s, 'q').execId)).toBe(true);
    // Q 提交时读集为空 → 通过，版本再 +1
    s = step(s, 'q');
    expect(execOf(s, 'q').status).toBe('committed');
    expect(ver(s, 1).version).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// 写偏斜
// ---------------------------------------------------------------------------

describe('写偏斜防护（T 读 B 写 A，U 读 A 写 B）', () => {
  it('反向机制：先提交者保留，后提交者读集校验失败，无双提交', () => {
    let s = seed('occ-write-skew');
    s = steps(s, 'T', 4); // BEGIN GET B LET PUT A
    s = steps(s, 'U', 4); // BEGIN GET A LET PUT B
    s = step(s, 'T'); // T COMMIT → #1
    expect(execOf(s, 'T').status).toBe('committed');
    s = step(s, 'U'); // U COMMIT → 失败（A 已 v2）
    expect(execOf(s, 'U').status).toBe('aborted');
    expect(execOf(s, 'U').abortKind).toBe('validation');
    // 只有 T 的私写生效：A=1，B 仍为初值 0（U 的 B=1 未发布）
    expect(ver(s, 1).value).toBe(1);
    expect(s.versions['2']).toMatchObject({ kind: 'versioned', value: 0, version: 1 });

    s = act(s, { t: 'restart', sessionId: 'U' });
    s = runToEnd(s, 'U');
    expect(execOf(s, 'U').status).toBe('committed');
    expect(s.commits).toHaveLength(2);
    const { report } = exportAndReplay(s);
    expect(report.consistent).toBe(true);
    expect(report.serializability.ok).toBe(true);
    // 可串行顺序即实际提交顺序：T 的执行先，U 重启后的新执行后
    const tCommitted = Object.values(s.executions).find((e) => e.sessionId === 'T' && e.status === 'committed')!.execId;
    const uRestarted = execOf(s, 'U').execId;
    expect(report.serializability.commitOrder).toEqual([tCommitted, uRestarted]);
  });

  it('前向机制：T 提交瞬间扫描中止读过 A 的 U，同样只有一方保留', () => {
    let s = seed('occ-write-skew');
    s = act(s, { t: 'set-mode', mode: 'forward' });
    s = steps(s, 'T', 4);
    s = steps(s, 'U', 4);
    s = step(s, 'T'); // T 提交 → 前向扫描，U 读过 A 被中止
    expect(execOf(s, 'T').status).toBe('committed');
    expect(execOf(s, 'U').status).toBe('aborted');
    expect(execOf(s, 'U').abortKind).toBe('forward');
    // U 私写 B 未发布
    expect(ver(s, 2).value).toBe(0);
    expect(s.commits).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 特性实验台：六类边界
// ---------------------------------------------------------------------------

describe('OCC 边界语义', () => {
  it('盲写缺失键：从未创建 v0 → v1，from 记为 null', () => {
    let s = seed('occ-feature-lab');
    expect(s.versions['3'].kind).toBe('never-created');
    s = runToEnd(s, 'blind');
    const e = execOf(s, 'blind');
    expect(e.status).toBe('committed');
    expect(e.writeSet['3'].blind).toBe(true);
    expect(s.versions['3']).toMatchObject({ kind: 'versioned', version: 1, value: 42 });
    expect(s.commits.find((c) => c.execId === e.execId)!.writes[0]).toMatchObject({ key: 3, from: null, fromVersion: 0, toVersion: 1 });
  });

  it('同值写也产生新版本并标记 sameValue', () => {
    let s = seed('occ-feature-lab');
    const vBefore = ver(s, 1).version;
    s = runToEnd(s, 'same');
    expect(execOf(s, 'same').status).toBe('committed');
    expect(ver(s, 1).version).toBe(vBefore + 1);
    expect(ver(s, 1).value).toBe(10);
    const w = s.commits.flatMap((c) => c.writes).find((w) => w.key === 1 && w.sameValue);
    expect(w).toBeTruthy();
  });

  it('读自写不进读集/逐读日志，来源标记 self', () => {
    let s = seed('occ-feature-lab');
    s = steps(s, 'self', 4); // BEGIN GET PUT GET(自写)
    const e = execOf(s, 'self');
    expect(e.locals.a2.source?.kind).toBe('self');
    expect(e.readLog).toHaveLength(1); // 只有第一次外部读
    expect(Object.keys(e.readSet)).toEqual(['1']);
    s = step(s, 'self'); // COMMIT
    expect(execOf(s, 'self').status).toBe('committed');
  });

  it('重复读变化：当次 GET 即锁存冲突，首次读版本不被覆盖', () => {
    let s = seed('occ-feature-lab');
    s = act(s, {
      t: 'create-session',
      id: 'x',
      name: 'X',
      text: 'BEGIN\nGET 1 -> r1\nGET 1 -> r2\nCOMMIT',
    });
    s = act(s, { t: 'create-session', id: 'y', name: 'Y', text: 'BEGIN\nPUT 1 = 99\nCOMMIT' });
    s = steps(s, 'x', 2); // BEGIN + 第一次 GET（K1 初值 v1=10）
    const firstVersion = execOf(s, 'x').readSet['1'].firstVersion;
    expect(firstVersion).toBe(1);
    s = runToEnd(s, 'y'); // Y 盲写提交 → K1 v2=99
    s = step(s, 'x'); // 第二次 GET → 锁存
    const entry = execOf(s, 'x').readSet['1'];
    expect(entry.conflict).toBe(true);
    expect(entry.firstVersion).toBe(1); // 首次记录未被覆盖
    expect(entry.observations).toHaveLength(2);
    expect(execOf(s, 'x').readLog[1].version).toBe(2);
    expect(s.trajectory.some((t) => t.kind === 'occ-reread-conflict')).toBe(true);
    s = step(s, 'x'); // COMMIT 必然失败
    expect(execOf(s, 'x').status).toBe('aborted');
    expect(execOf(s, 'x').validation?.conflictLock).toBe(true);
    expect(ver(s, 1).value).toBe(99); // X 无发布
  });

  it('无冲突只读 + LET：空写集也提交，LET 不产生读写集条目', () => {
    let s = seed('occ-feature-lab');
    s = runToEnd(s, 'clean');
    const e = execOf(s, 'clean');
    expect(e.status).toBe('committed');
    expect(Object.keys(e.writeSet)).toHaveLength(0);
    expect(e.locals.c2.viaLet).toBe(true);
    expect(Object.keys(e.readSet)).toEqual(['2']);
    expect(s.commits.some((c) => c.execId === e.execId)).toBe(true);
  });

  it('缺失值参与 LET 加法被拒绝且 PC 不前进', () => {
    let s = seed('occ-feature-lab');
    s = act(s, { t: 'create-session', id: 'm', name: 'M', text: 'BEGIN\nGET 3 -> ghost\nLET z = ghost + 1\nABORT' });
    s = steps(s, 'm', 2); // BEGIN + GET 缺失（v0）
    expect(execOf(s, 'm').locals.ghost.value).toEqual({ kind: 'missing' });
    s = step(s, 'm'); // LET 被拒
    expect(s.lastOutcome?.ok).toBe(false);
    expect(execOf(s, 'm').pc).toBe(2);
    expect(execOf(s, 'm').locals.z).toBeUndefined();
  });

  it('访问未声明键被拒绝（运行中不增删键）', () => {
    let s = seed('occ-feature-lab'); // 声明键 1,2,3
    s = act(s, { t: 'create-session', id: 'u', name: 'U', text: 'BEGIN\nGET 99 -> g\nCOMMIT' });
    s = step(s, 'u'); // BEGIN
    s = step(s, 'u'); // GET 未声明键
    expect(s.lastOutcome?.ok).toBe(false);
    expect(execOf(s, 'u').pc).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 重启隔离
// ---------------------------------------------------------------------------

describe('手动重试（重启）隔离', () => {
  it('新执行编号、清局部/私写/读集、沿用开始戳；旧读值与中止原因留历史；旧执行不受新按钮影响', () => {
    let s = seed('occ-fixed-backward');
    s = steps(s, 'T', 22);
    s = steps(s, 'U', 3);
    s = steps(s, 'T', 2); // T 校验中止
    const old = execOf(s, 'T');
    expect(old.status).toBe('aborted');
    const oldId = old.execId;
    const oldReads = old.readLog.length;
    expect(oldReads).toBeGreaterThan(0);

    s = act(s, { t: 'restart', sessionId: 'T' });
    const next = execOf(s, 'T');
    // 执行编号全局单调：T 旧执行 #1、U 为 #2，T 的新执行为 #3（不是 #1+1）
    expect(next.execId).toBe(3);
    expect(next.execId).not.toBe(oldId);
    expect(next.restartOf).toBe(oldId);
    expect(next.startStamp).toBe(old.startStamp);
    expect(next.pc).toBe(0);
    expect(next.locals).toEqual({});
    expect(next.writeSet).toEqual({});
    expect(next.readSet).toEqual({});
    expect(next.readLog).toEqual([]);
    // 旧执行历史保留（读值、中止原因）
    expect(s.executions[oldId].status).toBe('aborted');
    expect(s.executions[oldId].readLog).toHaveLength(oldReads);
    expect(s.executions[oldId].abortReason).toBeTruthy();
    // 会话当前执行指向新执行，旧记录无法被推进
    expect(s.sessions.find((x) => x.id === 'T')!.currentExecId).toBe(next.execId);
  });
});

// ---------------------------------------------------------------------------
// 持久化与刷新继续
// ---------------------------------------------------------------------------

describe('OCC 三切片持久化', () => {
  it('MemoryKV 保存后拼装恢复，并可在恢复状态上继续推进', async () => {
    let s = seed('occ-fixed-forward');
    s = steps(s, 'T', 22);
    s = steps(s, 'U', 3); // T 已被前向中止的中点
    expect(execOf(s, 'T').status).toBe('aborted');
    const kv = new MemoryKV();
    await saveOccExperiment(kv, s, 1234);

    const restored = await loadOccExperiment(kv, s.id);
    expect(restored).not.toBeNull();
    expect(restored!.versions).toEqual(s.versions);
    expect(restored!.forwardScans).toEqual(s.forwardScans);
    expect(restored!.executions[1]?.readSet).toEqual(s.executions[1]?.readSet);
    expect(restored!.trajectory.length).toBe(s.trajectory.length);

    // 刷新后继续：在恢复态与原态的独立克隆上分别推进 R，结果必须一致
    const clone = structuredClone(s);
    const cont1 = runToEnd(restored!, 'R');
    const cont2 = runToEnd(clone, 'R');
    expect(execOf(cont1, 'R').status).toBe('committed');
    expect(execOf(cont2, 'R').status).toBe('committed');
    expect(cont1.versions).toEqual(cont2.versions);
    // R 脚本只有 GET/LET/COMMIT（无 PUT）→ 空写集提交，B 版本保持 v1
    expect(ver(cont1, 2).version).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 重放一致性与独立核验
// ---------------------------------------------------------------------------

describe('重放与独立可串行/原子发布核验', () => {
  it('完整实验导出重放逐切片一致，核验器确认版本单调、发布原子、读资格可解释', () => {
    let s = seed('occ-write-skew');
    s = steps(s, 'T', 4);
    s = steps(s, 'U', 4);
    s = step(s, 'T'); // #1
    s = step(s, 'U'); // 中止
    s = act(s, { t: 'restart', sessionId: 'U' });
    s = runToEnd(s, 'U'); // #2

    const { state: replayed, report } = exportAndReplay(s);
    expect(report.consistent).toBe(true);
    expect(report.diffs).toEqual([]);
    expect(report.serializability.ok).toBe(true);
    expect(report.serializability.versionMonotonic).toBe(true);
    expect(report.serializability.atomicPublish).toBe(true);
    expect(report.serializability.readSetJustified).toBe(true);
    expect(replayed.versions).toEqual(s.versions);
    // 中止执行不在提交顺序里
    const abortedId = Object.values(s.executions).find((e) => e.status === 'aborted')!.execId;
    expect(report.serializability.commitOrder).not.toContain(abortedId);
  });

  it('核验器能抓出“中止执行私写泄露”这类原子发布违规（构造性反例）', () => {
    const s = seed('occ-feature-lab');
    const broken = structuredClone(s);
    // 人为制造违规：把一个不存在的提交记录塞进去，核验器应报告版本对不上
    broken.commits.push({
      commitSeq: 99,
      execId: 9999,
      sessionId: 'ghost',
      startStamp: 9,
      eventSeq: 0,
      writes: [{ key: 1, from: null, to: 1, fromVersion: 0, toVersion: 1, sameValue: false }],
      validation: { atCommit: true, passed: true, conflictLock: false, items: [], rule: '' },
    });
    const report = verifySerializability(broken);
    expect(report.ok).toBe(false);
    expect(report.problems.length).toBeGreaterThan(0);
  });
});
