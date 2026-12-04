// OCC 模式 React 控制器：持有当前 OCC 实验状态，所有用户操作走 applyAction，
// 状态变化通知 React（useSyncExternalStore）并防抖写入独立 IndexedDB 库的三个切片。

import { applyAction } from '../../engine/occ/engine';
import { createCustomExperiment, createStateFromScenario, getScenario, OCC_SCENARIOS } from '../../engine/occ/scenarios';
import { buildExport, buildStateJson, parseExportJson, replayWithReport, verifySerializability } from '../../engine/occ/replay';
import type { OccExperimentState, OccMode, ReplayReport, UserAction } from '../../engine/occ/types';
import {
  IdbOccKV,
  listOccExperiments,
  loadOccExperiment,
  occSliceStats,
  saveOccExperiment,
  deleteOccExperiment,
  MemoryKV,
} from '../../persistence/occ-idb';
import type { OccExperimentMeta } from '../../persistence/occ-idb';
import type { KV } from '../../persistence/kv';

export type SaveStatus = 'idle' | 'saving' | 'saved' | 'error';

export interface OccRecommendation {
  sessionId: string;
  sessionName: string;
  kind: 'restart' | 'step' | 'none';
  label: string;
  reason: string;
}

export class OccController {
  kv: KV;
  state: OccExperimentState;
  metas: OccExperimentMeta[] = [];
  saveStatus: SaveStatus = 'idle';
  saveError?: string;
  lastSavedAt?: number;
  stats: Record<string, { records: number; bytes: number }> | null = null;
  replayReport: ReplayReport | null = null;
  bootstrapped = false;

