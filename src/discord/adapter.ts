import { randomUUID } from "node:crypto";
import { addAbortSignal } from "node:stream";
import type { ThreadAutoArchiveDuration } from "discord.js";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  Partials,
  PermissionFlagsBits,
} from "discord.js";
import type { RequestId } from "../app-server/protocol.js";
import { BridgeError } from "../domain/errors.js";
import {
  type AccessPolicy,
  ModelIdSchema,
  ReasoningEffortSchema,
  type RegistryDocument,
} from "../domain/schemas.js";
import type { AuthorizedOutboundFile } from "../manager/workspaces.js";
import type {
  AgentRuntimeDeliveryDispatch,
  AgentRuntimeOutput,
  ModelSelection,
  ReasoningSelection,
  TurnSteerOrigin,
  TurnSteerTarget,
} from "../runtime/agent-runtime.js";
import type {
  ApprovalInteraction,
  ApprovalNotice,
  ApprovalRouter,
} from "../runtime/approval-router.js";
import type { GuardianOverrideNotice } from "../runtime/guardian-override.js";
import type { ModelSettingsStatus, ModelSummary } from "../runtime/model-settings.js";
import {
  createDiscordDeliveryReceipt,
  type DiscordDeliveryReceipt,
  type TurnProgressSource,
  type TurnProgressTerminal,
} from "../runtime/turn-progress.js";
import type { TurnInput } from "../runtime/turn-queue.js";
import { accessPolicyRevision } from "../storage/registry.js";
import { type DiscordAccessEvent, evaluateDiscordAccess } from "./access.js";
import type { DiscordAttachmentStorePort, DiscordMessageAttachment } from "./attachments.js";
import { type CodexSubcommand, MAX_COMMAND_TEXT_LENGTH } from "./commands.js";
import { redactDiscordSecrets } from "./format.js";
import { chunkDiscordMarkdown } from "./markdown-tables.js";
import { type DiscordQuestionRouter, QUESTION_BUTTON_PREFIX } from "./question-router.js";

export type DiscordLocation = "dm" | "guild" | "thread";
export type CodexCommandName = CodexSubcommand;

interface DiscordLocatedEvent {
  readonly channelId: string;
  readonly location: DiscordLocation;
  readonly guildId?: string;
  readonly parentChannelId?: string | undefined;
}

export interface DiscordMessageEvent extends DiscordLocatedEvent {
  readonly id: string;
  readonly authorId: string;
  readonly authorIsBot: boolean;
  readonly authorIsSystem: boolean;
  readonly content: string;
  readonly mentionsBot: boolean;
  readonly replyToMessageId?: string;
  readonly attachments: readonly DiscordMessageAttachment[];
  readonly threadOwnerId?: string;
}

export interface DiscordCommandEvent extends DiscordLocatedEvent {
  readonly id: string;
  readonly userId: string;
  readonly subcommand: string;
  readonly confirm?: boolean;
  readonly enabled?: boolean;
  readonly bot?: string;
  readonly workspace?: string;
  readonly name?: string;
  readonly effort?: string;
  readonly text?: string;
  acknowledge(): Promise<void>;
  respond(content: string): Promise<void>;
}

export interface DiscordButtonEvent extends DiscordLocatedEvent {
  readonly customId: string;
  readonly messageId: string;
  readonly userId: string;
  respond(content: string): Promise<void>;
}

export interface DiscordButtonPayload {
  readonly customId: string;
  readonly label: string;
  readonly style: "success" | "danger" | "secondary";
}

export interface DiscordMessagePayload {
  readonly content: string;
  readonly replyToMessageId?: string;
  readonly buttons?: readonly DiscordButtonPayload[];
  // Users this message may ping (all other mentions stay suppressed).
  readonly mentionUserIds?: readonly string[];
}

export interface DiscordFilePayload {
  readonly file: AuthorizedOutboundFile;
  readonly content?: string;
  readonly replyToMessageId?: string;
  readonly signal: AbortSignal;
}

export interface DiscordProgressThreadOptions {
  readonly autoArchiveDuration?: ThreadAutoArchiveDuration;
}

export interface DiscordProgressThread {
  readonly id: string;
  readonly parentId: string;
  readonly ownerId: string;
}

export interface DiscordProgressCapabilities {
  readonly createPublicThreads: boolean;
  readonly sendMessagesInThreads: boolean;
  readonly manageThreads: boolean;
}

export interface DiscordProgressThreadState {
  readonly archived: boolean;
  readonly locked: boolean;
}

export type DiscordThreadInspection =
  | {
      readonly status: "found";
      readonly id: string;
      readonly parentId: string;
      readonly ownerId: string;
      readonly archived: boolean;
      readonly locked: boolean;
    }
  | {
      readonly status: "not-found";
      readonly threadId: string;
    };

type AsyncEventHandler<Event> = (event: Event) => Promise<void>;

export interface DiscordGatewayTransport {
  onMessage(handler: AsyncEventHandler<DiscordMessageEvent>): () => void;
  onCommand(handler: AsyncEventHandler<DiscordCommandEvent>): () => void;
  onButton(handler: AsyncEventHandler<DiscordButtonEvent>): () => void;
  login(token: string): Promise<void>;
  destroy(): Promise<void>;
  sendTyping(channelId: string): Promise<void>;
  sendMessage(
    channelId: string,
    payload: DiscordMessagePayload,
  ): Promise<{ id: string; guildId?: string }>;
  sendFile(channelId: string, payload: DiscordFilePayload): Promise<{ id: string }>;
  sendDirectMessage(
    userId: string,
    payload: DiscordMessagePayload,
  ): Promise<{ id: string; channelId?: string }>;
  clearApprovalControls?(channelId: string, messageId: string): Promise<void>;
  createProgressThread(
    channelId: string,
    sourceMessageId: string,
    options?: DiscordProgressThreadOptions,
  ): Promise<DiscordProgressThread>;
  editMessage(
    channelId: string,
    messageId: string,
    payload: Pick<DiscordMessagePayload, "content">,
  ): Promise<{ id: string }>;
  setProgressThreadState(threadId: string, state: DiscordProgressThreadState): Promise<void>;
  ensureWorklogThread?(
    channelId: string,
    ownerId: string,
    threadId?: string,
  ): Promise<{ threadId: string; joined: boolean }>;
  inspectThread(threadId: string): Promise<DiscordThreadInspection>;
  inspectProgressCapabilities(channelId: string): Promise<DiscordProgressCapabilities>;
}

export interface DiscordInjectedTurn {
  readonly channelId: string;
  readonly authorId: string;
  readonly text: string;
  readonly visibleText?: string;
  // Also post the final answer here. The inject service checks it against its allowlist.
  readonly announceChannelId?: string;
  // Run the turn in a fresh Codex thread instead of the agent's ongoing one.
  readonly freshThread?: boolean;
  beforeEnqueue?(): Promise<void>;
}

// Thrown when an injected turn was posted to Discord but could not be queued. The post
// is visible, so callers must not treat the attempt as if it never happened.
export class InjectedTurnRejectedError extends BridgeError {
  constructor(
    readonly messageId: string,
    cause: unknown,
  ) {
    super("CONFLICT", "The injected turn was posted but not accepted.", undefined, { cause });
    this.name = "InjectedTurnRejectedError";
  }
}

export interface DiscordInjectedReceipt {
  readonly messageId: string;
  readonly guildId?: string;
}

export interface DiscordAdapterRegistry {
  read(): Promise<RegistryDocument>;
  updateAccess(
    botName: string,
    expectedRevision: string,
    nextPolicy: AccessPolicy,
  ): Promise<AccessPolicy>;
  confirmOwner(botName: string, ownerUserId: string): Promise<unknown>;
}

export interface DiscordAgentRuntime {
  readonly state: string;
  readonly queue: { depth(): number };
  enqueue(input: TurnInput): Promise<void>;
  interrupt(): Promise<void>;
  getSteerTarget?(origin: TurnSteerOrigin): TurnSteerTarget | undefined;
  steer?(
    origin: TurnSteerOrigin,
    input: string | TurnInput,
    target: TurnSteerTarget,
  ): Promise<{ turnId: string }>;
  newSession(confirm: boolean, creationKey: string): Promise<{ threadId: string }>;
  modelStatus(): ModelSettingsStatus;
  listModels(): readonly ModelSummary[];
  setModel(selection: ModelSelection): Promise<ModelSettingsStatus>;
  setReasoningEffort(selection: ReasoningSelection): Promise<ModelSettingsStatus>;
}

export interface DiscordAgentManager {
  status(): Promise<unknown>;
  spawn(botName: string, workspaceName: string): Promise<unknown>;
  stop(): Promise<unknown>;
  restart(): Promise<unknown>;
}

