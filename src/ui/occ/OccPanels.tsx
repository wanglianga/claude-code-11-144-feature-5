// OCC 右侧页签：版本表（含从未创建标记与逐键版本历史）、运行轨迹、
// 冲突处置（提交校验读项 + 活动读集扫描）、导出/导入/重放/可串行核验与三切片存储。

import { useEffect, useRef, useState } from 'react';
import { useOccState, type OccController } from './OccController';
import type { OccExperimentState, TraceEvent, TraceKind } from '../../engine/occ/types';

function downloadText(filename: string, text: string): void {
  const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

// ---------------------------------------------------------------------------
// 版本表 + 逐键版本历史
// ---------------------------------------------------------------------------

export function VersionTablePanel({ state }: { state: OccExperimentState }) {
  return (
    <div className="panel-scroll">
      <div className="card">
        <div className="card-title">模式表版本（BEGIN 前声明的有限键集，运行中不增删）</div>
        <p className="panel-note">每键保存单调提交版本号；缺失键持有独立的“从未创建”标记（版本号视为 v0）；任何提交写入即使值相同也产生新版本。</p>
        <table className="data-table table-main">
          <thead>
            <tr><th>键</th><th>别名</th><th>初始</th><th>当前版本/值</th><th>最近发布</th></tr>
          </thead>
          <tbody>
            {[...state.declaredKeys].sort((a, b) => a - b).map((k) => {
              const kv = state.versions[String(k)];
              const initial = state.initialTable[String(k)];
              return (
                <tr key={k}>
                  <td className="mono strong">{k}</td>
                  <td><span className="key-chip">{state.keyLabels[String(k)] ?? '—'}</span></td>
                  <td>{initial === undefined ? <span className="missing-badge">从未创建</span> : <span className="num">v1={initial}</span>}</td>
                  <td>
                    {kv.kind === 'never-created' ? (
                      <span className="missing-badge">从未创建（v0）</span>
                    ) : (
                      <span className="num strong">v{kv.version}={kv.value}</span>
                    )}
                  </td>
                  <td className="small">
                    {kv.kind === 'versioned' && kv.lastCommitSeq > 0 ? (
                      <span className="source-chip src-committed">提交 #{kv.lastCommitSeq} · 执行 #{kv.lastExecId}</span>
                    ) : (
                      <span className="source-chip src-initial">初表 #0</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="card">
        <div className="card-title">提交轨迹（按实际提交顺序 = 可串行顺序）</div>
        {state.commits.length === 0 && <div className="muted pad">还没有任何提交。</div>}
        <div className="provenance-list">
          {[...state.commits].reverse().map((c) => {
            const sess = state.sessions.find((x) => x.id === c.sessionId);
            return (
              <div className="commit-card" key={c.commitSeq}>
                <div className="commit-head">
                  <span className="commit-seq">提交 #{c.commitSeq}</span>
                  <span className="commit-who">{sess?.name ?? c.sessionId} · 执行 #{c.execId} · t={c.startStamp}</span>
                </div>
                <ul className="commit-writes">
                  {c.writes.map((w) => (
                    <li key={w.key}>
                      键 {w.key}（{state.keyLabels[String(w.key)] ?? '—'}）：
                      <span className={w.from === null ? 'missing-badge' : 'num'}>{w.from === null ? '从未创建 v0' : `v${w.fromVersion}=${w.from}`}</span>
                      → <span className="num strong">v{w.toVersion}={w.to}</span>
                      {w.sameValue && <span className="state-tag tag-blind">同值写仍升版本</span>}
                    </li>
                  ))}
                  {c.writes.length === 0 && <li className="muted">空写集提交（仅占提交序号）</li>}
                </ul>
                <details>
                  <summary>本次提交的读集校验读项（{c.validation.items.length} 键）</summary>
                  <ul className="validation-mini">
                    {c.validation.items.map((i) => (
                      <li key={i.key} className={i.ok ? '' : 'row-conflict'}>
                        键{i.key}：记录 v{i.recordedVersion} / 当下 v{i.currentVersion} — {i.ok ? '通过' : '失败'}
                      </li>
                    ))}
                    {c.validation.items.length === 0 && <li className="muted">空读集，自动通过</li>}
                  </ul>
                </details>
                {c.forwardScan && (
                  <details open>
                    <summary>提交后活动读集扫描（前向机制）</summary>
                    <div className="small">
                      扫描活动执行 [{c.forwardScan.scannedActive.join(', ') || '无'}]；
                      前向中止 [{c.forwardScan.aborted.map((a) => `#${a.victimExecId}(键${a.key} v${a.victimReadVersion}→v${a.newVersion})`).join(', ') || '无'}]；
                      放行 [{c.forwardScan.spared.map((x) => `#${x.execId}`).join(', ') || '无'}]
                      <ul className="validation-mini">
                        {c.forwardScan.spared.map((x) => (
                          <li key={x.execId}># {x.execId} 放行：{x.reason}</li>
                        ))}
                      </ul>
                    </div>
                  </details>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 运行轨迹
// ---------------------------------------------------------------------------

const TRACE_LABEL: Record<TraceKind, string> = {
  'experiment-created': '实验创建',
  'session-created': '会话创建',
  'script-edited': '脚本编辑',
  restart: '重启重试',
  begin: 'BEGIN',
  'occ-get-committed': '读已提交',
  'occ-get-missing': '读缺失(v0)',
  'occ-get-self': '读自写',
  'occ-reread-conflict': '重读冲突锁存',
  'occ-let': 'LET 本地推导',
  'occ-put-private': '私有写',
  'expr-rejected': '指令拒绝',
  'occ-validation': '读集校验',
  'occ-commit': 'COMMIT 发布',
  'occ-abort': '中止',
  'occ-forward-abort': '前向中止',
  'stale-event': '失效事件',
  info: '信息',
};

const FILTERS: { key: string; label: string; kinds?: TraceKind[] }[] = [
  { key: 'all', label: '全部' },
  { key: 'read', label: '读/LET', kinds: ['occ-get-committed', 'occ-get-missing', 'occ-get-self', 'occ-reread-conflict', 'occ-let'] },
  { key: 'write', label: '写/提交', kinds: ['occ-put-private', 'occ-validation', 'occ-commit'] },
  { key: 'abort', label: '中止/前向', kinds: ['occ-abort', 'occ-forward-abort', 'expr-rejected'] },
];

export function OccTracePanel({ state }: { state: OccExperimentState }) {
  const [filter, setFilter] = useState('all');
  const scrollRef = useRef<HTMLDivElement>(null);
  const active = FILTERS.find((f) => f.key === filter)!;
  const events = active.kinds ? state.trajectory.filter((e) => active.kinds!.includes(e.kind)) : state.trajectory;

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [state.trajectory.length, filter]);

  return (
    <div className="trace-panel">
      <div className="tab-filters">
        {FILTERS.map((f) => (
          <button key={f.key} className={`filter-btn ${filter === f.key ? 'active' : ''}`} onClick={() => setFilter(f.key)}>
            {f.label}
          </button>
        ))}
        <span className="trace-count">{events.length} 事件</span>
      </div>
      <div className="trace-scroll" ref={scrollRef}>
        <ol className="trace-list">
          {events.map((e: TraceEvent) => (
            <li key={e.seq} className={`trace-event trace-${e.kind}`}>
              <div className="trace-line">
                <span className="trace-seq">#{e.seq}</span>
                <span className="trace-kind">{TRACE_LABEL[e.kind]}</span>
                {e.execId != null && <span className="trace-exec">E{e.execId}</span>}
              </div>
              <div className="trace-msg">{e.message}</div>
              {e.data != null && (
                <details className="trace-data">
                  <summary>结构化数据（读版本/读集/扫描等）</summary>
                  <pre>{JSON.stringify(e.data, null, 2)}</pre>
                </details>
              )}
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 冲突处置 / 导出 / 重放 / 存储
// ---------------------------------------------------------------------------

const STORE_LABELS: Record<string, string> = {
  occ_experiments: 'OCC 实验元数据',
  slice_occ_versions: '① 模式表版本切片',
  slice_occ_private: '② 每执行读写集切片',
  slice_occ_trajectory: '③ 冲突处置与提交轨迹切片',
};

export function OccLabPanel({ controller }: { controller: OccController }) {
  const state = useOccState(controller);
  const [importText, setImportText] = useState('');
  const [importMsg, setImportMsg] = useState<string | null>(null);
  const [importErr, setImportErr] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const report = controller.replayReport;

  const onImportFile = async (file: File) => {
    const text = await file.text();
    setImportText(text);
    await doImport(text);
  };

  const doImport = async (text: string) => {
    setImportErr(null);
    setImportMsg(null);
    try {
      const r = await controller.importBundleText(text);
      setImportMsg(
        r.consistent
          ? `重放校验通过：${r.replayed.commitCount} 次提交、${r.replayed.executionCount} 个执行、${r.replayed.eventCount} 个事件；独立可串行核验 ${r.serializability.ok ? '通过' : '未通过'}。`
          : `重放发现 ${r.diffs.length} 处差异`,
      );
    } catch (e) {
      setImportErr(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="panel-scroll lab-panel">
      <div className="card">
        <div className="card-title">冲突处置机制（切换只影响之后新 BEGIN 的执行）</div>
        <div className="policy-cards">
          <button className={`policy-card ${state.mode === 'backward' ? 'active' : ''}`} onClick={() => controller.setMode('backward')}>
            <div className="policy-name">↩ 反向校验</div>
            <div className="policy-desc">事务各自跑到 COMMIT，在提交的不可交错动作内反向核读集：全部读键当下版本仍等于首次记录且无重读冲突锁存才发布，否则中止且不发布任何写。</div>
          </button>
          <button className={`policy-card ${state.mode === 'forward' ? 'active' : ''}`} onClick={() => controller.setMode('forward')}>
            <div className="policy-name">⏩ 前向中止</div>
            <div className="policy-desc">合格提交后立即扫描其他活动事务读集：读过本次写键旧版本者当场前向中止；未读该键、仅盲写私写重叠、提交后才读新版本者一律放行。与反向保同一提交资格。</div>
          </button>
        </div>
      </div>

      <div className="card">
        <div className="card-title">最近一次读集校验与活动读集扫描</div>
        {state.lastValidation && (
          <div className={`adjudication-box ${state.lastValidation.passed ? 'adjud-ok' : 'adjud-bad'}`}>
            <div className="adjud-rule">{state.lastValidation.rule}</div>
            <table className="data-table">
              <thead><tr><th>键</th><th>记录版本</th><th>当下版本</th><th>结论</th></tr></thead>
              <tbody>
                {state.lastValidation.items.map((i) => (
                  <tr key={i.key} className={i.ok ? '' : 'row-conflict'}>
                    <td className="mono">{i.key}</td>
                    <td className="num">v{i.recordedVersion}</td>
                    <td className="num">v{i.currentVersion}</td>
                    <td>{i.ok ? <span className="state-tag tag-ok">通过</span> : <span className="state-tag tag-conflict">失败</span>}</td>
                  </tr>
                ))}
                {state.lastValidation.items.length === 0 && <tr><td colSpan={4} className="muted">空读集（无外部读），自动通过</td></tr>}
              </tbody>
            </table>
          </div>
        )}
        {state.lastForwardScan && (
          <details open className="edge-details">
            <summary>最近一次前向活动读集扫描（提交 #{state.lastForwardScan.commitSeq} 后）</summary>
            <pre>{JSON.stringify(state.lastForwardScan, null, 2)}</pre>
          </details>
        )}
        {!state.lastValidation && !state.lastForwardScan && (
          <div className="muted pad">尚未发生提交校验。按引导制造 T/U 交叠时序后，这里会展示逐项读版本比对（反向）或活动读集扫描（前向）。</div>
        )}
      </div>

      <div className="card">
        <div className="card-title">JSON 导出 / 导入 / 重放与独立核验</div>
        <p className="panel-note">
          导出包（格式 txn-occ-lab-export）= 输入（声明键集/初表/机制/脚本）+ 逐步操作日志 + 完整状态快照。导入从初表按操作日志重放并逐切片比对；
          独立核验器不采信引擎结论，直接按提交记录重建版本表，核对版本单调、发布原子与读资格可串行解释。
        </p>
        <div className="button-row wrap">
          <button className="btn btn-primary btn-small" onClick={() => downloadText(`txn-occ-${state.id}-export.json`, controller.exportBundleText())}>
            ⬇ 导出实验包 JSON
          </button>
          <button className="btn btn-ghost btn-small" onClick={() => downloadText(`txn-occ-${state.id}-state.json`, controller.exportStateJsonText())}>
            ⬇ 导出当前状态 JSON
          </button>
          <button className="btn btn-ghost btn-small" onClick={() => void controller.runReplayCheck()}>
            🔁 重放校验 + 可串行核验
          </button>
          <button className="btn btn-ghost btn-small" onClick={() => fileRef.current?.click()}>
            📂 导入导出包
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void onImportFile(f);
              e.target.value = '';
            }}
          />
        </div>
        <textarea
          className="import-textarea"
          placeholder="或粘贴 OCC 导出包 JSON 后点「导入粘贴内容」"
          value={importText}
          onChange={(e) => setImportText(e.target.value)}
          rows={4}
        />
        <button className="btn btn-ghost btn-small" disabled={!importText.trim()} onClick={() => void doImport(importText)}>
          导入粘贴内容并重放
        </button>
        {report && (
          <div className={`replay-report ${report.consistent && report.serializability.ok ? 'ok' : 'bad'}`}>
            <div>
              {report.consistent ? '✅ 重放与快照一致' : `❌ 重放不一致（${report.diffs.length} 处）`}；
              独立可串行/原子发布核验：{report.serializability.ok ? '✅ 通过' : '❌ 未通过'}
            </div>
            <div className="replay-stats">
              提交 {report.replayed.commitCount} · 执行 {report.replayed.executionCount}（中止 {report.replayed.abortedExecs.join(',') || '无'} / 提交 {report.replayed.committedExecs.join(',') || '无'}）· 事件 {report.replayed.eventCount}
            </div>
            <ul className="diff-list">
              {report.serializability.detail.map((d, i) => (
                <li key={`d${i}`}>{d}</li>
              ))}
              {report.serializability.problems.map((p, i) => (
                <li key={`p${i}`} className="row-conflict">{p}</li>
              ))}
              {report.diffs.slice(0, 8).map((d, i) => (
                <li key={`x${i}`}>{d}</li>
              ))}
            </ul>
          </div>
        )}
        {importMsg && <div className="replay-report ok">{importMsg}</div>}
        {importErr && <div className="replay-report bad">导入失败：{importErr}</div>}
      </div>

      <div className="card">
        <div className="card-title">OCC 三切片保存情况（独立库 txn-occ-lab）</div>
        {controller.stats ? (
          <table className="data-table">
            <thead><tr><th>对象存储（切片）</th><th>记录</th><th>序列化大小</th></tr></thead>
            <tbody>
              {Object.entries(controller.stats).map(([store, st]) => (
                <tr key={store}>
                  <td className="small">{STORE_LABELS[store] ?? store}</td>
                  <td className="num">{st.records}</td>
                  <td className="num small">{st.bytes} B</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="muted pad">统计加载中…</div>
        )}
        <p className="panel-note">模式表版本、每执行读写集、冲突处置与提交轨迹分开保存；改初始表或脚本会建立新实验，旧验证结果不套用新版本。</p>
      </div>
    </div>
  );
}
