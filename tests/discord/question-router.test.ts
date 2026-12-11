import { afterEach, describe, expect, it, vi } from "vitest";
import { DiscordQuestionRouter } from "../../src/discord/question-router.js";

const origin = { channelId: "100000000000000001", messageId: "100000000000000002" };
const promptId = "100000000000000003";
const ownerId = "100000000000000004";
const regionQuestion = {
  id: "region",
  header: "Region",
  question: "Where should we deploy?",
  options: [
    { label: "Seoul", description: "Primary" },
    { label: "Tokyo", description: "Backup" },
  ],
};
const params = {
  threadId: "thread",
  turnId: "turn",
  itemId: "item",
  isBlocking: true,
  questions: [regionQuestion],
};

function setup() {
  const sendQuestion = vi.fn(async () => ({ id: promptId }));
  return { sendQuestion, router: new DiscordQuestionRouter({ ownerId, sendQuestion }) };
}

const reply = (content: string) => ({
  channelId: origin.channelId,
  replyToMessageId: promptId,
  authorId: ownerId,
  content,
});

afterEach(() => vi.useRealTimers());

describe("Discord question router", () => {
  it("routes the choice to the originating conversation and sends the original option label", async () => {
    const { router, sendQuestion } = setup();
    const response = router.requestUserInput(1, params, origin);
    await vi.waitFor(() => expect(sendQuestion).toHaveBeenCalledOnce());
    expect(sendQuestion).toHaveBeenCalledWith(origin, expect.stringContaining("2. Tokyo"));
    expect(router.handleReply({ ...reply("2"), channelId: "100000000000000005" })).toBeUndefined();
    expect(router.handleReply({ ...reply("2"), authorId: "100000000000000005" })).toBeDefined();
    expect(router.handleReply(reply("3"))).toBeDefined();
    expect(router.handleReply(reply("2"))).toBeDefined();
    await expect(response).resolves.toEqual({ answers: { region: { answers: ["Tokyo"] } } });
  });

  it("rejects a formerly configured owner after the live owner changes", async () => {
    const { router, sendQuestion } = setup();
    const response = router.requestUserInput(10, params, origin);
    await vi.waitFor(() => expect(sendQuestion).toHaveBeenCalledOnce());
    expect(
      router.handleReply({
        ...reply("1"),
        currentOwnerId: "100000000000000005",
      }),
    ).toBe("봇 소유자만 이 질문에 답변할 수 있습니다.");
    expect(router.handleReply({ ...reply("2"), currentOwnerId: ownerId })).toBe(
      "답변을 접수했습니다.",
    );
    await expect(response).resolves.toEqual({ answers: { region: { answers: ["Tokyo"] } } });
  });

  it("passes explicit flat form values without granting extra fields", async () => {
    const { router, sendQuestion } = setup();
    const response = router.requestElicitation(
      2,
      {
        serverName: "example",
        threadId: "thread",
        turnId: "turn",
        mode: "form",
        message: "Select scope",
        requestedSchema: {
          type: "object",
          required: ["enabled", "count", "note"],
          properties: {
            enabled: { type: "boolean" },
            count: { type: "integer", minimum: 1 },
            note: { type: "string", minLength: 0 },
          },
        },
      },
      origin,
    );
    await vi.waitFor(() => expect(sendQuestion).toHaveBeenCalledOnce());
    expect(router.handleReply(reply('{"enabled":true,"count":1,"extra":"x"}'))).toBeDefined();
    expect(router.handleReply(reply('{"enabled":true,"count":0,"note":""}'))).toBeDefined();
    expect(
      router.handleReply(reply('```json\n{"enabled":true,"count":2,"note":""}\n```')),
    ).toBeDefined();
    await expect(response).resolves.toEqual({
      action: "accept",
      content: { enabled: true, count: 2, note: "" },
    });
  });

  it.each(["form", "openai/form", "openaiForm"] as const)(
    "delivers a zero-field %s approval and waits for the matching owner's explicit answer",
    async (mode) => {
      const { router, sendQuestion } = setup();
      let resolved = false;
      const response = router.requestElicitation(
        20,
        {
          serverName: "cua_repl",
          threadId: "thread",
          mode,
          message: 'Allow Computer Use to use "Google Chrome"?',
          requestedSchema: { type: "object", properties: {}, required: [] },
        },
        origin,
      );
      void response.then(() => {
        resolved = true;
      });
      try {
        await vi.waitFor(() => expect(sendQuestion).toHaveBeenCalledOnce());
        expect(sendQuestion).toHaveBeenCalledWith(
          origin,
          expect.stringContaining("Google Chrome"),
          expect.any(Array),
        );
        expect(resolved).toBe(false);
        expect(router.handleReply({ ...reply("승인"), authorId: "another-owner" })).toBeDefined();
        expect(
          router.handleReply({ ...reply("승인"), channelId: "another-channel" }),
        ).toBeUndefined();
        expect(router.handleReply(reply("{}"))).toBeDefined();
        await Promise.resolve();
        expect(resolved).toBe(false);
        router.handleReply(reply("승인"));
        await expect(response).resolves.toEqual({ action: "accept", content: {} });
      } finally {
        router.cancelAll();
      }
    },
  );

  it.each(["accept", "decline"] as const)(
    "binds confirmation buttons to the owner and exact card: %s",
    async (action) => {
      const sendQuestion = vi.fn(async (_origin, _text, _buttons) => ({ id: promptId }));
      const clearQuestionControls = vi.fn(async () => undefined);
      const router = new DiscordQuestionRouter({ ownerId, sendQuestion, clearQuestionControls });
      const response = router.requestElicitation(
        25,
        {
          serverName: "cua_repl",
          threadId: "thread",
          mode: "form",
          message: 'Allow Computer Use to use "Google Chrome"?',
          requestedSchema: { type: "object", properties: {} },
        },
        origin,
      );
      let resolved = false;
      void response.then(() => {
        resolved = true;
      });
      try {
        await vi.waitFor(() => expect(sendQuestion).toHaveBeenCalledOnce());
        const buttons = sendQuestion.mock.calls[0]?.[2];
        expect(buttons).toEqual([
          { customId: "codex-question:accept", label: "승인", style: "success" },
          { customId: "codex-question:decline", label: "거절", style: "danger" },
        ]);
        const event = {
          channelId: origin.channelId,
          messageId: promptId,
          authorId: ownerId,
          currentOwnerId: ownerId,
          customId: `codex-question:${action}`,
        };
        router.handleButton({ ...event, authorId: "other" });
        router.handleButton({ ...event, currentOwnerId: "new-owner" });
        router.handleButton({ ...event, channelId: "other" });
        router.handleButton({ ...event, messageId: "other" });
        router.handleButton({ ...event, customId: "codex-question:always" });
        await Promise.resolve();
        expect(resolved).toBe(false);
        router.handleButton(event);
        await expect(response).resolves.toEqual({
          action,
          content: action === "accept" ? {} : null,
        });
        expect(clearQuestionControls).toHaveBeenCalledExactlyOnceWith(origin.channelId, promptId);
        expect(router.handleButton(event)).toBe("이미 종료된 질문입니다.");
      } finally {
        router.cancelAll();
      }
    },
  );

  it("does not use confirmation buttons to answer ordinary questions", async () => {
    const { router, sendQuestion } = setup();
    const response = router.requestUserInput(26, params, origin);
    let resolved = false;
    void response.then(() => {
      resolved = true;
    });
    try {
      await vi.waitFor(() => expect(sendQuestion).toHaveBeenCalledOnce());
      expect(
        router.handleButton({
          channelId: origin.channelId,
          messageId: promptId,
          authorId: ownerId,
          customId: "codex-question:accept",
        }),
      ).toBeUndefined();
      await Promise.resolve();
      expect(resolved).toBe(false);
    } finally {
      router.cancelAll();
    }
  });

  it("returns decline for an explicitly rejected empty confirmation", async () => {
    const { router, sendQuestion } = setup();
    const response = router.requestElicitation(
      21,
      {
        serverName: "cua_repl",
        threadId: "thread",
        mode: "form",
        message: "Allow this app?",
        requestedSchema: { type: "object", properties: {} },
      },
      origin,
    );
    try {
      await vi.waitFor(() => expect(sendQuestion).toHaveBeenCalledOnce());
      router.handleReply(reply("거절"));
      await expect(response).resolves.toEqual({ action: "decline", content: null });
    } finally {
      router.cancelAll();
    }
  });

  it("expires an empty confirmation without granting permission", async () => {
    vi.useFakeTimers();
    const router = new DiscordQuestionRouter({
      ownerId,
      timeoutMs: 100,
      sendQuestion: async () => ({ id: promptId }),
    });
    const response = router.requestElicitation(
      22,
      {
        serverName: "cua_repl",
        threadId: "thread",
        mode: "form",
        message: "Allow this app?",
        requestedSchema: { type: "object", properties: {} },
      },
      origin,
    );
    await vi.advanceTimersByTimeAsync(100);
    await expect(response).resolves.toEqual({ action: "cancel", content: null });
    expect(router.handleReply(reply("승인"))).toBe("이미 종료된 질문입니다.");
    expect(
      router.handleButton({
        channelId: origin.channelId,
        messageId: promptId,
        authorId: ownerId,
        customId: "codex-question:accept",
      }),
    ).toBe("이미 종료된 질문입니다.");
  });

  it("keeps malformed and credential-like empty forms closed", async () => {
    const { router, sendQuestion } = setup();
    for (const [message, requestedSchema] of [
      ["Allow app?", { type: "object", properties: {}, required: ["missing"] }],
      ["Allow app?", { type: "object", properties: {}, anyOf: [] }],
      ["Enter your password", { type: "object", properties: {} }],
    ] as const) {
      await expect(
        router.requestElicitation(
          23,
          {
            serverName: "example",
            threadId: "thread",
            mode: "form",
            message,
            requestedSchema,
          },
          origin,
        ),
      ).resolves.toEqual({ action: "cancel", content: null });
    }
    expect(sendQuestion).not.toHaveBeenCalled();
  });

  it("does not accept a confirmation whose scope would be hidden or truncated", async () => {
    const { router, sendQuestion } = setup();
    for (const message of ["Approve https://example.com/action", "x".repeat(401)]) {
      const response = router.requestElicitation(
        24,
        {
          serverName: "example",
          threadId: "thread",
          mode: "form",
          message,
          requestedSchema: { type: "object", properties: {} },
        },
        origin,
      );
      try {
        expect(sendQuestion).not.toHaveBeenCalled();
        await expect(response).resolves.toEqual({ action: "cancel", content: null });
      } finally {
        router.cancelAll();
      }
    }
  });

  it("cancels secret questions, credential forms, and external login flows without posting", async () => {
    const { router, sendQuestion } = setup();
    await expect(
      router.requestUserInput(
        3,
        {
          ...params,
          questions: [{ ...regionQuestion, isSecret: true }],
        },
        origin,
      ),
    ).resolves.toEqual({ answers: {} });
    await expect(
      router.requestElicitation(
        4,
        {
          serverName: "example",
          threadId: "thread",
          mode: "form",
          message: "Enter credentials",
          requestedSchema: { type: "object", properties: { password: { type: "string" } } },
        },
        origin,
      ),
    ).resolves.toEqual({ action: "cancel", content: null });
    await expect(
      router.requestElicitation(
        5,
        {
          serverName: "example",
          threadId: "thread",
          mode: "url",
          message: "Sign in",
          url: "https://example.com/private",
          elicitationId: "id",
        },
        origin,
      ),
    ).resolves.toEqual({ action: "cancel", content: null });
    expect(sendQuestion).not.toHaveBeenCalled();
  });

  it("cancels only the matching thread's pending request when Codex resolves it", async () => {
    const { router, sendQuestion } = setup();
    const response = router.requestUserInput(6, params, origin);
    await vi.waitFor(() => expect(sendQuestion).toHaveBeenCalledOnce());
    router.resolve("another-thread", 6);
    router.resolve("thread", 6);
    await expect(response).resolves.toEqual({ answers: {} });
    expect(router.handleReply(reply("1"))).toBeDefined();
  });

  it("remembers cards published after their request was cancelled", async () => {
    let publish!: (receipt: { id: string }) => void;
    const sent = new Promise<{ id: string }>((resolve) => {
      publish = resolve;
    });
    const router = new DiscordQuestionRouter({ ownerId, sendQuestion: async () => sent });
    const response = router.requestUserInput(8, params, origin);
    router.resolve("thread", 8);
    await expect(response).resolves.toEqual({ answers: {} });

    publish({ id: promptId });
    await vi.waitFor(() => expect(router.handleReply(reply("1"))).toBe("이미 종료된 질문입니다."));
  });

  it("expires an unanswered card and makes a late reply a no-op", async () => {
    vi.useFakeTimers();
    const router = new DiscordQuestionRouter({
      ownerId,
      sendQuestion: async () => ({ id: promptId }),
      timeoutMs: 100,
    });
    const response = router.requestUserInput(9, params, origin);
    await vi.advanceTimersByTimeAsync(100);
    await expect(response).resolves.toEqual({ answers: {} });
    expect(router.handleReply(reply("1"))).toBe("이미 종료된 질문입니다.");
  });

  it("removes links from public cards and rejects replies containing known credentials", async () => {
    const { router, sendQuestion } = setup();
    const response = router.requestUserInput(
      7,
      {
        ...params,
        questions: [
          { id: "reason", header: "Reason", question: "Reason (https://example.com/private)?" },
        ],
      },
      origin,
    );
    await vi.waitFor(() => expect(sendQuestion).toHaveBeenCalledOnce());
    expect(JSON.stringify(sendQuestion.mock.calls)).not.toContain("https://example.com/private");
    expect(router.handleReply(reply("token=private-value"))).toBeDefined();
    expect(router.handleReply(reply("A regular response"))).toBeDefined();
    await expect(response).resolves.toEqual({
      answers: { reason: { answers: ["A regular response"] } },
    });
  });
});