export interface DiscordAdapterTimers {
  setInterval(callback: () => void, milliseconds: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface DiscordObservationSource extends TurnProgressSource {
  readonly location: DiscordLocation;
  readonly parentChannelId?: string;
  readonly threadOwnerId?: string;
}

export interface DiscordObservationIngress {
  worklog?(channelId: string, guildId: string, ownerId: string, enabled?: boolean): Promise<string>;
  begin(source: DiscordObservationSource): Promise<{
    readonly durable: boolean;
    readonly kind: "thread" | "inPlace" | "none";
    readonly reused: boolean;
  }>;
  initializeAfterLogin?(): Promise<void>;
  isProgressOnlyThread(event: DiscordObservationSource): Promise<boolean>;
  preparing(source: TurnProgressSource): Promise<void>;
  queued(source: TurnProgressSource): Promise<void>;
  redirectProgressThreadInput(event: DiscordObservationSource): Promise<void>;
  terminal(source: TurnProgressSource, terminal: TurnProgressTerminal): Promise<void>;
}

export interface DiscordGatewayAdapterOptions {
  readonly botName: string;
  readonly transport: DiscordGatewayTransport;
  readonly registry: DiscordAdapterRegistry;
  readonly runtime: DiscordAgentRuntime;
  readonly manager: DiscordAgentManager;
  readonly approval: Pick<ApprovalRouter, "handleInteraction">;
  readonly questions?: Pick<DiscordQuestionRouter, "handleReply"> &
    Partial<Pick<DiscordQuestionRouter, "handleButton">>;
  readonly resolveApprovalSource?: (
    notice: ApprovalNotice,
  ) => Promise<Pick<TurnProgressSource, "channelId" | "messageId"> | undefined>;
  readonly observation?: DiscordObservationIngress;
  readonly attachmentStore?: DiscordAttachmentStorePort;
  readonly createPairingCode?: () => string;
  readonly now?: () => number;
  readonly timers?: DiscordAdapterTimers;
  readonly typingIntervalMs?: number;
  readonly persistInjected?: (input: TurnInput) => Promise<void>;
  readonly onIngress?: (event: DiscordIngressDiagnostic) => void;
  readonly onError?: (error: unknown) => void;
  // Post approval buttons and owner notices to this guild channel (mentioning the owner)
  // instead of the owner's DMs. Only clicks by the owner and approverIds count there.
  readonly approvalChannelId?: string;
  readonly approverIds?: readonly string[];
}

export interface DiscordIngressDiagnostic {
  readonly phase:
    | "received"
    | "ignored"
    | "authorized"
    | "retry"
    | "enqueued"
    | "completed"
    | "failed"
    | "duplicate";
  readonly messageId: string;
  readonly channelId: string;
  readonly stage?: string;
  readonly errorCode?: string;
  readonly attempt?: number;
}

interface PendingApprovalButton {
  readonly requestId: RequestId;
  readonly threadId?: string;
  messageId?: string;
  channelId?: string;
  deliveryChannelId?: string;
  readonly expiresAt?: number;
  readonly canAllowFuture: boolean;
  readonly canAllowSession?: boolean;
}

const DEFAULT_TYPING_INTERVAL_MS = 8_000;
const MAX_TYPING_INTERVAL_MS = 60_000;
const MAX_COMMAND_RESPONSE = 1_900;
const MAX_PENDING_APPROVAL_BUTTONS = 128;
const APPROVAL_BUTTON_PREFIX = "codex-approval:";

class IngressCommit {
  private settled = false;

  constructor(
    private readonly previous: Promise<void>,
    private readonly release: () => void,
  ) {}

  async handoff<TResult>(
    operation: () => TResult,
    prepare: () => Promise<void>,
  ): Promise<Awaited<TResult>> {
    await this.previous;
    if (this.settled) {
      throw new BridgeError("CONFLICT", "Discord message ingress is already settled.");
    }
    await prepare();
    let result: TResult;
    try {
      result = operation();
    } finally {
      this.settle();
    }
    return await result;
  }

  async skip(): Promise<void> {
    if (this.settled) return;
    await this.previous;
    this.settle();
  }

  private settle(): void {
    if (this.settled) return;
    this.settled = true;
    this.release();
  }
}

const defaultTimers: DiscordAdapterTimers = {
  setInterval: (callback, milliseconds) => {
    const timer = setInterval(callback, milliseconds);
    timer.unref();
    return timer;
  },
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

const defaultObservationIngress: DiscordObservationIngress = Object.freeze({
  begin: async () => ({ durable: false, kind: "none" as const, reused: false }),
  isProgressOnlyThread: async () => false,
  preparing: async () => undefined,
  queued: async () => undefined,
  redirectProgressThreadInput: async () => undefined,
  terminal: async () => undefined,
});

function requiredRecordValue<T>(record: Record<string, T>, key: string, label: string): T {
  const value = Object.hasOwn(record, key) ? record[key] : undefined;
  if (value === undefined) {
    throw new BridgeError("CONFIGURATION", `${label} is missing for ${key}.`);
  }
  return value;
}

function accessEvent(
  kind: DiscordAccessEvent["kind"],
  event: DiscordLocatedEvent,
  senderId: string,
  content: string,
  automated: { bot?: boolean; system?: boolean } = {},
): DiscordAccessEvent {
  return {
    kind,
    location: event.location,
    senderId,
    channelId: event.channelId,
    ...(event.guildId === undefined ? {} : { guildId: event.guildId }),
    ...(event.parentChannelId === undefined ? {} : { parentChannelId: event.parentChannelId }),
    content,
    mentionsBot: kind === "message" && "mentionsBot" in event ? event.mentionsBot === true : false,
    ...(automated.bot === undefined ? {} : { senderIsBot: automated.bot }),
    ...(automated.system === undefined ? {} : { senderIsSystem: automated.system }),
  };
}

function observationSource(
  event: DiscordMessageEvent | DiscordCommandEvent,
): DiscordObservationSource {
  return Object.freeze({
    channelId: event.channelId,
    ...(event.guildId === undefined ? {} : { guildId: event.guildId }),
    location: event.location,
    messageId: event.id,
    ...(event.parentChannelId === undefined ? {} : { parentChannelId: event.parentChannelId }),
    ...(!("threadOwnerId" in event) || event.threadOwnerId === undefined
      ? {}
      : { threadOwnerId: event.threadOwnerId }),
  });
}

function commandResult(value: unknown): string {
  let display: string;
  if (typeof value === "string") {
    display = value;
  } else {
    try {
      display = JSON.stringify(value);
    } catch {
      display = "Command completed.";
    }
  }
  return redactDiscordSecrets(display, { maxOutputLength: MAX_COMMAND_RESPONSE });
}

function invalidSetting(message: string): BridgeError {
  return new BridgeError("INVALID_ARGUMENT", message, "Correct the command option and retry.");
}

function modelSelection(value: string | undefined): ModelSelection {
  if (value === "default") return { kind: "default" };
  const parsed = ModelIdSchema.safeParse(value);
  if (!parsed.success) throw invalidSetting("Invalid Codex model ID.");
  return { kind: "model", id: parsed.data };
}

function reasoningSelection(value: string | undefined): ReasoningSelection {
  if (value === "default") return { kind: "default" };
  const parsed = ReasoningEffortSchema.safeParse(value);
  if (!parsed.success) throw invalidSetting("Invalid Codex reasoning effort.");
  return { kind: "effort", value: parsed.data };
}

function modelSourceLabel(
  source: NonNullable<ModelSettingsStatus["effective"]>["modelSource"],
): string {
  return source === "binding" ? "explicit" : `inherited: ${source}`;
}

function reasoningSourceLabel(
  source: NonNullable<ModelSettingsStatus["effective"]>["reasoningSource"],
): string {
  return source === "binding" ? "explicit" : "inherited: model default";
}

function formatModelStatus(status: ModelSettingsStatus): readonly string[] {
  const effective = status.effective;
  if (effective !== undefined) {
    return [
      `Model: ${effective.displayName} (${effective.modelId})${effective.hidden ? " (hidden)" : ""} [${modelSourceLabel(effective.modelSource)}]`,
      `Reasoning: ${effective.reasoningEffort} [${reasoningSourceLabel(effective.reasoningSource)}]`,
    ];
  }

  return [
    "Model: unavailable",
    ...(status.configuredModelId === undefined
      ? []
      : [`Configured model: ${status.configuredModelId}`]),
    ...(status.configuredReasoningEffort === undefined
      ? []
      : [`Configured reasoning: ${status.configuredReasoningEffort}`]),
    ...(status.configurationError === undefined
      ? []
      : [`Configuration error: ${status.configurationError}`]),
  ];
}

function formatManagerStatus(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return "unavailable";
  }
}

function formatStatus(
  managerStatus: unknown,
  modelStatus: ModelSettingsStatus,
  runtimeState: string,
  queueDepth: number,
): string {
  return [
    "Codex status",
    ...formatModelStatus(modelStatus),
    `Runtime: ${runtimeState}`,
    `Queue depth: ${queueDepth}`,
    `Session: ${formatManagerStatus(managerStatus)}`,
  ].join("\n");
}

function formatModelSummary(model: ModelSummary): string {
  const markers = [
    ...(model.isCurrent ? ["current"] : []),
    ...(model.isDefault ? ["default"] : []),
  ];
  return [
    `- ${model.displayName} (${model.id})${markers.length === 0 ? "" : ` [${markers.join(", ")}]`}`,
    `  Default effort: ${model.defaultReasoningEffort}`,
    `  Supported efforts: ${model.supportedReasoningEfforts.join(", ")}`,
  ].join("\n");
}

function formatModelList(models: readonly ModelSummary[]): string {
  const header = "Available Codex models";
  if (models.length === 0) return `${header}\nNo visible models available.`;

  const included: string[] = [];
  let length = header.length;
  for (let index = 0; index < models.length; index += 1) {
    const model = models[index];
    if (model === undefined) break;
    const block = formatModelSummary(model);
    const omitted = models.length - index - 1;
    const suffix = omitted === 0 ? "" : `... ${omitted} models omitted`;
    const candidateLength =
      length + 1 + block.length + (suffix.length === 0 ? 0 : 1 + suffix.length);
    if (candidateLength > MAX_COMMAND_RESPONSE) break;
    included.push(block);
    length += 1 + block.length;
  }

  const omitted = models.length - included.length;
  return [header, ...included, ...(omitted === 0 ? [] : [`... ${omitted} models omitted`])].join(
    "\n",
  );
}

function approvalText(notice: ApprovalNotice, maxOutputLength: number): string {
  const details = [
    `Codex approval requested: ${notice.method}`,
    `Thread: ${notice.threadId}`,
    `Turn: ${notice.turnId}`,
    `Item: ${notice.itemId}`,
    ...(notice.network === undefined
      ? []
      : [`Network: ${notice.network.host} (${notice.network.protocol})`]),
    ...(notice.command === undefined ? [] : [`Command: ${notice.command}`]),
    ...(notice.cwd === undefined ? [] : [`Working directory: ${notice.cwd}`]),
  ].join("\n");
  return redactDiscordSecrets(details, { maxOutputLength });
}

function approvalRulePreview(prefix: readonly string[] | undefined): string | undefined {
  if (prefix === undefined) return undefined;
  const raw = JSON.stringify(prefix);
  if (raw.length > 1_000 || /[\p{Cf}]/u.test(raw) || redactDiscordSecrets(raw) !== raw) {
    return undefined;
  }
  const rendered = raw.replace(/`/gu, "\\u0060");
  if (rendered.length > 1_000) return undefined;
  return [
    "앞으로도 허용: 이 인자 목록으로 시작하는 명령의 실행 규칙을 저장합니다.",
    "```json",
    rendered,
    "```",
  ].join("\n");
}

function approvalSessionPreview(notice: ApprovalNotice): string | undefined {
  if (!notice.canAllowSession || !notice.command || !notice.cwd) return undefined;
  const raw = JSON.stringify({ command: notice.command, cwd: notice.cwd });
  if (raw.length > 1_000 || /[\p{Cf}]/u.test(raw) || redactDiscordSecrets(raw) !== raw)
    return undefined;
  const rendered = raw.replace(/`/gu, "\\u0060");
  if (rendered.length > 1_000) return undefined;
  return [
    "항상 허용(이 세션): 아래 명령과 같은 세션 승인 범위에 적용됩니다. 새 Codex 세션에서는 다시 묻습니다.",
    "```json",
    rendered,
    "```",
  ].join("\n");
}

function guardianOverrideText(notice: GuardianOverrideNotice): string {
  const fence = (value: string) => `\`\`\`\n${value.replaceAll("```", "ʼʼʼ")}\n\`\`\``;
  const details = [
    `🛑 **${notice.botName}** — Codex 자동 심사가 이 동작을 거절했어요.`,
    fence(notice.summary),
    ...(notice.cwd === undefined ? [] : [`폴더: ${notice.cwd}`]),
    `위험도: ${notice.riskLevel ?? "알 수 없음"} · 심사가 본 승인 수준: ${notice.userAuthorization ?? "알 수 없음"}`,
    ...(notice.rationale === undefined ? [] : [`거절 이유: ${notice.rationale}`]),
    "",
    `[이 동작 승인]을 누르면 Codex 공식 승인 기록(/approve와 같음)을 남기고 봇이 같은 동작을 한 번 다시 시도해요. 재시도도 심사를 다시 거쳐요. 버튼은 1회용이고 ${notice.expiresInMinutes}분 뒤 만료돼요.`,
  ].join("\n");
  return redactDiscordSecrets(details, { maxOutputLength: MAX_COMMAND_RESPONSE });
}

export class DiscordGatewayAdapter implements AgentRuntimeOutput {
  private readonly options: DiscordGatewayAdapterOptions;
  private readonly observation: DiscordObservationIngress;
  private readonly now: () => number;
  private readonly timers: DiscordAdapterTimers;
  private readonly typingIntervalMs: number;
  private readonly pendingApprovals = new Map<string, PendingApprovalButton>();
  private readonly approvalLinks = new Map<string, string>();
  private readonly activeMessageHandlers = new Set<Promise<void>>();
  private unsubscribe: Array<() => void> = [];
  private commitTail = Promise.resolve();
  private readonly ingressInFlight = new Map<string, Promise<void>>();
  private readonly ingressCompleted = new Map<string, number>();
  private attachmentStop: Promise<void> | undefined;
  private startPromise: Promise<void> | undefined;
  private stopPromise: Promise<void> | undefined;
  private started = false;
  private quiescing = false;

  constructor(options: DiscordGatewayAdapterOptions) {
    if (
      !Number.isSafeInteger(options.typingIntervalMs ?? DEFAULT_TYPING_INTERVAL_MS) ||
      (options.typingIntervalMs ?? DEFAULT_TYPING_INTERVAL_MS) <= 0 ||
      (options.typingIntervalMs ?? DEFAULT_TYPING_INTERVAL_MS) > MAX_TYPING_INTERVAL_MS
    ) {
      throw new BridgeError("INVALID_ARGUMENT", "Invalid Discord typing interval.");
    }
    this.options = options;
    this.observation = options.observation ?? defaultObservationIngress;
    this.now = options.now ?? Date.now;
    this.timers = options.timers ?? defaultTimers;
    this.typingIntervalMs = options.typingIntervalMs ?? DEFAULT_TYPING_INTERVAL_MS;
  }

  start(token: string): Promise<void> {
    if (this.started) return Promise.resolve();
    if (this.quiescing) {
      return Promise.reject(new BridgeError("CONFLICT", "Discord adapter is stopping."));
    }
    if (this.startPromise !== undefined) return this.startPromise;
    const starting = this.startTransport(token);
    this.startPromise = starting;
    void starting
      .finally(() => {
        if (this.startPromise === starting) this.startPromise = undefined;
      })
      .catch(() => undefined);
    return starting;
  }

  private async startTransport(token: string): Promise<void> {
    try {
      await this.options.attachmentStore?.initialize();
      if (this.quiescing) {
        throw new BridgeError("CONFLICT", "Discord adapter is stopping.");
      }
      await this.options.transport.login(token);
      if (this.quiescing) {
        throw new BridgeError("CONFLICT", "Discord adapter is stopping.");
      }
      await this.observation.initializeAfterLogin?.();
      if (this.quiescing) {
        throw new BridgeError("CONFLICT", "Discord adapter is stopping.");
      }
      this.unsubscribe = [
        this.options.transport.onMessage((event) => this.dispatchMessage(event)),
        this.options.transport.onCommand((event) => this.handleCommand(event)),
        this.options.transport.onButton((event) => this.handleButton(event)),
      ];
      this.started = true;
    } catch (error) {
      this.removeListeners();
      this.attachmentStop ??= this.options.attachmentStore?.stop() ?? Promise.resolve();
      await this.attachmentStop.catch(() => undefined);
      throw error;
    }
  }

  quiesce(): void {
    if (this.quiescing) return;
    this.quiescing = true;
    this.removeListeners();
    this.pendingApprovals.clear();
    this.attachmentStop = this.options.attachmentStore?.stop() ?? Promise.resolve();
  }

  stop(): Promise<void> {
    this.stopPromise ??= this.finishStop();
    return this.stopPromise;
  }

  private async finishStop(): Promise<void> {
    this.quiesce();
    const starting = this.startPromise;
    await this.attachmentStop;
    await starting?.catch(() => undefined);
    await Promise.allSettled([...this.activeMessageHandlers]);
    this.started = false;
    await this.options.transport.destroy();
  }

  async handleMessage(event: DiscordMessageEvent, commit?: IngressCommit): Promise<void> {
    this.recordIngress(event, "received");
    // These messages are unconditionally rejected by access policy. Avoid a shared
    // registry read for every other bot's message in every subscribed guild.
    if (event.authorIsBot || event.authorIsSystem) {
      this.recordIngress(event, "ignored");
      await commit?.skip();
      return;
    }
    let stage = "access";
    let sourceAllowed = false;
    let progressStarted = false;
    let handedOff = false;
    let progressSource: DiscordObservationSource | undefined;
    try {
      // Pin the turn before any asynchronous work. Never steer a successor.
      const origin: TurnSteerOrigin = {
        channelId: event.channelId,
        authorId: event.authorId,
        ...(event.guildId === undefined ? {} : { guildId: event.guildId }),
      };
      const target = this.options.runtime.getSteerTarget?.(origin);
      const { bot, policy } = await this.messageSnapshot(event);
      const decision = evaluateDiscordAccess({
        bot,
        policy,
        event: accessEvent("message", event, event.authorId, event.content, {
          bot: event.authorIsBot,
          system: event.authorIsSystem,
        }),
        now: this.now(),
        ...(this.options.createPairingCode === undefined
          ? {}
          : { createPairingCode: this.options.createPairingCode }),
      });
      if (decision.action === "drop") {
        this.recordIngress(event, "ignored", { stage: "access" });
        if (decision.reason === "mention-required" && event.authorId === bot.ownerUserId) {
          await this.answerQuestion(event, bot.ownerUserId);
        }
        return;
      }
      if (decision.action === "pair") {
        await this.persistPairing(policy, event, decision.code, decision.expiresAt);
        await this.options.transport.sendMessage(event.channelId, {
          content: `Pairing code: ${decision.code}`,
          replyToMessageId: event.id,
        });
        return;
      }

      sourceAllowed = true;
      this.recordIngress(event, "authorized");
      stage = "prepare";
      if (await this.answerQuestion(event, bot.ownerUserId)) return;
      if (event.content.length === 0 && event.attachments.length === 0) return;
      progressSource = observationSource(event);
      if (await this.observation.isProgressOnlyThread(progressSource)) {
        await this.observation.redirectProgressThreadInput(progressSource);
        return;
      }
      if (
        event.location === "dm" &&
        event.authorId === bot.ownerUserId &&
        bot.ownerConfirmedAt === undefined
      ) {
        await this.options.registry.confirmOwner(this.options.botName, event.authorId);
      }

      try {
        const observation = await this.observation.begin(progressSource);
        if (observation.reused) {
          this.recordIngress(event, "duplicate", { stage: "journal" });
          return;
        }
        progressStarted = true;
        await this.observation.preparing(progressSource).catch((error) => this.reportError(error));
      } catch (error) {
        this.reportError(error);
      }

      await this.options.transport
        .sendTyping(event.channelId)
        .catch((error) => this.reportError(error));
      const typing = this.timers.setInterval(() => {
        void this.options.transport
          .sendTyping(event.channelId)
          .catch((error) => this.reportError(error));
      }, this.typingIntervalMs);
      try {
        const attachments =
          event.attachments.length === 0 ? [] : await this.persistAttachments(event);
        const input: TurnInput = {
          ...origin,
          messageId: event.id,
          ...(event.parentChannelId === undefined
            ? {}
            : { parentChannelId: event.parentChannelId }),
          text: event.content,
          ...(attachments.length === 0 ? {} : { attachments: [...attachments] }),
        };
        const prepareHandoff = async () => {
          if (this.quiescing) throw new BridgeError("CONFLICT", "Discord adapter is stopping.");
          const runtime = this.options.runtime;
          if (target && runtime.steer) {
            const current = runtime.getSteerTarget?.(origin);
            if (current?.threadId === target.threadId && current.turnId === target.turnId) {
              // A lost acknowledgement may still mean delivery. Never retry the RPC as a turn.
              stage = "steer";
              await runtime.steer(origin, input, target);
              handedOff = true;
              if (progressStarted && progressSource) {
                await this.observation
                  .terminal(progressSource, {
                    type: "terminal",
                    status: "completed",
                    message: "진행 중인 작업에 전달했습니다.",
                  })
                  .catch((error) => this.reportError(error));
              }
              return;
            }
          }
          if (!progressStarted || progressSource === undefined) return;
          await this.observation.queued(progressSource).catch((error) => this.reportError(error));
        };
        const enqueueAccepted = () => {
          if (handedOff) return Promise.resolve();
          stage = "enqueue";
          if (this.quiescing) throw new BridgeError("CONFLICT", "Discord adapter is stopping.");
          const completion = this.options.runtime.enqueue(input);
          handedOff = true;
          this.recordIngress(event, "enqueued");
          stage = "runtime";
          return completion;
        };
        if (commit === undefined) {
          await prepareHandoff();
          await enqueueAccepted();
        } else {
          await commit.handoff(enqueueAccepted, prepareHandoff);
        }
      } finally {
        this.timers.clearInterval(typing);
      }
      this.recordIngress(event, "completed");
    } catch (error) {
      this.recordIngress(event, "failed", { stage, errorCode: this.errorCode(error) });
      this.reportError(error);
      if (progressStarted && !handedOff && progressSource !== undefined) {
        await this.observation
          .terminal(progressSource, {
            message:
              stage === "steer"
                ? "진행 중인 작업에 전달됐는지 확인하지 못했습니다."
                : "Discord ingress failed before enqueue.",
            status: "failed",
            type: "terminal",
          })
          .catch((terminalError) => this.reportError(terminalError));
      }
      if (sourceAllowed) {
        await this.options.transport
          .sendMessage(event.channelId, {
            content:
              stage === "steer"
                ? "전달 여부를 확인하지 못했습니다. 중복 방지를 위해 대기열에는 넣지 않았습니다."
                : "요청을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.",
            replyToMessageId: event.id,
          })
          .catch((sendError) => this.reportError(sendError));
      }
    } finally {
      await commit?.skip();
    }
  }

  // Turns handed in through the inject socket. Mirrors handleMessage: the turn is posted
  // first so the human sees it, progress observation starts from that post, and failures
  // are answered in the channel. The whole delivery, including the queued turn, counts as
  // an active handler so stop() waits for it before destroying the transport.
  async injectTurn(input: DiscordInjectedTurn): Promise<DiscordInjectedReceipt> {
    return this.submitPostedTurn(input);
  }

  // Slash interactions need a real channel message to anchor progress and the final reply.
  private async submitPostedTurn(
    input: DiscordInjectedTurn,
    command?: DiscordCommandEvent,
  ): Promise<DiscordInjectedReceipt> {
    if (!this.started || this.quiescing) {
      throw new BridgeError("CONFLICT", "Discord adapter is not accepting turns.");
    }
    let settle!: () => void;
    const lifetime = new Promise<void>((resolve) => {
      settle = resolve;
    });
    this.activeMessageHandlers.add(lifetime);
    void lifetime.finally(() => this.activeMessageHandlers.delete(lifetime));
    try {
      const { receipt, completion } = await this.deliverPostedTurn(input, command);
      void completion.finally(settle);
      return receipt;
    } catch (error) {
      settle();
      throw error;
    }
  }

  async restoreInjected(input: TurnInput): Promise<void> {
    const { bot, policy } = await this.snapshot();
    // A recovery must still be allowed by today's binding, never stale routing.
    if (!Object.hasOwn(policy.groups, input.channelId)) {
      throw new BridgeError("CONFLICT", "Recovered destination is no longer allowed.");
    }
    if (input.authorId !== bot.botUserId)
      throw new BridgeError("CONFLICT", "Recovered bot identity changed.");
    const posted = await this.options.transport.sendMessage(input.channelId, {
      content: "중단 전에 접수한 대기 작업을 복원합니다.",
    });
    const source = {
      channelId: input.channelId,
      messageId: posted.id,
      location: posted.guildId === undefined ? ("dm" as const) : ("guild" as const),
      ...(posted.guildId === undefined ? {} : { guildId: posted.guildId }),
    };
    await this.observation.begin(source);
    await this.observation.preparing(source);
    await this.observation.queued(source);
    void this.options.runtime
      .enqueue({ ...input, messageId: posted.id, deliveryId: input.deliveryId ?? input.messageId })
      .catch((error) => this.reportError(error));
  }

  private async deliverPostedTurn(
    input: DiscordInjectedTurn,
    command?: DiscordCommandEvent,
  ): Promise<{ receipt: DiscordInjectedReceipt; completion: Promise<void> }> {
    const posted = await this.options.transport.sendMessage(input.channelId, {
      content: input.visibleText ?? input.text,
    });
    const guildId = command?.guildId ?? posted.guildId;
    const context = {
      channelId: input.channelId,
      messageId: posted.id,
      ...(guildId === undefined ? {} : { guildId }),
      ...(command?.parentChannelId === undefined
        ? {}
        : { parentChannelId: command.parentChannelId }),
    };
    const source: DiscordObservationSource = Object.freeze({
      ...context,
      location: command?.location ?? (guildId === undefined ? "dm" : "guild"),
    });
    const replyFailure = () =>
      this.options.transport
        .sendMessage(input.channelId, {
          content: "요청을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.",
          replyToMessageId: posted.id,
        })
        .catch((error) => this.reportError(error));

    let progressStarted = false;
    try {
      const observation = await this.observation.begin(source);
      progressStarted = !observation.reused;
      if (progressStarted) {
        await this.observation.preparing(source).catch((error) => this.reportError(error));
      }
    } catch (error) {
      this.reportError(error);
    }

    let completion: Promise<void>;
    try {
      await input.beforeEnqueue?.();
      if (this.quiescing) throw new BridgeError("CONFLICT", "Discord adapter is stopping.");
      if (progressStarted) {
        await this.observation.queued(source).catch((error) => this.reportError(error));
      }
      const persist = command === undefined && this.options.persistInjected !== undefined;
      const turn: TurnInput = {
        ...context,
        authorId: input.authorId,
        ...(command === undefined ? {} : { interactionId: command.id }),
        ...(input.announceChannelId === undefined
          ? {}
          : { announceChannelId: input.announceChannelId }),
        ...(input.freshThread === true ? { freshThread: true } : {}),
        text: input.text,
        ...(persist ? { deliveryId: posted.id } : {}),
      };
      if (persist) await this.options.persistInjected?.(turn);
      completion = this.options.runtime.enqueue(turn);
    } catch (error) {
      this.reportError(error);
      if (progressStarted) {
        await this.observation
          .terminal(source, {
            message: "Injected turn was not accepted.",
            status: "failed",
            type: "terminal",
          })
          .catch((terminalError) => this.reportError(terminalError));
      }
      await replyFailure();
      throw new InjectedTurnRejectedError(posted.id, error);
    }

    return {
      receipt: Object.freeze({
        messageId: posted.id,
        ...(posted.guildId === undefined ? {} : { guildId: posted.guildId }),
      }),
      completion: completion.catch(async (error) => {
        this.reportError(error);
        await replyFailure();
      }),
    };
  }

  async handleCommand(event: DiscordCommandEvent): Promise<void> {
    try {
      const steerOrigin: TurnSteerOrigin | undefined =
        event.subcommand === "steer"
          ? {
              channelId: event.channelId,
              authorId: event.userId,
              ...(event.guildId === undefined ? {} : { guildId: event.guildId }),
            }
          : undefined;
      const steerTarget =
        steerOrigin === undefined ? undefined : this.options.runtime.getSteerTarget?.(steerOrigin);
      const { bot, policy } = await this.snapshot();
      const decision = evaluateDiscordAccess({
        bot,
        policy,
        event: accessEvent("command", event, event.userId, `/codex ${event.subcommand}`),
        now: this.now(),
      });
      if (decision.action !== "deliver") {
        await event.respond("이 명령을 실행할 권한이 없습니다.");
        return;
      }

      await event.acknowledge();
      let result: unknown;
      switch (event.subcommand as CodexCommandName) {
        case "status": {
          const managerStatus = await this.options.manager.status();
          result = formatStatus(
            managerStatus,
            this.options.runtime.modelStatus(),
            this.options.runtime.state,
            this.options.runtime.queue.depth(),
          );
          break;
        }
        case "models":
          result = formatModelList(this.options.runtime.listModels());
          break;
        case "model":
          result = formatModelStatus(
            await this.options.runtime.setModel(modelSelection(event.name)),
          ).join("\n");
          break;
        case "reasoning":
          result = formatModelStatus(
            await this.options.runtime.setReasoningEffort(reasoningSelection(event.effort)),
          ).join("\n");
          break;
        case "new":
          result = await this.options.runtime.newSession(event.confirm === true, randomUUID());
          break;
        case "queue": {
          const text = event.text?.trim();
          if (!text || text.length > MAX_COMMAND_TEXT_LENGTH) {
            result = `작업 내용을 1–${MAX_COMMAND_TEXT_LENGTH}자로 입력해 주세요.`;
            break;
          }
          if (await this.observation.isProgressOnlyThread(observationSource(event))) {
            result = "작업 기록 스레드에서는 요청할 수 없습니다. 원래 채널에서 실행해 주세요.";
            break;
          }
          await this.submitPostedTurn(
            {
              channelId: event.channelId,
              authorId: event.userId,
              text,
              visibleText: "별도 작업 요청을 받았습니다.",
            },
            event,
          );
          result = "별도 작업으로 대기열에 넣었습니다.";
          break;
        }
        case "steer": {
          if (
            steerOrigin === undefined ||
            steerTarget === undefined ||
            this.options.runtime.steer === undefined
          ) {
            result = "이 채널에서 정정할 수 있는 진행 중인 작업이 없습니다.";
            break;
          }
          const text = event.text?.trim();
          if (!text || text.length > MAX_COMMAND_TEXT_LENGTH) {
            result = `정정 내용을 1–${MAX_COMMAND_TEXT_LENGTH}자로 입력해 주세요.`;
            break;
          }
          await this.options.runtime.steer(steerOrigin, text, steerTarget);
          result = "정정을 진행 중인 작업에 전달했습니다.";
          break;
        }
        case "interrupt":
          await this.options.runtime.interrupt();
          result = { interrupted: true };
          break;
        case "spawn":
          if (event.bot === undefined || event.workspace === undefined) {
            throw new BridgeError("INVALID_ARGUMENT", "spawn requires bot and workspace options.");
          }
          result = await this.options.manager.spawn(event.bot, event.workspace);
          break;
        case "stop":
          result = await this.options.manager.stop();
          break;
        case "worklog":
          if (event.location !== "guild" || !event.guildId || !this.observation.worklog) {
            result = "봇이 연결된 서버의 상위 텍스트 채널에서 사용해 주세요.";
            break;
          }
          result = await this.observation.worklog(
            event.channelId,
            event.guildId,
            event.userId,
            event.enabled,
          );
          break;
        case "restart":
          result = await this.options.manager.restart();
          break;
        default:
          throw new BridgeError("INVALID_ARGUMENT", "Unknown /codex subcommand.");
      }
      await event.respond(commandResult(result));
    } catch (error) {
      this.reportError(error);
      if (event.subcommand === "steer") {
        await event
          .respond("정정을 전달하지 못했습니다. 진행 중인 작업과 원래 채널을 확인해 주세요.")
          .catch((sendError) => this.reportError(sendError));
        return;
      }
      const response =
        error instanceof BridgeError &&
        error.code === "CONFLICT" &&
        (event.subcommand === "model" || event.subcommand === "reasoning")
          ? "활성 또는 대기 중인 턴이 있습니다. 큐가 비면 다시 시도해 주세요."
          : "명령을 처리하지 못했습니다.";
      await event.respond(response).catch((sendError) => this.reportError(sendError));
    }
  }

  async handleButton(event: DiscordButtonEvent): Promise<void> {
    try {
      const { bot, policy } = await this.snapshot();
      const questionResponse = this.options.questions?.handleButton?.({
        customId: event.customId,
        messageId: event.messageId,
        channelId: event.channelId,
        authorId: event.userId,
        currentOwnerId: bot.ownerUserId,
      });
      if (questionResponse !== undefined) {
        await event.respond(questionResponse);
        return;
      }
      const parsed = this.parseApprovalButton(event.customId);
      const pending = parsed === undefined ? undefined : this.pendingApprovals.get(parsed.baseId);
      if (
        parsed === undefined ||
        pending === undefined ||
        pending.messageId !== event.messageId ||
        (parsed.action === "allow-future" && !pending.canAllowFuture) ||
        (parsed.action === "allow-session" && !pending.canAllowSession) ||
        (pending.channelId !== undefined && pending.channelId !== event.channelId) ||
        (pending.expiresAt !== undefined && pending.expiresAt <= this.now())
      ) {
        await event.respond("유효하지 않거나 만료된 승인 요청입니다.");
        return;
      }

      const inApprovalChannel = pending.channelId !== undefined && event.location !== "dm";
      const isOwner = event.userId === bot.ownerUserId;
      const sharedApprover =
        event.channelId === this.options.approvalChannelId &&
        (this.options.approverIds ?? []).includes(event.userId);
      const approvedOwner = inApprovalChannel
        ? (isOwner || sharedApprover) && event.userId !== bot.botUserId
        : evaluateDiscordAccess({
            bot,
            policy,
            event: accessEvent("approval", event, event.userId, event.customId),
            now: this.now(),
          }).action === "deliver";
      if (
        !approvedOwner ||
        ((parsed.action === "allow-session" || parsed.action === "allow-future") && !isOwner)
      ) {
        await event.respond("이 승인 요청을 처리할 권한이 없습니다.");
        return;
      }
      const interaction: ApprovalInteraction = {
        requestId: pending.requestId,
        messageId: event.messageId,
        userId: event.userId,
        action: parsed.action,
      };
      const decision = this.options.approval.handleInteraction(interaction);
      if (decision === false) {
        await event.respond("유효하지 않거나 만료된 승인 요청입니다.");
        return;
      }
      this.pendingApprovals.delete(parsed.baseId);
      if (inApprovalChannel && isOwner && bot.ownerConfirmedAt === undefined) {
        await this.options.registry
          .confirmOwner(this.options.botName, event.userId)
          .catch((error) => this.reportError(error));
      }
      void this.clearApprovalControls(event.channelId, event.messageId);
      await event.respond(
        decision === "acceptForSession"
          ? "현재 Codex 세션 동안 허용하도록 전달했습니다. 세션이 끝나면 다시 승인해야 합니다."
          : decision === "acceptWithExecpolicyAmendment"
            ? "앞으로도 허용할 규칙을 Codex에 전달했습니다."
            : decision === "accept"
              ? "승인했습니다."
              : parsed.action === "deny"
                ? "거부했습니다."
                : parsed.action === "allow-session"
                  ? "이 요청은 세션 허용으로 처리되지 않았습니다."
                  : parsed.action === "allow-future"
                    ? "이 요청은 앞으로도 허용으로 처리되지 않았습니다."
                    : "이 요청은 일회 승인으로 처리되지 않았습니다.",
      );
    } catch (error) {
      this.reportError(error);
      await event.respond("승인 요청을 처리하지 못했습니다.").catch(() => undefined);
    }
  }

  async sendText(
    channelId: string,
    messageId: string,
    text: string,
    dispatch?: AgentRuntimeDeliveryDispatch,
  ): Promise<readonly DiscordDeliveryReceipt[]> {
    const { policy } = await this.snapshot();
    const chunks = chunkDiscordMarkdown(text, {
      limit: Math.min(policy.textChunkLimit, 2_000),
      mode: policy.chunkMode,
    });
    const receipts: DiscordDeliveryReceipt[] = [];
    for (const [index, content] of chunks.entries()) {
      const operation = async (directive: {
        readonly replyToMessageId?: string;
      }): Promise<DiscordDeliveryReceipt> => {
        const policyReply =
          dispatch === undefined &&
          (policy.replyToMode === "all" || (policy.replyToMode === "first" && index === 0));
        const replyToMessageId =
          directive.replyToMessageId ??
          (policyReply || (dispatch !== undefined && policy.replyToMode === "all")
            ? messageId
            : undefined);
        const sent = await this.options.transport.sendMessage(channelId, {
          content,
          ...(replyToMessageId === undefined ? {} : { replyToMessageId }),
        });
        return createDiscordDeliveryReceipt({ channelId, messageId: sent.id });
      };
      receipts.push(await (dispatch === undefined ? operation({}) : dispatch(operation)));
    }
    return Object.freeze(receipts);
  }

  // Posts the text as plain chunked messages, then each file as its own message.
  async announce(
    channelId: string,
    text: string,
    signal: AbortSignal = new AbortController().signal,
    files: readonly AuthorizedOutboundFile[] = [],
  ): Promise<void> {
    const { policy } = await this.snapshot();
    const chunks =
      text.trim().length === 0
        ? []
        : chunkDiscordMarkdown(text, {
            limit: Math.min(policy.textChunkLimit, 2_000),
            mode: policy.chunkMode,
          });
    for (const content of chunks) {
      if (signal.aborted) return;
      await this.options.transport.sendMessage(channelId, { content });
    }
    for (const file of files) {
      if (signal.aborted) return;
      await this.options.transport.sendFile(channelId, { file, signal });
    }
  }

  async report(channelId: string, messageId: string, text: string): Promise<void> {
    await this.sendText(channelId, messageId, text);
  }

  async sendFile(
    channelId: string,
    messageId: string,
    file: AuthorizedOutboundFile,
    message?: string,
    signal: AbortSignal = new AbortController().signal,
    dispatch?: AgentRuntimeDeliveryDispatch,
  ): Promise<DiscordDeliveryReceipt> {
    if (
      (message !== undefined && (typeof message !== "string" || message.length > 2_000)) ||
      !(signal instanceof AbortSignal) ||
      signal.aborted
    ) {
      throw new BridgeError("INVALID_ARGUMENT", "Invalid Discord file upload request.");
    }
    const { policy } = await this.snapshot();
    const operation = async (directive: {
      readonly replyToMessageId?: string;
    }): Promise<DiscordDeliveryReceipt> => {
      const replyToMessageId =
        directive.replyToMessageId ??
        (dispatch === undefined
          ? policy.replyToMode === "off"
            ? undefined
            : messageId
          : policy.replyToMode === "all"
            ? messageId
            : undefined);
      const sent = await this.options.transport.sendFile(channelId, {
        file,
        ...(message === undefined || message.length === 0 ? {} : { content: message }),
        ...(replyToMessageId === undefined ? {} : { replyToMessageId }),
        signal,
      });
      return createDiscordDeliveryReceipt({ channelId, messageId: sent.id });
    };
    return dispatch === undefined ? operation({}) : dispatch(operation);
  }

  async sendApproval(notice: ApprovalNotice): Promise<string> {
    for (const [id, pending] of this.pendingApprovals) {
      if (pending.expiresAt !== undefined && pending.expiresAt <= this.now()) {
        this.pendingApprovals.delete(id);
      }
    }
    if (this.pendingApprovals.size >= MAX_PENDING_APPROVAL_BUTTONS) {
      throw new BridgeError("CONFLICT", "Too many pending Discord approval buttons.");
    }
    const baseId = `${APPROVAL_BUTTON_PREFIX}${randomUUID()}`;
    const rule = approvalRulePreview(notice.execpolicyAmendment);
    const sessionPreview = approvalSessionPreview(notice);
    const sessionScope =
      sessionPreview !== undefined && sessionPreview.length + (rule?.length ?? 0) <= 1_400
        ? sessionPreview
        : "";
    const pending: PendingApprovalButton = {
      requestId: notice.requestId,
      threadId: notice.threadId,
      canAllowFuture: rule !== undefined,
      canAllowSession: sessionScope.length > 0,
      ...(notice.expiresAt === undefined ? {} : { expiresAt: notice.expiresAt }),
    };
    this.pendingApprovals.set(baseId, pending);
    const source = await this.options.resolveApprovalSource?.(notice).catch((error) => {
      this.reportError(error);
      return undefined;
    });
    if (!this.pendingApprovals.has(baseId)) {
      throw new BridgeError("CONFLICT", "The approval request has already been resolved.");
    }
    const botPrefix = `**${this.options.botName}** — `;
    const scope = [rule, sessionScope].filter(Boolean).join("\n\n");
    const details = approvalText(
      notice,
      MAX_COMMAND_RESPONSE - botPrefix.length - scope.length - 2,
    );
    const buttons: DiscordButtonPayload[] = [
      { customId: `${baseId}:allow`, label: "이번만 승인", style: "success" },
    ];
    if (sessionScope.length > 0)
      buttons.push({
        customId: `${baseId}:allow-session`,
        label: "항상 허용(이 세션)",
        style: "secondary",
      });
    if (rule !== undefined) {
      buttons.push({
        customId: `${baseId}:allow-future`,
        label: "항상 허용(명령 규칙)",
        style: "secondary",
      });
    }
    buttons.push({ customId: `${baseId}:deny`, label: "거부", style: "danger" });
    const payload: DiscordMessagePayload = {
      content: `${botPrefix}${scope.length === 0 ? details : `${details}\n\n${scope}`}`,
      ...(source === undefined ? {} : { replyToMessageId: source.messageId }),
      buttons,
    };
    try {
      const sent: { readonly id: string; readonly channelId?: string } =
        source === undefined
          ? await this.postToOwner(notice.ownerId, payload)
          : {
              ...(await this.options.transport.sendMessage(source.channelId, payload)),
              channelId: source.channelId,
            };
      const deliveryChannelId = sent.channelId;
      if (!this.pendingApprovals.has(baseId)) {
        await this.clearApprovalControls(deliveryChannelId, sent.id);
        return sent.id;
      }
      pending.messageId = sent.id;
      if (sent.channelId !== undefined) pending.channelId = sent.channelId;
      if (deliveryChannelId !== undefined) pending.deliveryChannelId = deliveryChannelId;
      return sent.id;
    } catch (error) {
      this.pendingApprovals.delete(baseId);
      throw error;
    }
  }

  async resolveApproval(threadId: string, requestId: RequestId): Promise<void> {
    const deliveries: Promise<void>[] = [];
    for (const [key, card] of this.pendingApprovals) {
      if (card.threadId !== threadId || card.requestId !== requestId) continue;
      this.pendingApprovals.delete(key);
      deliveries.push(this.clearApprovalControls(card.deliveryChannelId, card.messageId));
    }
    await Promise.all(deliveries);
  }

  async clearApprovalCards(): Promise<void> {
    const cards = [...this.pendingApprovals.values()];
    this.pendingApprovals.clear();
    await Promise.all(
      cards.map((card) => this.clearApprovalControls(card.deliveryChannelId, card.messageId)),
    );
  }

  private async clearApprovalControls(channelId?: string, messageId?: string): Promise<void> {
    if (channelId === undefined || messageId === undefined) return;
    await this.options.transport
      .clearApprovalControls?.(channelId, messageId)
      .catch((error) => this.reportError(error));
  }

  private async answerQuestion(
    event: DiscordMessageEvent,
    currentOwnerId: string,
  ): Promise<boolean> {
    if (event.replyToMessageId === undefined) return false;
    const content = this.options.questions?.handleReply({
      channelId: event.channelId,
      replyToMessageId: event.replyToMessageId,
      authorId: event.authorId,
      currentOwnerId,
      content: event.content,
    });
    if (content === undefined) return false;
    await this.options.transport.sendMessage(event.channelId, {
      content,
      replyToMessageId: event.id,
    });
    return true;
  }

  async sendGuardianOverride(notice: GuardianOverrideNotice): Promise<string> {
    if (this.pendingApprovals.size >= MAX_PENDING_APPROVAL_BUTTONS) {
      throw new BridgeError("CONFLICT", "Too many pending Discord approval buttons.");
    }
    const baseId = `${APPROVAL_BUTTON_PREFIX}${randomUUID()}`;
    const sent = await this.postToOwner(notice.ownerId, {
      content: guardianOverrideText(notice),
      buttons: [
        { customId: `${baseId}:allow`, label: "이 동작 승인", style: "success" },
        { customId: `${baseId}:deny`, label: "무시", style: "danger" },
      ],
    });
    this.pendingApprovals.set(baseId, {
      requestId: notice.requestId,
      messageId: sent.id,
      canAllowFuture: false,
      expiresAt: this.now() + notice.expiresInMinutes * 60_000,
      ...(sent.channelId === undefined
        ? {}
        : { channelId: sent.channelId, deliveryChannelId: sent.channelId }),
    });
    return sent.id;
  }

  // Jump link to an approval post in the shared approval channel, when one was posted there.
  approvalLink(messageId: string): string | undefined {
    return this.approvalLinks.get(messageId);
  }

  async sendOwnerNotice(ownerId: string, content: string): Promise<void> {
    await this.postToOwner(ownerId, { content: `${this.options.botName}: ${content}` });
  }

  private async postToOwner(
    ownerId: string,
    payload: DiscordMessagePayload,
  ): Promise<{ id: string; channelId?: string }> {
    const channelId = this.options.approvalChannelId;
    if (channelId === undefined) return this.options.transport.sendDirectMessage(ownerId, payload);
    try {
      const sent = await this.options.transport.sendMessage(channelId, {
        ...payload,
        content: `<@${ownerId}> ${payload.content}`,
        mentionUserIds: [ownerId],
      });
      if (sent.guildId !== undefined && payload.buttons !== undefined) {
        if (this.approvalLinks.size >= 256) {
          const oldest = this.approvalLinks.keys().next().value;
          if (oldest !== undefined) this.approvalLinks.delete(oldest);
        }
        this.approvalLinks.set(
          sent.id,
          `https://discord.com/channels/${sent.guildId}/${channelId}/${sent.id}`,
        );
      }
      return { ...sent, channelId };
    } catch (error) {
      // Never lose an approval because the bot cannot post in the shared channel.
      this.reportError(error);
      return this.options.transport.sendDirectMessage(ownerId, payload);
    }
  }

  private async snapshot() {
    const registry = await this.options.registry.read();
    return {
      bot: requiredRecordValue(registry.bots, this.options.botName, "Bot"),
      policy: requiredRecordValue(registry.access, this.options.botName, "Access policy"),
    };
  }

  private dispatchMessage(event: DiscordMessageEvent): Promise<void> {
    if (this.quiescing) return Promise.resolve();
    const key = `${event.channelId}:${event.id}`;
    const active = this.ingressInFlight.get(key);
    if (active !== undefined) {
      this.recordIngress(event, "duplicate");
      return active;
    }
    const completedAt = this.ingressCompleted.get(key);
    if (completedAt !== undefined && this.now() - completedAt < 600_000) {
      this.recordIngress(event, "duplicate");
      return Promise.resolve();
    }
    const previous = this.commitTail;
    let release!: () => void;
    this.commitTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    const operation = this.handleMessage(event, new IngressCommit(previous, release));
    this.ingressInFlight.set(key, operation);
    this.activeMessageHandlers.add(operation);
    const cleanup = () => {
      this.ingressInFlight.delete(key);
      this.activeMessageHandlers.delete(operation);
    };
    operation.then(() => {
      cleanup();
      this.ingressCompleted.set(key, this.now());
      while (this.ingressCompleted.size > 4096) {
        const oldest = this.ingressCompleted.keys().next().value;
        if (oldest === undefined) break;
        this.ingressCompleted.delete(oldest);
      }
    }, cleanup);
    return operation;
  }

  private errorCode(error: unknown): string {
    return typeof error === "object" &&
      error !== null &&
      "code" in error &&
      typeof error.code === "string"
      ? error.code
      : "UNKNOWN";
  }

  private recordIngress(
    event: DiscordMessageEvent,
    phase: DiscordIngressDiagnostic["phase"],
    extra: Partial<DiscordIngressDiagnostic> = {},
  ): void {
    try {
      this.options.onIngress?.({
        phase,
        messageId: event.id,
        channelId: event.channelId,
        ...extra,
      });
    } catch {
      /* Diagnostics must not change message handling. */
    }
  }

  private async messageSnapshot(event: DiscordMessageEvent) {
    // Retry only acquisition failures before any enqueue or Discord side effect.
    // Never replay a potentially committed mutation or a running model turn.
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.snapshot();
      } catch (error) {
        if (this.errorCode(error) !== "ELOCKED" || attempt >= 3) throw error;
        this.recordIngress(event, "retry", {
          stage: "access",
          errorCode: "ELOCKED",
          attempt: attempt + 1,
        });
        await new Promise((resolve) =>
          setTimeout(resolve, 50 * 2 ** attempt + Math.floor(Math.random() * 50)),
        );
      }
    }
  }

