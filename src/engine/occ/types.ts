// 乐观并发控制（OCC）实验模式 —— 核心领域类型（与锁模式完全独立）。
//
// 模式约束（题目硬性要求）：
// - 实验 BEGIN 前预先声明完整有限键集，运行中不增删键；键初始为整数或明确缺失，
//   PUT 可以把缺失键置为整数。
// - 事务读已提交当前值或自己的私写，全程不持任何读写锁，写集提交前绝不发布。
// - 每个键保存单调提交版本号；缺失键有独立的“从未创建”标记（版本号记为 0）；
//   任何提交写入即使值相同也产生新版本。
// - GET 首次读取非自写内容时保存读版本；同键后来再读若已变，锁存为读集不一致，
//   不允许覆盖第一次记录抹掉冲突。
// - 提交在一个不可交错动作内核本事务读集：全部非自写读取版本仍等于记录值且
//   从未出现重复读不一致，才原子写入全部私写并分配提交版本，否则中止且不发布任何写。

export type OccMode = 'backward' | 'forward';

/** 键的版本化状态：从未创建（独立标记），或持有单调版本号的整数值 */
export type KeyVersion =
  | { kind: 'never-created' }
  | { kind: 'versioned'; version: number; value: number; lastCommitSeq: number; lastExecId: number };

/** 读取结果：精确安全整数，或独立的“缺失”值（缺失不等于 0） */
export type CellValue = { kind: 'int'; value: number } | { kind: 'missing' };

/** 一次读值的来源，用于“查看每次读来自哪次提交 / 自己的写 / LET 推导” */
export type ReadSource =
  | { kind: 'initial'; key: number }
  | { kind: 'missing'; key: number }
  | { kind: 'committed'; key: number; version: number; commitSeq: number; execId: number }
  | { kind: 'self'; key: number; execId: number }
  | { kind: 'let'; fromVar: string; base: ReadSource };

/** 整数表达式：整数字面量，或 局部变量 [+|-] 常数（常数可省略，视为 +0） */
export type Expr =
  | { kind: 'lit'; value: number }
  | { kind: 'add'; varName: string; delta: number };

export type InstrKind = 'BEGIN' | 'GET' | 'PUT' | 'LET' | 'COMMIT' | 'ABORT';

export interface Instr {
  /** 在有效指令序列中的序号（0 起，即执行 PC 目标） */
  index: number;
  /** 源文件行号（1 起） */
  line: number;
  kind: InstrKind;
  key?: number;
  /** GET 的目标变量 / PUT 加法引用变量 / LET 的目标变量 */
  varName?: string;
  /** LET 的来源局部变量 */
  refVar?: string;
  expr?: Expr;
  /** LET 的加常数 */
  delta?: number;
  raw: string;
}

export interface ScriptError {
  line: number;
  message: string;
}

export interface ScriptParse {
  text: string;
  instructions: Instr[];
  errors: ScriptError[];
}

export interface LocalVar {
  name: string;
  value: CellValue;
  source?: ReadSource;
  /** 写入该变量时的轨迹事件序号 */
  atEvent?: number;
  /** 是否由 LET 推导而来（非直接读表） */
  viaLet?: boolean;
}

export interface WriteEntry {
  key: number;
  value: number;
  expr: Expr;
  atEvent: number;
  /** 首次写该键时其已提交版本（从未创建为 0；仅信息性，不参与资格判定） */
  baseVersion: number;
  /** 是否为盲写（写前本执行从未读过该键） */
  blind: boolean;
}

/** 一次非自写读的逐次观测（重复读也逐条保留） */
export interface ReadObservation {
  /** 本执行内第几次外部读（1 起） */
  seq: number;
  atEvent: number;
  pc: number;
  key: number;
  varName: string;
  /** 本次读到的版本（0 = 当时从未创建） */
  version: number;
  wasMissing: boolean;
  value: CellValue;
  source: ReadSource;
}

