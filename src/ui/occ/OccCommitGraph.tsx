// OCC 提交顺序图：按实际提交顺序（即本实验的可串行顺序）画出每次提交的版本推进，
// 以及前向中止事件。节点位置完全由状态中的 commitSeq/forwardScans 推导，不硬编码编号。

import { keyLabel } from '../../engine/occ/script';
import type { OccExperimentState } from '../../engine/occ/types';

const W = 880;
const ROW_H = 92;
const LEFT = 150;
const RIGHT = 60;
const NODE_W = 132;
const NODE_H = 56;

function sessionColor(state: OccExperimentState, sessionId: string): string {
  return state.sessions.find((s) => s.id === sessionId)?.color ?? '#8a97b8';
}

function sessionName(state: OccExperimentState, sessionId: string): string {
  return state.sessions.find((s) => s.id === sessionId)?.name ?? sessionId;
}

export function OccCommitGraph({ state }: { state: OccExperimentState }) {
  const commits = [...state.commits].sort((a, b) => a.commitSeq - b.commitSeq);
  const keys = [...state.declaredKeys].sort((a, b) => a - b);
  const height = Math.max(220, 70 + keys.length * ROW_H + 120);

  if (commits.length === 0) {
    return (
      <div className="graph-empty">
        还没有提交。OCC 实验的可串行顺序以实际 COMMIT 通过校验的先后解释；每次合格提交会在这里画出版本推进节点。
      </div>
    );
  }

  const slotX = (seq: number) => {
    if (commits.length <= 1) return LEFT + 40;
    const usable = W - LEFT - RIGHT - NODE_W;
    return LEFT + ((seq - 1) / (commits.length - 1)) * usable;
  };

  return (
    <div className="wait-graph-wrap">
      <svg viewBox={`0 0 ${W} ${height}`} className="wait-graph-svg" role="img" aria-label="OCC 提交顺序图">
        <defs>
          <marker id="occ-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" fill="#8fa4cf" />
          </marker>
        </defs>

        {keys.map((key, row) => {
          const y = 60 + row * ROW_H;
          const kv = state.versions[String(key)];
          return (
            <g key={key}>
              <line x1={LEFT - 20} y1={y} x2={W - 20} y2={y} stroke="#24304d" strokeWidth={2} />
              <text x={16} y={y - 14} fontSize={13} fontWeight={700} fill="#eaf0ff">
                键 {key}（{keyLabel(key, state.keyLabels)}）
              </text>
              <text x={16} y={y + 4} fontSize={11} fill="#9fb0d0">
                当前：{kv.kind === 'versioned' ? `v${kv.version}=${kv.value}` : '从未创建 (v0)'}
              </text>
              {kv.kind === 'never-created' && (
                <text x={W - 90} y={y + 4} fontSize={11} fill="#b57bff">
                  从未创建标记 v0
                </text>
              )}
            </g>
          );
        })}

        {commits.map((c) => {
          const x = slotX(c.commitSeq);
          const color = sessionColor(state, c.sessionId);
          return c.writes.map((w) => {
            const row = keys.indexOf(w.key);
            if (row < 0) return null;
            const y = 60 + row * ROW_H;
            return (
              <g key={`${c.commitSeq}-${w.key}`}>
                <rect x={x} y={y - NODE_H / 2} width={NODE_W} height={NODE_H} rx={10} fill="#151f38" stroke={color} strokeWidth={2} />
                <text x={x + 10} y={y - 12} fontSize={12} fontWeight={700} fill={color}>
                  提交 #{c.commitSeq}
                </text>
                <text x={x + 10} y={y + 4} fontSize={12} fill="#eaf0ff">
                  键{w.key}: v{w.fromVersion}→v{w.toVersion}
                </text>
                <text x={x + 10} y={y + 20} fontSize={11} fill="#9fb0d0">
                  {w.from === null ? '缺失新建' : `${w.from}→${w.to}`}{w.sameValue ? ' · 同值仍升版' : ''}
                </text>
                <text x={x + NODE_W - 8} y={y - NODE_H / 2 + 14} textAnchor="end" fontSize={10} fill="#9fb0d0">
                  E#{c.execId}
                </text>
              </g>
            );
          });
        })}

        {/* 提交顺序主轴（可串行顺序） */}
        <line x1={LEFT} y1={height - 34} x2={W - 30} y2={height - 34} stroke="#8fa4cf" strokeWidth={1.5} markerEnd="url(#occ-arrow)" />
        <text x={LEFT} y={height - 44} fontSize={11} fill="#9fb0d0">
          实际提交顺序（= 可串行解释顺序）：
          {commits.map((c) => `#${c.commitSeq} ${sessionName(state, c.sessionId).slice(0, 8)}(E${c.execId})`).join('  →  ')}
        </text>
      </svg>

      {state.forwardScans.length > 0 && (
        <div className="graph-legend">
          {state.forwardScans.flatMap((scan) =>
            scan.aborted.map((a) => (
              <span key={`${scan.commitSeq}-${a.victimExecId}`} className="forward-abort-chip">
                ⛔ 提交 #{scan.commitSeq} 后前向中止执行 #{a.victimExecId}（读过键 {a.key} 旧版 v{a.victimReadVersion}，新版 v{a.newVersion}）
              </span>
            )),
          )}
        </div>
      )}
      <div className="graph-overlay-note muted">
        每个节点是一次不可交错的原子发布：该提交的全部私写同时落表，被写键（含同值写、缺失新建）各自版本号 +1。
      </div>
    </div>
  );
}
