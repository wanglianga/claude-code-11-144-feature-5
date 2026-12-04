// OCC 导出 / 导入重放与独立核验：
// 导出包包含 输入（声明键集/初表/键别名/机制）、逐步操作日志 actions、完整状态快照。
// 导入时从初表重建空实验，按 actions 逐条 applyAction 重放，再与快照逐切片比对；
// 另外提供独立核验器：不依赖引擎的校验结论，直接从「初表 + 提交记录」重建版本表，
// 核对版本单调、发布原子，并按实际提交顺序反推每个已提交执行的读版本是否成立。

import { applyAction, createExperiment } from './engine';
import type {
  KeyVersion,
  OccExperimentExport,
  OccExperimentState,
  ReplayReport,
  SerializabilityReport,
  UserAction,
} from './types';

export const OCC_EXPORT_FORMAT = 'txn-occ-lab-export' as const;
export const OCC_EXPORT_VERSION = 1 as const;

export function buildExport(state: OccExperimentState, exportedAt: string): OccExperimentExport {
  return {
    format: OCC_EXPORT_FORMAT,
    version: OCC_EXPORT_VERSION,
    exportedAt,
    experiment: {
      id: state.id,
      name: state.name,
      templateId: state.templateId,
      mode: state.mode,
      declaredKeys: [...state.declaredKeys],
      initialTable: structuredClone(state.initialTable),
      keyLabels: structuredClone(state.keyLabels),
    },
    actions: structuredClone(state.actionLog),
    stateSnapshot: structuredClone(state),
  };
}

export function buildStateJson(state: OccExperimentState): string {
  return JSON.stringify(state, null, 2);
}

export function isExportBundle(x: unknown): x is OccExperimentExport {
  return (
    !!x &&
    typeof x === 'object' &&
    (x as OccExperimentExport).format === OCC_EXPORT_FORMAT &&
    Array.isArray((x as OccExperimentExport).actions) &&
    !!(x as OccExperimentExport).experiment
  );
}

export function replayBundle(bundle: OccExperimentExport): OccExperimentState {
  const meta = bundle.experiment;
  let s = createExperiment({
    id: meta.id,
    name: meta.name,
    templateId: meta.templateId,
    mode: meta.mode,
    declaredKeys: meta.declaredKeys,
    initialTable: meta.initialTable,
    keyLabels: meta.keyLabels,
  });
  for (const action of bundle.actions as UserAction[]) {
    s = applyAction(s, action);
  }
  return s;
}

