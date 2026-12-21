/**
 * 安全卫士（server-shield）前端类型定义 —— 与 docs/designs/server-shield/CONTRACT.md §3 对齐。
 * 所有字段均为 camelCase；可选项用于兼容后端尽力而为 / 部分降级返回。
 */

export type ShieldTabKey = "firewall" | "ssh" | "server" | "web" | "detect" | "words" | "php" | "intrusion" | "hardening" | "scan";

export type Severity = "high" | "medium" | "low" | "info";
export type RiskLevel = "high" | "medium" | "low";
export type NotifyFn = (msg: string, type?: "info" | "success" | "error") => void;

/* ---------------- 3.1 总览 / 评分 ---------------- */

export interface ShieldHostInfo {
  hostname: string;
  distro: string;
  kernel?: string;
  arch?: string;
  ips?: string[];
  os?: string;
  isRoot?: boolean;
  canSudo?: boolean;
  timezone?: string;
  uptimeSec?: number;
  time?: string;
}

export interface PeriodStat {
  success: number;
  failed: number;
}

export interface ShieldMetrics {
  sshSuccessTotal: number;
  sshFailedTotal: number;
  today: PeriodStat;
  yesterday: PeriodStat;
  last7d: PeriodStat;
  blockedIpsTotal: number;
  connectionsFailedTotal: number;
  blockedIpsCurrent: number;
  connectionsFailedCurrent: number;
  firewallEnabled?: boolean;
  fail2banActive?: boolean;
}

export interface SshLoginBrief {
  ip: string;
  time: string;
  port: number;
  status: "success" | "failed" | string;
  user?: string;
}

export interface PanelLoginBrief {
  ip: string;
  time: string;
  port: number;
  status: "success" | "failed" | string;
  browser?: string;
  user?: string;
}

export interface ShieldCheckItem {
  id: string;
  title: string;
  desc: string;
  passed: boolean;
  recommend?: "important" | "recommended" | "optional" | string;
  action?: string;
  fix?: boolean;
}

export interface ShieldSecurity {
  score: number;
  level: "unsafe" | "risky" | "safe" | string;
  checks: ShieldCheckItem[];
}

export interface ShieldProtection {
  enabled: boolean;
  configurable?: boolean;
}

export interface ShieldOverview {
  host?: ShieldHostInfo;
  platform?: "linux" | "windows" | string;
  metrics?: ShieldMetrics;
  lastLogins?: {
    ssh?: SshLoginBrief | null;
    panel?: PanelLoginBrief | null;
  };
  security?: ShieldSecurity;
  recentSshLogins?: SshLoginBrief[];
  recentPanelLogins?: PanelLoginBrief[];
  protection?: ShieldProtection;
}

export interface SshStats {
  successTotal: number;
  failedTotal: number;
  today: PeriodStat;
  yesterday: PeriodStat;
  last7d: PeriodStat;
  hourly?: { hour: string | number; success: number; failed: number }[];
  topFailedIps?: { ip: string; count: number; lastAt?: string }[];
  topFailedUsers?: { user: string; count: number }[];
}

export interface ProtectionResponse {
  ok?: boolean;
  enabled: boolean;
}

/* ---------------- 3.6 告警 / 设置 ---------------- */

export interface ShieldAlert {
  id: string;
  kind?: string;
  severity: string;
  title: string;
  detail?: string;
  hostTarget?: string;
  source?: string;
  refId?: string;
  status?: string;
  createdAt: string;
  acknowledgedAt?: string;
}

export interface AlertsResponse {
  items: ShieldAlert[];
  total: number;
  counts?: { open?: number; high?: number; medium?: number; low?: number; [k: string]: number | undefined };
}

export interface ShieldSettings {
  protection_enabled?: boolean;
  notify_webhook?: unknown;
  ssh_block_enabled?: boolean;
  ssh_block_threshold?: number;
  ssh_block_minutes?: number;
  scan_block_enabled?: boolean;
  scan_block_threshold?: number;
  password_policy?: { enabled?: boolean; minLength?: number; classes?: number };
  alert_events?: { ssh_login?: boolean; panel_login?: boolean; [k: string]: boolean | undefined };
  center?: { unauthStatus?: number; panelSsl?: boolean; totp?: { enabled?: boolean }; [k: string]: unknown };
  exclude_words?: string[];
  [k: string]: unknown;
}

