// OCC 教学场景模板：只提供声明键集、初表、脚本与会话种子；
// 所有读版本记录、冲突锁存、提交校验、前向扫描与中止都由 OCC 引擎实时产生，
// 模板不预设任何执行结果，也不硬编码事务编号。

import { applyAction, createExperiment } from './engine';
import type { OccExperimentState, OccMode, UserAction } from './types';

export interface ScenarioSessionSeed {
  id: string;
  name: string;
  color: string;
  text: string;
}

export interface GuideStep {
  /** 目标会话名（UI 据此高亮建议按钮） */
  session: string;
  action: 'step' | 'abort' | 'restart';
  title: string;
  expect: string;
}

export interface OccScenarioTemplate {
  id: string;
  name: string;
  tagline: string;
  mode: OccMode;
  declaredKeys: number[];
  initialTable: Record<string, number>;
  keyLabels: Record<string, string>;
  sessions: ScenarioSessionSeed[];
  guide: GuideStep[];
  /** 教学要点 */
  points: string[];
}

// 固定时序：T 先读 A 后做 20 条 LET；U 盲写 A 并提交；R 只读 B。
// 反向机制下 T 在自己 COMMIT 时才回退；前向机制下 U 一提交 T 立即被终止。
const T_SCRIPT = `BEGIN
GET 1 -> a
LET t1 = a + 1
LET t2 = t1 + 1
LET t3 = t2 + 1
LET t4 = t3 + 1
LET t5 = t4 + 1
LET t6 = t5 + 1
LET t7 = t6 + 1
LET t8 = t7 + 1
LET t9 = t8 + 1
LET t10 = t9 + 1
LET t11 = t10 + 1
LET t12 = t11 + 1
LET t13 = t12 + 1
LET t14 = t13 + 1
LET t15 = t14 + 1
LET t16 = t15 + 1
LET t17 = t16 + 1
LET t18 = t17 + 1
LET t19 = t18 + 1
LET t20 = t19 + 1
PUT 1 = t20
COMMIT`;

const U_SCRIPT = `BEGIN
PUT 1 = 77
COMMIT`;

const R_SCRIPT = `BEGIN
GET 2 -> b
LET r1 = b + 1
LET r2 = r1 + 1
LET r3 = r2 + 1
COMMIT`;

const FIXED_TIMING_TABLE = { '1': 0, '2': 0 };
const FIXED_TIMING_LABELS = { '1': 'A', '2': 'B' };

// 写偏斜：T 读 B 写 A，U 读 A 写 B
const SKEW_T = `BEGIN
GET 2 -> b
LET t1 = b + 1
PUT 1 = t1
COMMIT`;
const SKEW_U = `BEGIN
GET 1 -> a
LET u1 = a + 1
PUT 2 = u1
COMMIT`;

