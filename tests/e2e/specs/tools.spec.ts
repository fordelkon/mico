import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { TestApp } from '../fixtures/electron.fixture'
import { expect, test } from '../fixtures/local-provider.fixture'
import { assistantMessages, composer, sendUserMessage, waitForReply } from '../utils/chat'
import { disableVerificationGate } from '../utils/provider'
import { selectWorkspace } from '../utils/workspace'

const originalGreeting = 'export function greeting() {\n  return "Hello"\n}\n'
const updatedGreeting = originalGreeting.replace('Hello', 'Welcome')

async function prepareGreetingWorkspace(app: TestApp): Promise<void> {
  await selectWorkspace(app)
  await writeFile(join(app.workspaceDir, 'greeting.ts'), originalGreeting)
}

test('user reviews an extracted skill when a check passes, then only approval creates the manual workflow', async ({
  app,
  provider
}) => {
  const page = app.window
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  // Sandboxed hosts can run node --test without prompting. Require the same review on every host.
  await page.getByRole('button', { name: 'Permissions', exact: true }).click()
  const skipPrompts = page.getByRole('switch', { name: 'Skip prompts for routine checks' })
  await skipPrompts.click()
  await expect(skipPrompts).not.toBeChecked()
  await expect(skipPrompts).toBeEnabled()
  await page.getByRole('button', { name: 'Skills', exact: true }).click()
  const toggle = page
    .getByRole('region', { name: 'Invocation & trust policy' })
    .getByRole('switch', { name: 'Suggest reusable skills' })
  await toggle.click()
  await expect(toggle).toBeChecked()
  await expect(toggle).toBeEnabled()
  await page.getByRole('button', { name: 'Back to chat', exact: true }).click()
  await prepareGreetingWorkspace(app)
  await writeFile(
    join(app.workspaceDir, 'greeting.test.cjs'),
    `require('node:assert').match(require('node:fs').readFileSync('greeting.ts','utf8'),/Welcome/)`
  )
  provider.enqueue({
    type: 'tool',
    name: 'Edit',
    id: 'change',
    input: { file_path: 'greeting.ts', old_string: originalGreeting, new_string: updatedGreeting }
  })
  provider.enqueue({
    type: 'tool',
    name: 'Bash',
    id: 'verify',
    input: { command: 'node --test greeting.test.cjs' }
  })
  const proposal = provider.enqueue({
    type: 'tool',
    name: 'SaveSkill',
    id: 'extract',
    input: {
      name: 'greeting',
      description: 'Review greeting changes',
      steps: 'Run the greeting test after changing the message.'
    }
  })
  provider.enqueue({ type: 'text', text: 'Saved the reviewed workflow.' })
  await composer(page).fill('Update the greeting and verify it.')
  await page.getByRole('button', { name: 'Send message' }).click()
  for (const tool of ['Edit', 'Bash']) {
    await page
      .getByRole('group', { name: 'Approval for ' + tool, exact: true })
      .getByRole('button', { name: 'Allow once' })
      .click()
  }
  expect((await proposal.received).messages.at(-1)?.content).toContain('[Skill extraction]')
  const review = page.getByRole('group', { name: 'Approval for SaveSkill' })
  await expect(review.getByLabel('Tool arguments')).toContainText('Run the greeting test')
  const file = join(app.workspaceDir, '.agents/skills/learned-greeting/SKILL.md')
  await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
  await review.getByRole('button', { name: 'Allow once' }).click()
  await waitForReply(page, assistantMessages(page).last())
  expect(await readFile(file, 'utf8')).toContain('disable-model-invocation: true')
})

