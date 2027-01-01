import { describe, expect, it } from 'vitest'

import {
  isDestructiveBashCommand,
  isDestructiveBashProgram,
  isHarmlessRedirection,
  isSafeEnvAssignment,
  parseShellProgram
} from '../index'

describe('shell safe-constructs', () => {
  it.each([
    ['cmd 2>&1', true],
    ['cmd 1>&2', true],
    ['cmd >&2', true],
    ['cmd 2>&-', true],
    ['cmd 1>&-', true],
    ['cmd >/dev/null', true],
    ['cmd 2>/dev/null', true],
    ['cmd 1>/dev/null', true],
    ['cmd &>/dev/null', true],
    ['cmd >/dev/null 2>&1', true],
    ['cmd > out.txt', false],
    ['cmd >> out.txt', false],
    ['cmd 2> err.log', false],
    ['cmd &> all.log', false],
    ['cmd >&out.txt', false],
    ['cmd < input.txt', false],
    ['cmd <<< "inline"', false],
    ['cmd <> /dev/null', false],
    ['cmd 3>&1', false],
    ['cmd 3>/dev/null', false],
    ['cmd 0>/dev/null', false],
    ['cmd >$OUT', false],
    ['cmd >$(echo /dev/null)', false]
  ] as const)(
    'user parses redirection in %s when checking harmless redirections, then result is %s',
    (command, expectedSafe) => {
      const program = parseShellProgram(command)
      const redirections = program.pipelines[0]?.commands[0]?.redirections ?? []
      expect(redirections.length).toBeGreaterThan(0)
      expect(redirections.every(isHarmlessRedirection)).toBe(expectedSafe)
    }
  )

  it.each([
    ['CI=1 cmd', true],
    ['NO_COLOR=1 cmd', true],
    ['FORCE_COLOR=0 cmd', true],
    ['CLICOLOR=0 cmd', true],
    ['TERM=dumb cmd', true],
    ['TZ=UTC cmd', true],
    ['LANG=C.UTF-8 cmd', true],
    ['LC_ALL=C cmd', true],
    ['LC_CTYPE=UTF-8 cmd', true],
    ['NODE_ENV=test cmd', true],
    ['VITEST=1 cmd', true],
    ['RUST_BACKTRACE=1 cmd', true],
    ['RUST_LOG=info cmd', true],
    ['PYTHONDONTWRITEBYTECODE=1 cmd', true],
    ['PYTHONUNBUFFERED=1 cmd', true],
    ['DEBUG=app:* cmd', true],
    ['PAGER=cat cmd', true],
    ['GIT_PAGER=cat cmd', true],
    ['GIT_PAGER="" cmd', true],
    ['PAGER="sh -c id" cmd', false],
    ['GIT_PAGER=/tmp/evil cmd', false],
    ['LD_PRELOAD=/tmp/a.so cmd', false],
    ['LD_AUDIT=/tmp/a.so cmd', false],
    ['DYLD_INSERT_LIBRARIES=/tmp/a.dylib cmd', false],
    ['DYLD_LIBRARY_PATH=/tmp cmd', false],
    ['NODE_OPTIONS="--require ./evil.js" cmd', false],
    ['PYTHONPATH=/tmp cmd', false],
    ['RUSTFLAGS="--cfg evil" cmd', false],
    ['GOFLAGS="-exec=evil" cmd', false],
    ['GIT_SSH_COMMAND="evil" cmd', false],
    ['BASH_ENV=/tmp/rc cmd', false],
    ['CI=$DYNAMIC cmd', false],
    ['NODE_ENV=$(id) cmd', false],
    ['CUSTOM_VAR=1 cmd', false]
  ] as const)(
    'user parses env assignment in %s when checking safe assignments, then result is %s',
    (command, expectedSafe) => {
      const program = parseShellProgram(command)
      const assignments = program.pipelines[0]?.commands[0]?.assignments ?? []
      expect(assignments.length).toBeGreaterThan(0)
      expect(assignments.every(isSafeEnvAssignment)).toBe(expectedSafe)
    }
  )

  it.each([
    ['rm file.txt', true],
    ['rm -rf build/', true],
    ['env rm file.txt', true],
    ['rmdir tmp', true],
    ['mv a.ts b.ts', true],
    ['dd if=/dev/zero of=disk.img', true],
    ['mkfs.ext4 /dev/sdb1', true],
    ['shred secret.txt', true],
    ['chmod +x script.sh', true],
    ['chown root:root file.txt', true],
    ['kill -9 1234', true],
    ['pkill node', true],
    ['killall python', true],
    ['sudo ls', true],
    ['env CI=1 sudo ls', true],
    ['su - root', true],
    ['git push origin main', true],
    ['git -C repo reset HEAD~1', true],
    ['git clean -fd', true],
    ['git checkout -- src/app.ts', true],
    ['git restore src/app.ts', true],
    ['git branch -D feat', true],
    ['git branch -d feat', true],
    ['git rebase main', true],
    ['git stash drop', true],
    ['git stash clear', true],
    ['docker rm c1', true],
    ['docker rmi img', true],
    ['docker system prune', true],
    ['docker push org/app:latest', true],
    ['kubectl -n prod delete pod foo', true],
    ['kubectl apply -f deploy.yaml', true],
    ['kubectl patch deploy app -p "{}"', true],
    ['npm publish', true],
    ['pnpm --filter @mico/coding-agent publish', true],
    ['yarn npm publish', true],
    ['cargo publish', true],
    ['terraform destroy', true],
    ['terraform -chdir=infra apply', true],
    ['gh pr merge 42', true],
    ['gh repo delete org/repo', true],
    ['find . -name "*.tmp" -delete', true],
    ['sh -c "rm -f tmp.txt"', true],
    ['pnpm test && rm -rf dist', true],
    ['ls -la', false],
    ['git status', false],
    ['git checkout -b new-feature', false],
    ['git checkout main', false],
    ['git branch -a', false],
    ['git stash list', false],
    ['docker ps', false],
    ['kubectl get pods', false],
    ['pnpm test', false],
    ['cargo test', false],
    ['terraform plan', false],
    ['gh pr view 42', false],
    ['find . -name "*.ts"', false],
    ['echo sudo rm', false]
  ] as const)(
    'user evaluates %s when checking destructive command guard, then destructive status is %s',
    (command, expectedDestructive) => {
      const program = parseShellProgram(command)
      expect(isDestructiveBashProgram(program)).toBe(expectedDestructive)
      expect(isDestructiveBashCommand(command)).toBe(expectedDestructive)
    }
  )
})
