type Tab = Readonly<{ id: number; origin: string }>;

export class TabGrant {
  readonly #tab: Tab;
  #revoked = false;

  constructor(
    private readonly taskId: string,
    tab: Tab,
    private readonly expiresAt: number,
  ) {
    this.#tab = { ...tab };
  }

  allows(taskId: string, tab: Tab, now: number): boolean {
    return (
      !this.#revoked &&
      now < this.expiresAt &&
      taskId === this.taskId &&
      tab.id === this.#tab.id &&
      tab.origin === this.#tab.origin
    );
  }

  revoke(): void {
    this.#revoked = true;
  }
}