test('user inspects file changes and a running command when tools execute, then details fit the viewport and collapse', async ({
  app,
  provider
}) => {
  await app.window.emulateMedia({ reducedMotion: 'reduce' })
  await disableVerificationGate(app.window)
  await prepareGreetingWorkspace(app)
  // The command waits on a real file event, so UI assertions control when output completes.
  await writeFile(
    join(app.workspaceDir, 'trace-command.cjs'),
    `
const fs = require('node:fs')
const watcher = fs.watch('.', () => {
  if (fs.existsSync('continue.txt')) {
    console.log('Final output')
    watcher.close()
  }
})
console.log(Array.from({ length: 40 }, (_, i) => 'Output line ' + (i + 1)).join('\\n'))
console.error('Diagnostic output')
`
  )
  const searchResponse = provider.enqueue({
    type: 'tool',
    name: 'Grep',
    id: 'search-source',
    reasoning:
      'Locate the greeting first.\nRead the original before changing it, then check the output.',
    input: { output_mode: 'content', pattern: 'Hello', glob: '**/*.ts' }
  })
  provider.enqueue({
    type: 'tool',
    name: 'Read',
    id: 'read-source',
    input: { file_path: 'greeting.ts' }
  })
  provider.enqueue({
    type: 'tool',
    name: 'Edit',
    id: 'update-source',
    input: {
      file_path: 'greeting.ts',
      old_string: originalGreeting,
      new_string: updatedGreeting
    }
  })
  provider.enqueue({
    type: 'tool',
    name: 'Bash',
    id: 'run-command',
    input: { command: 'node trace-command.cjs' }
  })
  provider.enqueue({ type: 'text', text: 'Updated the greeting and checked the command.' })
  await composer(app.window).fill('Read and update the greeting, then run the command.')
  await app.window.getByRole('button', { name: 'Send message' }).click()
  await app.window
    .getByRole('group', { name: 'Approval for Edit', exact: true })
    .getByRole('button', { name: 'Allow once' })
    .click()
  await app.window
    .getByRole('group', { name: 'Approval for Bash', exact: true })
    .getByRole('button', { name: 'Allow once' })
    .click()
  const firstRequest = await searchResponse.received
  expect(firstRequest.tools?.map(({ function: tool }) => tool.name)).toEqual(
    expect.arrayContaining(['Bash', 'Edit', 'Glob', 'Grep', 'Read', 'Write'])
  )
  const bash = app.window.getByRole('button', { name: /^Bash node trace-command\.cjs / })
  await expect(bash).toBeVisible()
  const thought = app.window.getByRole('button', { name: 'Thought', exact: true })
  await expect(thought).toContainText('Locate the greeting first.')
  await thought.click()
  await expect(app.window.getByLabel('Reasoning', { exact: true })).toContainText(
    'Read the original before changing it'
  )
  await thought.click()
  const search = app.window.getByRole('button', { name: /^Grep Hello/ })
  await search.click()
  await expect(app.window.getByRole('log', { name: 'Search results' })).toContainText(
    'greeting.ts:2:'
  )
  await search.click()
  await expect(app.window.getByRole('log', { name: 'Terminal output' })).toBeHidden()
  await app.window.getByRole('button', { name: /^Read greeting.ts/ }).click()
  await expect(app.window.getByRole('log', { name: 'File content' })).toContainText('Hello')
  await app.window.getByRole('button', { name: /^Read greeting.ts/ }).click()
  const update = app.window.getByRole('button', { name: /^Update greeting\.ts/ })
  await update.click()
  const diff = app.window.getByRole('log', { name: 'File diff' })
  await expect(diff).toContainText('-  return "Hello"')
  await expect(diff).toContainText('+  return "Welcome"')
  await bash.focus()
  await app.window.keyboard.press('Enter')
  const output = app.window.getByRole('log', { name: 'Terminal output' })
  try {
    await expect(output).toContainText('Output line 40')
    await expect(output).toContainText('Diagnostic output')
    await expect(output).not.toHaveAttribute('data-error', 'true')
    await expect(app.window.getByText('Errors', { exact: true })).toHaveCount(0)
    await expect(app.window.getByTitle('node trace-command.cjs', { exact: true })).toBeVisible()
  } finally {
    await writeFile(join(app.workspaceDir, 'continue.txt'), 'continue')
  }
  await expect(
    assistantMessages(app.window).last().getByRole('button', { name: 'Copy message' })
  ).toBeAttached()
  const activity = app.window.getByRole('region', { name: 'Agent activity', exact: true })
  await expect(activity.getByRole('status').filter({ hasText: /^Searched/ })).toHaveText(
    'Searched 1 pattern, Read 1 file, Updated 1 file, Ran 1 command'
  )
  const completedCommand = app.window.getByRole('button', {
    name: /^Bash node trace-command\.cjs/
  })
  if ((await completedCommand.getAttribute('aria-expanded')) === 'false')
    await completedCommand.click()
  if ((await update.getAttribute('aria-expanded')) === 'false') await update.click()
  await expect(output).toContainText('Final output')
  expect(await readFile(join(app.workspaceDir, 'greeting.ts'), 'utf8')).toBe(updatedGreeting)

  // Verify expanded tool detail panels fit cleanly within the minimum-size conversation viewport.
  expect(
    await app.window.evaluate(() => {
      const viewport = document.querySelector('[data-slot="message-scroller-viewport"]')
      if (!viewport) throw new Error('The conversation viewport is missing.')
      const bounds = viewport.getBoundingClientRect()
      const panels = Array.from(document.querySelectorAll('.tool-trace__detail'))
      return {
        pageFits: document.documentElement.scrollWidth <= window.innerWidth,
        panelsFit:
          panels.length > 0 &&
          panels.every((panel) => {
            const rect = panel.getBoundingClientRect()
            return rect.left >= bounds.left && rect.right <= bounds.right
          })
      }
    })
  ).toEqual({ pageFits: true, panelsFit: true })

  await completedCommand.click()
  await expect(completedCommand).toHaveAttribute('aria-expanded', 'false')
  await expect(output).toBeHidden()
  await update.click()
  await expect(update).toHaveAttribute('aria-expanded', 'false')
  await expect(diff).toBeHidden()
})

