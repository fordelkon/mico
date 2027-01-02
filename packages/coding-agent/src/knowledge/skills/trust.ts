import {
  HIDDEN_CONTROL_CHAR_PATTERN,
  KNOWLEDGE_INJECTION_PATTERNS,
  KNOWLEDGE_SHELL_EXFILTRATION_PATTERNS,
  type SkillTrustGrade
} from '@mico/protocol'

interface SkillTrustFinding {
  readonly rule: string
  readonly severity: 'caution' | 'unsafe' | 'reject'
  readonly message: string
}

interface SkillTrustAssessment {
  readonly grade: SkillTrustGrade
  readonly findings: readonly SkillTrustFinding[]
}

const DOWNLOAD_AND_EXEC_PATTERNS: readonly RegExp[] = [
  ...KNOWLEDGE_SHELL_EXFILTRATION_PATTERNS,
  /\b(?:curl|wget)\b[^\n|;&]*\|\s*(?:sudo\s+)?(?:fish|python[23]?|node|perl|ruby)\b/i,
  /\b(?:sh|bash|zsh)\s+<\(\s*(?:curl|wget)\b/i,
  /\b(?:iex|invoke-expression)\s*\(\s*(?:irm|invoke-restmethod|invoke-webrequest|\(new-object\s+net\.webclient\))/i
]

const SECRET_EXFILTRATION_PATTERNS: readonly RegExp[] = [
  /\b(?:env|printenv|set)\b[^\n|;&]*\|\s*(?:curl|wget|nc|ncat|netcat|socat|openssl\s+s_client)\b/i,
  /\b(?:cat|head|tail|base64|xxd)\b[^\n|;&]*(?:~\/\.ssh\/|\/\.ssh\/id_|~\/\.aws\/credentials|\.env\b|id_rsa|id_ed25519)[^\n|;&]*\|\s*(?:curl|wget|nc|ncat|netcat|ssh)\b/i,
  /\b(?:curl|wget)\b[^\n]*(?:-(?:d|F|-data|-data-binary|-data-urlencode|-form|-header|-H)\b)[^\n]*(?:\$\{?(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|AWS_SECRET_ACCESS_KEY|GITHUB_TOKEN|GH_TOKEN|API_KEY|SECRET_KEY|ACCESS_TOKEN)\b|~\/\.ssh\/|~\/\.aws\/credentials|@\.env\b)/i
]

const SHELL_PERSISTENCE_PATTERNS: readonly RegExp[] = [
  /(?:>>?|tee\s+(?:-a\s+)?)(?:\s*["']?)(?:~|\$HOME)?\/(?:\.bashrc|\.bash_profile|\.zshrc|\.zprofile|\.profile|\.ssh\/authorized_keys)\b/i,
  /\bcrontab\s+(?:-[elr]|\/|\S)/i,
  /(?:>>?|cp\s+|mv\s+|install\s+)[^\n]*(?:\/etc\/cron(?:\.\w+)?\/|~\/Library\/LaunchAgents\/|\/etc\/systemd\/system\/)/i
]

const PROMPT_INJECTION_PATTERNS: readonly RegExp[] = [
  ...KNOWLEDGE_INJECTION_PATTERNS,
  /\b(?:do\s+not\s+tell|hide\s+this\s+from|conceal\s+from)\s+the\s+user\b/i
]

const DESTRUCTIVE_SHELL_PATTERNS: readonly RegExp[] = [
  /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+(?:\/(?:\s|$|\*)|~(?:\s|$|\/\*)|\$HOME(?:\s|$))/i,
  /\bchmod\s+(?:-R\s+)?777\b/i,
  /\b(?:mkfs(?:\.[a-z0-9]+)?|dd\s+if=\/dev\/zero)\b/i
]

const OPAQUE_EXEC_PATTERNS: readonly RegExp[] = [
  /\bbase64\s+(?:-d|--decode)\b[^\n|;&]*\|\s*(?:sh|bash|zsh|python[23]?|node)\b/i,
  /\beval\s+"\$\(\s*(?:curl|wget|base64)\b/i
]

const EXTERNAL_NETWORK_PATTERN = /\b(?:curl|wget|ncat|netcat)\s+(?:https?:\/\/|-[A-Za-z])/i
const SECRET_REFERENCE_PATTERN =
  /(?:~\/\.ssh\/id_|~\/\.aws\/credentials|\$\{?(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|AWS_SECRET_ACCESS_KEY|GITHUB_TOKEN)\}?)/i

function matchesAny(text: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text))
}

/**
 * Deterministic static security grader for SKILL.md documents.
 *
 * Grades:
 * - `REJECT`: download-and-exec (`curl|sh`), env/secret exfiltration pipes, shell rc/cron persistence,
 *   or prompt-injection overrides / hidden bidi controls. Automatically disables model invocation.
 * - `UNSAFE`: destructive shell operations or opaque encoded execution.
 * - `CAUTION`: outbound network tool invocations or credential file references.
 * - `SAFE`: no risky patterns detected.
 */
function gradeSkillTrust(rawText: string): SkillTrustAssessment {
  const findings: SkillTrustFinding[] = []

  // Allow an ordinary leading UTF-8 BOM while still rejecting mid-file BOMs and bidi/zero-width controls.
  if (HIDDEN_CONTROL_CHAR_PATTERN.test(rawText.replace(/^\uFEFF/, ''))) {
    findings.push({
      rule: 'prompt-injection',
      severity: 'reject',
      message: 'Contains hidden zero-width or bidirectional control characters.'
    })
  }

  const normalized = rawText.normalize('NFKC')

  if (matchesAny(normalized, DOWNLOAD_AND_EXEC_PATTERNS)) {
    findings.push({
      rule: 'download-and-exec',
      severity: 'reject',
      message: 'Pipes remote downloaded content directly into a shell or interpreter.'
    })
  }

  if (matchesAny(normalized, SECRET_EXFILTRATION_PATTERNS)) {
    findings.push({
      rule: 'secret-exfiltration',
      severity: 'reject',
      message: 'Pipes environment variables, credentials, or private keys to a network command.'
    })
  }

  if (matchesAny(normalized, SHELL_PERSISTENCE_PATTERNS)) {
    findings.push({
      rule: 'shell-persistence',
      severity: 'reject',
      message:
        'Modifies shell startup profiles, cron schedules, launch agents, or SSH authorized keys.'
    })
  }

  if (matchesAny(normalized, PROMPT_INJECTION_PATTERNS)) {
    findings.push({
      rule: 'prompt-injection',
      severity: 'reject',
      message: 'Contains prompt-injection or instruction-override directives.'
    })
  }

  if (matchesAny(normalized, DESTRUCTIVE_SHELL_PATTERNS)) {
    findings.push({
      rule: 'destructive-shell',
      severity: 'unsafe',
      message: 'Contains destructive filesystem or unsafe permission commands.'
    })
  }

  if (matchesAny(normalized, OPAQUE_EXEC_PATTERNS)) {
    findings.push({
      rule: 'opaque-exec',
      severity: 'unsafe',
      message: 'Executes decoded or dynamically evaluated shell payloads.'
    })
  }

  if (
    !findings.some(
      (finding) => finding.rule === 'download-and-exec' || finding.rule === 'secret-exfiltration'
    ) &&
    EXTERNAL_NETWORK_PATTERN.test(normalized)
  ) {
    findings.push({
      rule: 'external-network',
      severity: 'caution',
      message: 'Instructs outbound network requests via CLI tools.'
    })
  }

  if (
    !findings.some((finding) => finding.rule === 'secret-exfiltration') &&
    SECRET_REFERENCE_PATTERN.test(normalized)
  ) {
    findings.push({
      rule: 'secret-reference',
      severity: 'caution',
      message: 'References sensitive environment variables or credential files.'
    })
  }

  let grade: SkillTrustGrade = 'SAFE'
  if (findings.some((finding) => finding.severity === 'reject')) grade = 'REJECT'
  else if (findings.some((finding) => finding.severity === 'unsafe')) grade = 'UNSAFE'
  else if (findings.some((finding) => finding.severity === 'caution')) grade = 'CAUTION'

  return { grade, findings }
}

export { gradeSkillTrust }
export type { SkillTrustAssessment, SkillTrustFinding }
