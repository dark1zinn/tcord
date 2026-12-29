/**
 * `tcord completions`: scripts that complete commands, options, settings and their values. They
 * hold all words, so completing never starts Tcord.
 */
import { defineCommand } from "citty";
import { setting, SETTING_KEYS } from "../../core/config/settings.ts";
import { type Command, resolved } from "../args.ts";
import { CliError } from "../context.ts";
import { allowedValues } from "./config.ts";

export const SHELLS = ["bash", "zsh", "fish"] as const;
type Shell = (typeof SHELLS)[number];

/** Options before or after any command. Those that take a value are listed apart. */
const OPTIONS = ["--config", "--debug", "--help", "--version"];

/** By the words typed so far, such as `config set`: what can come next. */
export async function nextWords(root: Command): Promise<Map<string, string[]>> {
  const next = new Map<string, string[]>();
  const visit = async (command: Command, path: string): Promise<void> => {
    const commands = (await resolved(command.subCommands)) ?? {};
    const args = Object.entries((await resolved(command.args)) ?? {});
    const options = args.filter(([, { type }]) => type === "boolean").map(([name]) => `--${name}`);
    next.set(path, [...Object.keys(commands), ...options, ...(path ? [] : OPTIONS)]);
    for (const [name, child] of Object.entries(commands)) {
      await visit(await resolved(child), path ? `${path} ${name}` : name);
    }
  };
  await visit(root, "");
  next.set("completions", [...SHELLS]);
  for (const path of ["config get", "config set"]) next.set(path, [...SETTING_KEYS]);
  for (const key of SETTING_KEYS) {
    const definition = setting(key);
    // A range is not a list of words.
    if (definition && definition.kind !== "range") {
      next.set(`config set ${key}`, allowedValues(definition));
    }
  }
  return next;
}

const cases = (next: Map<string, string[]>, row: (path: string, words: string) => string): string =>
  [...next]
    .filter(([, words]) => words.length > 0)
    .map(([path, words]) => row(path, words.join(" ")))
    .join("\n");

const SCRIPTS: Record<Shell, (next: Map<string, string[]>) => string> = {
  bash: (next) => `# bash completion for tcord
_tcord() {
  local current=\${COMP_WORDS[COMP_CWORD]} previous=\${COMP_WORDS[COMP_CWORD-1]} path="" word next="" skip=""
  if [[ $previous == --config ]]; then
    COMPREPLY=($(compgen -f -- "$current"))
    return
  fi
  for word in "\${COMP_WORDS[@]:1:COMP_CWORD-1}"; do
    if [[ $skip ]]; then skip=""
    elif [[ $word == --config ]]; then skip=1
    elif [[ $word != -* ]]; then path+="\${path:+ }$word"
    fi
  done
  case $path in
${cases(next, (path, words) => `    "${path}") next="${words}" ;;`)}
  esac
  COMPREPLY=($(compgen -W "$next" -- "$current"))
}
complete -F _tcord tcord
`,
  zsh: (next) => `#compdef tcord
_tcord() {
  local typed="" word next="" skip=""
  if [[ $words[CURRENT-1] == --config ]]; then
    _files
    return
  fi
  for word in "\${(@)words[2,CURRENT-1]}"; do
    if [[ -n $skip ]]; then skip=""
    elif [[ $word == --config ]]; then skip=1
    elif [[ $word != -* ]]; then typed+="\${typed:+ }$word"
    fi
  done
  case $typed in
${cases(next, (path, words) => `    "${path}") next="${words}" ;;`)}
  esac
  compadd -- \${=next}
}
if [[ $funcstack[1] == _tcord ]]; then _tcord "$@"; else compdef _tcord tcord; fi
`,
  fish: (next) => `# fish completion for tcord
function __tcord_next
    set -l path
    set -l skip
    for word in (commandline -opc)[2..]
        if set -q skip[1]
            set -e skip
        else if test "$word" = --config
            set skip 1
        else if not string match -q -- '-*' $word
            set -a path $word
        end
    end
    switch "$path"
${cases(next, (path, words) => `        case "${path}"\n            string split " " -- "${words}"`)}
    end
end
complete -c tcord -f -a "(__tcord_next)"
complete -c tcord -l config -r -F
`,
};

const isShell = (name: string): name is Shell => (SHELLS as readonly string[]).includes(name);

export const completions = (root: () => Command) =>
  defineCommand({
    meta: { description: `Print completions for ${SHELLS.join(", ")}` },
    args: { shell: { type: "positional", required: true, description: SHELLS.join(", ") } },
    async run({ args }) {
      if (!isShell(args.shell)) {
        throw new CliError(`Unknown shell ${args.shell}. Allowed: ${SHELLS.join(", ")}`, 2);
      }
      console.log(SCRIPTS[args.shell](await nextWords(root())));
    },
  });
