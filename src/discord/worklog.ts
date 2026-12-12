import { readFile } from "node:fs/promises";
import { z } from "zod";
import { AtomicJsonStore } from "../storage/atomic-json.js";

const id = z.string().regex(/^\d{17,20}$/);
const schema = z
  .object({
    parentChannelId: id,
    threadId: id,
    enabled: z.boolean().default(true),
  })
  .refine((value) => value.parentChannelId !== value.threadId);

export type FixedProgressThread = z.input<typeof schema>;

export async function loadWorklog(filePath: string) {
  try {
    return schema.parse(JSON.parse(await readFile(filePath, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error("Invalid fixed progress thread configuration.");
  }
}

export async function saveWorklog(filePath: string, next: z.output<typeof schema>) {
  const store = new AtomicJsonStore({
    filePath,
    schema,
    initialDocument: () => next,
  });
  return store.update((current) => {
    if (current.parentChannelId !== next.parentChannelId || current.threadId !== next.threadId) {
      throw new Error("Work log destination changed. Reload before updating.");
    }
    return next;
  });
}