test('user edits a file when the provider temporarily fails, then recovery preserves the committed edit', async ({
  app,
  provider
}) => {
  await writeFile(join(app.workspaceDir, 'recovery.txt'), 'TOKEN')
  await disableVerificationGate(app.window)
  await selectWorkspace(app)
  await app.window.getByRole('button', { name: /^Tool permissions:/ }).click()
  await app.window.getByRole('menuitemradio', { name: 'Auto', exact: true }).click()
  provider.enqueue({
    type: 'tool',
    name: 'Read',
    id: 'read-before-recovery',
    input: { file_path: 'recovery.txt' }
  })
  provider.enqueue({
    type: 'tool',
    name: 'Edit',
    id: 'committed-edit',
    input: { file_path: 'recovery.txt', old_string: 'TOKEN', new_string: 'TOKEN_UPDATED' }
  })
  const rejected = provider.enqueue({ type: 'error', status: 503, retryAfter: '1' })
  const recovered = provider.enqueue({ type: 'text', text: 'The committed edit was preserved.' })
  await composer(app.window).fill('Read recovery.txt and update its token once.')
  await app.window.getByRole('button', { name: 'Send message' }).click()
  const failedRequest = await rejected.received
  expect(failedRequest.messages).toContainEqual(
    expect.objectContaining({
      role: 'tool',
      tool_call_id: 'committed-edit',
      content: expect.stringContaining('Successfully replaced 1 occurrence(s) in recovery.txt.')
    })
  )
  expect(await readFile(join(app.workspaceDir, 'recovery.txt'), 'utf8')).toBe('TOKEN_UPDATED')
  await expect(app.window.getByRole('status').filter({ hasText: 'Retrying' })).toBeVisible()
  const resumedRequest = await recovered.received
  expect(
    resumedRequest.messages.filter(
      ({ role, tool_call_id }) => role === 'tool' && tool_call_id === 'committed-edit'
    )
  ).toEqual([
    expect.objectContaining({
      content: expect.stringContaining('Successfully replaced 1 occurrence(s) in recovery.txt.')
    })
  ])
  await waitForReply(app.window, assistantMessages(app.window).last())
  await expect(assistantMessages(app.window).last()).toContainText(
    'The committed edit was preserved.'
  )
  await expect(
    app.window.getByRole('region', { name: 'Agent activity', exact: true }).getByRole('status')
  ).toHaveText('Read 1 file, Updated 1 file')
  await expect(
    app.window
      .getByTestId('answer-content')
      .filter({ hasText: 'Read recovery.txt and update its token once.' })
  ).toHaveCount(1)
  expect(await readFile(join(app.workspaceDir, 'recovery.txt'), 'utf8')).toBe('TOKEN_UPDATED')
  expect(provider.requests).toHaveLength(4)
})