  private async persistAttachments(event: DiscordMessageEvent) {
    const store = this.options.attachmentStore;
    if (store === undefined) {
      throw new BridgeError("CONFIGURATION", "Discord attachment storage is unavailable.");
    }
    return store.persist({
      channelId: event.channelId,
      messageId: event.id,
      attachments: event.attachments,
    });
  }

  private async persistPairing(
    policy: AccessPolicy,
    event: DiscordMessageEvent,
    code: string,
    expiresAt: number,
  ): Promise<void> {
    if (Object.hasOwn(policy.pendingPairings, code)) return;
    const next: AccessPolicy = {
      ...policy,
      pendingPairings: {
        ...policy.pendingPairings,
        [code]: {
          senderId: event.authorId,
          dmChannelId: event.channelId,
          createdAt: new Date(this.now()).toISOString(),
          expiresAt: new Date(expiresAt).toISOString(),
          replyCount: 0,
        },
      },
    };
    await this.options.registry.updateAccess(
      this.options.botName,
      accessPolicyRevision(policy),
      next,
    );
  }

  private parseApprovalButton(
    customId: string,
  ): { baseId: string; action: ApprovalInteraction["action"] } | undefined {
    for (const action of ["allow", "allow-session", "allow-future", "deny"] as const) {
      const suffix = `:${action}`;
      if (customId.startsWith(APPROVAL_BUTTON_PREFIX) && customId.endsWith(suffix)) {
        return { baseId: customId.slice(0, -suffix.length), action };
      }
    }
    return undefined;
  }

