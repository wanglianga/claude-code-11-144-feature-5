// OCC 模式独立持久化：使用与锁模式不同的 IndexedDB 数据库 txn-occ-lab，
// 切片边界对应题目要求 —— 模式表版本、每执行读写集、冲突处置与提交轨迹分开保存。
// 仓储只依赖通用 KV 接口，Node 测试复用 MemoryKV 验证同一套保存/恢复逻辑。

import type { OccExperimentState } from '../engine/occ/types';
import { KV } from './kv';
import { MemoryKV } from './kv';

const OCC_DB_NAME = 'txn-occ-lab';
const OCC_DB_VERSION = 1;

export const OCC_STORES = {
  /** 实验元数据索引 */
  meta: 'occ_experiments',
  /** 切片 1：模式表版本（声明键集/初表/版本表/提交记录） */
  versions: 'slice_occ_versions',
  /** 切片 2：每执行的读集/写集/逐读日志/局部变量与会话 */
  private: 'slice_occ_private',
  /** 切片 3：冲突处置（前向扫描/校验）与提交轨迹/操作日志 */
  trajectory: 'slice_occ_trajectory',
} as const;

interface StoreSpec {
  name: string;
  keyPath: string;
}

const OCC_SCHEMA: StoreSpec[] = [
  { name: OCC_STORES.meta, keyPath: 'id' },
  { name: OCC_STORES.versions, keyPath: 'experimentId' },
  { name: OCC_STORES.private, keyPath: 'experimentId' },
  { name: OCC_STORES.trajectory, keyPath: 'experimentId' },
];

/** OCC 专用原生 IndexedDB 适配（独立数据库，不与锁模式库混用） */
export class IdbOccKV implements KV {
  private dbPromise: Promise<IDBDatabase> | null = null;