export interface ShieldCategoryMeta {
  id: string;
  title: string;
  icon?: string;
  desc?: string;
}

/* ---------------- 3.2 SSH 管理 ---------------- */

export interface SshService {
  available: boolean;
  active: boolean;
  enabled: boolean;
  serviceName: string;
  version?: string;
  port?: number;
  listening?: number[];
}

export interface SshServiceActionResponse {
  ok: boolean;
  active?: boolean;
  message?: string;
}

export interface SshConfigValues {
  port: number[];
  permitRootLogin: string;
  passwordAuthentication: boolean;
  pubkeyAuthentication: boolean;
  maxAuthTries: number;
  maxSessions?: number;
  clientAliveInterval: number;
  clientAliveCountMax?: number;
  loginGraceTime?: number;
  useDNS?: boolean;
  allowUsers?: string[];
  denyUsers?: string[];
  allowGroups?: string[];
  x11Forwarding?: boolean;
}

export interface SshConfigResponse {
  file: string;
  dropIn?: string;
  values: SshConfigValues;
  raw?: string;
}

export interface SshConfigPatch {
  port?: number | number[] | string;
  permitRootLogin?: string;
  passwordAuthentication?: boolean;
  pubkeyAuthentication?: boolean;
  maxAuthTries?: number;
  maxSessions?: number;
  clientAliveInterval?: number;
  clientAliveCountMax?: number;
  loginGraceTime?: number;
  useDNS?: boolean;
  allowUsers?: string[];
  denyUsers?: string[];
  allowGroups?: string[];
  x11Forwarding?: boolean;
  dryRun?: boolean;
  force?: boolean;
}

export interface SshConfigResult {
  ok: boolean;
  applied?: Record<string, unknown>;
  diff?: string;
  backupId?: string;
  message?: string;
}

export interface SshAccount {
  user: string;
  uid: number;
  gid?: number;
  home?: string;
  shell?: string;
  gecos?: string;
  sudo?: boolean;
  sudoNopasswd?: boolean;
  locked?: boolean;
  passwordStatus?: string;
  lastLogin?: string;
  lastFrom?: string;
  hasKeys?: boolean;
  keyCount?: number;
  loginable?: boolean;
  note?: string;
  risks?: string[];
  uid0?: boolean;
  emptyPassword?: boolean;
  nopasswdSudo?: boolean;
  weakKey?: boolean;
}

export interface SshAccountCreateBody {
  username: string;
  password?: string;
  generatePassword?: boolean;
  shell?: string;
  groups?: string[];
  sudo?: boolean;
  addKey?: string;
}

export interface SshAccountCreateResponse {
  account: SshAccount;
  generatedPassword?: string;
}

export interface SshAccountPatch {
  password?: string;
  lock?: boolean;
  unlock?: boolean;
  shell?: string;
  groups?: string[];
  sudo?: boolean;
  note?: string;
}

export interface SshKeyItem {
  id: string;
  type?: string;
  bits?: number;
  fingerprint?: string;
  comment?: string;
  line?: string;
  disabled?: boolean;
  weak?: boolean;
}

export interface SshKeysResponse {
  keys: SshKeyItem[];
  file?: string;
}

export interface SshLogItem {
  ts: string;
  status: "success" | "failed" | string;
  user: string;
  ip: string;
  port: number;
  authMethod?: string;
  raw?: string;
}

export interface SshLogsResponse {
  items: SshLogItem[];
  total: number;
  page: number;
  pageSize: number;
}

export interface SshLogsQuery {
  status?: "all" | "success" | "failed" | string;
  user?: string;
  ip?: string;
  q?: string;
  from?: string;
  to?: string;
  page?: number;
  pageSize?: number;
}