test('user asks for a file when a workspace is selected, then the file and tool transcript survive restart', async ({
  app,
  provider
}) => {
  await disableVerificationGate(app.window)
  await selectWorkspace(app)
  await expect(app.window.getByRole('button', { name: /^Workspace: project/ })).toBeVisible()
  await expect(app.window.getByRole('textbox', { name: 'Search workspaces' })).toBeHidden()
  await app.window.getByRole('button', { name: /^Tool permissions:/ }).click()
  await app.window.getByRole('menuitemradio', { name: 'Auto', exact: true }).click()

  const write = provider.enqueue({
    type: 'tool',
    name: 'Write',
    id: 'write-artifact',
    holdArguments: true,
    input: { file_path: 'result.txt', content: 'MICO_TOOL_RESULT' }
  })
  provider.enqueue({
    type: 'tool',
    name: 'Edit',
    id: 'edit-artifact',
    input: {
      file_path: 'result.txt',
      old_string: 'MICO_TOOL_RESULT',
      new_string: 'MICO_EDITED_RESULT'
    }
  })
  const followup = provider.enqueue({
    type: 'text',
    text: 'Created result.txt in the workspace.',
    hold: true
  })
  await composer(app.window).fill('Create result.txt in this workspace.')
  await app.window.getByRole('button', { name: 'Send message' }).click()
  await write.received
  const draft = app.window.getByRole('button', { name: 'Write result.txt Drafting 1 line…' })
  await draft.click()
  await expect(app.window.getByText('Proposed file content', { exact: true })).toBeVisible()
  await expect(app.window.getByTestId('code-block')).toContainText('MICO_TOOL_RESULT')
  await expect(readFile(join(app.workspaceDir, 'result.txt'), 'utf8')).rejects.toThrow('ENOENT')
  await expect(app.window.getByText(/Invalid tool input/)).toHaveCount(0)
  write.finishArguments()
  const request = await followup.received
  expect(request.messages).toContainEqual(
    expect.objectContaining({
      role: 'tool',
      tool_call_id: 'write-artifact',
      content: 'Created result.txt.'
    })
  )
  expect(await readFile(join(app.workspaceDir, 'result.txt'), 'utf8')).toBe('MICO_EDITED_RESULT')
  expect(request.messages).toContainEqual(
    expect.objectContaining({
      role: 'tool',
      tool_call_id: 'edit-artifact',
      content: expect.stringContaining('Successfully replaced 1 occurrence(s) in result.txt.')
    })
  )
  followup.finish()
  const reply = assistantMessages(app.window).last()
  await expect(reply.getByRole('button', { name: 'Copy message' })).toBeAttached()
  await expect(app.window.locator('.conversation-row__title')).toHaveText('E2E conversation')

  await app.relaunch()
  const sidebar = app.window.getByLabel('Sidebar', { exact: true })
  // The conversation files under its project group, which starts collapsed after a restart.
  const projectGroupToggle = sidebar.getByRole('button', { name: 'Toggle project conversations' })
  if ((await projectGroupToggle.getAttribute('aria-expanded')) === 'false')
    await projectGroupToggle.click()
  await sidebar.getByRole('button', { name: 'E2E conversation', exact: true }).click()
  await expect(
    app.window.getByRole('region', { name: 'Agent activity', exact: true }).getByRole('status')
  ).toHaveText('Wrote 1 file, Updated 1 file')
  await app.window
    .getByRole('button', { name: 'Write result.txt Wrote 1 line.', exact: true })
    .click()
  await expect(app.window.getByText('File preview', { exact: true })).toBeVisible()
  await expect(assistantMessages(app.window).last().getByTestId('answer-content')).toHaveText(
    'Created result.txt in the workspace.'
  )
  expect(await readFile(join(app.workspaceDir, 'result.txt'), 'utf8')).toBe('MICO_EDITED_RESULT')
})

