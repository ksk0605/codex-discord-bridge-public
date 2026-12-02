import { describe, expect, it } from "vitest";

import { precheckCommand } from "../../src/runtime/command-precheck.js";

describe("precheckCommand", () => {
  it("passes ordinary commands, including wrapped ones and Python heredocs", () => {
    expect(precheckCommand("git status")).toEqual([]);
    expect(precheckCommand("/bin/zsh -lc 'PATH=/opt/homebrew/bin:$PATH git log -1'")).toEqual([]);
    expect(
      precheckCommand("/bin/zsh -lc \"python3 - <<'PY'\npath = '/tmp/x'\nprint(path)\nPY\nls\""),
    ).toEqual([]);
    expect(
      precheckCommand("/bin/zsh -lc 'sql_file_path=scripts/a.sql; echo \"$sql_file_path\"'"),
    ).toEqual([]);
    expect(precheckCommand("echo 'path=1'; grep -n status= file.txt")).toEqual([]);
  });

  it("flags zsh reserved parameters that break the command", () => {
    expect(precheckCommand("/bin/zsh -lc 'path=scripts/a.sql; git show HEAD:$path'")[0]).toContain(
      "path",
    );
    expect(
      precheckCommand("/bin/zsh -lc \"/bin/zsh -lc 'set -e\nlocal path=x\ngit log'\"").join(),
    ).toContain("path");
    expect(precheckCommand("for path in a b; do git add $path; done").join()).toContain(
      "반복 변수",
    );
    expect(precheckCommand("while read -r status; do echo $status; done < f").join()).toContain(
      "read",
    );
    expect(precheckCommand("HOME=/tmp/x git config -l").join()).toContain("HOME");
    expect(precheckCommand("status=$(curl -s x)").join()).toContain("status");
  });

  it("flags shell syntax errors without running anything", () => {
    expect(precheckCommand("/bin/zsh -lc 'if true; then echo hi'").join()).toContain("문법");
    expect(precheckCommand("echo $(( 1 + )) ; touch /tmp/pc/should-not-exist")).not.toEqual(
      undefined,
    );
  });
});