  private removeListeners(): void {
    for (const unsubscribe of this.unsubscribe.splice(0)) {
      try {
        unsubscribe();
      } catch (error) {
        this.reportError(error);
      }
    }
  }

  private reportError(error: unknown): void {
    try {
      this.options.onError?.(error);
    } catch {
      // Error reporting must never break Gateway event handling.
    }
  }
}

function interactionLocation(guildId: string | null, channel: unknown): DiscordLocation {
  if (guildId === null) return "dm";
  return typeof channel === "object" &&
    channel !== null &&
    "isThread" in channel &&
    typeof channel.isThread === "function" &&
    channel.isThread()
    ? "thread"
    : "guild";
}

function parentChannelId(channel: unknown): string | undefined {
  if (typeof channel !== "object" || channel === null || !("parentId" in channel)) return undefined;
  const value = channel.parentId;
  return typeof value === "string" ? value : undefined;
}

function discordThreadOwnerId(channel: unknown): string | undefined {
  if (typeof channel !== "object" || channel === null || !("ownerId" in channel)) return undefined;
  const value = channel.ownerId;
  return typeof value === "string" ? value : undefined;
}

function progressAllowedMentions() {
  return {
    parse: [] as [],
    users: [] as string[],
    roles: [] as string[],
    repliedUser: false,
  };
}

