// OCC 会话脚本页：脚本编辑（含 LET）+ PC 进度 + 单步/中止/重启/运行到结束 +
// 局部变量（逐读来源）、私有写集（盲写标记）、读集（首次版本/冲突锁存）、逐读日志、
// 提交校验读项与中止前实际完成的局部指令（重做范围证据）。

import { useEffect, useMemo, useState } from 'react';
import { useOccState, type OccController } from './OccController';
import { describeInstr, parseScript } from '../../engine/occ/script';
import type { Execution, ReadSource, StepOutcome } from '../../engine/occ/types';

function statusPill(e: Execution | undefined): { text: string; cls: string } {
  if (!e) return { text: '未启动', cls: 'pill-idle' };
  const mode = e.mode === 'backward' ? '反向' : '前向';
  switch (e.status) {
    case 'ready':
      return { text: `就绪 · 执行 #${e.execId}（${mode}）`, cls: 'pill-idle' };
    case 'running':
      return { text: `运行中 · 执行 #${e.execId}（${mode}）`, cls: 'pill-running' };
    case 'committed':
      return { text: `已提交 · 执行 #${e.execId} / 提交 #${e.commitSeq}`, cls: 'pill-committed' };
    case 'aborted':
      return { text: `已中止 · 执行 #${e.execId}（${e.abortKind === 'forward' ? '前向' : e.abortKind === 'validation' ? '校验' : e.abortKind === 'manual' ? '手动' : '脚本'}）`, cls: 'pill-aborted' };
  }
}

function sourceText(src: ReadSource): string {
  switch (src.kind) {
    case 'initial':
      return `读自初表 键${src.key}（v1 / 提交 #0）`;
    case 'missing':
      return `键 ${src.key} 从未创建 → 缺失值（读版本 v0）`;
    case 'committed':
      return `读自已提交 v${src.version}（提交 #${src.commitSeq} / 执行 #${src.execId}）`;
    case 'self':
      return `读自本事务私有写（执行 #${src.execId}）`;
    case 'let':
      return `LET 推导自变量 ${src.fromVar}（其来源：${sourceText(src.base)}）`;
  }
}

function sourceCls(src: ReadSource): string {
  switch (src.kind) {
    case 'initial':
      return 'src-initial';
    case 'missing':
      return 'src-missing';
    case 'committed':
      return 'src-committed';
    case 'self':
      return 'src-self';
    case 'let':
      return 'src-let';
  }
}

function OutcomeBanner({ outcome }: { outcome: StepOutcome | undefined }) {
  if (!outcome) return null;
  const cls = outcome.ok ? `outcome-${outcome.kind}` : 'outcome-error';
  const icon = outcome.ok ? (outcome.kind === 'aborted' ? '⛔' : outcome.kind === 'committed' ? '✅' : '▶') : '⚠️';
  return (
    <div className={`outcome-banner ${cls}`} role="status">
      <span className="outcome-icon">{icon}</span>
      <span>{outcome.message}</span>
    </div>
  );
}