export const OCC_SCENARIOS: OccScenarioTemplate[] = [
  {
    id: 'occ-fixed-backward',
    name: '固定时序 · 反向校验（提交时才回退）',
    tagline: 'T 读 A 后做 20 条 LET，U 盲写 A 先提交，T 最后提交才被读集校验回退；只读 B 的 R 不受牵连',
    mode: 'backward',
    declaredKeys: [1, 2],
    initialTable: { ...FIXED_TIMING_TABLE },
    keyLabels: { ...FIXED_TIMING_LABELS },
    sessions: [
      { id: 'T', name: 'T 长读事务（读 A + 20 LET）', color: '#4f8cff', text: T_SCRIPT },
      { id: 'U', name: 'U 短写事务（盲写 A）', color: '#e08a2e', text: U_SCRIPT },
      { id: 'R', name: 'R 只读 B 的对照会话', color: '#3aa76d', text: R_SCRIPT },
    ],
    guide: [
      { session: 'T 长读事务（读 A + 20 LET）', action: 'step', title: 'T · BEGIN', expect: '执行 #1，t=1，无锁' },
      { session: 'T 长读事务（读 A + 20 LET）', action: 'step', title: 'T · GET A → a', expect: '读已提交 A=0，读集记录键 A 首次读版本 v1（来源初表 #0）' },
      { session: 'T 长读事务（读 A + 20 LET）', action: 'step', title: 'T · 连点 20 次单步完成 20 条 LET', expect: '20 条 LET 只改本地变量 t1..t20（=1..20），不触版本表、不新增读写集；注意此时先不要用「运行到提交/中止」，否则 T 会直接走到 COMMIT——本时序要先让 U 提交' },
      { session: 'U 短写事务（盲写 A）', action: 'step', title: 'U · BEGIN / PUT A=77 / COMMIT（连点 3 次）', expect: 'PUT 为盲写（U 未读过 A），私写不发布；COMMIT 空读集自动通过，提交 #1：A v1→v2=77。反向机制不扫描活动事务，T 仍可继续' },
      { session: 'T 长读事务（读 A + 20 LET）', action: 'step', title: 'T · PUT A=t20（私写）', expect: '私有写集 A=20，版本表仍为 77；T 未被提前终止，旧执行继续走完自己的指令' },
      { session: 'T 长读事务（读 A + 20 LET）', action: 'step', title: 'T · COMMIT：末尾反向校验', expect: '不可交错动作核读集：A 记录 v1 但当下 v2 → 校验失败，T 中止且私写 A=20 不发布；中止前 23 条局部指令全部留痕' },
      { session: 'R 只读 B 的对照会话', action: 'step', title: 'R · 走到 COMMIT', expect: 'R 只读 B（v1 未变），校验通过并提交；U 写 A 与 R 的读集无交集，不受牵连' },
      { session: 'T 长读事务（读 A + 20 LET）', action: 'restart', title: 'T · 手动重试（重新启动）', expect: '新执行编号、沿用 t=1；局部变量/私写/读集全清，旧读值与中止原因留历史；旧执行按钮不能结束新执行' },
    ],
    points: [
      '反向机制只在各事务自己 COMMIT 的不可交错动作内核读集：T 虽拿着旧值算了 20 条 LET，期间不会被打扰，直到提交才发现 A 已从 v1 变 v2。',
      '读集首次记录不可覆盖：T 对 A 的首次读版本 v1 是唯一裁决依据；校验逐项列出记录版本与当下版本。',
      '盲写不产生读集条目：U 私写 A 与任何读集重叠都不算冲突；R 只读 B，U 的提交对 R 的资格没有影响。',
      '中止不发布任何写：T 的私有 A=20 被丢弃，版本表保持 U 提交的 77。',
    ],
  },
  {
    id: 'occ-fixed-forward',
    name: '固定时序 · 前向中止（U 提交即终止 T）',
    tagline: '同一固定时序切换前向机制：U 合格提交后立即扫描活动读集，读过旧 A 的 T 当场终止；R 与后读者不受影响',
    mode: 'forward',
    declaredKeys: [1, 2],
    initialTable: { ...FIXED_TIMING_TABLE },
    keyLabels: { ...FIXED_TIMING_LABELS },
    sessions: [
      { id: 'T', name: 'T 长读事务（读 A + 20 LET）', color: '#4f8cff', text: T_SCRIPT },
      { id: 'U', name: 'U 短写事务（盲写 A）', color: '#e08a2e', text: U_SCRIPT },
      { id: 'R', name: 'R 只读 B 的对照会话', color: '#3aa76d', text: R_SCRIPT },
    ],
    guide: [
      { session: 'T 长读事务（读 A + 20 LET）', action: 'step', title: 'T · BEGIN + GET A + 20 LET（连点 22 次）', expect: 'T 读集记录 A@v1，随后 20 条 LET 仅改本地变量；T 成为读过 A 旧版本的活动事务' },
      { session: 'U 短写事务（盲写 A）', action: 'step', title: 'U · BEGIN / PUT A=77 / COMMIT（连点 3 次）', expect: '提交 #1 发布 A v1→v2 后立即扫描活动读集：T 读过 A 旧版 → T 被前向中止（真终止，再点单步只 noop）；扫描记录写明中止依赖' },
      { session: 'R 只读 B 的对照会话', action: 'step', title: 'R · 走到 COMMIT', expect: 'R 读集只有 B，与本次写键 A 无交集，扫描放行（spared 留痕）；R 正常提交' },
      { session: 'T 长读事务（读 A + 20 LET）', action: 'step', title: 'T · 再点单步/提交', expect: '旧执行已终态：只得到 noop 提示，不能让旧执行继续；不存在“只弹提示却仍允许旧执行跑完”' },
      { session: 'T 长读事务（读 A + 20 LET）', action: 'restart', title: 'T · 重新启动手动重试', expect: '新执行编号、沿用 t=1、清空局部/私写/读集；这次 GET A 直接读到新版本 v2=77，重做后可正常提交' },
    ],
    points: [
      '前向与反向保同一提交资格：T 在两种机制下都不可能把基于 A@v1 的结果提交进 A@v2 的世界，区别只是回退时机。',
      '前向扫描只认读集：仅“已读过本次写键旧版本”的活动事务被中止；盲写私写键重叠、未读过该键者一律放行并记录放行原因。',
      '前向不能中止提交后才读新版本的事务：重启后的 T 读到 v2，属于新版本的读者，不再有任何人可以前向中止它。',
      '被前向中止者是真终止（status=aborted），其后续单步全部 noop，杜绝“提示了但旧执行继续”的假中止。',
    ],
  },
  {
    id: 'occ-write-skew',
    name: '写偏斜防护 · 双方先读对方写键',
    tagline: 'T 读 B 写 A、U 读 A 写 B：私写键不重叠但读集交叉，只允许实际先提交者保留，杜绝双提交',
    mode: 'backward',
    declaredKeys: [1, 2],
    initialTable: { '1': 0, '2': 0 },
    keyLabels: { '1': 'A', '2': 'B' },
    sessions: [
      { id: 'T', name: 'T（读 B 写 A）', color: '#4f8cff', text: SKEW_T },
      { id: 'U', name: 'U（读 A 写 B）', color: '#e08a2e', text: SKEW_U },
    ],
    guide: [
      { session: 'T（读 B 写 A）', action: 'step', title: 'T · BEGIN / GET B / LET / PUT A（连点 4 次）', expect: '读集 {B@v1}，私有写 A=1 未发布' },
      { session: 'U（读 A 写 B）', action: 'step', title: 'U · BEGIN / GET A / LET / PUT B（连点 4 次）', expect: '读集 {A@v1}，私有写 B=1 未发布；双方私写键不重叠，但各自读了对方将要写的键' },
      { session: 'T（读 B 写 A）', action: 'step', title: 'T · COMMIT', expect: 'B 仍是 v1，校验通过：提交 #1，A v1→v2=1' },
      { session: 'U（读 A 写 B）', action: 'step', title: 'U · COMMIT', expect: '反向：A 已 v2 ≠ 记录 v1 → 校验失败中止（前向机制下 U 会在 T 提交瞬间被扫描中止，同样只有一方保留）' },
      { session: 'U（读 A 写 B）', action: 'restart', title: 'U · 重启重做', expect: '新执行读到 A 的新版本 v2，重算后提交 #2：B v1→v2；提交顺序图只有 #1(T)、#2(U新执行)，无写偏斜双提交' },
    ],
    points: [
      '写偏斜的本质是读集交叉而非写集冲突：T、U 的私写键互不重叠，锁模式的写冲突检测抓不到，OCC 读集校验天然覆盖。',
      '实际先提交者保留：谁先进入 COMMIT 的不可交错动作谁拿到资格，另一机制（前向）则把失败者的回退提前到对方提交时刻。',
      '重启后基于新版本重读重做，最终状态等价于按实际提交顺序串行执行。',
    ],
  },
  {
    id: 'occ-feature-lab',
    name: 'OCC 特性实验台（盲写/同值/缺失新建/自写/重读变化/无冲突）',
    tagline: '一个实验集中覆盖六类边界：每个结论都落实到每次读写的版本号，而不是最终余额',
    mode: 'backward',
    declaredKeys: [1, 2, 3],
    initialTable: { '1': 10, '2': 20 },
    keyLabels: { '1': 'K1', '2': 'K2', '3': 'K3(初始缺失)' },
    sessions: [
      {
        id: 'blind',
        name: '盲写 + 缺失后新建 K3',
        color: '#a05cf0',
        text: `BEGIN
PUT 3 = 42
COMMIT`,
      },
      {
        id: 'same',
        name: '同值写仍升版本',
        color: '#0ea5b7',
        text: `BEGIN
GET 1 -> x
PUT 1 = x
COMMIT`,
      },
      {
        id: 'self',
        name: '读自写不进读集',
        color: '#3aa76d',
        text: `BEGIN
GET 1 -> a
PUT 1 = a + 5
GET 1 -> a2
COMMIT`,
      },
      {
        id: 'reread',
        name: '重复读变化锁存冲突',
        color: '#d9576b',
        text: `BEGIN
GET 1 -> r1
GET 1 -> r2
COMMIT`,
      },
      {
        id: 'clean',
        name: '无冲突只读 + LET',
        color: '#4f8cff',
        text: `BEGIN
GET 2 -> c
LET c1 = c + 3
LET c2 = c1 + 1
COMMIT`,
      },
    ],
    guide: [
      { session: '盲写 + 缺失后新建 K3', action: 'step', title: 'blind 走到 COMMIT', expect: 'K3 初始为“从未创建(v0)”；盲写私写发布后 v0→v1=42，提交记录 from=null（缺失新建）' },
      { session: '同值写仍升版本', action: 'step', title: 'same 走到 COMMIT', expect: 'PUT 写回与当下相同的值，提交里 sameValue=true 但版本号照常 +1（任何提交写入都产生新版本）' },
      { session: '读自写不进读集', action: 'step', title: 'self 走到 COMMIT', expect: '第二次 GET K1 命中私有写（来源 self），读集仍只有首次外部读一条；提交正常' },
      { session: '重复读变化锁存冲突', action: 'step', title: 'reread：先 GET K1 一次', expect: '读集记录 K1 首次版本；然后让别的会话提交 K1，再回来第二次 GET' },
      { session: '同值写仍升版本', action: 'step', title: '穿插：让 same/self 提交改写 K1', expect: 'K1 版本被推进，reread 尚未读第二次不受影响' },
      { session: '重复读变化锁存冲突', action: 'step', title: 'reread：第二次 GET K1 后 COMMIT', expect: '重读版本≠首次记录 → occ-reread-conflict 锁存（首次记录不覆盖）；COMMIT 校验失败中止且不发布' },
      { session: '无冲突只读 + LET', action: 'step', title: 'clean 走到 COMMIT', expect: '只读 K2（无人改写）+ 两条 LET，校验通过；空写集也占提交序号并留提交轨迹' },
    ],
    points: [
      '盲写：未读先写合法，写集不提前发布；缺失键被 PUT 置为整数是 v0→v1 的新建，from 明确记为 null。',
      '同值写：值相同不跳过版本，保证“每次提交写入都有新版本可被读集比对”。',
      '读自写走私有写集，不产生外部读观测；重复读变化会在发生的当次 GET 就锁存，而不是等到提交才发现。',
      '无冲突只读事务的空写集提交同样产生提交记录；所有结论可在逐读日志与版本表中逐键核对。',
    ],
  },
];