const skillBody = 'Follow MICO_SKILL_BODY and read references/guide.md before replying.'
const skillResource = '# Reference guide\nUse MICO_SKILL_RESOURCE when completing the request.'
const skillDescription = `Follow the Mico E2E reference guide. ${'Read the guide before responding. '.repeat(16).trim()}`

/** Write the manual-only skill and its reference document into the workspace. */
async function writeManualSkill(workspaceDir: string): Promise<void> {
  const skillDirectory = join(workspaceDir, '.agents', 'skills', 'mico-e2e-skill')
  await mkdir(join(skillDirectory, 'references'), { recursive: true })
  await writeFile(
    join(skillDirectory, 'SKILL.md'),
    `---\nname: mico-e2e-skill\ndescription: ${skillDescription}\ndisable-model-invocation: true\n---\n${skillBody}\n`
  )
  await writeFile(join(skillDirectory, 'references', 'guide.md'), skillResource)
}

/** Write skills whose frontmatter fails validation, so discovery reports warnings. */
async function writeInvalidSkills(workspaceDir: string): Promise<void> {
  await Promise.all(
    Array.from({ length: 12 }, async (_, index) => {
      const directory = join(workspaceDir, '.agents', 'skills', `invalid-${index}`)
      await mkdir(directory, { recursive: true })
      await writeFile(
        join(directory, 'SKILL.md'),
        '---\nname: INVALID\ndescription: Invalid metadata.\n---\nBroken skill.'
      )
    })
  )
}

// The only native stub is the OS folder picker; the selected directory is real.
test('user opens $ with discovery warnings when invoking a manual skill, then warnings retry and details survive restart', async ({
  app,
  provider
}) => {
  await writeManualSkill(app.workspaceDir)
  await writeInvalidSkills(app.workspaceDir)
  await selectWorkspace(app)

  const skillMenu = app.window.getByRole('region', { name: 'Commands and skills' })
  const warnings = skillMenu.getByText('12 skills failed to load', { exact: true })
  const draft = composer(app.window)
  await draft.fill('$')
  await expect(app.window.getByRole('option', { name: /^\$\s*mico-e2e-skill / })).toBeVisible()
  const description = app.window.getByText(skillDescription, { exact: true })
  await expect(description).toBeVisible()
  await expect(description).toHaveCSS('white-space', 'nowrap')
  await expect(description).toHaveCSS('text-overflow', 'ellipsis')
  await expect(app.window.getByText('Manual only', { exact: true })).toHaveCount(0)
  await expect(warnings).toBeVisible()
  // Collapsed by default: the affected paths are not listed until expanded.
  await expect(
    skillMenu.getByText(join(app.workspaceDir, '.agents', 'skills', 'invalid-0', 'SKILL.md'), {
      exact: true
    })
  ).toBeHidden()
  await warnings.focus()
  await warnings.press('Space')
  await expect(warnings).toBeFocused()
  await expect(skillMenu.getByRole('list', { name: 'Skills that failed to load' })).toBeVisible()
  await warnings.press('Space')
  await skillMenu.getByRole('button', { name: 'Retry skills', exact: true }).click()
  await expect(warnings).toBeVisible()
  await expect(draft).toHaveValue('$')
  expect(
    await app.window.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
  ).toBe(true)

  const resource = provider.enqueue({
    type: 'tool',
    name: 'ReadSkillResource',
    id: 'read-skill-reference',
    input: { skill_id: 'mico-e2e-skill', relative_path: 'references/guide.md' }
  })
  const answer = provider.enqueue({ type: 'text', text: 'Followed the skill and its reference.' })
  await draft.focus()
  await expect(app.window.getByRole('option', { name: /^\$\s*mico-e2e-skill / })).toBeVisible()
  await draft.press('Tab')
  await expect(draft).toHaveValue('$mico-e2e-skill ')
  await expect(draft).toBeFocused()
  await sendUserMessage(app.window, '$mico-e2e-skill follow its reference guide.')
  const resourceRequest = await resource.received
  expect(resourceRequest.messages).toContainEqual(
    expect.objectContaining({ role: 'user', content: expect.stringContaining(skillBody) })
  )
  const answerRequest = await answer.received
  expect(answerRequest.messages).toContainEqual(
    expect.objectContaining({
      role: 'tool',
      tool_call_id: 'read-skill-reference',
      content: expect.stringContaining(skillResource)
    })
  )
  await app.window
    .getByRole('button', {
      name: /^Read skill resource mico-e2e-skill\/references\/guide\.md/
    })
    .click()
  for (const line of skillResource.split('\n'))
    await expect(app.window.getByRole('log', { name: 'File content' })).toContainText(line)
  await expect(app.window.locator('.conversation-row__title')).toHaveText('E2E conversation')

  const followUp = provider.enqueue({ type: 'text', text: 'Completed the follow-up.' })
  await sendUserMessage(app.window, 'Continue without invoking a skill.')
  const followUpRequest = await followUp.received
  expect(followUpRequest.messages.findLast(({ role }) => role === 'user')?.content).toBe(
    'Continue without invoking a skill.'
  )
  expect(
    followUpRequest.messages
      .filter(({ role }) => role === 'system')
      .map(({ content }) => content)
      .join('\n')
  ).not.toContain(skillBody)

  await app.relaunch()
  const sidebar = app.window.getByLabel('Sidebar', { exact: true })
  const projectToggle = sidebar.getByRole('button', { name: 'Toggle project conversations' })
  if ((await projectToggle.getAttribute('aria-expanded')) === 'false') await projectToggle.click()
  await sidebar.getByRole('button', { name: 'E2E conversation', exact: true }).click()
  await app.window
    .getByRole('button', {
      name: /^Read skill resource mico-e2e-skill\/references\/guide\.md/
    })
    .click()
  for (const line of skillResource.split('\n'))
    await expect(app.window.getByRole('log', { name: 'File content' })).toContainText(line)
  await expect(assistantMessages(app.window).last().getByTestId('answer-content')).toHaveText(
    'Completed the follow-up.'
  )
})

