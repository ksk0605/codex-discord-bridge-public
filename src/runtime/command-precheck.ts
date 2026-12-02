// Shell checks that run before an owner approval button is posted for a denied command
// (assistant hub #1898, owner-approved). A button spent on a command that cannot work wastes
// the owner's approval: on 2026-12-01 a bot assigned zsh's `path` array, which wiped PATH, so the
// approved command failed with "command not found: git". Nothing here runs the command itself:
// zsh only parses (`-n`, and the `(z)` word splitter) so the check has no side effects.
import { spawnSync } from "node:child_process";

const ZSH = "/bin/zsh";
const TIMEOUT_MS = 3_000;
const MAX_DEPTH = 4;
// zsh parameters whose assignment silently breaks the rest of the command. `path` is tied to
// PATH, `status`/`pipestatus`/`argv` are special and read-only or positional, HOME shadowing
// sends every `~` elsewhere.
const RESERVED = [
  "path",
  "cdpath",
  "fpath",
  "manpath",
  "module_path",
  "mailpath",
  "psvar",
  "status",
  "pipestatus",
  "argv",
  "HOME",
];
const NAMES = RESERVED.join("|");
// Command position: start of line, after ; & | ( ) { } or then/do/else while/until/if, after other VAR=value words.
const AT = String.raw`(?:^|[;&|(){}]|\b(?:then|do|else|while|until|if|time|exec|env|!)\s)[ \t]*(?:[A-Za-z_][A-Za-z0-9_]*=\S*[ \t]+)*`;
const ASSIGN = new RegExp(
  String.raw`${AT}(?:(?:local|typeset|declare|readonly|export|integer|float)\s+(?:-\w+\s+)*)?(${NAMES})(?:\[[^\]\s]*\])?\+?=`,
  "m",
);
const DECLARE = new RegExp(
  String.raw`${AT}(?:local|typeset|declare|readonly|integer|float)\s+(?:-\w+\s+)*(${NAMES})(?=[\s;&|)]|$)`,
  "m",
);
const FOR_LOOP = new RegExp(String.raw`${AT}for\s+(${NAMES})\s+(?:in\b|\()`, "m");
const READ = new RegExp(
  String.raw`${AT}read\s+(?:-\w+\s+)*(?:\w+\s+)*(${NAMES})(?=[\s;&|)]|$)`,
  "m",
);

function zsh(
  args: string[],
  input?: string,
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(ZSH, ["-f", ...args], {
    encoding: "utf8",
    timeout: TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
    ...(input === undefined ? {} : { input }),
    env: { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" },
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

// Split a command line into words with zsh's own parser and remove one level of quoting.
function words(command: string): string[] | undefined {
  // biome-ignore lint/suspicious/noTemplateCurlyInString: zsh parameter expansion, not JS.
  const r = zsh(["-c", 'print -rN -- "${(@Q)${(z)1}}"', "precheck", command]);
  if (r.status !== 0) return undefined;
  return r.stdout.split("\0").filter((w, i, all) => i < all.length - 1 || w !== "");
}

// `/bin/zsh -lc '<script>'` (possibly nested) → the script the shell would run.
function innerScripts(command: string, depth = 0): string[] {
  if (depth >= MAX_DEPTH) return [command];
  const w = words(command);
  if (w === undefined || w.length !== 3) return [command];
  const [program, flag, script] = w as [string, string, string];
  if (!/(?:^|\/)(?:zsh|bash|sh)$/.test(program) || !/^-[a-z]*c[a-z]*$/.test(flag)) return [command];
  return [command, ...innerScripts(script, depth + 1)];
}

// Heredoc bodies and quoted strings are data (often Python or SQL), not shell assignments.
function shellOnly(script: string): string {
  return script
    .replace(
      /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[^\n]*\n[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g,
      "<<HEREDOC",
    )
    .replace(/'[^']*'/g, "''")
    .replace(/"(?:[^"\\]|\\[\s\S])*"/g, '""')
    .replace(/(^|\s)#[^\n]*/g, "$1");
}

export function precheckCommand(command: string): string[] {
  if (command.trim() === "") return [];
  const issues: string[] = [];
  const scripts = innerScripts(command);
  for (const script of scripts) {
    const syntax = zsh(["-n", "-c", script]);
    if (syntax.status !== 0) {
      const why =
        syntax.stderr
          .trim()
          .split("\n")[0]
          ?.replace(/^.*?:\s*/, "") ?? "";
      issues.push(
        syntax.status === null
          ? "셸 문법 검사를 끝내지 못했어요"
          : `셸 문법 오류: ${why.slice(0, 160)}`,
      );
      break;
    }
  }
  const inner = scripts.at(-1) ?? command;
  const plain = shellOnly(inner);
  for (const [pattern, label] of [
    [ASSIGN, "zsh 예약 변수에 값을 넣어요"],
    [DECLARE, "zsh 예약 변수를 지역 변수로 선언해요"],
    [FOR_LOOP, "zsh 예약 변수를 반복 변수로 써요"],
    [READ, "zsh 예약 변수로 read 해요"],
  ] as const) {
    const m = pattern.exec(plain);
    if (m?.[1] !== undefined) {
      const hint = m[1] === "path" ? " (path는 PATH와 묶여 있어 git 등 명령을 못 찾게 돼요)" : "";
      issues.push(`${label}: ${m[1]}${hint}`);
    }
  }
  return [...new Set(issues)];
}