  private listeners = new Set<() => void>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(kv?: KV, initial?: OccExperimentState) {
    this.kv = kv ?? (typeof indexedDB !== 'undefined' ? new IdbOccKV() : new MemoryKV());
    this.state = initial ?? createStateFromScenario(OCC_SCENARIOS[0], 'occ-exp-default');
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  getSnapshot = (): OccExperimentState => this.state;

  private emit(): void {
    this.listeners.forEach((fn) => fn());
  }

  dispatch(action: UserAction): void {
    this.state = applyAction(this.state, action);
    this.replayReport = null;
    this.emit();
    this.scheduleSave();
  }

  step(sessionId: string): void {
    this.dispatch({ t: 'step', sessionId });
  }

  abort(sessionId: string): void {
    this.dispatch({ t: 'abort', sessionId });
  }

  restart(sessionId: string): void {
    this.dispatch({ t: 'restart', sessionId });
  }

  setMode(mode: OccMode): void {
    this.dispatch({ t: 'set-mode', mode });
  }

  editScript(sessionId: string, text: string): void {
    this.dispatch({ t: 'edit-script', sessionId, text });
  }

  renameSession(sessionId: string, name: string): void {
    this.dispatch({ t: 'rename-session', sessionId, name });
  }

  createSession(name: string, text?: string): string {
    const id = `s-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e4).toString(36)}`;
    const defaultText =
      text ??
      `BEGIN\nGET 1 -> x\nLET y = x + 1\nPUT 1 = y\nCOMMIT\n`;
    this.dispatch({ t: 'create-session', id, name, text: defaultText });
    return id;
  }

  /** OCC 无阻塞：连续单步直到该会话提交/中止（每一步仍是一条指令） */
  runToEnd(sessionId: string, maxSteps = 128): void {
    for (let i = 0; i < maxSteps; i++) {
      const session = this.state.sessions.find((x) => x.id === sessionId);
      if (!session || session.currentExecId == null) {
        this.step(sessionId);
        continue;
      }
      const exec = this.state.executions[session.currentExecId];
      if (!exec || exec.status === 'committed' || exec.status === 'aborted') break;
      this.step(sessionId);
      const out = this.state.lastOutcome;
      if (out && (!out.ok || out.kind === 'committed' || out.kind === 'aborted')) break;
    }
  }

  private scheduleSave(): void {
    this.saveStatus = 'saving';
    this.emit();
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      void this.persist();
    }, 200);
  }

  async persist(): Promise<void> {
    try {
      const now = Date.now();
      await saveOccExperiment(this.kv, this.state, now);
      this.saveStatus = 'saved';
      this.lastSavedAt = now;
      this.saveError = undefined;
      this.metas = await listOccExperiments(this.kv);
      this.stats = await occSliceStats(this.kv, this.state.id);
    } catch (e) {
      this.saveStatus = 'error';
      this.saveError = e instanceof Error ? e.message : String(e);
    }
    this.emit();
  }

  async bootstrap(): Promise<void> {
    try {
      this.metas = await listOccExperiments(this.kv);
      if (this.metas.length > 0) {
        const loaded = await loadOccExperiment(this.kv, this.metas[0].id);
        if (loaded) this.state = loaded;
      } else {
        this.state = createStateFromScenario(OCC_SCENARIOS[0], `occ-exp-${Date.now().toString(36)}`);
        await this.persist();
      }
      this.stats = await occSliceStats(this.kv, this.state.id);
    } catch (e) {
      this.saveStatus = 'error';
      this.saveError = e instanceof Error ? e.message : String(e);
    } finally {
      this.bootstrapped = true;
      this.emit();
    }
  }

  async openExperiment(id: string): Promise<void> {
    const loaded = await loadOccExperiment(this.kv, id);
    if (loaded) {
      this.state = loaded;
      this.replayReport = null;
      this.emit();
      await this.refreshStats();
    }
  }

  async newFromScenario(templateId: string): Promise<string> {
    const tpl = getScenario(templateId);
    if (!tpl) return this.state.id;
    const id = `occ-exp-${Date.now().toString(36)}`;
    this.state = createStateFromScenario(tpl, id);
    this.replayReport = null;
    this.emit();
    await this.persist();
    return id;
  }

  /** 自定义实验：显式声明有限键集（改键集即建立新实验，旧结果不套用） */
  async newCustomExperiment(input: {
    name: string;
    mode: OccMode;
    declaredKeys: number[];
    initialTable: Record<string, number>;
    keyLabels: Record<string, string>;
  }): Promise<string> {
    const id = `occ-exp-${Date.now().toString(36)}`;
    this.state = createCustomExperiment({ id, ...input });
    this.replayReport = null;
    this.emit();
    await this.persist();
    return id;
  }

  async removeExperiment(id: string): Promise<void> {
    await deleteOccExperiment(this.kv, id);
    this.metas = await listOccExperiments(this.kv);
    if (this.state.id === id) {
      this.state = createStateFromScenario(OCC_SCENARIOS[0], `occ-exp-${Date.now().toString(36)}`);
      await this.persist();
    }
    this.emit();
  }

  async refreshStats(): Promise<void> {
    this.stats = await occSliceStats(this.kv, this.state.id);
    this.emit();
  }

  exportBundleText(): string {
    return JSON.stringify(buildExport(this.state, new Date().toISOString()), null, 2);
  }

  exportStateJsonText(): string {
    return buildStateJson(this.state);
  }

  async importBundleText(text: string): Promise<ReplayReport> {
    const bundle = parseExportJson(text);
    const { state, report } = replayWithReport(bundle);
    this.state = state;
    this.replayReport = report;
    this.emit();
    await this.persist();
    return report;
  }

  async runReplayCheck(): Promise<ReplayReport> {
    const bundle = buildExport(this.state, new Date().toISOString());
    const { report } = replayWithReport(bundle);
    this.replayReport = report;
    this.emit();
    return report;
  }

  /** 不经过导出，直接对当前状态跑独立可串行/原子发布核验 */
  runSerializabilityCheck() {
    return verifySerializability(this.state);
  }

  /** 下一步手工建议（OCC 无阻塞：优先推进可运行会话，其次提示重启中止者） */
  recommend(): OccRecommendation {
    const s = this.state;
    for (const sess of s.sessions) {
      const e = sess.currentExecId != null ? s.executions[sess.currentExecId] : undefined;
      if (e?.status === 'aborted') {
        return {
          sessionId: sess.id,
          sessionName: sess.name,
          kind: 'restart',
          label: `重新启动「${sess.name}」`,
          reason: `执行 #${e.execId} 已中止（${e.abortKind === 'forward' ? '前向中止' : e.abortKind === 'validation' ? '读集校验失败' : '主动/脚本中止'}）；重启分配新执行编号并清空局部变量与私写，沿用 t=${e.startStamp}`,
        };
      }
    }
    for (const sess of s.sessions) {
      const e = sess.currentExecId != null ? s.executions[sess.currentExecId] : undefined;
      if (!e || e.status === 'ready' || e.status === 'running') {
        return {
          sessionId: sess.id,
          sessionName: sess.name,
          kind: 'step',
          label: `单步「${sess.name}」`,
          reason: e ? `下一条指令：${e.script[e.pc]?.raw ?? ''}（OCC 无锁，不会阻塞）` : '从 BEGIN 开始单步',
        };
      }
    }
    return { sessionId: '', sessionName: '', kind: 'none', label: '所有会话均已结束', reason: '可载入新场景、新建自定义键集实验或导出实验包' };
  }
}

import { useSyncExternalStore } from 'react';

export function useOccState(controller: OccController): OccExperimentState {
  return useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
}