export function getScenario(id: string): OccScenarioTemplate | undefined {
  return OCC_SCENARIOS.find((x) => x.id === id);
}

/** 由模板构造一个已播种会话的全新 OCC 实验状态（动作进入 actionLog，可完整重放） */
export function createStateFromScenario(tpl: OccScenarioTemplate, experimentId?: string): OccExperimentState {
  const id = experimentId ?? `occ-exp-${tpl.id}`;
  let s = createExperiment({
    id,
    name: tpl.name,
    templateId: tpl.id,
    mode: tpl.mode,
    declaredKeys: tpl.declaredKeys,
    initialTable: tpl.initialTable,
    keyLabels: tpl.keyLabels,
  });
  for (const seed of tpl.sessions) {
    const action: UserAction = { t: 'create-session', id: seed.id, name: seed.name, text: seed.text, color: seed.color };
    s = applyAction(s, action);
  }
  return s;
}

/** 自定义实验：显式声明有限键集与初表（初表键必须是声明键的子集） */
export function createCustomExperiment(input: {
  id: string;
  name: string;
  mode: OccMode;
  declaredKeys: number[];
  initialTable: Record<string, number>;
  keyLabels: Record<string, string>;
}): OccExperimentState {
  const declaredSet = new Set(input.declaredKeys.map((k) => String(k)));
  for (const k of Object.keys(input.initialTable)) {
    if (!declaredSet.has(k)) {
      throw new Error(`初表键 ${k} 不在声明键集内；请先把它加入 BEGIN 前声明的有限键集`);
    }
  }
  return createExperiment({
    id: input.id,
    name: input.name,
    mode: input.mode,
    declaredKeys: input.declaredKeys,
    initialTable: input.initialTable,
    keyLabels: input.keyLabels,
  });
}
