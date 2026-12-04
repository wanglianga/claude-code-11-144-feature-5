import { useEffect, useRef, useState } from 'react';
import { LabController, useLabState } from './ui/controller';
import { Login, loadAuth, clearAuth, type DemoUser } from './ui/Login';
import { Sidebar } from './ui/Sidebar';
import { SessionPanel } from './ui/SessionPanel';
import { GuideBar } from './ui/GuideBar';
import { WaitGraph, LockBoard } from './ui/WaitGraph';
import { TablePanel, TracePanel, LabPanel } from './ui/Panels';
import { OccLab } from './ui/occ/OccLab';
import { OccController, useOccState } from './ui/occ/OccController';

type RightTab = 'graph' | 'table' | 'trace' | 'lab';
type AppMode = 'lock' | 'occ';

const TABS: { key: RightTab; label: string }[] = [
  { key: 'graph', label: '等待图 / 锁' },
  { key: 'table', label: '数据表 / 溯源' },
  { key: 'trace', label: '运行轨迹' },
  { key: 'lab', label: '裁决 / 导出 / 存储' },
];

export default function App() {
  const controllerRef = useRef<LabController | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = new LabController();
  }
  const controller = controllerRef.current;

  // OCC 模式使用独立控制器与独立 IndexedDB 库，两者状态互不污染
  const occControllerRef = useRef<OccController | null>(null);
  if (occControllerRef.current === null) {
    occControllerRef.current = new OccController();
  }
  const occController = occControllerRef.current;

  const [user, setUser] = useState<DemoUser | null>(() => loadAuth());
  const [mode, setMode] = useState<AppMode>('lock');
  const [selectedSession, setSelectedSession] = useState<string | null>(null);
  const [tab, setTab] = useState<RightTab>('graph');
  const state = useLabState(controller);
  const occState = useOccState(occController);

  useEffect(() => {
    void controller.bootstrap();
  }, [controller]);

  // 实验切换 / 导入重放后，保证选中会话有效
  useEffect(() => {
    if (state.sessions.length === 0) {
      setSelectedSession(null);
      return;
    }
    if (!selectedSession || !state.sessions.some((s) => s.id === selectedSession)) {
      setSelectedSession(state.sessions[0].id);
    }
  }, [state.id, state.sessions, selectedSession]);

  if (!user) {
    return <Login onLogin={setUser} />;
  }

  const waitingCount = Object.values(state.locks).reduce((n, l) => n + l.queue.length, 0);
  const abortedCount = Object.values(state.executions).filter((e) => e.status === 'aborted').length;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-icon">🔀</span>
          <div className="brand-text">
            <h1>事务并发实验台</h1>
            <span className="brand-sub">React + TypeScript 自研事务模拟器 · 锁模式（等待图/两阶段锁）与乐观并发模式（版本号/读集校验）独立实现</span>
          </div>
        </div>
        <div className="topbar-right">
          <div className="mode-switch" role="tablist" aria-label="实验模式切换">
            <button role="tab" aria-selected={mode === 'lock'} className={`mode-btn ${mode === 'lock' ? 'active' : ''}`} onClick={() => setMode('lock')}>
              🔒 锁模式（冻结基础）
            </button>
            <button role="tab" aria-selected={mode === 'occ'} className={`mode-btn ${mode === 'occ' ? 'active' : ''}`} onClick={() => setMode('occ')}>
              🛰️ 乐观并发 OCC（新实验）
            </button>
          </div>
          <span className="exp-name-badge" title="当前实验">{mode === 'lock' ? state.name : occState.name}</span>
          <span className={`role-badge role-${user.role === '教师' ? 'teacher' : 'student'}`}>{user.display}</span>
          <button
            className="btn btn-ghost btn-small"
            onClick={() => {
              clearAuth();
              setUser(null);
            }}
          >
            退出
          </button>
        </div>
      </header>

      {mode === 'occ' ? (
        <OccLab controller={occController} />
      ) : (
        <div className="workspace">
          <Sidebar controller={controller} selectedSessionId={selectedSession} onSelectSession={setSelectedSession} />

          <main className="center-column">
            <GuideBar controller={controller} onSelectSession={setSelectedSession} />
            {selectedSession ? (
              <SessionPanel controller={controller} sessionId={selectedSession} />
            ) : (
              <div className="panel-empty card">
                <p>当前实验还没有会话。</p>
                <p className="muted">可在左侧载入教学场景模板，或新建一个会话并编辑脚本。</p>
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
                  {t.key === 'graph' && waitingCount > 0 && <span className="tab-badge tab-badge-wait">{waitingCount}</span>}
                  {t.key === 'trace' && <span className="tab-badge">{state.trajectory.length}</span>}
                  {t.key === 'lab' && abortedCount > 0 && <span className="tab-badge tab-badge-abort">{abortedCount}</span>}
                </button>
              ))}
            </div>
            <div className="right-content">
              {tab === 'graph' && (
                <div className="panel-scroll graph-tab-scroll">
                  <WaitGraph state={state} />
                  <LockBoard state={state} />
                </div>
              )}
              {tab === 'table' && <TablePanel state={state} />}
              {tab === 'trace' && <TracePanel state={state} />}
              {tab === 'lab' && <LabPanel controller={controller} />}
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}
