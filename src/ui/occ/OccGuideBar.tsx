// OCC 时序引导条：按 OCC 模板给出可勾选的手动操作序列（勾选状态由真实版本表/读集/
// 轨迹推导，不是播放脚本）；并给出“下一步建议”，只建议、不代执行。

import { useMemo } from 'react';
import { useOccState, type OccController } from './OccController';
import { getScenario } from '../../engine/occ/scenarios';
import type { OccExperimentState } from '../../engine/occ/types';

function hasEvent(s: OccExperimentState, sessionId: string, kind?: string, key?: number): boolean {
  return s.trajectory.some((e) => e.sessionId === sessionId && (!kind || e.kind === kind) && (key === undefined || e.key === key));
}

function execStatus(s: OccExperimentState, sid: string) {
  const sess = s.sessions.find((x) => x.id === sid);
  return sess?.currentExecId != null ? s.executions[sess.currentExecId] : undefined;
}

function sessionAborted(s: OccExperimentState, sid: string, kind?: string): boolean {
  return Object.values(s.executions).some((e) => e.sessionId === sid && e.status === 'aborted' && (!kind || e.abortKind === kind));
}

function sessionRestarted(s: OccExperimentState, sid: string): boolean {
  return Object.values(s.executions).some((e) => e.sessionId === sid && e.restartOf != null);
}

/** 每个模板每一步的完成判定（UI 推导，不影响引擎） */
function guideDone(tplId: string, s: OccExperimentState, index: number): boolean {
  switch (tplId) {
    case 'occ-fixed-backward': {
      const checks = [
        hasEvent(s, 'T', 'begin'),
        !!execStatus(s, 'T')?.readSet['1'] && execStatus(s, 'T')!.readSet['1'].firstVersion === 1,
        (execStatus(s, 'T')?.locals.t20?.value.kind === 'int'),
        s.commits.some((c) => c.sessionId === 'U'),
        hasEvent(s, 'T', 'occ-put-private', 1),
        sessionAborted(s, 'T', 'validation') && !!s.commits.find((c) => c.sessionId === 'U'),
        s.commits.some((c) => c.sessionId === 'R'),
        sessionRestarted(s, 'T'),
      ];
      return !!checks[index];
    }
    case 'occ-fixed-forward': {
      const checks = [
        !!execStatus(s, 'T')?.readSet['1'] && (execStatus(s, 'T')?.locals.t20?.value.kind === 'int' || sessionAborted(s, 'T', 'forward')),
        s.commits.some((c) => c.sessionId === 'U') && sessionAborted(s, 'T', 'forward'),
        s.commits.some((c) => c.sessionId === 'R'),
        // 再点单步为 noop：旧执行保持 aborted
        sessionAborted(s, 'T', 'forward') && execStatus(s, 'T')?.status === 'aborted',
        sessionRestarted(s, 'T'),
      ];
      return !!checks[index];
    }
    case 'occ-write-skew': {
      const checks = [
        hasEvent(s, 'T', 'occ-put-private', 1),
        hasEvent(s, 'U', 'occ-put-private', 2),
        s.commits.some((c) => c.sessionId === 'T'),
        sessionAborted(s, 'U') || (s.mode === 'forward' && sessionAborted(s, 'U', 'forward')),
        sessionRestarted(s, 'U') && s.commits.filter((c) => c.sessionId === 'U').length >= 1,
      ];
      return !!checks[index];
    }
    case 'occ-feature-lab': {
      const checks = [
        s.versions['3']?.kind === 'versioned' && s.versions['3'].value === 42,
        s.commits.some((c) => c.sessionId === 'same' && c.writes.some((w) => w.sameValue)),
        hasEvent(s, 'self', 'occ-get-self'),
        !!execStatus(s, 'reread')?.readSet['1'],
        s.commits.some((c) => c.sessionId === 'same' || c.sessionId === 'self'),
        sessionAborted(s, 'reread'),
        s.commits.some((c) => c.sessionId === 'clean'),
      ];
      return !!checks[index];
    }
    default:
      return false;
  }
}

export function OccGuideBar({
  controller,
  onSelectSession,
}: {
  controller: OccController;
  onSelectSession: (id: string) => void;
}) {
  const state = useOccState(controller);
  const tpl = state.templateId ? getScenario(state.templateId) : undefined;
  const rec = useMemo(() => controller.recommend(), [controller, state]);

  const firstUndone = tpl ? tpl.guide.findIndex((_, i) => !guideDone(tpl.id, state, i)) : -1;

  return (
    <div className="guide-bar card">
      <div className="recommend-strip">
        <span className="recommend-label">🧭 下一步建议（仍需你手动点单步）：</span>
        <span className="recommend-reason">{rec.reason}</span>
        {rec.sessionId && rec.kind !== 'none' && (
          <button
            className="btn btn-primary btn-small"
            onClick={() => {
              onSelectSession(rec.sessionId);
              if (rec.kind === 'restart') controller.restart(rec.sessionId);
              else controller.step(rec.sessionId);
            }}
            title="选中推荐会话并执行一条指令/重启"
          >
            {rec.label} ▶
          </button>
        )}
      </div>

      {tpl && (
        <details open={firstUndone >= 0 && firstUndone < 4}>
          <summary className="guide-summary">
            教学时序引导：{tpl.name}
            <span className="guide-progress">
              {tpl.guide.filter((_, i) => guideDone(tpl.id, state, i)).length}/{tpl.guide.length} 步已观察到
            </span>
          </summary>
          <p className="guide-tagline">{tpl.tagline}</p>
          <ol className="guide-steps">
            {tpl.guide.map((g, i) => {
              const done = guideDone(tpl.id, state, i);
              const current = i === firstUndone;
              const seed = tpl.sessions.find((x) => x.name === g.session);
              return (
                <li key={i} className={`guide-step ${done ? 'done' : ''} ${current ? 'current' : ''}`}>
                  <span className="guide-check">{done ? '✓' : current ? '●' : i + 1}</span>
                  <div className="guide-body">
                    <div className="guide-title">{g.title}</div>
                    <div className="guide-expect">预期：{g.expect}</div>
                  </div>
                  {seed && g.action !== 'restart' && g.action !== 'abort' && (
                    <button className="btn btn-ghost btn-tiny" onClick={() => onSelectSession(seed.id)}>
                      定位会话
                    </button>
                  )}
                  {seed && g.action === 'restart' && (
                    <button
                      className="btn btn-warn btn-tiny"
                      onClick={() => {
                        onSelectSession(seed.id);
                        controller.restart(seed.id);
                      }}
                    >
                      重启
                    </button>
                  )}
                  {seed && g.action === 'abort' && (
                    <button
                      className="btn btn-danger btn-tiny"
                      onClick={() => {
                        onSelectSession(seed.id);
                        controller.abort(seed.id);
                      }}
                    >
                      中止
                    </button>
                  )}
                </li>
              );
            })}
          </ol>
          <ul className="guide-points">
            {tpl.points.map((p, i) => (
              <li key={i}>📌 {p}</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