export interface BlockEntry {
  id: string;
  ip: string;
  reason?: string;
  source?: string;
  permanent?: boolean | number;
  expiresAt?: string;
  createdAt?: string;
  releasedAt?: string;
  active?: boolean | number;
  status?: string;
}

export interface SshBlockBody {
  ip: string;
  permanent?: boolean;
  minutes?: number;
  reason?: string;
}

export interface SshKickBody {
  user?: string;
  ip?: string;
  pid?: number;
  confirm?: boolean;
}

/* ---------------- 3.3 防火墙 / 扫描感知 ---------------- */

export interface FirewallPortState {
  proto?: string;
  port?: number | string;
  state?: string;
}

export interface FirewallStatus {
  backend: string;
  enabled: boolean;
  defaultIncoming?: string;
  defaultOutgoing?: string;
  active?: boolean;
  rulesCount?: number;
  supportsWrite?: boolean;
  available?: boolean;
  note?: string;
  ports?: FirewallPortState[];
  dhcp?: unknown;
}

export interface FirewallRule {
  id: string;
  action: "allow" | "deny" | "limit" | string;
  direction?: string;
  protocol?: string;
  port?: string;
  from?: string;
  to?: string;
  comment?: string;
  order?: number;
  source?: string;
  raw?: string;
}

export interface FirewallRulesResponse {
  rules: FirewallRule[];
  backend?: string;
}

export interface FirewallRuleInput {
  action: string;
  protocol: string;
  port: string;
  from?: string;
  comment?: string;
  dryRun?: boolean;
  force?: boolean;
}

export interface FirewallRuleResponse {
  ok?: boolean;
  rule?: FirewallRule;
  rules?: FirewallRule[];
  message?: string;
  warning?: string;
}

export interface FirewallEnableResponse {
  ok?: boolean;
  enabled?: boolean;
  message?: string;
  warning?: string;
}

export interface FirewallPortItem {
  proto: string;
  addr: string;
  port: number;
  process?: string;
  pid?: number;
  published?: boolean;
  firewallOpen?: boolean;
  risk?: RiskLevel | string;
}

export interface FirewallPortsResponse {
  listening: FirewallPortItem[];
  mismatches?: FirewallPortItem[];
}

export interface FirewallTemplate {
  id: string;
  name?: string;
  title?: string;
  desc?: string;
  description?: string;
  action?: string;
  protocol?: string;
  port?: string;
  from?: string;
  needsIp?: boolean;
}

export interface FirewallTemplatesResponse {
  templates?: FirewallTemplate[];
  items?: FirewallTemplate[];
}

export interface ScanDetectFinding {
  type: string;
  srcIp: string;
  ports?: (number | string)[];
  portCount?: number;
  hits?: number;
  firstAt?: string;
  lastAt?: string;
  severity: Severity | string;
  suggestBlock?: boolean;
}

export interface ScanDetectScan {
  id: string;
  startedAt?: string;
  finishedAt?: string;
  findingsCount?: number;
  status?: string;
}

export interface ScanDetectResponse {
  lastRunAt?: string;
  findings?: ScanDetectFinding[];
  scans?: ScanDetectScan[];
}

/* ---------------- 3.4 加固 / 安全检测 ---------------- */

export interface HardeningCheck {
  id: string;
  category: string;
  title: string;
  desc?: string;
  risk?: RiskLevel | string;
  current?: string;
  expected?: string;
  status: "passed" | "failed" | "unknown" | "skipped" | string;
  autoFix?: boolean;
  requires?: string;
  profile?: string;
  note?: string;
}

export interface HardeningChecksResponse {
  items: HardeningCheck[];
  summary?: { passed: number; failed: number; total: number };
}

export interface HardeningPlanAction {
  type: "file" | "cmd" | string;
  path?: string;
  content?: string;
  preview?: string;
  command?: string;
  description?: string;
}

export interface HardeningPlanItem {
  id: string;
  title: string;
  actions: HardeningPlanAction[];
  riskNote?: string;
}

export interface HardeningPlanResponse {
  items: HardeningPlanItem[];
  combinedSysctlPreview?: string;
  requiresReboot?: boolean;
}