/** 读集条目：每个外部读过的键一条，首次记录不可被后续覆盖 */
export interface ReadSetEntry {
  key: number;
  /** 首次非自写读取时记录的版本 */
  firstVersion: number;
  firstReadSeq: number;
  /** 该键全部观测在 readLog 中的序号 */
  observations: number[];
  /** 后来同键重读发现版本变化 → 锁存 true，永不复位 */
  conflict: boolean;
  conflictDetail?: string;
}

export type ExecStatus = 'ready' | 'running' | 'committed' | 'aborted';

export type AbortKind = 'validation' | 'forward' | 'manual' | 'script';

/** 提交（或中止）时对读集逐项校验的一行 */
export interface ValidationItem {
  key: number;
  /** 本执行首次读到并记录的版本 */
  recordedVersion: number;
  /** 校验当下该键的已提交版本 */
  currentVersion: number;
  ok: boolean;
  reason: string;
}

/** 一次读集校验的完整报告 */
export interface ValidationReport {
  /** true=某事务提交动作内的反向校验；false=仅解释性预核/前向附带信息 */
  atCommit: boolean;
  passed: boolean;
  /** 本执行是否曾锁存重复读不一致（独立于当下版本比对） */
  conflictLock: boolean;
  items: ValidationItem[];
  rule: string;
}

/** 前向机制：一次提交对活动事务读集的扫描中，被前向中止的受害者 */
export interface ForwardAbortInfo {
  victimExecId: number;
  victimSessionId: string;
  key: number;
  writerExecId: number;
  writerCommitSeq: number;
  victimReadVersion: number;
  newVersion: number;
  reason: string;
}

/** 一次合格提交后的活动读集扫描记录 */
export interface ForwardScanRecord {
  commitSeq: number;
  writerExecId: number;
  writtenKeys: number[];
  /** 扫描时在场的活动执行编号 */
  scannedActive: number[];
  aborted: ForwardAbortInfo[];
  /** 未被中止者及原因（如：未读过本次写键 / 仅有盲写私写不算读冲突） */
  spared: { execId: number; reason: string }[];
}

export interface CommitWrite {
  key: number;
  /** 提交前该键的已提交值；键从未创建为 null */
  from: number | null;
  to: number;
  fromVersion: number;
  toVersion: number;
  /** 值相同也产生新版本时置 true */
  sameValue: boolean;
}

export interface CommitRecord {
  commitSeq: number;
  execId: number;
  sessionId: string;
  startStamp: number;
  eventSeq: number;
  writes: CommitWrite[];
  validation: ValidationReport;
  forwardScan?: ForwardScanRecord;
}

export type TraceKind =
  | 'experiment-created'
  | 'session-created'
  | 'script-edited'
  | 'restart'
  | 'begin'
  | 'occ-get-committed'
  | 'occ-get-missing'
  | 'occ-get-self'
  | 'occ-reread-conflict'
  | 'occ-let'
  | 'occ-put-private'
  | 'expr-rejected'
  | 'occ-validation'
  | 'occ-commit'
  | 'occ-abort'
  | 'occ-forward-abort'
  | 'stale-event'
  | 'info';

export interface TraceEvent {
  seq: number;
  kind: TraceKind;
  message: string;
  sessionId?: string;
  execId?: number;
  key?: number;
  data?: unknown;
}

/** 用户操作日志：导出与重放的唯一输入序列 */
export type UserAction =
  | { t: 'create-session'; id: string; name: string; text: string; color?: string }
  | { t: 'rename-session'; sessionId: string; name: string }
  | { t: 'edit-script'; sessionId: string; text: string }
  | { t: 'set-mode'; mode: OccMode }
  | { t: 'step'; sessionId: string }
  | { t: 'abort'; sessionId: string }
  | { t: 'restart'; sessionId: string };

export interface SeqCounters {
  exec: number;
  stamp: number;
  commit: number;
  event: number;
  session: number;
}

export interface OccSession {
  id: string;
  name: string;
  scriptText: string;
  script: Instr[];
  scriptVersion: number;
  logicalId: string;
  startStamp: number | null;
  currentExecId: number | null;
  createdAt: number;
  color: string;
}