  private open(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('当前环境没有 IndexedDB'));
        return;
      }
      const req = indexedDB.open(OCC_DB_NAME, OCC_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const spec of OCC_SCHEMA) {
          if (!db.objectStoreNames.contains(spec.name)) {
            db.createObjectStore(spec.name, { keyPath: spec.keyPath });
          }
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error('OCC IndexedDB 打开失败'));
    });
    return this.dbPromise;
  }

  private tx(store: string, mode: IDBTransactionMode): Promise<IDBObjectStore> {
    return this.open().then((db) => db.transaction(store, mode).objectStore(store));
  }

  async get<T>(store: string, key: string): Promise<T | undefined> {
    const os = await this.tx(store, 'readonly');
    return await new Promise<T | undefined>((resolve, reject) => {
      const req = os.get(key);
      req.onsuccess = () => resolve(req.result as T | undefined);
      req.onerror = () => reject(req.error);
    });
  }

  async set(store: string, key: string, value: unknown): Promise<void> {
    const os = await this.tx(store, 'readwrite');
    await new Promise<void>((resolve, reject) => {
      const req = os.put(value);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
    void key;
  }

  async delete(store: string, key: string): Promise<void> {
    const os = await this.tx(store, 'readwrite');
    await new Promise<void>((resolve, reject) => {
      const req = os.delete(key);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  }

  async keys(store: string): Promise<string[]> {
    const os = await this.tx(store, 'readonly');
    return await new Promise<string[]>((resolve, reject) => {
      const req = os.getAllKeys();
      req.onsuccess = () => resolve((req.result as IDBValidKey[]).map((k) => String(k)));
      req.onerror = () => reject(req.error);
    });
  }
}

export interface OccExperimentMeta {
  id: string;
  name: string;
  templateId?: string;
  mode: OccExperimentState['mode'];
  sessionCount: number;
  declaredKeyCount: number;
  updatedAt: number;
  commitSeq: number;
}

interface VersionsSlice {
  experimentId: string;
  name: string;
  templateId?: string;
  mode: OccExperimentState['mode'];
  declaredKeys: number[];
  initialTable: Record<string, number>;
  keyLabels: Record<string, string>;
  versions: OccExperimentState['versions'];
  commits: OccExperimentState['commits'];
  commitSeq: number;
}

interface PrivateSlice {
  experimentId: string;
  sessions: OccExperimentState['sessions'];
  executions: OccExperimentState['executions'];
  seq: OccExperimentState['seq'];
}

interface TrajectorySlice {
  experimentId: string;
  trajectory: OccExperimentState['trajectory'];
  actionLog: OccExperimentState['actionLog'];
  forwardScans: OccExperimentState['forwardScans'];
  lastOutcome: OccExperimentState['lastOutcome'];
  lastValidation: OccExperimentState['lastValidation'];
  lastForwardScan: OccExperimentState['lastForwardScan'];
}

/** 把完整 OCC 状态拆成三个切片分别写入（元数据另写） */
export async function saveOccExperiment(kv: KV, s: OccExperimentState, now: number): Promise<void> {
  const meta: OccExperimentMeta = {
    id: s.id,
    name: s.name,
    templateId: s.templateId,
    mode: s.mode,
    sessionCount: s.sessions.length,
    declaredKeyCount: s.declaredKeys.length,
    updatedAt: now,
    commitSeq: s.commitSeq,
  };
  const versionsSlice: VersionsSlice = {
    experimentId: s.id,
    name: s.name,
    templateId: s.templateId,
    mode: s.mode,
    declaredKeys: s.declaredKeys,
    initialTable: s.initialTable,
    keyLabels: s.keyLabels,
    versions: s.versions,
    commits: s.commits,
    commitSeq: s.commitSeq,
  };
  const priv: PrivateSlice = {
    experimentId: s.id,
    sessions: s.sessions,
    executions: s.executions,
    seq: s.seq,
  };
  const traj: TrajectorySlice = {
    experimentId: s.id,
    trajectory: s.trajectory,
    actionLog: s.actionLog,
    forwardScans: s.forwardScans,
    lastOutcome: s.lastOutcome,
    lastValidation: s.lastValidation,
    lastForwardScan: s.lastForwardScan,
  };
  await Promise.all([
    kv.set(OCC_STORES.meta, s.id, meta),
    kv.set(OCC_STORES.versions, s.id, versionsSlice),
    kv.set(OCC_STORES.private, s.id, priv),
    kv.set(OCC_STORES.trajectory, s.id, traj),
  ]);
}

/** 从切片拼装完整 OCC 状态；任一核心切片缺失则返回 null */
export async function loadOccExperiment(kv: KV, id: string): Promise<OccExperimentState | null> {
  const [meta, versionsSlice, priv, traj] = await Promise.all([
    kv.get<OccExperimentMeta>(OCC_STORES.meta, id),
    kv.get<VersionsSlice>(OCC_STORES.versions, id),
    kv.get<PrivateSlice>(OCC_STORES.private, id),
    kv.get<TrajectorySlice>(OCC_STORES.trajectory, id),
  ]);
  if (!meta || !versionsSlice || !priv || !traj) return null;
  return {
    id: meta.id,
    name: meta.name,
    templateId: meta.templateId,
    mode: versionsSlice.mode,
    declaredKeys: versionsSlice.declaredKeys,
    initialTable: versionsSlice.initialTable,
    keyLabels: versionsSlice.keyLabels,
    versions: versionsSlice.versions,
    commits: versionsSlice.commits,
    commitSeq: versionsSlice.commitSeq,
    sessions: priv.sessions,
    executions: priv.executions,
    forwardScans: traj.forwardScans,
    trajectory: traj.trajectory,
    actionLog: traj.actionLog,
    seq: priv.seq,
    lastOutcome: traj.lastOutcome,
    lastValidation: traj.lastValidation,
    lastForwardScan: traj.lastForwardScan,
  };
}

export async function listOccExperiments(kv: KV): Promise<OccExperimentMeta[]> {
  const keys = await kv.keys(OCC_STORES.meta);
  const metas = await Promise.all(keys.map((k) => kv.get<OccExperimentMeta>(OCC_STORES.meta, k)));
  return metas
    .filter((m): m is OccExperimentMeta => !!m)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function deleteOccExperiment(kv: KV, id: string): Promise<void> {
  await Promise.all([
    kv.delete(OCC_STORES.meta, id),
    kv.delete(OCC_STORES.versions, id),
    kv.delete(OCC_STORES.private, id),
    kv.delete(OCC_STORES.trajectory, id),
  ]);
}

/** 各切片条目数/序列化大小 */
export async function occSliceStats(kv: KV, id: string): Promise<Record<string, { records: number; bytes: number }>> {
  const read = (payload: unknown) => ({
    records: payload ? 1 : 0,
    bytes: payload ? JSON.stringify(payload).length : 0,
  });
  const [v, p, t] = await Promise.all([
    kv.get(OCC_STORES.versions, id),
    kv.get(OCC_STORES.private, id),
    kv.get(OCC_STORES.trajectory, id),
  ]);
  return {
    [OCC_STORES.versions]: read(v),
    [OCC_STORES.private]: read(p),
    [OCC_STORES.trajectory]: read(t),
  };
}

export { MemoryKV };