export interface HardeningApplyResult {
  ok?: boolean;
  applied?: string[];
  failed?: string[] | { id?: string; message?: string }[];
  backupId?: string;
  results?: { id: string; status: string; message?: string }[];
}

export interface HardeningBackup {
  id?: string;
  backupId?: string;
  createdAt?: string;
  prefix?: string;
  kind?: string;
  files?: string[];
  path?: string;
}

export interface DetectFinding {
  id: string;
  type?: string;
  severity: Severity | string;
  title: string;
  detail?: string;
  evidence?: string;
  path?: string;
  fix?: string;
  dismissible?: boolean;
}

export interface DetectSummary {
  high: number;
  medium: number;
  low: number;
  info: number;
  total: number;
  score: number;
}

export interface DetectRunResponse {
  scanId?: string;
  startedAt?: string;
  finishedAt?: string;
  summary?: Partial<DetectSummary>;
  findings?: DetectFinding[];
  dryRun?: boolean;
}

export interface DetectScanRecord {
  id: string;
  kind?: string;
  status?: string;
  summary?: Partial<DetectSummary>;
  startedAt?: string;
  finishedAt?: string;
  findingsCount?: number;
}

export interface DetectIgnoredItem {
  id?: string;
  findingId?: string;
  checkId?: string;
  check_id?: string;
  title?: string;
  detail?: string;
  type?: string;
  severity?: string;
  createdAt?: string;
  created_at?: string;
  finding?: DetectFinding;
}

/* ---------------- 3.5 网站安全 / PHP / 违规词 / 入侵防御 ---------------- */

export interface WebWafRules {
  sqli: boolean;
  xss: boolean;
  traversal: boolean;
  rce: boolean;
  scanner: boolean;
  sensitivePath: boolean;
  badMethod: boolean;
  userAgent: boolean;
}

export interface WebIntegritySummary {
  baselineAt?: string;
  files?: number;
  changes?: number;
}

export interface WebSite {
  id: string;
  name: string;
  serverNames?: string[];
  root?: string;
  configFile?: string;
  hasPhp?: boolean;
  ssl?: boolean;
  sslCert?: string;
  sslExpiresAt?: string;
  enabled?: boolean;
  wafEnabled?: boolean;
  wafMode?: "off" | "observe" | "block" | string;
  wafRules?: Partial<WebWafRules>;
  rateLimitEnabled?: boolean;
  rateLimitRate?: number;
  rateLimitBurst?: number;
  rateLimitZone?: string;
  ipRules?: { allow?: string[]; deny?: string[] };
  protected?: boolean;
  integrity?: WebIntegritySummary;
  snippet?: string;
}

export interface WebSitesResponse {
  sites: WebSite[];
  nginxAvailable?: boolean;
  nginx?: { available?: boolean; note?: string };
  nginxNote?: string;
  note?: string;
}

export interface WebWafBody {
  enabled: boolean;
  mode: "observe" | "block" | string;
  rules: Partial<WebWafRules>;
  dryRun?: boolean;
}

export interface WebRateLimitBody {
  enabled: boolean;
  ratePerMinute: number;
  burst: number;
  zoneKey: string;
  dryRun?: boolean;
}

export interface WebIpRulesBody {
  allow: string[];
  deny: string[];
  dryRun?: boolean;
}

export interface WebIntegrityChange {
  path: string;
  change: "added" | "modified" | "deleted" | string;
  size?: number;
  oldSha256?: string;
  newSha256?: string;
  mtime?: string;
  risk?: RiskLevel | string;
}

export interface WebIntegrityResponse {
  baselineAt?: string;
  files?: number;
  changes?: WebIntegrityChange[];
}

export interface WebMutationResult {
  ok?: boolean;
  message?: string;
  snippet?: string;
  diff?: string;
  backupId?: string;
  warning?: string;
  [k: string]: unknown;
}

export interface WebshellFinding {
  path: string;
  line?: number;
  severity: Severity | string;
  rule: string;
  snippet?: string;
  size?: number;
  mtime?: string;
}

