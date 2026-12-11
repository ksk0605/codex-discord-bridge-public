import type {
  McpServerElicitationRequestParams,
  McpServerElicitationResult,
  RequestId,
  ToolRequestUserInputParams,
  ToolRequestUserInputResult,
} from "../app-server/protocol.js";
import { redactDiscordSecrets } from "./format.js";

const MAX_PENDING_QUESTIONS = 32;
const MAX_REMEMBERED_CARDS = 256;
const MAX_PROMPT_LENGTH = 1_850;
const MAX_REPLY_LENGTH = 4_000;
const MAX_FIELD_LENGTH = 1_000;
const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const SECRET_FIELD =
  /password|passphrase|pass[ _-]?code|verification[ _-]?code|session[ _-]?token|(?:^|[^a-z0-9])otp(?:[^a-z0-9]|$)|secret|credential|private[ _-]?key|api[ _-]?key|auth(?:orization)?[ _-]?token|access[ _-]?token|refresh[ _-]?token|bot[ _-]?token|bearer|one[ _-]?time[ _-]?(?:code|password)|비밀번호|인증[ _-]?코드|인증[ _-]?토큰/iu;
const LINK = /(?:[a-z][a-z0-9+.-]*:\/\/|mailto:)[^\s<>"')\]]+/giu;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const CANCELLED_QUESTION: ToolRequestUserInputResult = { answers: {} };
const CANCELLED_FORM: McpServerElicitationResult = { action: "cancel", content: null };

export interface DiscordQuestionOrigin {
  readonly channelId: string;
  readonly messageId: string;
}

export interface DiscordQuestionReply {
  readonly channelId: string;
  readonly replyToMessageId: string;
  readonly authorId: string;
  readonly currentOwnerId?: string;
  readonly content: string;
}

export interface DiscordQuestionButton {
  readonly customId: string;
  readonly label: string;
  readonly style: "success" | "danger" | "secondary";
}

export interface DiscordQuestionButtonReply {
  readonly channelId: string;
  readonly messageId: string;
  readonly authorId: string;
  readonly currentOwnerId?: string;
  readonly customId: string;
}

export const QUESTION_BUTTON_PREFIX = "codex-question:";
const CONFIRMATION_BUTTONS: readonly [DiscordQuestionButton, DiscordQuestionButton] = [
  { customId: `${QUESTION_BUTTON_PREFIX}accept`, label: "승인", style: "success" },
  { customId: `${QUESTION_BUTTON_PREFIX}decline`, label: "거절", style: "danger" },
];

export interface DiscordQuestionRouterOptions {
  readonly ownerId: string;
  readonly sendQuestion: (
    origin: DiscordQuestionOrigin,
    content: string,
    buttons?: readonly DiscordQuestionButton[],
  ) => Promise<{ id: string }>;
  readonly clearQuestionControls?: (channelId: string, messageId: string) => Promise<void>;
  readonly timeoutMs?: number;
}

interface PendingQuestion {
  readonly threadId: string;
  readonly key: string;
  cardKey?: string;
  card?: DiscordQuestionOrigin;
  readonly confirmation: boolean;
  readonly buttons?: readonly DiscordQuestionButton[];
  readonly answer: (content: string) => boolean;
  readonly cancel: () => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

function requestKey(id: RequestId): string {
  return `${typeof id}:${id}`;
}

function cardKey(channelId: string, messageId: string): string {
  return `${channelId}:${messageId}`;
}

function publicText(text: string, maximum: number): string {
  return redactDiscordSecrets(text, { maxOutputLength: maximum }).replace(LINK, "[링크 생략]");
}

function safeAnswer(value: string, allowEmpty = false): boolean {
  return (
    (allowEmpty || value.trim().length > 0) &&
    value.length <= MAX_FIELD_LENGTH &&
    redactDiscordSecrets(value) === value &&
    value.replace(LINK, "") === value
  );
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  if (Object.keys(value).some((key) => UNSAFE_KEYS.has(key))) return undefined;
  return value as Record<string, unknown>;
}

function parseObject(content: string): Record<string, unknown> | undefined {
  try {
    const fenced = /^```(?:json)?[^\S\r\n]*\r?\n([\s\S]*?)\r?\n```$/iu.exec(content);
    return objectValue(JSON.parse(fenced?.[1] ?? content));
  } catch {
    return undefined;
  }
}

type InputQuestion = ToolRequestUserInputParams["questions"][number];

function safeQuestions(questions: readonly InputQuestion[]): boolean {
  return (
    questions.length > 0 &&
    questions.length <= 3 &&
    new Set(questions.map((question) => question.id)).size === questions.length &&
    questions.every(
      ({ header, id, question, isSecret, options }) =>
        !isSecret &&
        !UNSAFE_KEYS.has(id) &&
        !SECRET_FIELD.test(`${id} ${header} ${question}`) &&
        (options?.length ?? 0) <= 12 &&
        (options?.every(
          (option) => safeAnswer(option.label) && publicText(option.label, 240) === option.label,
        ) ??
          true),
    )
  );
}

function questionText(questions: readonly InputQuestion[]): string {
  const first = questions[0];
  const example = Object.fromEntries(questions.map((_, index) => [String(index + 1), "답변"]));
  const instructions =
    questions.length > 1
      ? `이 메시지에 답장으로 \`${JSON.stringify(example)}\` 형식의 JSON을 보내 주세요. 선택형은 번호를 입력할 수 있습니다.`
      : first?.options?.length
        ? "이 메시지에 답장으로 선택 번호를 보내 주세요."
        : "이 메시지에 텍스트로 답장해 주세요.";
  const lines = [instructions, "취소하려면 `취소`라고 답장하세요."];
  for (const [index, question] of questions.entries()) {
    lines.push(`\n${index + 1}. ${publicText(question.question, 400)}`);
    question.options?.forEach((option, optionIndex) => {
      lines.push(
        `  ${optionIndex + 1}. ${option.label}${option.description ? ` — ${publicText(option.description, 150)}` : ""}`,
      );
    });
    if (question.isOther && question.options?.length)
      lines.push("  기타 답변은 텍스트로 입력하세요.");
  }
  return lines.join("\n");
}

function questionAnswer(question: InputQuestion, input: unknown): string | undefined {
  if (typeof input !== "string" && typeof input !== "number") return undefined;
  const text = String(input).trim();
  const options = question.options ?? [];
  if (/^[1-9][0-9]*$/u.test(text)) {
    const selected = options[Number(text) - 1];
    if (selected !== undefined) return selected.label;
  }
  const exact = options.find((option) => option.label === text);
  if (exact !== undefined) return exact.label;
  return (options.length === 0 || question.isOther === true) && safeAnswer(text) ? text : undefined;
}

function parseAnswers(
  questions: readonly InputQuestion[],
  content: string,
): ToolRequestUserInputResult | undefined {
  const object = questions.length === 1 ? undefined : parseObject(content);
  if (
    questions.length !== 1 &&
    (object === undefined || Object.keys(object).length !== questions.length)
  ) {
    return undefined;
  }
  const answers: Array<[string, { answers: string[] }]> = [];
  for (const [index, question] of questions.entries()) {
    const answer = questionAnswer(
      question,
      object === undefined ? content : object[String(index + 1)],
    );
    if (answer === undefined) return undefined;
    answers.push([question.id, { answers: [answer] }]);
  }
  return { answers: Object.fromEntries(answers) };
}

type Scalar = string | number | boolean;
type ScalarType = "string" | "number" | "integer" | "boolean";

interface FormField {
  readonly key: string;
  readonly type: ScalarType;
  readonly description: string;
  readonly required: boolean;
  readonly choices?: readonly Scalar[];
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minimum?: number;
  readonly maximum?: number;
}

function matchesType(value: unknown, type: ScalarType): value is Scalar {
  if (type === "integer") return Number.isSafeInteger(value);
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  return typeof value === type;
}

function numberConstraint(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function formField(key: string, value: unknown, required: boolean): FormField | undefined {
  const schema = objectValue(value);
  if (
    schema === undefined ||
    !/^[A-Za-z0-9_.-]{1,64}$/u.test(key) ||
    Object.keys(schema).some(
      (part) =>
        ![
          "type",
          "title",
          "description",
          "default",
          "format",
          "minLength",
          "maxLength",
          "minimum",
          "maximum",
          "enum",
          "oneOf",
        ].includes(part),
    ) ||
    (schema.format != null && schema.format !== "")
  )
    return undefined;

  const title = typeof schema.title === "string" ? schema.title : "";
  const description = typeof schema.description === "string" ? schema.description : "";
  if (SECRET_FIELD.test(`${key} ${title} ${description}`)) return undefined;
  const type = schema.type;
  if (type !== "string" && type !== "number" && type !== "integer" && type !== "boolean") {
    return undefined;
  }
  if (schema.enum !== undefined && schema.oneOf !== undefined) return undefined;
  let choices: unknown = schema.enum;
  if (schema.oneOf !== undefined) {
    if (!Array.isArray(schema.oneOf)) return undefined;
    choices = schema.oneOf.map((choice) => {
      const item = objectValue(choice);
      if (
        item === undefined ||
        Object.keys(item).some((part) => !["const", "title"].includes(part))
      ) {
        return undefined;
      }
      return item.const;
    });
  }
  let allowed: Scalar[] | undefined;
  if (choices !== undefined) {
    if (!Array.isArray(choices) || choices.length === 0 || choices.length > 10) return undefined;
    allowed = [];
    for (const choice of choices) {
      if (!matchesType(choice, type) || (typeof choice === "string" && !safeAnswer(choice))) {
        return undefined;
      }
      allowed.push(choice);
    }
  }
  const minLength = numberConstraint(schema.minLength);
  const maxLength = numberConstraint(schema.maxLength);
  const minimum = numberConstraint(schema.minimum);
  const maximum = numberConstraint(schema.maximum);
  if (
    (schema.minLength != null &&
      (type !== "string" ||
        minLength === undefined ||
        !Number.isSafeInteger(minLength) ||
        minLength < 0)) ||
    (schema.maxLength != null &&
      (type !== "string" ||
        maxLength === undefined ||
        !Number.isSafeInteger(maxLength) ||
        maxLength < 0)) ||
    (schema.minimum != null &&
      (minimum === undefined || (type !== "number" && type !== "integer"))) ||
    (schema.maximum != null && (maximum === undefined || (type !== "number" && type !== "integer")))
  )
    return undefined;
  return {
    key,
    type,
    required,
    description: publicText(description || title, 160),
    ...(allowed === undefined ? {} : { choices: allowed }),
    ...(minLength === undefined ? {} : { minLength }),
    ...(maxLength === undefined ? {} : { maxLength }),
    ...(minimum === undefined ? {} : { minimum }),
    ...(maximum === undefined ? {} : { maximum }),
  };
}

function formFields(value: unknown): FormField[] | undefined {
  const schema = objectValue(value);
  if (
    schema?.type !== "object" ||
    Object.keys(schema).some(
      (key) =>
        ![
          "type",
          "$schema",
          "required",
          "properties",
          "additionalProperties",
          "title",
          "description",
        ].includes(key),
    )
  )
    return undefined;
  const fields = objectValue(schema.properties);
  if (fields === undefined || Object.keys(fields).length > 8) {
    return undefined;
  }
  const required = schema.required ?? [];
  if (
    !Array.isArray(required) ||
    required.some((key) => typeof key !== "string" || !Object.hasOwn(fields, key))
  ) {
    return undefined;
  }
  const result: FormField[] = [];
  for (const [key, property] of Object.entries(fields)) {
    const field = formField(key, property, required.includes(key));
    if (field === undefined) return undefined;
    result.push(field);
  }
  return result;
}

interface AppPersistence {
  readonly app: string;
  readonly scopes: readonly ("session" | "always")[];
  readonly subtitle?: string;
}

function appPersistence(params: McpServerElicitationRequestParams): AppPersistence | undefined {
  const meta = objectValue(params._meta);
  const app = objectValue(meta?.tool_params)?.app;
  if (
    meta?.codex_approval_kind !== "mcp_tool_call" ||
    meta.connector_id !== "computer-use" ||
    typeof app !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/u.test(app) ||
    !Array.isArray(meta.persist) ||
    meta.persist.length === 0 ||
    meta.persist.length > 2 ||
    meta.persist.some((scope) => scope !== "session" && scope !== "always")
  )
    return undefined;
  const subtitle = meta.subtitle;
  if (subtitle != null && (typeof subtitle !== "string" || publicText(subtitle, 400) !== subtitle))
    return undefined;
  return {
    app,
    scopes: [...new Set(meta.persist as ("session" | "always")[])],
    ...(typeof subtitle === "string" ? { subtitle } : {}),
  };
}

function confirmationButtons(persistence?: AppPersistence): readonly DiscordQuestionButton[] {
  if (persistence === undefined) return CONFIRMATION_BUTTONS;
  return [
    CONFIRMATION_BUTTONS[0],
    ...persistence.scopes.map(
      (scope): DiscordQuestionButton => ({
        customId: `${QUESTION_BUTTON_PREFIX}${scope}`,
        label: scope === "always" ? "항상 허용(이 앱)" : "이 세션 동안 허용",
        style: "secondary",
      }),
    ),
    CONFIRMATION_BUTTONS[1],
  ];
}

function formText(
  intro: string,
  fields: readonly FormField[],
  persistence?: AppPersistence,
): string {
  if (fields.length === 0) {
    return [
      publicText(intro, 400),
      ...(persistence === undefined
        ? []
        : [
            `허용 대상 앱: ${persistence.app}`,
            ...(persistence.subtitle ? [persistence.subtitle] : []),
            ...(persistence.scopes.includes("session")
              ? ["이 세션 동안 허용: 현재 Computer Use 세션에서 이 앱 사용을 허용합니다."]
              : []),
            ...(persistence.scopes.includes("always")
              ? [
                  "항상 허용(이 앱): Computer Use가 이 앱의 사용 승인을 저장합니다. ChatGPT의 Computer Use 설정에서 해제할 수 있습니다.",
                ]
              : []),
          ]),
      persistence === undefined
        ? "아래 `승인` 또는 `거절` 버튼을 눌러 주세요. 이 메시지에 같은 말로 답장해도 됩니다."
        : "아래에서 허용 범위를 선택하거나 `거절`을 눌러 주세요.",
      "취소하려면 `취소`라고 답장하세요.",
    ].join("\n");
  }
  return [
    publicText(intro, 400),
    "이 메시지에 답장으로 아래 항목의 값을 담은 JSON을 보내 주세요. 취소하려면 `취소`라고 답장하세요.",
    ...fields.map((field) => {
      const choices =
        field.choices === undefined
          ? ""
          : ` (${field.choices.map((value) => JSON.stringify(value)).join(", ")})`;
      return `- ${field.key} · ${field.type}${field.required ? " · 필수" : ""}${choices}${field.description ? ` — ${field.description}` : ""}`;
    }),
  ].join("\n");
}

function formValue(field: FormField, value: unknown): value is Scalar {
  if (!matchesType(value, field.type)) return false;
  if (field.choices !== undefined && !field.choices.includes(value)) return false;
  if (typeof value === "string") {
    return (
      safeAnswer(value, true) &&
      (field.minLength === undefined || Array.from(value).length >= field.minLength) &&
      (field.maxLength === undefined || Array.from(value).length <= field.maxLength)
    );
  }
  if (typeof value === "number") {
    return (
      (field.minimum === undefined || value >= field.minimum) &&
      (field.maximum === undefined || value <= field.maximum)
    );
  }
  return true;
}

function parseForm(
  fields: readonly FormField[],
  content: string,
  persistence?: AppPersistence,
): McpServerElicitationResult | undefined {
  if (fields.length === 0) {
    const persist =
      content === "이 세션 동안 허용" ? "session" : content === "항상 허용" ? "always" : undefined;
    if (persist !== undefined && persistence?.scopes.includes(persist))
      return { action: "accept", content: {}, _meta: { persist } };
    if (content === "승인") return { action: "accept", content: {} };
    if (content === "거절") return { action: "decline", content: null };
    return undefined;
  }
  const object = parseObject(content);
  if (
    object === undefined ||
    Object.keys(object).some((key) => !fields.some((field) => field.key === key))
  ) {
    return undefined;
  }
  const values: Array<[string, Scalar]> = [];
  for (const field of fields) {
    if (!Object.hasOwn(object, field.key) && !field.required) continue;
    const value = object[field.key];
    if (!formValue(field, value)) return undefined;
    values.push([field.key, value]);
  }
  return { action: "accept", content: Object.fromEntries(values) };
}

export class DiscordQuestionRouter {
  private readonly pending = new Map<string, PendingQuestion>();
  private readonly cards = new Map<string, PendingQuestion>();
  private readonly closedCards = new Set<string>();
  private readonly timeoutMs: number;

  constructor(private readonly options: DiscordQuestionRouterOptions) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (
      !Number.isSafeInteger(this.timeoutMs) ||
      this.timeoutMs <= 0 ||
      this.timeoutMs > 2_147_483_647
    ) {
      throw new Error("Invalid Discord question timeout");
    }
  }

  requestUserInput(
    id: RequestId,
    params: ToolRequestUserInputParams,
    origin?: DiscordQuestionOrigin,
  ): Promise<ToolRequestUserInputResult> {
    if (!safeQuestions(params.questions)) return Promise.resolve(CANCELLED_QUESTION);
    const timeout =
      params.isBlocking || params.autoResolutionMs == null
        ? this.timeoutMs
        : Math.min(this.timeoutMs, params.autoResolutionMs);
    return this.ask(
      id,
      params.threadId,
      origin,
      questionText(params.questions),
      timeout,
      (content) => parseAnswers(params.questions, content),
      CANCELLED_QUESTION,
    );
  }

  requestElicitation(
    id: RequestId,
    params: McpServerElicitationRequestParams,
    origin?: DiscordQuestionOrigin,
  ): Promise<McpServerElicitationResult> {
    if (params.mode === "url" || params.mode === "openai/userVerification") {
      return Promise.resolve(CANCELLED_FORM);
    }
    const fields = formFields(params.requestedSchema);
    if (fields === undefined) return Promise.resolve(CANCELLED_FORM);
    if (
      fields.length === 0 &&
      (SECRET_FIELD.test(params.message) || publicText(params.message, 400) !== params.message)
    ) {
      return Promise.resolve(CANCELLED_FORM);
    }
    const persistence = fields.length === 0 ? appPersistence(params) : undefined;
    return this.ask(
      id,
      params.threadId,
      origin,
      formText(params.message, fields, persistence),
      this.timeoutMs,
      (content) => parseForm(fields, content, persistence),
      CANCELLED_FORM,
      fields.length === 0,
      fields.length === 0 ? confirmationButtons(persistence) : undefined,
    );
  }

  handleButton(reply: DiscordQuestionButtonReply): string | undefined {
    const content =
      reply.customId === `${QUESTION_BUTTON_PREFIX}accept`
        ? "승인"
        : reply.customId === `${QUESTION_BUTTON_PREFIX}session`
          ? "이 세션 동안 허용"
          : reply.customId === `${QUESTION_BUTTON_PREFIX}always`
            ? "항상 허용"
            : reply.customId === `${QUESTION_BUTTON_PREFIX}decline`
              ? "거절"
              : undefined;
    if (content === undefined) return undefined;
    const key = cardKey(reply.channelId, reply.messageId);
    const pending = this.cards.get(key);
    if (pending === undefined) {
      return this.closedCards.has(key) ? "이미 종료된 질문입니다." : undefined;
    }
    if (
      !pending.confirmation ||
      !pending.buttons?.some((button) => button.customId === reply.customId)
    )
      return undefined;
    return this.handleReply({
      channelId: reply.channelId,
      replyToMessageId: reply.messageId,
      authorId: reply.authorId,
      ...(reply.currentOwnerId === undefined ? {} : { currentOwnerId: reply.currentOwnerId }),
      content,
    });
  }

  handleReply(reply: DiscordQuestionReply): string | undefined {
    const key = cardKey(reply.channelId, reply.replyToMessageId);
    const pending = this.cards.get(key);
    if (pending === undefined) {
      return this.closedCards.has(key) ? "이미 종료된 질문입니다." : undefined;
    }
    if (
      reply.authorId !== this.options.ownerId ||
      (reply.currentOwnerId !== undefined && reply.authorId !== reply.currentOwnerId)
    ) {
      return "봇 소유자만 이 질문에 답변할 수 있습니다.";
    }
    const answer = reply.content.trim();
    if (answer === "취소") {
      this.finish(pending, true);
      return "질문을 취소했습니다.";
    }
    if (answer.length === 0 || answer.length > MAX_REPLY_LENGTH || !pending.answer(answer)) {
      return "답변을 전달하지 못했습니다. 질문에 표시된 형식에 맞춰 다시 답장하거나 취소해 주세요.";
    }
    this.finish(pending, false);
    return "답변을 접수했습니다.";
  }

  resolve(threadId: string, id: RequestId): void {
    const pending = this.pending.get(requestKey(id));
    if (pending?.threadId === threadId) this.finish(pending, true);
  }

  cancelAll(): void {
    for (const pending of this.pending.values()) this.finish(pending, true);
  }

  private ask<Result>(
    id: RequestId,
    threadId: string,
    origin: DiscordQuestionOrigin | undefined,
    content: string,
    timeoutMs: number,
    parse: (content: string) => Result | undefined,
    cancelled: Result,
    confirmation = false,
    buttons?: readonly DiscordQuestionButton[],
  ): Promise<Result> {
    const key = requestKey(id);
    if (
      origin === undefined ||
      content.length > MAX_PROMPT_LENGTH ||
      timeoutMs <= 0 ||
      this.pending.size >= MAX_PENDING_QUESTIONS ||
      this.pending.has(key)
    )
      return Promise.resolve(cancelled);
    return new Promise((resolve) => {
      const pending: PendingQuestion = {
        key,
        threadId,
        confirmation,
        ...(buttons === undefined ? {} : { buttons }),
        answer: (text) => {
          const response = parse(text);
          if (response === undefined) return false;
          resolve(response);
          return true;
        },
        cancel: () => resolve(cancelled),
        timer: setTimeout(() => this.finish(pending, true), timeoutMs),
      };
      this.pending.set(key, pending);
      void this.publish(pending, origin, content);
    });
  }

  private async publish(
    pending: PendingQuestion,
    origin: DiscordQuestionOrigin,
    content: string,
  ): Promise<void> {
    try {
      const receipt = await (pending.confirmation
        ? this.options.sendQuestion(origin, content, pending.buttons)
        : this.options.sendQuestion(origin, content));
      const key = cardKey(origin.channelId, receipt.id);
      pending.card = { channelId: origin.channelId, messageId: receipt.id };
      if (this.pending.get(pending.key) !== pending) {
        this.remember(key);
        this.clearControls(pending);
        return;
      }
      pending.cardKey = key;
      this.cards.set(key, pending);
    } catch {
      this.finish(pending, true);
    }
  }

  private finish(pending: PendingQuestion, cancel: boolean): void {
    if (this.pending.get(pending.key) !== pending) return;
    this.pending.delete(pending.key);
    clearTimeout(pending.timer);
    if (pending.cardKey !== undefined) {
      this.cards.delete(pending.cardKey);
      this.remember(pending.cardKey);
    }
    if (cancel) pending.cancel();
    this.clearControls(pending);
  }

  private clearControls(pending: PendingQuestion): void {
    if (!pending.confirmation || pending.card === undefined) return;
    const { channelId, messageId } = pending.card;
    void this.options.clearQuestionControls?.(channelId, messageId).catch(() => undefined);
  }

  private remember(key: string): void {
    this.closedCards.add(key);
    if (this.closedCards.size <= MAX_REMEMBERED_CARDS) return;
    const oldest = this.closedCards.values().next().value;
    if (oldest !== undefined) this.closedCards.delete(oldest);
  }
}