function discordNumericField(error: unknown, field: "code" | "status"): number | undefined {
  if (typeof error !== "object" || error === null || !(field in error)) return undefined;
  const value = (error as Record<"code" | "status", unknown>)[field];
  return typeof value === "number" ? value : undefined;
}

function boundedDiscordError(
  error: unknown,
  messages: {
    readonly unauthorized: string;
    readonly rateLimited: string;
    readonly notFound: string;
    readonly failed: string;
  },
): BridgeError {
  if (error instanceof BridgeError) return error;
  const code = discordNumericField(error, "code");
  const status = discordNumericField(error, "status");
  if (code === 50_001 || code === 50_013 || status === 401 || status === 403) {
    return new BridgeError("UNAUTHORIZED", messages.unauthorized);
  }
  if (status === 429) {
    return new BridgeError("RUNTIME", messages.rateLimited);
  }
  if (code === 10_003 || code === 10_008 || status === 404) {
    return new BridgeError("NOT_FOUND", messages.notFound);
  }
  return new BridgeError("RUNTIME", messages.failed);
}

function acceptedDiscordId(value: unknown, failureMessage: string): string {
  if (typeof value !== "string" || !/^\d{1,32}$/u.test(value)) {
    throw new BridgeError("RUNTIME", failureMessage);
  }
  return value;
}