export interface WebshellScanResponse {
  scanId?: string;
  findings: WebshellFinding[];
}

export interface PhpPool {
  name: string;
  user?: string;
  group?: string;
  listen?: string;
  root?: string;
}

export interface PhpSettings {
  exposePhp?: boolean | string;
  displayErrors?: boolean | string;
  displayStartupErrors?: boolean | string;
  allowUrlFopen?: boolean | string;
  allowUrlInclude?: boolean | string;
  disableFunctions?: string[] | string;
  openBasedir?: string;
  uploadMaxFilesize?: string;
  postMaxSize?: string;
  sessionCookieHttponly?: boolean | string;
  sessionCookieSecure?: boolean | string;
  sessionCookieSamesite?: string;
  fileUploads?: boolean | string;
  [k: string]: unknown;
}

export interface PhpStatus {
  available: boolean;
  installed?: boolean;
  version?: string;
  eol?: boolean;
  fpmActive?: boolean;
  iniFile?: string;
  pools?: PhpPool[];
  settings?: PhpSettings;
  note?: string;
}

export interface PhpFinding {
  id: string;
  title: string;
  severity: Severity | string;
  current?: string;
  expected?: string;
  fixable?: boolean;
}

export interface PhpFixResult {
  ok?: boolean;
  dryRun?: boolean;
  message?: string;
  diff?: string;
  preview?: string;
  files?: string[];
  applied?: string[];
  [k: string]: unknown;
}

export interface PhpPoolBody {
  siteId: string;
  user?: string;
  disableFunctions?: string[];
  openBasedir?: boolean;
  restrictUpload?: boolean;
  dryRun?: boolean;
}

export interface PhpPoolResult {
  ok?: boolean;
  message?: string;
  preview?: string;
  diff?: string;
  file?: string;
  content?: string;
  [k: string]: unknown;
}

export interface PhpScanFinding {
  path: string;
  line?: number;
  severity?: Severity | string;
  rule?: string;
  snippet?: string;
  title?: string;
}

export interface PhpScanResponse {
  scanId?: string;
  findings?: PhpScanFinding[];
  items?: PhpScanFinding[];
}

export interface WordItem {
  word: string;
  category?: string;
  enabled?: boolean;
  builtin?: boolean;
}

export interface WordsResponse {
  items: WordItem[];
  categories?: (string | { id?: string; name?: string; title?: string })[];
  exclude?: string[];
}

export interface WordFinding {
  path: string;
  line?: number;
  word?: string;
  category?: string;
  snippet?: string;
}

export interface WordScanResponse {
  scanId?: string;
  summary?: { total?: number; files?: number; hits?: number; [k: string]: unknown };
  findings?: WordFinding[];
  items?: WordFinding[];
  startedAt?: string;
  finishedAt?: string;
}

export interface IntrusionEvent {
  id: string;
  ts: string;
  type: string;
  severity: Severity | string;
  title: string;
  detail?: string;
  evidence?: string | Record<string, unknown>;
  handled?: boolean | string;
  status?: string;
}

export interface IntrusionStatus {
  enabled: boolean;
  lastScanAt?: string;
  baselineAt?: string;
  watchedPaths?: string[];
  events?: IntrusionEvent[];
  note?: string;
}

export interface IntrusionEventsResponse {
  items?: IntrusionEvent[];
  events?: IntrusionEvent[];
  total?: number;
  page?: number;
  pageSize?: number;
}

export interface IntrusionScanResponse {
  ok?: boolean;
  message?: string;
  baselineAt?: string;
  baselineCreated?: boolean;
  events?: IntrusionEvent[];
  eventsCount?: number;
  newEvents?: number;
  findings?: unknown[];
  filesScanned?: number;
  durationMs?: number;
  summary?: Record<string, unknown>;
  [k: string]: unknown;
}

export interface IntrusionWhitelist {
  paths?: string[];
  path?: string[];
  processes?: string[];
  process?: string[];
  ips?: string[];
  ip?: string[];
  items?: { type?: string; value?: string }[];
}