function shortJson(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/** 逐切片比对重放状态与导出快照 */
export function compareStates(replayed: OccExperimentState, snapshot: OccExperimentState): string[] {
  const diffs: string[] = [];

  if (replayed.mode !== snapshot.mode) diffs.push(`机制不一致：重放=${replayed.mode} 快照=${snapshot.mode}`);
  if (shortJson(replayed.declaredKeys) !== shortJson(snapshot.declaredKeys)) diffs.push('声明键集不一致');
  if (shortJson(replayed.initialTable) !== shortJson(snapshot.initialTable)) diffs.push('初表不一致');
  if (shortJson(replayed.keyLabels) !== shortJson(snapshot.keyLabels)) diffs.push('键别名不一致');
  if (shortJson(replayed.versions) !== shortJson(snapshot.versions)) {
    diffs.push(`版本表不一致：重放=${shortJson(replayed.versions)} 快照=${shortJson(snapshot.versions)}`);
  }
  if (replayed.commitSeq !== snapshot.commitSeq) diffs.push(`提交编号不一致：${replayed.commitSeq} vs ${snapshot.commitSeq}`);
  if (shortJson(replayed.commits) !== shortJson(snapshot.commits)) {
    diffs.push(`提交记录不一致：重放 ${replayed.commits.length} 条 / 快照 ${snapshot.commits.length} 条`);
  }
  if (shortJson(replayed.forwardScans) !== shortJson(snapshot.forwardScans)) diffs.push('前向扫描记录不一致');

  const rIds = Object.keys(replayed.executions).map(Number).sort((a, b) => a - b);
  const sIds = Object.keys(snapshot.executions).map(Number).sort((a, b) => a - b);
  if (shortJson(rIds) !== shortJson(sIds)) diffs.push(`执行编号集合不一致：重放 [${rIds}] vs 快照 [${sIds}]`);
  for (const id of rIds) {
    const a = replayed.executions[id];
    const b = snapshot.executions[id];
    if (!b) continue;
    const fields: (keyof typeof a)[] = [
      'status',
      'pc',
      'startStamp',
      'restartOf',
      'stepsExecuted',
      'commitSeq',
      'abortReason',
      'abortKind',
      'mode',
    ];
    for (const f of fields) {
      if (a[f] !== b[f]) {
        diffs.push(`执行 #${id} 字段 ${String(f)} 不一致：重放=${String(a[f])} 快照=${String(b[f])}`);
      }
    }
    if (shortJson(a.locals) !== shortJson(b.locals)) diffs.push(`执行 #${id} 局部变量不一致`);
    if (shortJson(a.writeSet) !== shortJson(b.writeSet)) diffs.push(`执行 #${id} 私有写集不一致`);
    if (shortJson(a.readSet) !== shortJson(b.readSet)) diffs.push(`执行 #${id} 读集（含首次版本/冲突锁存）不一致`);
    if (shortJson(a.readLog) !== shortJson(b.readLog)) diffs.push(`执行 #${id} 逐读日志不一致`);
    if (shortJson(a.validation) !== shortJson(b.validation)) diffs.push(`执行 #${id} 校验报告不一致`);
    if (shortJson(a.script) !== shortJson(b.script)) diffs.push(`执行 #${id} 脚本快照不一致`);
  }

  if (replayed.trajectory.length !== snapshot.trajectory.length) {
    diffs.push(`轨迹长度不一致：重放 ${replayed.trajectory.length} 事件 / 快照 ${snapshot.trajectory.length} 事件`);
  } else {
    for (let i = 0; i < replayed.trajectory.length; i++) {
      const a = replayed.trajectory[i];
      const b = snapshot.trajectory[i];
      if (a.seq !== b.seq || a.kind !== b.kind || a.message !== b.message) {
        diffs.push(`轨迹第 ${i + 1} 条不一致：重放[#${a.seq} ${a.kind} ${a.message.slice(0, 40)}] 快照[#${b.seq} ${b.kind} ${b.message.slice(0, 40)}]`);
        break;
      }
    }
  }

  if (
    shortJson(
      replayed.sessions.map((x) => ({ id: x.id, name: x.name, text: x.scriptText, v: x.scriptVersion, stamp: x.startStamp, cur: x.currentExecId })),
    ) !==
    shortJson(
      snapshot.sessions.map((x) => ({ id: x.id, name: x.name, text: x.scriptText, v: x.scriptVersion, stamp: x.startStamp, cur: x.currentExecId })),
    )
  ) {
    diffs.push('会话元数据/脚本文本/版本不一致');
  }

  return diffs;
}

/**
 * 独立可串行性 / 原子发布核验（不采信引擎自己的 validation 结论）：
 * 1. 从初表出发，按实际提交顺序逐条重放 CommitRecord，重建版本表；
 *    - 每键版本号必须严格 +1 单调（含同值写、缺失新建 v0→v1）；
 *    - 重建结果必须与状态快照版本表逐键相等（证明发布原子、无丢失/越序写）。
 * 2. 对每个已提交执行，按“它提交之前的已提交前缀”反推每个读键当时应有的版本，
 *    必须等于其读集首次记录版本，且已提交执行不得带冲突锁存（读资格可由提交顺序解释）。
 * 3. 中止执行的写不得出现在任何 CommitRecord 中（不发布）。
 */
export function verifySerializability(state: OccExperimentState): SerializabilityReport {
  const problems: string[] = [];
  const detail: string[] = [];

  // —— 1. 从初表按提交顺序重建版本表 ——
  const rebuilt: Record<string, KeyVersion> = {};
  for (const key of state.declaredKeys) {
    const k = String(key);
    if (Object.prototype.hasOwnProperty.call(state.initialTable, k)) {
      rebuilt[k] = { kind: 'versioned', version: 1, value: state.initialTable[k], lastCommitSeq: 0, lastExecId: 0 };
    } else {
      rebuilt[k] = { kind: 'never-created' };
    }
  }

  let versionMonotonic = true;
  let atomicPublish = true;
  const commitOrder: number[] = [];

  const orderedCommits = [...state.commits].sort((a, b) => a.commitSeq - b.commitSeq);
  for (const c of orderedCommits) {
    commitOrder.push(c.execId);
    for (const w of c.writes) {
      const k = String(w.key);
      const cur = rebuilt[k];
      const curVersion = cur && cur.kind === 'versioned' ? cur.version : 0;
      if (w.fromVersion !== curVersion) {
        versionMonotonic = false;
        problems.push(`提交 #${c.commitSeq} 键 ${w.key}：记录 fromVersion=v${w.fromVersion} 与按提交顺序重建的当前版本 v${curVersion} 不符`);
      }
      if (w.toVersion !== curVersion + 1) {
        versionMonotonic = false;
        problems.push(`提交 #${c.commitSeq} 键 ${w.key}：toVersion=v${w.toVersion} 不是 v${curVersion}+1，版本号非单调`);
      }
      if (cur && cur.kind === 'versioned' && cur.value === w.to && w.sameValue !== true) {
        detail.push(`提交 #${c.commitSeq} 键 ${w.key} 为同值写但未标记 sameValue（信息性）`);
      }
      rebuilt[k] = { kind: 'versioned', version: curVersion + 1, value: w.to, lastCommitSeq: c.commitSeq, lastExecId: c.execId };
    }
  }

  for (const key of state.declaredKeys) {
    const k = String(key);
    if (shortJson(rebuilt[k]) !== shortJson(state.versions[k])) {
      atomicPublish = false;
      problems.push(`键 ${key}：按提交记录重建的版本 ${shortJson(rebuilt[k])} 与状态版本表 ${shortJson(state.versions[k])} 不一致（发布非原子或有未记录写）`);
    }
  }

  // —— 2. 已提交执行的读资格按提交顺序反推 ——
  let readSetJustified = true;
  // 已提交前缀中每键的最新版本（随提交顺序推进）
  const prefixVersion: Record<string, number> = {};
  for (const key of state.declaredKeys) {
    const k = String(key);
    const init = state.initialTable[k];
    prefixVersion[k] = init === undefined ? 0 : 1;
  }

  for (const c of orderedCommits) {
    const exec = state.executions[c.execId];
    if (!exec) {
      readSetJustified = false;
      problems.push(`提交 #${c.commitSeq} 引用了不存在的执行 #${c.execId}`);
      continue;
    }
    for (const entry of Object.values(exec.readSet).sort((a, b) => a.key - b.key)) {
      const expected = prefixVersion[String(entry.key)] ?? 0;
      if (entry.conflict) {
        readSetJustified = false;
        problems.push(`已提交执行 #${exec.execId} 的读集键 ${entry.key} 带重复读冲突锁存，按可串行解释不应提交成功`);
      }
      if (entry.firstVersion !== expected) {
        readSetJustified = false;
        problems.push(
          `执行 #${exec.execId}（提交 #${c.commitSeq}）读键 ${entry.key} 记录 v${entry.firstVersion}，但按提交顺序其提交前该键应为 v${expected}：读资格无法由提交顺序解释`,
        );
      }
    }
    // 该提交生效后推进前缀版本
    for (const w of c.writes) prefixVersion[String(w.key)] = w.toVersion;
  }

  // —— 3. 中止执行不得发布任何写 ——
  for (const exec of Object.values(state.executions)) {
    if (exec.status !== 'aborted') continue;
    const leaked = state.commits.some((c) => c.execId === exec.execId);
    if (leaked) {
      atomicPublish = false;
      problems.push(`已中止执行 #${exec.execId} 出现在提交记录中：私有写被泄露发布`);
    }
  }

  const ok = versionMonotonic && atomicPublish && readSetJustified && problems.length === 0;
  detail.unshift(
    `按实际提交顺序 [${commitOrder.map((id) => `#${id}`).join(' → ') || '无提交'}] 重建版本表并反推读资格；` +
      `版本单调=${versionMonotonic}，原子发布=${atomicPublish}，读集可由提交顺序解释=${readSetJustified}。`,
  );
  return { ok, problems, commitOrder, versionMonotonic, atomicPublish, readSetJustified, detail };
}

/** 重放并产出报告（含一致性比对与独立可串行核验） */
export function replayWithReport(bundle: OccExperimentExport): { state: OccExperimentState; report: ReplayReport } {
  const state = replayBundle(bundle);
  const diffs = bundle.stateSnapshot ? compareStates(state, bundle.stateSnapshot) : [];
  const serializability = verifySerializability(state);
  const report: ReplayReport = {
    consistent: diffs.length === 0,
    diffs,
    replayed: {
      commitCount: state.commits.length,
      executionCount: Object.keys(state.executions).length,
      eventCount: state.trajectory.length,
      committedExecs: Object.values(state.executions)
        .filter((e) => e.status === 'committed')
        .map((e) => e.execId)
        .sort((a, b) => a - b),
      abortedExecs: Object.values(state.executions)
        .filter((e) => e.status === 'aborted')
        .map((e) => e.execId)
        .sort((a, b) => a - b),
      finalVersions: { ...state.versions },
    },
    serializability,
  };
  return { state, report };
}

export function parseExportJson(text: string): OccExperimentExport {
  const data = JSON.parse(text) as unknown;
  if (!isExportBundle(data)) {
    throw new Error('不是有效的 OCC 实验导出包（缺少 format=txn-occ-lab-export 或 actions）');
  }
  return data;
}