const PROGRESS_THREAD_REASON = "Codex progress observation";

function componentsFor(buttons: readonly DiscordButtonPayload[] | undefined) {
  if (buttons === undefined || buttons.length === 0) return [];
  const row = new ActionRowBuilder<ButtonBuilder>();
  row.addComponents(
    buttons.map((button) =>
      new ButtonBuilder().setCustomId(button.customId).setLabel(button.label).setStyle(
        {
          success: ButtonStyle.Success,
          danger: ButtonStyle.Danger,
          secondary: ButtonStyle.Secondary,
        }[button.style],
      ),
    ),
  );
  return [row];
}

export class DiscordJsGatewayTransport implements DiscordGatewayTransport {
  readonly client: Client;

  constructor(
    client = new Client({
      intents: [
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
      ],
      partials: [Partials.Channel],
    }),
  ) {
    this.client = client;
  }

  onMessage(handler: AsyncEventHandler<DiscordMessageEvent>): () => void {
    const wrapped = (message: import("discord.js").Message) => {
      const location = interactionLocation(message.guildId, message.channel);
      const messageParentId = location === "thread" ? parentChannelId(message.channel) : undefined;
      const messageThreadOwnerId =
        location === "thread" ? discordThreadOwnerId(message.channel) : undefined;
      const event: DiscordMessageEvent = {
        id: message.id,
        channelId: message.channelId,
        location,
        authorId: message.author.id,
        authorIsBot: message.author.bot,
        authorIsSystem: message.author.system,
        content: message.content,
        mentionsBot: this.client.user !== null && message.mentions.users.has(this.client.user.id),
        ...(message.reference?.messageId == null
          ? {}
          : { replyToMessageId: message.reference.messageId }),
        attachments: [...message.attachments.values()].map((attachment) => ({
          id: attachment.id,
          filename: attachment.name,
          size: attachment.size,
          ...(attachment.contentType === null ? {} : { contentType: attachment.contentType }),
          url: attachment.url,
        })),
        ...(message.guildId === null ? {} : { guildId: message.guildId }),
        ...(location !== "thread" || messageParentId === undefined
          ? {}
          : { parentChannelId: messageParentId }),
        ...(location !== "thread" || messageThreadOwnerId === undefined
          ? {}
          : { threadOwnerId: messageThreadOwnerId }),
      };
      void handler(event).catch((error) => this.emitError(error));
    };
    this.client.on(Events.MessageCreate, wrapped);
    return () => this.client.off(Events.MessageCreate, wrapped);
  }