export interface Execution {
  execId: number;
  sessionId: string;
  logicalId: string;
  startStamp: number;
  restartOf: number | null;
  script: Instr[];
  scriptVersion: number;
  /** 本执行采用的机制（运行中切换模式不影响已开始的执行） */
  mode: OccMode;
  status: ExecStatus;
  pc: number;
  locals: Record<string, LocalVar>;
  /** 私有写集：提交前绝不进入版本表 */
  writeSet: Record<string, WriteEntry>;
  /** 读集：键 -> 首次版本与冲突锁存 */
  readSet: Record<string, ReadSetEntry>;
  /** 逐次外部读观测（自写读不进此日志） */
  readLog: ReadObservation[];
  begun: boolean;
  createdAtEvent: number;
  finishedEvent?: number;
  commitSeq?: number;
  abortReason?: string;
  abortKind?: AbortKind;
  /** 中止前实际完成的局部指令数（回退证据） */
  stepsExecuted: number;
  instructionError?: { instrIndex: number; message: string };
  /** 提交/中止时的读集校验报告 */
  validation?: ValidationReport;
  eventSeqs: number[];
}

export type StepOutcome =
  | { ok: true; kind: 'executed'; sessionId: string; execId: number; message: string }
  | { ok: true; kind: 'committed'; sessionId: string; execId: number; commitSeq: number; message: string; validation: ValidationReport; forwardAborted: number[] }
  | { ok: true; kind: 'aborted'; sessionId: string; execId: number; message: string; reason: string; abortKind: AbortKind }
  | { ok: false; kind: 'error'; sessionId: string; execId?: number; message: string }
  | { ok: false; kind: 'noop'; sessionId: string; execId?: number; message: string };

/** 一个 OCC 实验的完整运行态（持久化切片均从此对象拆分） */
export interface OccExperimentState {
  id: string;
  name: string;
  templateId?: string;
  mode: OccMode;
  /** BEGIN 前声明的完整有限键集（运行中不增删） */
  declaredKeys: number[];
  /** 初表：仅含整数键，键集合必须是 declaredKeys 的子集 */
  initialTable: Record<string, number>;
  keyLabels: Record<string, string>;
  /** 版本表：每个声明键都有条目（versioned 或 never-created） */
  versions: Record<string, KeyVersion>;
  commits: CommitRecord[];
  commitSeq: number;
  sessions: OccSession[];
  executions: Record<number, Execution>;
  forwardScans: ForwardScanRecord[];
  trajectory: TraceEvent[];
  actionLog: UserAction[];
  seq: SeqCounters;
  lastOutcome?: StepOutcome;
  lastValidation?: ValidationReport;
  lastForwardScan?: ForwardScanRecord;
  lastSavedAt?: number;
}

export interface CreateOccExperimentInput {
  id: string;
  name: string;
  templateId?: string;
  mode: OccMode;
  declaredKeys: number[];
  initialTable: Record<string, number>;
  keyLabels: Record<string, string>;
}

/** 导出包：输入（声明键集/初表/配置/脚本/操作）+ 逐步操作 + 状态快照 */
export interface OccExperimentExport {
  format: 'txn-occ-lab-export';
  version: 1;
  exportedAt: string;
  experiment: {
    id: string;
    name: string;
    templateId?: string;
    mode: OccMode;
    declaredKeys: number[];
    initialTable: Record<string, number>;
    keyLabels: Record<string, string>;
  };
  actions: UserAction[];
  stateSnapshot: OccExperimentState;
}

export interface ReplayReport {
  consistent: boolean;
  diffs: string[];
  replayed: {
    commitCount: number;
    executionCount: number;
    eventCount: number;
    committedExecs: number[];
    abortedExecs: number[];
    finalVersions: Record<string, KeyVersion>;
  };
  /** 独立可串行性 / 原子发布核验 */
  serializability: SerializabilityReport;
}

/** 重放后独立核验：提交顺序可串行解释、版本单调、发布原子 */
export interface SerializabilityReport {
  ok: boolean;
  problems: string[];
  /** 按实际提交顺序的执行编号 */
  commitOrder: number[];
  versionMonotonic: boolean;
  atomicPublish: boolean;
  readSetJustified: boolean;
  detail: string[];
}