test('user scrolls over expanded tool and reasoning panels when reading a long chat, then scrolling chains to the chat', async ({
  app,
  provider
}) => {
  const page = app.window
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await disableVerificationGate(page)
  await selectWorkspace(app)
  await writeFile(
    join(app.workspaceDir, 'long-file.txt'),
    Array.from({ length: 60 }, (_, index) => `File line ${index + 1}`).join('\n')
  )
  await writeFile(
    join(app.workspaceDir, 'wide-line.txt'),
    `short line\n${'wide-segment/'.repeat(40)}end.ts`
  )
  await writeFile(
    join(app.workspaceDir, 'long-output.cjs'),
    `console.log(Array.from({ length: 60 }, (_, i) => i === 0 ? 'wide-' + 'x'.repeat(300) : 'Terminal line ' + (i + 1)).join('\\n'))`
  )

  const longTranscript = Array.from(
    { length: 40 },
    (_, index) => `Earlier paragraph ${index + 1} with enough content to fill the transcript.`
  ).join('\n\n')
  provider.enqueue({ type: 'text', text: longTranscript })
  await sendUserMessage(page, 'Create conversation history above the tool chain.')

  const longReasoning = Array.from(
    { length: 45 },
    (_, index) => `Reasoning step ${index + 1}: checking details before running tools.`
  ).join('\n')
  provider.enqueue({
    type: 'tool',
    name: 'Read',
    id: 'read-long-file',
    reasoning: longReasoning,
    input: { file_path: 'long-file.txt' }
  })
  provider.enqueue({
    type: 'tool',
    name: 'Bash',
    id: 'run-long-output',
    input: { command: 'node long-output.cjs' }
  })
  provider.enqueue({
    type: 'tool',
    name: 'Read',
    id: 'read-wide-file',
    input: { file_path: 'wide-line.txt' }
  })
  provider.enqueue({ type: 'text', text: longTranscript })

  await composer(page).fill('Inspect the long file and command output.')
  await page.getByRole('button', { name: 'Send message' }).click()
  await page
    .getByRole('group', { name: 'Approval for Bash', exact: true })
    .getByRole('button', { name: 'Allow once' })
    .click()
  await waitForReply(page, assistantMessages(page).last())

  const activityToggle = page.getByRole('button', {
    name: 'Read 2 files, Ran 1 command',
    exact: true
  })
  if ((await activityToggle.getAttribute('aria-expanded')) === 'false') {
    await activityToggle.click()
  }
  await page.getByRole('button', { name: 'Thought', exact: true }).click()
  await page.getByRole('button', { name: /^Read long-file\.txt/ }).click()
  await page.getByRole('button', { name: /^Bash node long-output\.cjs/ }).click()
  await page.getByRole('button', { name: /^Read wide-line\.txt/ }).click()

  const chatViewport = page.getByRole('region', { name: 'Messages', exact: true })
  const filePanels = page.getByRole('log', { name: 'File content' })
  const verticallyOverflowingPanels = [
    page.getByLabel('Reasoning', { exact: true }),
    filePanels.first(),
    page.getByRole('log', { name: 'Terminal output' })
  ]

  for (const panel of verticallyOverflowingPanels) {
    await panel.scrollIntoViewIfNeeded()
    await expect(panel).toBeVisible()

    // Ensure the inner panel overflows and can scroll internally.
    const innerScrollable = await panel.evaluate((element) => {
      element.scrollTop = 0
      return element.scrollHeight > element.clientHeight + 40
    })
    expect(innerScrollable).toBe(true)

    await panel.hover()
    await page.mouse.wheel(0, 200)
    await expect.poll(() => panel.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)

    // Scroll to the inner bottom edge, then verify further downward wheel scrolls the chat.
    await panel.evaluate((element) => {
      element.scrollTop = element.scrollHeight
    })
    await panel.scrollIntoViewIfNeeded()
    await panel.hover()
    const beforeDown = await chatViewport.evaluate((element) => ({
      scrollTop: element.scrollTop,
      remainingDown: element.scrollHeight - element.clientHeight - element.scrollTop
    }))
    expect(beforeDown.remainingDown).toBeGreaterThan(100)
    await page.mouse.wheel(0, 300)
    await expect
      .poll(() => chatViewport.evaluate((element) => element.scrollTop))
      .toBeGreaterThan(beforeDown.scrollTop)

    // Scroll to the inner top edge, then verify upward wheel chains directly to the chat.
    await panel.evaluate((element) => {
      element.scrollTop = 0
    })
    await panel.scrollIntoViewIfNeeded()
    await panel.hover()
    const chatBeforeWheelUp = await chatViewport.evaluate((element) => element.scrollTop)
    expect(chatBeforeWheelUp).toBeGreaterThan(100)
    await page.mouse.wheel(0, -300)
    await expect
      .poll(() => chatViewport.evaluate((element) => element.scrollTop))
      .toBeLessThan(chatBeforeWheelUp)
  }

  // A short panel that overflows only horizontally must still hand vertical wheel scrolling to the chat.
  const widePanel = filePanels.nth(1)
  await widePanel.scrollIntoViewIfNeeded()
  await expect(widePanel).toBeVisible()
  expect(
    await widePanel.evaluate(
      (element) =>
        element.scrollWidth > element.clientWidth && element.scrollHeight <= element.clientHeight
    )
  ).toBe(true)
  await widePanel.hover()
  const beforeWideDown = await chatViewport.evaluate((element) => ({
    scrollTop: element.scrollTop,
    remainingDown: element.scrollHeight - element.clientHeight - element.scrollTop
  }))
  expect(beforeWideDown.remainingDown).toBeGreaterThan(100)
  await page.mouse.wheel(0, 300)
  await expect
    .poll(() => chatViewport.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(beforeWideDown.scrollTop)

  await widePanel.scrollIntoViewIfNeeded()
  await widePanel.hover()
  const chatBeforeWideUp = await chatViewport.evaluate((element) => element.scrollTop)
  expect(chatBeforeWideUp).toBeGreaterThan(100)
  await page.mouse.wheel(0, -300)
  await expect
    .poll(() => chatViewport.evaluate((element) => element.scrollTop))
    .toBeLessThan(chatBeforeWideUp)
})