  onCommand(handler: AsyncEventHandler<DiscordCommandEvent>): () => void {
    const wrapped = (interaction: import("discord.js").Interaction) => {
      if (!interaction.isChatInputCommand() || interaction.commandName !== "codex") return;
      const location = interactionLocation(interaction.guildId, interaction.channel);
      const subcommand = interaction.options.getSubcommand(false) ?? "";
      const parentId = parentChannelId(interaction.channel);
      const enabled = subcommand === "worklog" ? interaction.options.getBoolean("enabled") : null;
      const confirm = subcommand === "new" ? interaction.options.getBoolean("confirm") : null;
      const bot = subcommand === "spawn" ? interaction.options.getString("bot") : null;
      const workspace = subcommand === "spawn" ? interaction.options.getString("workspace") : null;
      const name = subcommand === "model" ? interaction.options.getString("name") : null;
      const effort = subcommand === "reasoning" ? interaction.options.getString("effort") : null;
      const text =
        subcommand === "steer" || subcommand === "queue"
          ? interaction.options.getString("text")
          : null;
      const event: DiscordCommandEvent = {
        id: interaction.id,
        channelId: interaction.channelId,
        location,
        userId: interaction.user.id,
        subcommand,
        ...(interaction.guildId === null ? {} : { guildId: interaction.guildId }),
        ...(parentId === undefined ? {} : { parentChannelId: parentId }),
        ...(enabled === null ? {} : { enabled }),
        ...(confirm === null ? {} : { confirm }),
        ...(bot === null ? {} : { bot }),
        ...(workspace === null ? {} : { workspace }),
        ...(name === null ? {} : { name }),
        ...(effort === null ? {} : { effort }),
        ...(text === null ? {} : { text }),
        acknowledge: async () => {
          if (!interaction.deferred && !interaction.replied) {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          }
        },
        respond: async (content) => {
          if (interaction.deferred || interaction.replied) {
            await interaction.editReply({ content });
          } else {
            await interaction.reply({ content, flags: MessageFlags.Ephemeral });
          }
        },
      };
      void handler(event).catch((error) => this.emitError(error));
    };
    this.client.on(Events.InteractionCreate, wrapped);
    return () => this.client.off(Events.InteractionCreate, wrapped);
  }

  onButton(handler: AsyncEventHandler<DiscordButtonEvent>): () => void {
    const wrapped = (interaction: import("discord.js").Interaction) => {
      if (
        !interaction.isButton() ||
        (!interaction.customId.startsWith(APPROVAL_BUTTON_PREFIX) &&
          !interaction.customId.startsWith(QUESTION_BUTTON_PREFIX))
      )
        return;
      const location = interactionLocation(interaction.guildId, interaction.channel);
      const parentId = parentChannelId(interaction.channel);
      const event: DiscordButtonEvent = {
        customId: interaction.customId,
        messageId: interaction.message.id,
        channelId: interaction.channelId,
        location,
        userId: interaction.user.id,
        ...(interaction.guildId === null ? {} : { guildId: interaction.guildId }),
        ...(parentId === undefined ? {} : { parentChannelId: parentId }),
        respond: async (content) => {
          if (interaction.deferred || interaction.replied) {
            await interaction.editReply({ content });
          } else {
            await interaction.reply({ content, flags: MessageFlags.Ephemeral });
          }
        },
      };
      void handler(event).catch((error) => this.emitError(error));
    };
    this.client.on(Events.InteractionCreate, wrapped);
    return () => this.client.off(Events.InteractionCreate, wrapped);
  }

  async login(token: string): Promise<void> {
    await this.client.login(token);
  }

  async destroy(): Promise<void> {
    this.client.destroy();
  }

  async sendTyping(channelId: string): Promise<void> {
    const channel = await this.client.channels.fetch(channelId);
    if (channel === null || !channel.isSendable()) {
      throw new BridgeError("NOT_FOUND", `Discord channel is not sendable: ${channelId}`);
    }
    await channel.sendTyping();
  }

  async sendMessage(
    channelId: string,
    payload: DiscordMessagePayload,
  ): Promise<{ id: string; guildId?: string }> {
    try {
      const channel = await this.client.channels.fetch(channelId);
      if (channel === null || !channel.isSendable()) {
        throw new BridgeError("NOT_FOUND", `Discord channel is not sendable: ${channelId}`);
      }
      const sent = await channel.send({
        content: payload.content,
        components: componentsFor(payload.buttons),
        allowedMentions: {
          ...progressAllowedMentions(),
          users: [...(payload.mentionUserIds ?? [])],
        },
        ...(payload.replyToMessageId === undefined
          ? {}
          : { reply: { messageReference: payload.replyToMessageId, failIfNotExists: false } }),
      });
      return {
        id: acceptedDiscordId(sent.id, "Discord returned an invalid message receipt."),
        ...(typeof sent.guildId === "string"
          ? { guildId: acceptedDiscordId(sent.guildId, "Discord returned an invalid guild ID.") }
          : {}),
      };
    } catch (error) {
      throw boundedDiscordError(error, {
        unauthorized: "Discord denied message sending.",
        rateLimited: "Discord rate-limited message sending.",
        notFound: "Discord message channel was not found.",
        failed: "Discord message send failed.",
      });
    }
  }

