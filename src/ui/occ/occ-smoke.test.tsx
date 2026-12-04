// OCC UI 静态渲染冒烟：在 Node 中用 renderToStaticMarkup 渲染 OCC 全套面板，
// 状态驱动到“前向中止后 + 一次合格提交”的丰富中点（含版本表、扫描记录、读集、逐读日志）。

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { OccController } from './OccController';
import { MemoryKV } from '../../persistence/kv';
import { createStateFromScenario, getScenario } from '../../engine/occ/scenarios';
import { OccSidebar } from './OccSidebar';
import { OccSessionPanel } from './OccSessionPanel';
import { OccGuideBar } from './OccGuideBar';
import { OccCommitGraph } from './OccCommitGraph';
import { OccLabPanel, OccTracePanel, VersionTablePanel } from './OccPanels';

function forwardMidController(): OccController {
  const s0 = createStateFromScenario(getScenario('occ-fixed-forward')!, 'occ-smoke');
  const c = new OccController(new MemoryKV(), s0);
  for (let i = 0; i < 22; i++) c.step('T'); // BEGIN GET A + 20 LET
  for (let i = 0; i < 3; i++) c.step('U'); // U 提交 → T 被前向中止
  return c;
}

describe('OCC UI 面板静态渲染冒烟', () => {
  it('前向中止中点状态下面板可渲染且包含关键内容', () => {
    const c = forwardMidController();
    const s = c.state;
    expect(s.executions[1]?.status).toBe('aborted');
    expect(s.forwardScans[0].aborted[0].victimExecId).toBe(1);

    const sidebar = renderToStaticMarkup(<OccSidebar controller={c} selectedSessionId="T" onSelectSession={() => undefined} />);
    expect(sidebar).toContain('txn-occ-lab');
    expect(sidebar).toContain('自定义声明键集实验');

    const session = renderToStaticMarkup(<OccSessionPanel controller={c} sessionId="T" />);
    expect(session).toContain('单步执行一条指令');
    expect(session).toContain('读集（首次读版本不可覆盖');
    expect(session).toContain('逐读日志');
    expect(session).toContain('中止前已执行的局部指令');

    const guide = renderToStaticMarkup(<OccGuideBar controller={c} onSelectSession={() => undefined} />);
    expect(guide).toContain('教学时序引导');
    expect(guide).toContain('下一步建议');

    const graph = renderToStaticMarkup(<OccCommitGraph state={s} />);
    expect(graph).toContain('OCC 提交顺序图');
    expect(graph).toContain('前向中止执行 #1');

    const versions = renderToStaticMarkup(<VersionTablePanel state={s} />);
    expect(versions).toContain('模式表版本');
    expect(versions).toContain('v2'); // U 已把 A 推进到 v2

    const trace = renderToStaticMarkup(<OccTracePanel state={s} />);
    expect(trace).toContain('前向中止');
    expect(trace).toContain('COMMIT 发布');

    const lab = renderToStaticMarkup(<OccLabPanel controller={c} />);
    expect(lab).toContain('反向校验');
    expect(lab).toContain('前向中止');
    expect(lab).toContain('导出实验包 JSON');
    expect(lab).toContain('OCC 三切片保存情况');
  });

  it('特性实验台初始状态可渲染（含缺失键标记）', () => {
    const c = new OccController(new MemoryKV(), createStateFromScenario(getScenario('occ-feature-lab')!, 'occ-feat-smoke'));
    expect(renderToStaticMarkup(<VersionTablePanel state={c.state} />)).toContain('K3(初始缺失)');
    expect(renderToStaticMarkup(<OccSessionPanel controller={c} sessionId="blind" />)).toContain('脚本编辑器');
    expect(renderToStaticMarkup(<OccLabPanel controller={c} />)).toContain('冲突处置机制');
  });
});
