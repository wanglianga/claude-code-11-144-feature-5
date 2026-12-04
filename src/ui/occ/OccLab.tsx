// OCC 模式整体外壳：左 OCC 实验库/会话、中引导条+会话页、右四个页签
// （提交顺序图 / 模式表版本 / 运行轨迹 / 冲突处置·导出·存储）。

import { useEffect, useState } from 'react';
import { useOccState, type OccController } from './OccController';
import { OccSidebar } from './OccSidebar';
import { OccSessionPanel } from './OccSessionPanel';
import { OccGuideBar } from './OccGuideBar';
import { OccCommitGraph } from './OccCommitGraph';
import { OccLabPanel, OccTracePanel, VersionTablePanel } from './OccPanels';

type RightTab = 'graph' | 'versions' | 'trace' | 'lab';

const TABS: { key: RightTab; label: string }[] = [
  { key: 'graph', label: '提交顺序图' },
  { key: 'versions', label: '模式表版本' },
  { key: 'trace', label: '运行轨迹' },
  { key: 'lab', label: '冲突处置 / 导出 / 存储' },
];

export function OccLab({ controller }: { controller: OccController }) {
  const [selectedSession, setSelectedSession] = useState<string | null>(null);
  const [tab, setTab] = useState<RightTab>('graph');
  const state = useOccState(controller);

  useEffect(() => {
    void controller.bootstrap();
  }, [controller]);

  useEffect(() => {
    if (state.sessions.length === 0) {
      setSelectedSession(null);
      return;
    }
    if (!selectedSession || !state.sessions.some((s) => s.id === selectedSession)) {
      setSelectedSession(state.sessions[0].id);
    }
  }, [state.id, state.sessions, selectedSession]);

  const abortedCount = Object.values(state.executions).filter((e) => e.status === 'aborted').length;

  return (
    <div className="workspace">
      <OccSidebar controller={controller} selectedSessionId={selectedSession} onSelectSession={setSelectedSession} />

      <main className="center-column">
        <OccGuideBar controller={controller} onSelectSession={setSelectedSession} />
        {selectedSession ? (
          <OccSessionPanel controller={controller} sessionId={selectedSession} />
        ) : (
          <div className="panel-empty card">
            <p>当前 OCC 实验还没有会话。</p>
            <p className="muted">可在左侧载入教学场景模板，或新建会话并编辑脚本（含 LET 本地推导）。</p>
          </div>
        )}
      </main>

      <aside className="right-column">
        <div className="right-tabs" role="tablist">
          {TABS.map((t) => (
            <button
              key={t.key}
              role="tab"
              aria-selected={tab === t.key}
              className={`tab-btn ${tab === t.key ? 'active' : ''}`}
              onClick={() => setTab(t.key)}
            >
              {t.label}
              {t.key === 'trace' && <span className="tab-badge">{state.trajectory.length}</span>}
              {t.key === 'lab' && abortedCount > 0 && <span className="tab-badge tab-badge-abort">{abortedCount}</span>}
            </button>
          ))}
        </div>
        <div className="right-content">
          {tab === 'graph' && (
            <div className="panel-scroll graph-tab-scroll">
              <OccCommitGraph state={state} />
            </div>
          )}
          {tab === 'versions' && <VersionTablePanel state={state} />}
          {tab === 'trace' && <OccTracePanel state={state} />}
          {tab === 'lab' && <OccLabPanel controller={controller} />}
        </div>
      </aside>
    </div>
  );
}