  async createProgressThread(
    channelId: string,
    sourceMessageId: string,
    options: DiscordProgressThreadOptions = {},
  ): Promise<DiscordProgressThread> {
    try {
      acceptedDiscordId(channelId, "Discord parent channel ID is invalid.");
      acceptedDiscordId(sourceMessageId, "Discord source message ID is invalid.");
      const channel = await this.client.channels.fetch(channelId);
      if (
        channel === null ||
        (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement)
      ) {
        throw new BridgeError(
          "INVALID_ARGUMENT",
          "Discord progress threads require a guild text channel.",
        );
      }
      const sourceMessage = await channel.messages.fetch(sourceMessageId);
      const autoArchiveDuration = options.autoArchiveDuration ?? 1_440;
      if (![60, 1_440, 4_320, 10_080].includes(autoArchiveDuration)) {
        throw new BridgeError(
          "INVALID_ARGUMENT",
          "Discord progress thread auto-archive duration is invalid.",
        );
      }
      const thread = await sourceMessage.startThread({
        name: `Codex progress ${sourceMessageId.slice(-8)}`,
        autoArchiveDuration,
        reason: PROGRESS_THREAD_REASON,
      });
      return {
        id: acceptedDiscordId(thread.id, "Discord returned an invalid progress thread."),
        parentId: acceptedDiscordId(
          thread.parentId,
          "Discord returned an invalid progress thread.",
        ),
        ownerId: acceptedDiscordId(thread.ownerId, "Discord returned an invalid progress thread."),
      };
    } catch (error) {
      throw boundedDiscordError(error, {
        unauthorized: "Discord denied progress thread creation.",
        rateLimited: "Discord rate-limited progress thread creation.",
        notFound: "Discord source message or channel was not found.",
        failed: "Discord progress thread creation failed.",
      });
    }
  }

  async editMessage(
    channelId: string,
    messageId: string,
    payload: Pick<DiscordMessagePayload, "content">,
  ): Promise<{ id: string }> {
    try {
      const botUserId = this.requireBotUserId();
      const channel = await this.client.channels.fetch(channelId);
      if (channel === null || !channel.isSendable() || !("messages" in channel)) {
        throw new BridgeError("NOT_FOUND", "Discord progress message channel was not found.");
      }
      const message = await channel.messages.fetch(messageId);
      if (message.author.id !== botUserId || !message.editable) {
        throw new BridgeError(
          "UNAUTHORIZED",
          "Discord progress message is not editable by this bot.",
        );
      }
      const edited = await message.edit({
        content: payload.content,
        allowedMentions: progressAllowedMentions(),
      });
      return {
        id: acceptedDiscordId(edited.id, "Discord returned an invalid message receipt."),
      };
    } catch (error) {
      throw boundedDiscordError(error, {
        unauthorized: "Discord denied progress message editing.",
        rateLimited: "Discord rate-limited progress message editing.",
        notFound: "Discord progress message was not found.",
        failed: "Discord progress message editing failed.",
      });
    }
  }

  async inspectProgressCapabilities(channelId: string): Promise<DiscordProgressCapabilities> {
    try {
      const botUserId = this.requireBotUserId();
      const channel = await this.client.channels.fetch(channelId);
      if (
        channel === null ||
        (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement)
      ) {
        throw new BridgeError(
          "INVALID_ARGUMENT",
          "Discord progress threads require a guild text channel.",
        );
      }
      const permissions = channel.permissionsFor(botUserId);
      if (permissions === null) {
        throw new BridgeError(
          "UNAUTHORIZED",
          "Discord progress thread permissions are unavailable.",
        );
      }
      return {
        createPublicThreads: permissions.has(PermissionFlagsBits.CreatePublicThreads),
        sendMessagesInThreads: permissions.has(PermissionFlagsBits.SendMessagesInThreads),
        manageThreads: permissions.has(PermissionFlagsBits.ManageThreads),
      };
    } catch (error) {
      throw boundedDiscordError(error, {
        unauthorized: "Discord denied progress permission inspection.",
        rateLimited: "Discord rate-limited progress permission inspection.",
        notFound: "Discord progress parent channel was not found.",
        failed: "Discord progress permission inspection failed.",
      });
    }
  }

  async ensureWorklogThread(channelId: string, ownerId: string, threadId?: string) {
    const botUserId = this.requireBotUserId();
    const channel = await this.client.channels.fetch(threadId ?? channelId, { force: true });
    if (!channel || channel.id !== (threadId ?? channelId)) {
      throw new BridgeError("CONFIGURATION", "Work log channel unavailable.");
    }
    const thread =
      threadId === undefined && channel.type === ChannelType.GuildText
        ? await channel.threads.create({
            name: "Codex 작업 기록",
            type: ChannelType.PublicThread,
            autoArchiveDuration: 1440,
            reason: PROGRESS_THREAD_REASON,
          })
        : channel;
    if (
      !thread.isThread() ||
      thread.parentId !== channelId ||
      thread.ownerId !== botUserId ||
      thread.locked
    ) {
      throw new BridgeError("CONFIGURATION", "Invalid or locked work log thread.");
    }
    if (thread.archived) await thread.setArchived(false, PROGRESS_THREAD_REASON);
    // Retain the thread even if Discord won't let us subscribe the owner.
    try {
      await thread.members.add(ownerId);
      return { threadId: thread.id, joined: true };
    } catch {
      return { threadId: thread.id, joined: false };
    }
  }

  async inspectThread(threadId: string): Promise<DiscordThreadInspection> {
    try {
      const channel = await this.client.channels.fetch(threadId);
      if (channel === null) return { status: "not-found", threadId };
      if (!channel.isThread()) {
        throw new BridgeError("CONFIGURATION", "Discord channel is not a progress thread.");
      }
      return {
        status: "found",
        id: acceptedDiscordId(channel.id, "Discord returned invalid thread metadata."),
        parentId: acceptedDiscordId(channel.parentId, "Discord returned invalid thread metadata."),
        ownerId: acceptedDiscordId(channel.ownerId, "Discord returned invalid thread metadata."),
        archived: channel.archived === true,
        locked: channel.locked === true,
      };
    } catch (error) {
      if (discordNumericField(error, "code") === 10_003) {
        return { status: "not-found", threadId };
      }
      throw boundedDiscordError(error, {
        unauthorized: "Discord denied access to the progress thread.",
        rateLimited: "Discord rate-limited progress thread inspection.",
        notFound: "Discord progress thread was not found.",
        failed: "Discord progress thread inspection failed.",
      });
    }
  }

  async setProgressThreadState(threadId: string, state: DiscordProgressThreadState): Promise<void> {
    try {
      const botUserId = this.requireBotUserId();
      const channel = await this.client.channels.fetch(threadId);
      if (channel === null || !channel.isThread()) {
        throw new BridgeError("NOT_FOUND", "Discord progress thread was not found.");
      }
      if (channel.ownerId !== botUserId) {
        throw new BridgeError("UNAUTHORIZED", "Discord progress thread is not owned by this bot.");
      }
      if (!state.archived && channel.archived !== false) {
        await channel.setArchived(false, PROGRESS_THREAD_REASON);
      }
      if (channel.locked !== state.locked) {
        await channel.setLocked(state.locked, PROGRESS_THREAD_REASON);
      }
      if (state.archived && channel.archived !== true) {
        await channel.setArchived(true, PROGRESS_THREAD_REASON);
      }
    } catch (error) {
      throw boundedDiscordError(error, {
        unauthorized: "Discord denied progress thread state changes.",
        rateLimited: "Discord rate-limited progress thread state changes.",
        notFound: "Discord progress thread was not found.",
        failed: "Discord progress thread state change failed.",
      });
    }
  }

  async sendFile(channelId: string, payload: DiscordFilePayload): Promise<{ id: string }> {
    if (payload.signal.aborted) payload.signal.throwIfAborted();
    const channel = await this.client.channels.fetch(channelId);
    if (channel === null || !channel.isSendable()) {
      throw new BridgeError("NOT_FOUND", `Discord channel is not sendable: ${channelId}`);
    }
    if (payload.signal.aborted) payload.signal.throwIfAborted();
    const stream = addAbortSignal(payload.signal, payload.file.createReadStream());
    const sent = await channel.send({
      ...(payload.content === undefined ? {} : { content: payload.content }),
      files: [{ attachment: stream, name: payload.file.displayFilename }],
      ...(payload.replyToMessageId === undefined
        ? {}
        : { reply: { messageReference: payload.replyToMessageId, failIfNotExists: false } }),
    });
    return { id: sent.id };
  }

  async sendDirectMessage(
    userId: string,
    payload: DiscordMessagePayload,
  ): Promise<{ id: string; channelId: string }> {
    const user = await this.client.users.fetch(userId);
    const sent = await user.send({
      content: payload.content,
      components: componentsFor(payload.buttons),
    });
    return { id: sent.id, channelId: sent.channelId };
  }

  async clearApprovalControls(channelId: string, messageId: string): Promise<void> {
    const channel = await this.client.channels.fetch(channelId);
    if (channel === null || !channel.isTextBased()) return;
    await channel.messages.edit(messageId, { components: [] });
  }

  private emitError(error: unknown): void {
    this.client.emit(Events.Error, error instanceof Error ? error : new Error(String(error)));
  }

  private requireBotUserId(): string {
    const botUserId = this.client.user?.id;
    if (botUserId === undefined) {
      throw new BridgeError("CONFIGURATION", "Discord bot identity is unavailable.");
    }
    return acceptedDiscordId(botUserId, "Discord bot identity is invalid.");
  }
}

export function createDiscordJsGatewayTransport(): DiscordGatewayTransport {
  return new DiscordJsGatewayTransport();
}
