// OCC 左侧栏：独立 IndexedDB 实验库、场景模板、自定义声明键集实验、
// 会话列表（显示执行号/开始戳/状态/机制快照）与三切片保存状态。

import { useState } from 'react';
import { useOccState, type OccController } from './OccController';
import { OCC_SCENARIOS } from '../../engine/occ/scenarios';
import type { OccMode } from '../../engine/occ/types';

function parseKeyList(text: string): number[] {
  return Array.from(
    new Set(
      text
        .split(/[\s,，]+/)
        .map((t) => t.trim())
        .filter(Boolean)
        .map(Number),
    ),
  ).filter((n) => Number.isSafeInteger(n)).sort((a, b) => a - b);
}

function parseInitialTable(text: string, labels: Record<string, string>): { table: Record<string, number>; error: string | null } {
  const table: Record<string, number> = {};
  for (const raw of text.split(/\n+/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^(-?\d+)\s*[=:：]\s*(-?\d+)$/.exec(line);
    if (!m) return { table, error: `无法解析初表行："${line}"，应为“键=整数”，如 1=0` };
    const key = Number(m[1]);
    const value = Number(m[2]);
    if (!Number.isSafeInteger(key) || !Number.isSafeInteger(value)) return { table, error: `初表行 "${line}" 含非精确安全整数` };
    table[String(key)] = value;
    if (!labels[String(key)]) labels[String(key)] = `K${key}`;
  }
  return { table, error: null };
}

export function OccSidebar({
  controller,
  selectedSessionId,
  onSelectSession,
}: {
  controller: OccController;
  selectedSessionId: string | null;
  onSelectSession: (id: string) => void;
}) {
  const state = useOccState(controller);
  const [tplId, setTplId] = useState(OCC_SCENARIOS[0].id);
  const [newName, setNewName] = useState('');
  const [showCustom, setShowCustom] = useState(false);
  const [customName, setCustomName] = useState('我的 OCC 实验');
  const [keyText, setKeyText] = useState('1, 2');
  const [tableText, setTableText] = useState('1=0\n2=0');
  const [mode, setMode] = useState<OccMode>('backward');
  const [formError, setFormError] = useState<string | null>(null);

  const createSession = () => {
    const name = newName.trim() || `会话 ${state.sessions.length + 1}`;
    const id = controller.createSession(name);
    setNewName('');
    onSelectSession(id);
  };

  const createCustom = () => {
    const labels: Record<string, string> = {};
    const declaredKeys = parseKeyList(keyText);
    if (declaredKeys.length === 0) {
      setFormError('声明键集至少要有一个整数键（运行中不允许增删）');
      return;
    }
    const { table, error } = parseInitialTable(tableText, labels);
    if (error) {
      setFormError(error);
      return;
    }
    const declaredSet = new Set(declaredKeys.map((k) => String(k)));
    const badKey = Object.keys(table).find((k) => !declaredSet.has(k));
    if (badKey) {
      setFormError(`初表键 ${badKey} 不在声明键集 [${declaredKeys.join(', ')}] 内`);
      return;
    }
    setFormError(null);
    void controller
      .newCustomExperiment({ name: customName.trim() || 'OCC 实验', mode, declaredKeys, initialTable: table, keyLabels: labels })
      .then(() => {
        setShowCustom(false);
      });
  };

  return (
    <aside className="sidebar">
      <section className="side-section">
        <h2 className="side-title">OCC 实验库（独立 IndexedDB 库 txn-occ-lab）</h2>
        <div className="tpl-loader">
          <select value={tplId} onChange={(e) => setTplId(e.target.value)} aria-label="选择 OCC 教学场景模板">
            {OCC_SCENARIOS.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
          <button
            className="btn btn-primary btn-small"
            onClick={() => {
              void controller.newFromScenario(tplId).then(() => {
                const first = controller.state.sessions[0];
                if (first) onSelectSession(first.id);
              });
            }}
          >
            载入为新实验
          </button>
        </div>
        <button className="btn btn-ghost btn-small btn-block" onClick={() => setShowCustom((v) => !v)}>
          ＋ 自定义声明键集实验
        </button>
        {showCustom && (
          <div className="custom-exp-form">
            <input value={customName} onChange={(e) => setCustomName(e.target.value)} aria-label="实验名称" placeholder="实验名称" />
            <label className="small muted">机制（新执行生效）</label>
            <select value={mode} onChange={(e) => setMode(e.target.value as OccMode)}>
              <option value="backward">反向校验（提交时核读集）</option>
              <option value="forward">前向中止（提交后扫描活动读集）</option>
            </select>
            <label className="small muted">BEGIN 前声明的完整有限键集（逗号/空格分隔，运行中不增删）</label>
            <input value={keyText} onChange={(e) => setKeyText(e.target.value)} aria-label="声明键集" placeholder="1, 2, 3" />
            <label className="small muted">初表（每行 键=整数；不在此列出的声明键为“从未创建”）</label>
            <textarea rows={3} value={tableText} onChange={(e) => setTableText(e.target.value)} aria-label="初表" spellCheck={false} />
            {formError && <div className="replay-report bad">{formError}</div>}
            <button className="btn btn-primary btn-small" onClick={createCustom}>
              创建新实验
            </button>
          </div>
        )}

        <ul className="exp-list">
          {controller.metas.map((m) => (
            <li key={m.id} className={`exp-item ${m.id === state.id ? 'active' : ''}`}>
              <button
                className="exp-open"
                onClick={() => {
                  void controller.openExperiment(m.id).then(() => {
                    const first = controller.state.sessions[0];
                    if (first) onSelectSession(first.id);
                  });
                }}
                title={`机制：${m.mode === 'backward' ? '反向校验' : '前向中止'}；声明键 ${m.declaredKeyCount} 个；会话 ${m.sessionCount}；提交 #${m.commitSeq}`}
              >
                <span className="exp-name">{m.name}</span>
                <span className="exp-meta">
                  {m.mode === 'backward' ? '反向' : '前向'} · 键 {m.declaredKeyCount} · {m.sessionCount} 会话 · 提交 {m.commitSeq}
                </span>
              </button>
              <button
                className="exp-del"
                title="删除该 OCC 实验的三个切片"
                onClick={() => {
                  if (confirm(`确定删除 OCC 实验「${m.name}」及其全部本地状态？`)) void controller.removeExperiment(m.id);
                }}
              >
                ×
              </button>
            </li>
          ))}
          {controller.metas.length === 0 && <li className="muted small pad">正在读取本地 OCC 实验…</li>}
        </ul>
      </section>

      <section className="side-section">
        <h2 className="side-title">会话（逻辑事务）</h2>
        <ul className="session-list">
          {state.sessions.map((s) => {
            const e = s.currentExecId != null ? state.executions[s.currentExecId] : undefined;
            const statusCls = !e ? 'dot-idle' : e.status === 'aborted' ? 'dot-aborted' : e.status === 'committed' ? 'dot-committed' : 'dot-running';
            return (
              <li key={s.id}>
                <button className={`session-item ${selectedSessionId === s.id ? 'active' : ''}`} onClick={() => onSelectSession(s.id)}>
                  <span className="session-dot" style={{ background: s.color }} />
                  <span className="session-item-body">
                    <span className="session-item-name">{s.name}</span>
                    <span className="session-item-meta">
                      <i className={`status-dot ${statusCls}`} />
                      {e ? `执行 #${e.execId} · t=${e.startStamp} · ${e.status} · ${e.mode === 'backward' ? '反向' : '前向'}` : '未开始'}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
        <div className="inline-form">
          <input
            value={newName}
            placeholder="新会话名称（如：学员丙）"
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && createSession()}
            aria-label="新会话名称"
          />
          <button className="btn btn-primary btn-small" onClick={createSession}>
            ＋ 新建
          </button>
        </div>
      </section>

      <section className="side-section storage-status">
        <h2 className="side-title">本地持久化（与锁模式分库）</h2>
        <div className={`save-line save-${controller.saveStatus}`}>
          <span className={`save-dot save-dot-${controller.saveStatus}`} />
          {controller.saveStatus === 'saved' && `已写入 OCC 三切片${controller.lastSavedAt ? `（${new Date(controller.lastSavedAt).toLocaleTimeString()}）` : ''}`}
          {controller.saveStatus === 'saving' && '正在保存…'}
          {controller.saveStatus === 'error' && `保存失败：${controller.saveError ?? ''}`}
          {controller.saveStatus === 'idle' && '就绪'}
        </div>
        <div className="muted small">模式表版本 / 每执行读写集 / 冲突处置与提交轨迹分库存储；刷新页面后自动恢复，改键集或脚本即新实验。</div>
      </section>
    </aside>
  );
}