export function OccSessionPanel({ controller, sessionId }: { controller: OccController; sessionId: string }) {
  const state = useOccState(controller);
  const session = state.sessions.find((s) => s.id === sessionId);
  const [draft, setDraft] = useState(session?.scriptText ?? '');
  const [nameDraft, setNameDraft] = useState(session?.name ?? '');

  useEffect(() => {
    setDraft(session?.scriptText ?? '');
    setNameDraft(session?.name ?? '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, state.id]);

  const parsed = useMemo(() => parseScript(draft), [draft]);
  const exec = session?.currentExecId != null ? state.executions[session.currentExecId] : undefined;
  const progressScript = exec?.script ?? session?.script ?? [];
  const pill = statusPill(exec);

  if (!session) {
    return (
      <div className="panel-empty">
        <p>请在左侧选择一个会话，或新建会话。</p>
      </div>
    );
  }

  const canStep = !exec || exec.status === 'ready' || exec.status === 'running';
  const canAbort = !!exec && (exec.status === 'ready' || exec.status === 'running');
  const canRestart = !!exec && (exec.status === 'aborted' || exec.status === 'committed');
  const outcome = state.lastOutcome?.sessionId === session.id ? state.lastOutcome : undefined;
  const snapshotMismatch = !!exec && exec.scriptVersion !== session.scriptVersion;

  const commitName = () => {
    const v = nameDraft.trim();
    if (v && v !== session.name) controller.renameSession(session.id, v);
    else setNameDraft(session.name);
  };

  const lineState = (index: number): { cls: string; mark: string } => {
    if (!exec) return { cls: 'line-future', mark: '' };
    if (exec.status === 'aborted') {
      if (index === exec.pc) return { cls: 'line-aborted', mark: '⛔' };
      if (index < exec.pc) return { cls: 'line-done', mark: '✓' };
      return { cls: 'line-future', mark: '' };
    }
    if (exec.status === 'committed') return { cls: 'line-done', mark: '✓' };
    if (index < exec.pc) return { cls: 'line-done', mark: '✓' };
    if (index === exec.pc) return { cls: 'line-current', mark: '▶' };
    return { cls: 'line-future', mark: '' };
  };

  const locals = Object.values(exec?.locals ?? {});
  const writes = Object.values(exec?.writeSet ?? {}).sort((a, b) => a.key - b.key);
  const readEntries = Object.values(exec?.readSet ?? {}).sort((a, b) => a.key - b.key);
  const readLog = exec?.readLog ?? [];
  const validationItems = exec?.validation?.items ?? [];

  return (
    <section className="session-panel">
      <header className="session-head">
        <span className="session-color-bar" style={{ background: session.color }} />
        <div className="session-title-wrap">
          <input
            className="session-name-input"
            value={nameDraft}
            onChange={(e) => setNameDraft(e.target.value)}
            onBlur={commitName}
            onKeyDown={(e) => {
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
            }}
            aria-label="会话名称"
          />
          <div className="session-meta">
            <span className={`pill ${pill.cls}`}>{pill.text}</span>
            <span className="meta-chip">逻辑事务开始戳 t={session.startStamp ?? '—'}{exec && exec.restartOf != null ? `（重启自 #${exec.restartOf}，沿用原戳）` : ''}</span>
            <span className="meta-chip">脚本 v{session.scriptVersion}{exec ? ` · 运行快照 v${exec.scriptVersion}` : ''}</span>
          </div>
        </div>
      </header>

      <div className="session-controls">
        <button className="btn btn-primary btn-step" disabled={!canStep} onClick={() => controller.step(session.id)} title="手动推进一条指令；OCC 无锁，不会阻塞">
          ▶ 单步执行一条指令
        </button>
        <button className="btn btn-danger" disabled={!canAbort} onClick={() => controller.abort(session.id)} title="立即中止当前执行，私写不发布">
          ⛔ 主动中止
        </button>
        <button className="btn btn-warn" disabled={!canRestart} onClick={() => controller.restart(session.id)} title="新执行编号手动重试：清局部变量/私写/读集，沿用开始戳">
          ↻ 重新启动（手动重试）
        </button>
        <button className="btn btn-ghost" disabled={!canStep} onClick={() => controller.runToEnd(session.id)} title="连续单步直到提交或中止（每步仍是一条指令）">
          ⏩ 运行到提交/中止
        </button>
      </div>

      <OutcomeBanner outcome={outcome} />

      {exec?.status === 'aborted' && (
        <div className="waiting-hint abort-hint">
          ⛔ 执行 #{exec.execId} 已真实终止（{exec.abortKind === 'forward' ? '前向中止' : exec.abortKind === 'validation' ? '提交读集校验失败' : '主动/脚本中止'}）。再点单步只会 noop，旧执行不可能继续；请点「重新启动」生成新执行手动重试。
        </div>
      )}

      <div className="script-grid">
        <div className="script-progress card">
          <div className="card-title">
            执行进度（程序计数器 PC）
            <span className="card-hint">高亮=当前指令；✓=已完成；⛔=中止停点</span>
          </div>
          <ol className="instr-list">
            {progressScript.map((ins, i) => {
              const st = lineState(i);
              return (
                <li key={`${ins.line}-${i}`} className={`instr-line ${st.cls}`} title={describeInstr(ins)}>
                  <span className="instr-mark">{st.mark || i + 1}</span>
                  <span className="instr-kind" data-kind={ins.kind}>{ins.kind}</span>
                  <span className="instr-raw">{ins.raw}</span>
                </li>
              );
            })}
            {progressScript.length === 0 && <li className="muted pad">尚无有效脚本，请在右侧编辑器编写。</li>}
          </ol>
        </div>

        <div className="script-editor-card card">
          <div className="card-title">
            脚本编辑器（OCC DSL）
            <span className="card-hint">
              {parsed.errors.length === 0 ? `✓ ${parsed.instructions.length} 条有效指令` : `✗ ${parsed.errors.length} 处错误（运行沿用上次有效脚本 v${session.scriptVersion}）`}
            </span>
          </div>
          <textarea
            className="script-editor"
            value={draft}
            spellCheck={false}
            onChange={(e) => {
              setDraft(e.target.value);
              controller.editScript(session.id, e.target.value);
            }}
            aria-label="脚本编辑区"
          />
          {parsed.errors.length > 0 && (
            <ul className="script-errors">
              {parsed.errors.slice(0, 6).map((er, i) => (
                <li key={i}>第 {er.line} 行：{er.message}</li>
              ))}
            </ul>
          )}
          {snapshotMismatch && (
            <div className="snapshot-notice">
              当前执行 #{exec!.execId} 使用启动时脚本快照 v{exec!.scriptVersion}；编辑器已是 v{session.scriptVersion}。中途改脚本不篡改已运行指令，新脚本只在「重新启动」后的下一执行生效。
            </div>
          )}
          <div className="dsl-help">
            语法：<code>BEGIN</code> · <code>GET 键 -&gt; 变量</code> · <code>PUT 键 = 整数|变量[±常数]</code> · <code>LET 变量 = 变量 [±] 常数</code>（仅本地）· <code>COMMIT</code> · <code>ABORT</code>；键必须属于声明键集。
          </div>
        </div>
      </div>

      <div className="state-grid">
        <div className="card">
          <div className="card-title">局部变量（逐读来源 / LET 推导链）</div>
          {locals.length === 0 ? (
            <div className="muted pad">尚未执行 GET/LET，局部变量为空。</div>
          ) : (
            <table className="data-table">
              <thead>
                <tr><th>变量</th><th>值</th><th>来源（每次读来自哪次提交/自写/LET）</th></tr>
              </thead>
              <tbody>
                {locals.map((v) => (
                  <tr key={v.name}>
                    <td className="mono strong">{v.name}{v.viaLet && <span className="state-tag tag-let">LET</span>}</td>
                    <td>{v.value.kind === 'int' ? <span className="num">{v.value.value}</span> : <span className="missing-badge">缺失值</span>}</td>
                    <td>{v.source && <span className={`source-chip ${sourceCls(v.source)}`}>{sourceText(v.source)}</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <div className="card">
          <div className="card-title">私有写集（提交前绝不发布）</div>
          {writes.length === 0 ? (
            <div className="muted pad">尚无 PUT 成功写入私有集。</div>
          ) : (
            <table className="data-table">
              <thead>
                <tr><th>键</th><th>私有值</th><th>写时版本</th><th>类型</th><th>状态</th></tr>
              </thead>
              <tbody>
                {writes.map((w) => (
                  <tr key={w.key} className={exec?.status === 'aborted' ? 'row-discarded' : ''}>
                    <td className="mono">{w.key}</td>
                    <td className="num strong">{w.value}</td>
                    <td className="small">v{w.baseVersion}</td>
                    <td>{w.blind ? <span className="state-tag tag-blind">盲写（未读过）</span> : <span className="state-tag tag-private">读过再写</span>}</td>
                    <td>
                      {exec?.status === 'committed' ? (
                        <span className="state-tag tag-committed">已提交 #{exec.commitSeq}</span>
                      ) : exec?.status === 'aborted' ? (
                        <span className="state-tag tag-aborted">已中止·丢弃</span>
                      ) : (
                        <span className="state-tag tag-private">私有·未发布</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      <div className="state-grid">
        <div className="card">
          <div className="card-title">读集（首次读版本不可覆盖；冲突锁存不复位）</div>
          {readEntries.length === 0 ? (
            <div className="muted pad">尚无外部读（读自写不进读集）。</div>
          ) : (
            <table className="data-table">
              <thead>
                <tr><th>键</th><th>首次读版本</th><th>外部读次数</th><th>重复读一致性</th></tr>
              </thead>
              <tbody>
                {readEntries.map((r) => (
                  <tr key={r.key} className={r.conflict ? 'row-conflict' : ''}>
                    <td className="mono strong">{r.key}（{state.keyLabels[String(r.key)] ?? '—'}）</td>
                    <td className="num">v{r.firstVersion}{r.firstVersion === 0 && <span className="missing-badge">从未创建</span>}</td>
                    <td className="num">{r.observations.length}</td>
                    <td>
                      {r.conflict ? (
                        <span className="state-tag tag-conflict" title={r.conflictDetail}>⚠ 重读已变·冲突锁存</span>
                      ) : (
                        <span className="state-tag tag-ok">历次一致</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <div className="card">
          <div className="card-title">逐读日志（每次外部读的版本与来源）</div>
          {readLog.length === 0 ? (
            <div className="muted pad">尚无外部读观测。</div>
          ) : (
            <div className="read-log">
              {readLog.map((o) => (
                <div key={o.seq} className={`read-log-item ${state.trajectory.find((t) => t.seq === o.atEvent)?.kind === 'occ-reread-conflict' ? 'read-conflict' : ''}`}>
                  <span className="read-seq">#{o.seq}</span>
                  <span className="mono">GET 键{o.key} → {o.varName}</span>
                  <span className="num">v{o.version}={o.value.kind === 'int' ? o.value.value : '缺失'}</span>
                  <span className={`source-chip ${sourceCls(o.source)}`}>{sourceText(o.source)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {validationItems.length > 0 && (
        <div className="card">
          <div className="card-title">提交校验读项（不可交错动作内逐项核读集）</div>
          <table className="data-table">
            <thead>
              <tr><th>键</th><th>记录读版本</th><th>提交当下版本</th><th>结论</th><th>说明</th></tr>
            </thead>
            <tbody>
              {validationItems.map((i) => (
                <tr key={i.key} className={i.ok ? '' : 'row-conflict'}>
                  <td className="mono strong">{i.key}</td>
                  <td className="num">v{i.recordedVersion}</td>
                  <td className="num">v{i.currentVersion}</td>
                  <td>{i.ok ? <span className="state-tag tag-ok">通过</span> : <span className="state-tag tag-conflict">失败</span>}</td>
                  <td className="small">{i.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="panel-note">{exec?.validation?.rule}</p>
        </div>
      )}

      {exec?.status === 'aborted' && (
        <div className="card aborted-work-card">
          <div className="card-title">⛔ 中止前已执行的局部指令（回退证据与重做范围）</div>
          <p className="abort-reason">中止原因：{exec.abortReason}</p>
          <ul className="work-list">
            <li>中止前实际完成指令数：<b>{exec.stepsExecuted}</b>（PC 停在第 {exec.pc + 1} 条）——手动重试时这些局部指令全部要在新执行里重做。</li>
            <li>读集（{readEntries.length} 键）：{readEntries.map((r) => `键${r.key}@v${r.firstVersion}${r.conflict ? '(重读已变)' : ''}`).join('，') || '无'}</li>
            <li>局部变量：{locals.map((v) => `${v.name}=${v.value.kind === 'int' ? v.value.value : '缺失'}`).join('，') || '无'}（重启后清空）</li>
            <li>私有写入：{writes.map((w) => `键${w.key}=${w.value}${w.blind ? '(盲写)' : ''}`).join('，') || '无'} —— 没有发布，版本表不变。</li>
            <li>旧执行的读值、逐读日志与中止原因保留在历史（见运行轨迹）；新执行获得新编号并清空局部变量与私写。</li>
          </ul>
          <button className="btn btn-warn" onClick={() => controller.restart(session.id)}>
            ↻ 重新启动（新执行编号 #{state.seq.exec + 1} 起，沿用 t={session.startStamp}）
          </button>
        </div>
      )}
    </section>
  );
}
