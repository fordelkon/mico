import { describe, expect, it } from 'vitest'

import {
  buildDecodedSafetyView,
  hasStructuredSecretMaterial,
  REDACTED_SECRET_PLACEHOLDER,
  redactSecrets
} from './secret-redactor'

describe('secret redactor', () => {
  it('user binds a short secret when echoes flood a result, then the response stays bounded', () => {
    const safe = redactSecrets('xy '.repeat(8192), ['xy'])
    expect(safe).toEqual({ text: '[REDACTED_SECRET]', redactedCount: 1 })
  })

  it('user binds overlapping values when a token is echoed, then no exposed suffix remains', () => {
    const input = 'ghp_abcdefghijkl12345678 / opaque%2Dbinding / alpha-beta-gamma'
    const safe = redactSecrets(input, ['ghp_abc', 'opaque-binding', 'alpha-beta', 'beta-gamma'])
    expect(safe).toEqual({
      text: '[REDACTED_SECRET] / [REDACTED_SECRET] / [REDACTED_SECRET]',
      redactedCount: 3
    })
  })

  it('user redacts provider tokens and private keys when scanning raw text, then every credential is scrubbed', () => {
    const fakeAwsIdSuffix = 'FAKE2345'.repeat(2)
    const samples = [
      'sk-ant-api03-abcdef1234567890',
      'sk-1234567890abcdef1234',
      'sk-proj-1234567890abcdef',
      'ghp_abcdefghijkl12345678',
      'gho_abcdefghijkl12345678',
      'ghu_abcdefghijkl12345678',
      'ghs_abcdefghijkl12345678',
      'ghr_abcdefghijkl12345678',
      'github_pat_1234567890abcdef',
      `AKIA${fakeAwsIdSuffix}`,
      `ASIA${fakeAwsIdSuffix}`,
      'npm_1234567890abcdef',
      'pypi-AgEIcHlwaS5vcmcCJD123456',
      'xoxb-1234567890-abcdef1234',
      'xoxp-1234567890-abcdef1234',
      'sk_live_1234567890abcdef',
      'rk_live_1234567890abcdef',
      'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234567890abcdef\n-----END RSA PRIVATE KEY-----'
    ]

    const input = samples.join('\n')
    const result = redactSecrets(input)

    expect(result.redactedCount).toBe(samples.length)
    for (const secret of samples) {
      expect(result.text).not.toContain(secret)
    }
    expect(result.text).toContain(REDACTED_SECRET_PLACEHOLDER)
  })

  it('user scans high-entropy credential assignments when checking logs, then only secret values are redacted', () => {
    const raw = [
      'OPENAI_API_KEY=xK9mP2qR7vL4nW8z',
      'password: "MyS3cur3P@ss2026!"',
      '{"clientSecret":"v9K2mP8qR4tX7zL1","mode":"production"}',
      'https://api.example.com/v1?api_key=Ab3dEf9gHi2jKl8m&page=2'
    ].join('\n')

    const result = redactSecrets(raw)

    expect(result.redactedCount).toBe(4)
    expect(result.text).toContain(`OPENAI_API_KEY=${REDACTED_SECRET_PLACEHOLDER}`)
    expect(result.text).toContain(`password: "${REDACTED_SECRET_PLACEHOLDER}"`)
    expect(result.text).toContain(
      `{"clientSecret":"${REDACTED_SECRET_PLACEHOLDER}","mode":"production"}`
    )
    expect(result.text).toContain(
      `https://api.example.com/v1?api_key=${REDACTED_SECRET_PLACEHOLDER}&page=2`
    )
  })

  it('user scans compound env and camelCase assignments when redacting config, then secrets are scrubbed and metadata keys stay intact', () => {
    const raw = [
      'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCY99887766',
      'STRIPE_SECRET_LIVE=v9K2mP8qR4tX7zL1',
      'APP_TOKEN_V2=Ab3dEf9gHi2jKl8m',
      'JWT_SIGNING_KEY=xK9mP2qR7vL4nW8z',
      'PRIVATE_KEY=qW3eR5tY7uI9oP1a',
      'DB_PASS=MyS3cur3DbP@ss!',
      'DATABASE_PASSWORD=Tr0ub4dor&3Secret',
      'CLIENT_CREDENTIALS=mN7bV5cX3zL1kJ9h',
      '{"awsSecretAccessKey":"v9K2mP8qR4tX7zL1","jwtSigningKey":"xK9mP2qR7vL4nW8z","dbPass":"MyS3cur3DbP@ss!","clientCredentials":"mN7bV5cX3zL1kJ9h"}',
      'PRIVATE_KEY_PATH=/etc/ssl/private/AppServer2026.pem',
      'API_KEY_HEADER=X-Api-Key-Auth2',
      'TOKEN_URL=https://auth.example.com/oauth/token',
      'TOKEN_ENDPOINT="https://api.example.com/v1?api_key=Ab3dEf9gHi2jKl8m"',
      '{"privateKeyPath":"/Users/alice/.ssh/ProdKey2026","tokenURL":"https://auth.example.com/v2"}'
    ].join('\n')

    const result = redactSecrets(raw)

    expect(result.redactedCount).toBe(13)
    expect(result.text).toContain(`AWS_SECRET_ACCESS_KEY=${REDACTED_SECRET_PLACEHOLDER}`)
    expect(result.text).toContain(`STRIPE_SECRET_LIVE=${REDACTED_SECRET_PLACEHOLDER}`)
    expect(result.text).toContain(`APP_TOKEN_V2=${REDACTED_SECRET_PLACEHOLDER}`)
    expect(result.text).toContain(`JWT_SIGNING_KEY=${REDACTED_SECRET_PLACEHOLDER}`)
    expect(result.text).toContain(`PRIVATE_KEY=${REDACTED_SECRET_PLACEHOLDER}`)
    expect(result.text).toContain(`DB_PASS=${REDACTED_SECRET_PLACEHOLDER}`)
    expect(result.text).toContain(`DATABASE_PASSWORD=${REDACTED_SECRET_PLACEHOLDER}`)
    expect(result.text).toContain(`CLIENT_CREDENTIALS=${REDACTED_SECRET_PLACEHOLDER}`)
    expect(result.text).toContain(
      `{"awsSecretAccessKey":"${REDACTED_SECRET_PLACEHOLDER}","jwtSigningKey":"${REDACTED_SECRET_PLACEHOLDER}","dbPass":"${REDACTED_SECRET_PLACEHOLDER}","clientCredentials":"${REDACTED_SECRET_PLACEHOLDER}"}`
    )
    expect(result.text).toContain('PRIVATE_KEY_PATH=/etc/ssl/private/AppServer2026.pem')
    expect(result.text).toContain('API_KEY_HEADER=X-Api-Key-Auth2')
    expect(result.text).toContain('TOKEN_URL=https://auth.example.com/oauth/token')
    expect(result.text).toContain(
      `TOKEN_ENDPOINT="https://api.example.com/v1?api_key=${REDACTED_SECRET_PLACEHOLDER}"`
    )
    expect(result.text).toContain(
      '{"privateKeyPath":"/Users/alice/.ssh/ProdKey2026","tokenURL":"https://auth.example.com/v2"}'
    )
    expect(redactSecrets(result.text).redactedCount).toBe(0)
  })

  it('user redacts connection URIs with embedded credentials when scanning logs, then passwords are scrubbed and normal URLs stay intact', () => {
    const raw = [
      'DATABASE_URL=postgres://alice:s3cr3tPass@db.example.com:5432/prod',
      'postgresql://ops:ops@10.0.0.5:5432/analytics',
      'mysql://root:MySqlP@ss1@mysql.internal:3306/app',
      'mariadb://admin:Maria99Secret@db.local/shop',
      'mongodb://writer:MongoPass2026@mongo1.internal:27017/events',
      'mongodb+srv://app:MyP%40ss99@cluster0.example.mongodb.net/prod',
      'redis://:RedisAuthToken99@cache.internal:6379/0',
      'rediss://default:TlsRedisSecret@cache.example.com:6380/1',
      'amqp://worker:QueuePass42@mq.internal:5672/vhost',
      'amqps://svc:SecureMqPass@mq.example.com:5671/',
      'http://ci:BuildToken99@registry.internal/packages',
      'https://deploy:ReleaseSecret@artifacts.example.com/v1/upload',
      'https://example.com:8443/users/@alice',
      'https://example.com/path?email=alice@example.com',
      'https://git@github.com/org/repo.git',
      'postgres://localhost:5432/app',
      'postgres://alice:${DB_PASSWORD}@db.example.com:5432/prod'
    ].join('\n')

    const result = redactSecrets(raw)

    expect(result.redactedCount).toBe(12)
    expect(result.text).toContain(
      `DATABASE_URL=postgres://alice:${REDACTED_SECRET_PLACEHOLDER}@db.example.com:5432/prod`
    )
    expect(result.text).toContain(
      `postgresql://ops:${REDACTED_SECRET_PLACEHOLDER}@10.0.0.5:5432/analytics`
    )
    expect(result.text).toContain(
      `mysql://root:${REDACTED_SECRET_PLACEHOLDER}@mysql.internal:3306/app`
    )
    expect(result.text).toContain(`mariadb://admin:${REDACTED_SECRET_PLACEHOLDER}@db.local/shop`)
    expect(result.text).toContain(
      `mongodb://writer:${REDACTED_SECRET_PLACEHOLDER}@mongo1.internal:27017/events`
    )
    expect(result.text).toContain(
      `mongodb+srv://app:${REDACTED_SECRET_PLACEHOLDER}@cluster0.example.mongodb.net/prod`
    )
    expect(result.text).toContain(`redis://:${REDACTED_SECRET_PLACEHOLDER}@cache.internal:6379/0`)
    expect(result.text).toContain(
      `rediss://default:${REDACTED_SECRET_PLACEHOLDER}@cache.example.com:6380/1`
    )
    expect(result.text).toContain(
      `amqp://worker:${REDACTED_SECRET_PLACEHOLDER}@mq.internal:5672/vhost`
    )
    expect(result.text).toContain(`amqps://svc:${REDACTED_SECRET_PLACEHOLDER}@mq.example.com:5671/`)
    expect(result.text).toContain(
      `http://ci:${REDACTED_SECRET_PLACEHOLDER}@registry.internal/packages`
    )
    expect(result.text).toContain(
      `https://deploy:${REDACTED_SECRET_PLACEHOLDER}@artifacts.example.com/v1/upload`
    )
    expect(result.text).toContain('https://example.com:8443/users/@alice')
    expect(result.text).toContain('https://example.com/path?email=alice@example.com')
    expect(result.text).toContain('https://git@github.com/org/repo.git')
    expect(result.text).toContain('postgres://localhost:5432/app')
    expect(result.text).toContain('postgres://alice:${DB_PASSWORD}@db.example.com:5432/prod')
    expect(redactSecrets(result.text).redactedCount).toBe(0)
  })

  it('user scans AI, SaaS, VCS, Google, raw JWT, and HTTP Basic credentials when redacting text, then tokens are scrubbed cleanly', () => {
    const googleKey = 'AIzaSyA1234567890abcdefghij_KLMNOPQRSTU'
    const rawJwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkFsaWNlIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
    const samples = [
      googleKey,
      rawJwt,
      'whsec_1234567890abcdef123456',
      'hf_abcdefghijklmnopqrstuvwxyz1234',
      'glpat-1234567890abcdefghij',
      'gsk_1234567890abcdefghijklmno',
      'xai-1234567890abcdefghijklmno',
      'SG.abcdefghijklmnop1234.uvwxyz0123456789ABCD',
      'Basic dXNlcjpwYXNzd29yZA=='
    ]

    const input = [
      ...samples,
      'Authorization: Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ==',
      'Proxy-Authorization: basic AbCdEfGhIjKlMnOpQrSt',
      'Basic responsibilities and Basic internationalization stay untouched.'
    ].join('\n')

    const result = redactSecrets(input)

    expect(result.redactedCount).toBe(samples.length + 2)
    for (const secret of samples) {
      expect(result.text).not.toContain(secret)
    }
    expect(result.text).toContain(`Authorization: ${REDACTED_SECRET_PLACEHOLDER}`)
    expect(result.text).toContain(`Proxy-Authorization: ${REDACTED_SECRET_PLACEHOLDER}`)
    expect(result.text).toContain(
      'Basic responsibilities and Basic internationalization stay untouched.'
    )
  })

  it('user scans netrc entries when redacting config output, then only password tokens are scrubbed without breaking prose', () => {
    const raw = [
      'machine api.github.com login alice password ghp_netrcSecretValue99',
      'machine registry.example.com',
      '  login deploy-bot',
      '  password MultiLineNetrcSecret42',
      'machine artifacts.internal password DirectHostSecret77',
      '{"netrc":"machine git.corp.local\\nlogin ci\\npassword JsonEscapedNetrc88"}',
      'This machine requires a password reset.',
      'Explain machine learning password strength metrics.'
    ].join('\n')

    const result = redactSecrets(raw)

    expect(result.redactedCount).toBe(4)
    expect(result.text).toContain(
      `machine api.github.com login alice password ${REDACTED_SECRET_PLACEHOLDER}`
    )
    expect(result.text).toContain(
      `machine registry.example.com\n  login deploy-bot\n  password ${REDACTED_SECRET_PLACEHOLDER}`
    )
    expect(result.text).toContain(
      `machine artifacts.internal password ${REDACTED_SECRET_PLACEHOLDER}`
    )
    expect(result.text).toContain(
      `{"netrc":"machine git.corp.local\\nlogin ci\\npassword ${REDACTED_SECRET_PLACEHOLDER}"}`
    )
    expect(result.text).toContain('This machine requires a password reset.')
    expect(result.text).toContain('Explain machine learning password strength metrics.')
    expect(redactSecrets(result.text).redactedCount).toBe(0)
  })

  it('user scans PGP and PuTTY private keys when redacting output, then private blocks and lines are scrubbed while public keys stay intact', () => {
    const pgpFull = [
      '-----BEGIN PGP PRIVATE KEY BLOCK-----',
      'Version: GnuPG v2',
      '',
      'lQOYBGX1234567890abcdef+/==',
      'MIIEpAIBAAKCAQEA1234567890abcdef',
      '=AbCd',
      '-----END PGP PRIVATE KEY BLOCK-----'
    ].join('\n')
    const pgpTruncated = [
      '-----BEGIN PGP PRIVATE KEY BLOCK-----',
      'Comment: truncated export',
      '',
      'lQOYBGX9876543210fedcba+/=='
    ].join('\n')
    const pgpHeaderOnly = '-----BEGIN PGP PRIVATE KEY BLOCK-----'
    const pgpPublic = [
      '-----BEGIN PGP PUBLIC KEY BLOCK-----',
      'mQENBGX1234567890abcdef+/==',
      '-----END PGP PUBLIC KEY BLOCK-----'
    ].join('\n')
    const puttyV3 = [
      'PuTTY-User-Key-File-3: ssh-ed25519',
      'Encryption: none',
      'Comment: prod-deploy-key',
      'Public-Lines: 1',
      'AAAAC3NzaC1lZDI1NTE5AAAAIBenignPublicKeyLine',
      'Private-Lines: 2',
      'AAAAIGZha2VQcml2YXRlS2V5TGluZTEyMzQ1Njc4OTA=',
      'AAAAIGZha2VQcml2YXRlS2V5TGluZTk4NzY1NDMyMTA=',
      'Private-MAC: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    ].join('\n')
    const puttyV2Truncated = [
      'PuTTY-User-Key-File-2: ssh-rsa',
      'Encryption: none',
      'Comment: legacy-key',
      'Public-Lines: 1',
      'AAAAB3NzaC1yc2EAAAABJQAAAQEABenignPublic',
      'Private-Lines: 3',
      'AAABAQC7x9SecretPrivateLineOne1234567890=='
    ].join('\n')

    const input = [
      pgpFull,
      pgpTruncated,
      'after truncated pgp line',
      pgpHeaderOnly,
      'after header-only pgp line',
      pgpPublic,
      puttyV3,
      puttyV2Truncated,
      'done'
    ].join('\n')

    const result = redactSecrets(input)

    expect(result.redactedCount).toBe(5)
    expect(result.text).not.toContain('-----BEGIN PGP PRIVATE KEY BLOCK-----')
    expect(result.text).not.toContain('lQOYBGX1234567890abcdef+/==')
    expect(result.text).not.toContain('lQOYBGX9876543210fedcba+/==')
    expect(result.text).toContain('after truncated pgp line')
    expect(result.text).toContain('after header-only pgp line')
    expect(result.text).toContain(pgpPublic)
    expect(result.text).toContain('PuTTY-User-Key-File-3: ssh-ed25519')
    expect(result.text).toContain('AAAAC3NzaC1lZDI1NTE5AAAAIBenignPublicKeyLine')
    expect(result.text).not.toContain('AAAAIGZha2VQcml2YXRlS2V5TGluZTEyMzQ1Njc4OTA=')
    expect(result.text).not.toContain('AAAAIGZha2VQcml2YXRlS2V5TGluZTk4NzY1NDMyMTA=')
    expect(result.text).not.toContain('0123456789abcdef0123456789abcdef')
    expect(result.text).not.toContain('AAABAQC7x9SecretPrivateLineOne1234567890==')
    expect(result.text).toContain('done')
    expect(redactSecrets(result.text).redactedCount).toBe(0)
  })

  it('user writes benign words and public keys when redacting output, then word boundaries prevent false positives', () => {
    const benign = [
      'The Secretary completed secretarial duties and called tokenize("hello").',
      'Secretary: "xK9mP2qR7vL4nW8z"',
      'secretarial=Ab3dEf9gHi2jKl8m',
      'tokenize: "v9K2mP8qR4tX7zL1"',
      'tokenizer=P@ssw0rd!9xK2mQ7',
      'bypass=Ab3dEf9gHi2jKl8m',
      'passport=Ab3dEf9gHi2jKl8m',
      'task-0123456789abcdefghijkl',
      'Bearer short',
      'api_key=placeholder',
      'token=disabled',
      'password=${DB_PASSWORD}',
      'secret=aaaaaaaaaaaa',
      '-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END PUBLIC KEY-----',
      '-----BEGIN CERTIFICATE-----\nMIIDXTCCAkWgAwIBAgIJALa8\n-----END CERTIFICATE-----'
    ].join('\n')

    const result = redactSecrets(benign)

    expect(result.redactedCount).toBe(0)
    expect(result.text).toBe(benign)
    expect(hasStructuredSecretMaterial(benign)).toBe(false)
  })

  it('user scans CJK prose and ellipsis text when building decoded safety views, then fast path avoids transforms and false positives', () => {
    const benignProse = [
      '系统日志：任务执行完成（耗时 12ms），状态正常！是否继续？请查看输出…',
      'Truncated output preview… — en-dash – quotes “hello” and ‘world’.',
      '日本語テスト：設定が完了しました。パッケージを確認しています…',
      '한국어 로그: 모든 검사가 정상적으로 완료되었습니다…'
    ].join('\n')
    const withInvalidPercent = `${benignProse}\nInvalid percent markers stay untouched: 100%ZZ and 100%FF.`

    const fastView = buildDecodedSafetyView(benignProse)
    expect(fastView.hasDecodedTransforms).toBe(false)
    expect(fastView.spanStarts).toBeNull()
    expect(fastView.spanEnds).toBeNull()
    expect(fastView.text).toBe(benignProse)

    const fallbackView = buildDecodedSafetyView(withInvalidPercent)
    expect(fallbackView.hasDecodedTransforms).toBe(false)
    expect(fallbackView.spanStarts).toBeNull()
    expect(fallbackView.spanEnds).toBeNull()
    expect(fallbackView.text).toBe(withInvalidPercent)

    const result = redactSecrets(benignProse)
    expect(result.redactedCount).toBe(0)
    expect(result.text).toBe(benignProse)
    expect(hasStructuredSecretMaterial(benignProse)).toBe(false)
  })

  it('user encounters percent, unicode escape, zero-width, or fullwidth obfuscated secrets when redacting, then original spans are scrubbed', () => {
    const urlEncoded = 'url=sk%2Dant%2Dapi03%2Dabcdef1234567890'
    const jsonEscaped = '{"token":"\\u0073\\u006b-1234567890abcdef1234"}'
    const zeroWidthSplit = 'key=gh\u200Bp_abcdefgh\u202Eijkl12345678'
    const fullwidth = 'leak=ｓｋ－1234567890abcdef1234'
    const encodedPem =
      '-----BEGIN%20PRIVATE%20KEY-----%0AMIIEpAIBAAKCAQEA1234%0A-----END%20PRIVATE%20KEY-----'

    const urlResult = redactSecrets(urlEncoded)
    expect(urlResult.redactedCount).toBe(1)
    expect(urlResult.text).toBe(`url=${REDACTED_SECRET_PLACEHOLDER}`)
    expect(hasStructuredSecretMaterial(urlEncoded)).toBe(true)

    const jsonResult = redactSecrets(jsonEscaped)
    expect(jsonResult.redactedCount).toBe(1)
    expect(JSON.parse(jsonResult.text)).toEqual({ token: REDACTED_SECRET_PLACEHOLDER })
    expect(hasStructuredSecretMaterial(jsonEscaped)).toBe(true)

    const zwResult = redactSecrets(zeroWidthSplit)
    expect(zwResult.redactedCount).toBe(1)
    expect(zwResult.text).toBe(`key=${REDACTED_SECRET_PLACEHOLDER}`)
    expect(hasStructuredSecretMaterial(zeroWidthSplit)).toBe(true)

    const fwResult = redactSecrets(fullwidth)
    expect(fwResult.redactedCount).toBe(1)
    expect(fwResult.text).toBe(`leak=${REDACTED_SECRET_PLACEHOLDER}`)
    expect(hasStructuredSecretMaterial(fullwidth)).toBe(true)

    const pemResult = redactSecrets(encodedPem)
    expect(pemResult.redactedCount).toBe(1)
    expect(pemResult.text).toBe(REDACTED_SECRET_PLACEHOLDER)
    expect(hasStructuredSecretMaterial(encodedPem)).toBe(true)
  })

  it('user scans encoded and unicode-obfuscated secrets when building safety views, then compact spans map exact original ranges', () => {
    const mathBold = 'key=𝐬𝐤-1234567890abcdef1234'
    const combiningMark = 'key=s\u0301k-1234567890abcdef1234'
    const encodedUri = 'db=postgres%3A%2F%2Fadmin%3As3cr3tPass%40db.example.com%3A5432%2Fapp'

    const mathView = buildDecodedSafetyView(mathBold)
    expect(mathView.hasDecodedTransforms).toBe(true)
    expect(mathView.spanStarts).toBeInstanceOf(Int32Array)
    expect(mathView.spanEnds).toBeInstanceOf(Int32Array)
    expect(mathView.spanStarts?.length).toBe(mathView.text.length)
    expect(mathView.spanEnds?.length).toBe(mathView.text.length)

    const mathResult = redactSecrets(mathBold)
    expect(mathResult.redactedCount).toBe(1)
    expect(mathResult.text).toBe(`key=${REDACTED_SECRET_PLACEHOLDER}`)

    const combiningResult = redactSecrets(combiningMark)
    expect(combiningResult.redactedCount).toBe(1)
    expect(combiningResult.text).toBe(`key=${REDACTED_SECRET_PLACEHOLDER}`)

    const uriResult = redactSecrets(encodedUri)
    expect(uriResult.redactedCount).toBe(1)
    expect(uriResult.text).toBe(
      `db=postgres%3A%2F%2Fadmin%3A${REDACTED_SECRET_PLACEHOLDER}%40db.example.com%3A5432%2Fapp`
    )
  })

  it('user passes double-encoded non-secret strings when scanning single-layer decoded views, then decoding does not recurse', () => {
    const doubleEncoded = 'ref=%2573%256b%252d1234567890abcdef1234'
    const result = redactSecrets(doubleEncoded)

    expect(result.redactedCount).toBe(0)
    expect(result.text).toBe(doubleEncoded)
    expect(hasStructuredSecretMaterial(doubleEncoded)).toBe(false)
  })

  it('user redacts adjacent tokens and CRLF secrets when prefiltering runs, then spans match', () => {
    // Known secrets still redact when no built-in secret prefix/keyword appears in the output.
    const knownOnly = redactSecrets('result=[opaque_binding_val_7749]', ['opaque_binding_val_7749'])
    expect(knownOnly).toEqual({
      text: `result=[${REDACTED_SECRET_PLACEHOLDER}]`,
      redactedCount: 1
    })

    // Adjacent Bearer + Anthropic token separated by ':' redacts both spans cleanly via COMBINED_TOKEN_RE.
    const adjacent = `hdr=Bearer ${'a'.repeat(18)}:sk-ant-api03-abcdef`
    expect(redactSecrets(adjacent)).toEqual({
      text: `hdr=${REDACTED_SECRET_PLACEHOLDER}:${REDACTED_SECRET_PLACEHOLDER}`,
      redactedCount: 2
    })

    // CRLF multi-line assignments + metadata key containing a nested credential URI.
    const crlfPayload = [
      'status: healthy',
      `STRIPE_SECRET_LIVE = "${'Z9x8W7v6U5t4S3r2Q1'}"`,
      'api_key_url=https://svc:Sup3rS3cr3tPass!@vault.example.com/v1',
      `aws=${'ASIA'}${'9'.repeat(16)}`
    ].join('\r\n')
    const crlfResult = redactSecrets(crlfPayload)
    expect(crlfResult.redactedCount).toBe(3)
    expect(crlfResult.text).toBe(
      [
        'status: healthy',
        `STRIPE_SECRET_LIVE = "${REDACTED_SECRET_PLACEHOLDER}"`,
        `api_key_url=https://svc:${REDACTED_SECRET_PLACEHOLDER}@vault.example.com/v1`,
        `aws=${REDACTED_SECRET_PLACEHOLDER}`
      ].join('\r\n')
    )

    // Lazy safety view materializes accurate back-mapped spans when first transform occurs after a long ASCII prefix.
    const longPrefix = 'normal build log line without escapes\n'.repeat(64)
    const lateEncoded = `${longPrefix}token=sk%2Dproj%2D1234567890abcdef1234\nsuffix=ok`
    const lateView = buildDecodedSafetyView(lateEncoded)
    expect(lateView.hasDecodedTransforms).toBe(true)
    expect(lateView.spanStarts?.length).toBe(lateView.text.length)
    expect(redactSecrets(lateEncoded)).toEqual({
      text: `${longPrefix}token=${REDACTED_SECRET_PLACEHOLDER}\nsuffix=ok`,
      redactedCount: 1
    })
  })

  it('user builds decoded safety views when scanning hidden controls, then raw and encoded controls flag without word joiner', () => {
    // Clean fast-path inputs (ASCII and CJK prose) and invalid percent fallbacks report false.
    expect(buildDecodedSafetyView('clean developer note').hasHiddenControlChars).toBe(false)
    expect(buildDecodedSafetyView('系统日志：运行正常…').hasHiddenControlChars).toBe(false)
    expect(buildDecodedSafetyView('100%ZZ and 100%FF').hasHiddenControlChars).toBe(false)
    // Combining mark triggers NFKD transform but is not a hidden control character.
    const combiningView = buildDecodedSafetyView('s\u0301k-plain')
    expect(combiningView.hasDecodedTransforms).toBe(true)
    expect(combiningView.hasHiddenControlChars).toBe(false)

    // Standalone U+2060 (word joiner) is stripped for obfuscation safety but excluded from hidden control chars.
    const rawWordJoiner = buildDecodedSafetyView('hello\u2060world')
    expect(rawWordJoiner.hasDecodedTransforms).toBe(true)
    expect(rawWordJoiner.text).toBe('helloworld')
    expect(rawWordJoiner.hasHiddenControlChars).toBe(false)
    expect(buildDecodedSafetyView('hello%E2%81%A0world').hasHiddenControlChars).toBe(false)
    expect(buildDecodedSafetyView('hello\\u2060world').hasHiddenControlChars).toBe(false)

    // Raw zero-width, bidi override, bidi isolate, and BOM characters set hasHiddenControlChars.
    for (const raw of ['a\u200Bb', 'a\u202Eb', 'a\u2066b', '\uFEFFleading']) {
      const view = buildDecodedSafetyView(raw)
      expect(view.hasDecodedTransforms).toBe(true)
      expect(view.hasHiddenControlChars).toBe(true)
    }

    // Percent-encoded and JSON unicode-escaped hidden control chars also set hasHiddenControlChars.
    for (const encoded of ['a%E2%80%8Bb', 'a%E2%80%AEb', 'a\\u200Bb', 'a\\u202Eb', 'a\\uFEFFb']) {
      const view = buildDecodedSafetyView(encoded)
      expect(view.hasDecodedTransforms).toBe(true)
      expect(view.hasHiddenControlChars).toBe(true)
      expect(view.text).toBe('ab')
    }
  })

  it('user checks structured secrets when gating developer notes, then structured credentials match while benign notes stay clear', () => {
    const fakeAwsIdSuffix = 'FAKE2345'.repeat(2)
    const rawJwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkFsaWNlIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
    const puttyKey = [
      'PuTTY-User-Key-File-3: ssh-ed25519',
      'Encryption: none',
      'Public-Lines: 1',
      'AAAAC3NzaC1lZDI1NTE5AAAAIBenignPublicKeyLine',
      'Private-Lines: 1',
      'AAAAIGZha2VQcml2YXRlS2V5TGluZTEyMzQ1Njc4OTA=',
      'Private-MAC: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    ].join('\n')

    const structuredSecrets = [
      'sk_live_1234567890abcdef',
      'ghu_abcdefghijkl12345678',
      `ASIA${fakeAwsIdSuffix}`,
      'npm_1234567890abcdef',
      'pypi-AgEIcHlwaS5vcmcCJD123456',
      'xoxb-1234567890-abcdef1234',
      'whsec_1234567890abcdef123456',
      'glpat-1234567890abcdefghij',
      rawJwt,
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234567890abcdef\n-----END RSA PRIVATE KEY-----',
      puttyKey,
      'Authorization: Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ==',
      'Basic dXNlcjpwYXNzd29yZA==',
      'machine api.github.com login alice password MultiLineNetrcSecret42'
    ]

    for (const sample of structuredSecrets) {
      expect(hasStructuredSecretMaterial(sample)).toBe(true)
    }

    // Encoded/obfuscated structured secret detected both automatically and with caller-provided decoded text.
    const encodedToken = 'key=sk%5Flive%5F1234567890abcdef'
    expect(hasStructuredSecretMaterial(encodedToken)).toBe(true)
    const decodedView = buildDecodedSafetyView(encodedToken)
    expect(hasStructuredSecretMaterial(encodedToken, decodedView.text)).toBe(true)
    // Raw fallback still detects raw token when caller passes a different normalizedDecodedText.
    expect(hasStructuredSecretMaterial('sk_live_1234567890abcdef', 'sanitized-placeholder')).toBe(
      true
    )
    expect(hasStructuredSecretMaterial('sk_live_1234567890abcdef', '')).toBe(true)
    expect(hasStructuredSecretMaterial('', 'sk_live_1234567890abcdef')).toBe(true)

    // Realistic benign developer notes, heuristic assignments, and connection URIs do not trigger structured detection.
    const benignNotes = [
      'OAuth: token: Validate before route dispatch.',
      'Schema: api_key: z.string().min(1)',
      'JWT config: secret: config.jwtSecret',
      'const password = hashPassword(input)',
      'DATABASE_URL=postgres://alice:s3cr3tPass@db.example.com:5432/prod',
      'OPENAI_API_KEY=xK9mP2qR7vL4nW8z'
    ]

    for (const note of benignNotes) {
      expect(hasStructuredSecretMaterial(note)).toBe(false)
    }
    expect(hasStructuredSecretMaterial('')).toBe(false)
  })
})
