#!/usr/bin/env bash
set -euo pipefail

if [[ "${1:-}" == "--help" ]]; then
  echo "Usage: bash scripts/test-workflow-manual.sh [test-project-directory]"
  echo "Defaults to the current directory. Checks the installed NexPath hooks and opens Claude Code."
  exit 0
fi

repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
project_root="$(cd -- "${1:-.}" && pwd -P)"
cli="$repo_root/dist/cli/index.js"

if [[ ! -f "$cli" ]]; then
  echo "Build this checkout first: npm run prebuild && npm run build --ignore-scripts" >&2
  exit 1
fi

if ! command -v claude >/dev/null; then
  echo "Claude Code (claude) is not on PATH." >&2
  exit 1
fi

node --input-type=module - "$cli" <<'NODE'
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const cli = process.argv[2];
const path = join(homedir(), '.claude', 'settings.json');
try {
  const { hooks } = JSON.parse(readFileSync(path, 'utf8'));
  for (const [event, verb] of [['UserPromptSubmit', 'auto'], ['Stop', 'stop']]) {
    const prefix = `node "${cli}" ${verb} --db `;
    if (!hooks?.[event]?.some((group) => group.hooks?.some((hook) => hook.command?.startsWith(prefix)))) {
      throw new Error(`${event} does not point to this build`);
    }
  }
} catch (error) {
  console.error(`Cannot verify NexPath hooks: ${error.message}`);
  console.error('Run the local NexPath installer from the test project, then retry.');
  process.exitCode = 1;
}
NODE

cd -- "$project_root"
printf 'Test project: %s\n\n' "$project_root"
node "$cli" workflow show

cat <<'CHECKLIST'

Manual workflow test
1. In Claude Code, send:
   Plan a small Node.js CLI with one test. Do not edit files yet.
2. In the NexPath prompt-enhancement popup, press Ctrl+T and save
   Strictness level 2. In the separate Workflow Orchestration banner,
   choose Compare within six seconds, then Agree. Check that Claude
   shows the topic overview. Try "expand Testing" and "collapse".
3. In the next prompt-enhancement popup, save Level 4. On an eligible
   Stop, review and agree to the new guidance. Check that Claude shows
   the exact current step and a repo-specific suggestion, then asks you
   to confirm or skip.
4. Save Level 1 and send another prompt. Verify there is no Workflow
   Orchestration banner.

If another NexPath popup takes priority, try the next eligible Stop.
If the existing workflow has no Testing steps, expand another non-empty topic.
CHECKLIST

read -r -p "Open a new Claude Code session here? [y/N] " answer || exit 0
case "$answer" in
  y|Y|yes|YES) exec claude ;;
esac
