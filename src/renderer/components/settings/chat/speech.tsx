import { Button, IconTooltipButton, RadioSelect, Toggle } from '@mico/ui'
import { SquareIcon, Volume2Icon } from 'lucide-react'
import * as React from 'react'

import { useReadingEditor, useReadingPreference } from '../appearances/reading-preferences'
import { SettingsRangeSlider } from '../settings-controls'
import { SettingsRow } from '../settings-row'
import { SettingsCardAlert } from '../settings-shell'
import './speech.css'

const EMPTY_VOICES: readonly SpeechSynthesisVoice[] = Object.freeze([])

function localVoices(): SpeechSynthesisVoice[] {
  if (!window.SpeechSynthesisUtterance) return []
  return window.speechSynthesis?.getVoices().filter((voice) => voice.localService) ?? []
}

function areVoiceListsEqual(
  previous: readonly SpeechSynthesisVoice[],
  next: readonly SpeechSynthesisVoice[]
): boolean {
  if (previous.length !== next.length) return false
  for (let index = 0; index < previous.length; index += 1) {
    if (previous[index] !== next[index] && previous[index].voiceURI !== next[index].voiceURI) {
      return false
    }
  }
  return true
}

const voiceStoreListeners = new Set<() => void>()
let cachedLocalVoices: readonly SpeechSynthesisVoice[] = EMPTY_VOICES
let boundSpeechSynthesis: SpeechSynthesis | null = null

function emitVoiceStore(): void {
  for (const listener of Array.from(voiceStoreListeners)) {
    if (voiceStoreListeners.has(listener)) listener()
  }
}

function refreshLocalVoices(): boolean {
  const next = localVoices()
  if (areVoiceListsEqual(cachedLocalVoices, next)) return false
  cachedLocalVoices = next.length > 0 ? next : EMPTY_VOICES
  emitVoiceStore()
  return true
}

function handleVoicesChanged(): void {
  refreshLocalVoices()
}

function subscribeLocalVoices(listener: () => void): () => void {
  voiceStoreListeners.add(listener)
  const synthesis = window.speechSynthesis ?? null
  if (synthesis !== boundSpeechSynthesis) {
    boundSpeechSynthesis?.removeEventListener('voiceschanged', handleVoicesChanged)
    boundSpeechSynthesis = synthesis
    boundSpeechSynthesis?.addEventListener('voiceschanged', handleVoicesChanged)
  }
  refreshLocalVoices()

  return () => {
    voiceStoreListeners.delete(listener)
    if (voiceStoreListeners.size === 0 && boundSpeechSynthesis) {
      boundSpeechSynthesis.removeEventListener('voiceschanged', handleVoicesChanged)
      boundSpeechSynthesis = null
    }
  }
}

function getLocalVoicesSnapshot(): readonly SpeechSynthesisVoice[] {
  if (voiceStoreListeners.size === 0) {
    const next = localVoices()
    if (!areVoiceListsEqual(cachedLocalVoices, next)) {
      cachedLocalVoices = next.length > 0 ? next : EMPTY_VOICES
    }
  }
  return cachedLocalVoices
}

function useLocalVoices(): readonly SpeechSynthesisVoice[] {
  return React.useSyncExternalStore(
    subscribeLocalVoices,
    getLocalVoicesSnapshot,
    () => EMPTY_VOICES
  )
}

function stripMarkdownForSpeech(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, ' Code block omitted. ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, '$1')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
}

interface SpeechController {
  playing: boolean
  error: string | null
  play: (text: string) => void
}

function useSpeech(): SpeechController {
  const voice = useReadingPreference('voice')
  const rate = useReadingPreference('rate')
  const [playing, setPlaying] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const voices = useLocalVoices()
  const active = React.useRef<SpeechSynthesisUtterance | null>(null)

  const stop = React.useCallback(() => {
    if (!active.current) return
    active.current = null
    window.speechSynthesis.cancel()
  }, [])
  React.useEffect(() => stop, [stop])

  function play(text: string): void {
    if (playing) {
      stop()
      setPlaying(false)
      return
    }
    const available = voices.length ? voices : localVoices()
    const selected = voice ? available.find((v) => v.voiceURI === voice) : available[0]
    if (!selected) {
      setError('Choose an available local voice in Chat settings.')
      return
    }
    const spoken = stripMarkdownForSpeech(text)
    if (!spoken) {
      setError('Nothing readable in this reply.')
      return
    }
    setError(null)
    const request = new SpeechSynthesisUtterance(spoken)
    request.voice = selected
    request.lang = selected.lang
    request.rate = rate
    function finish(failed: boolean): void {
      if (active.current !== request) return
      active.current = null
      setPlaying(false)
      if (failed) setError('Playback failed. Try another local voice in Chat settings.')
    }
    request.onend = () => finish(false)
    request.onerror = ({ error: speechError }) =>
      finish(speechError !== 'interrupted' && speechError !== 'canceled')
    window.speechSynthesis.cancel()
    active.current = request
    setPlaying(true)
    window.speechSynthesis.speak(request)
  }
  return { playing, error, play }
}

const SpeechButtonInner = React.memo(function SpeechButtonInner({
  text
}: {
  text: string
}): React.JSX.Element {
  const { playing, error, play } = useSpeech()
  return (
    <>
      <IconTooltipButton
        className="rounded-lg text-text-tertiary transition-[transform,scale,background-color,color] duration-150 ease-ll-out hover:bg-surface-hover hover:text-text-primary active:scale-[0.96] data-[speech-state=playing]:bg-brand-surface data-[speech-state=playing]:text-brand motion-reduce:transition-none motion-reduce:active:scale-100"
        data-speech-state={playing ? 'playing' : undefined}
        icon={playing ? <SquareIcon aria-hidden="true" /> : <Volume2Icon aria-hidden="true" />}
        ink={false}
        label={playing ? 'Stop reading' : 'Read aloud'}
        onClick={() => play(text)}
        size="icon-xs"
      />
      {error ? (
        <span
          className="ml-1 inline-flex items-center rounded-md border border-danger-border/50 bg-danger-surface px-2 py-0.5 text-[11px] leading-snug font-normal text-danger"
          data-speech-error=""
          role="alert"
        >
          {error}
        </span>
      ) : null}
    </>
  )
})

function SpeechButton({ text }: { text: string }): React.JSX.Element | null {
  const readAloud = useReadingPreference('readAloud')
  if (!readAloud) return null
  return <SpeechButtonInner text={text} />
}

function SpeechSettings(): React.JSX.Element {
  const { preferences, save, error } = useReadingEditor()
  const voices = useLocalVoices()
  const [probeTimedOut, setProbeTimedOut] = React.useState(false)
  const settled = probeTimedOut || voices.length > 0

  React.useEffect(() => {
    if (settled) return
    const timer = window.setTimeout(() => {
      refreshLocalVoices()
      setProbeTimedOut(true)
    }, 350)
    return () => {
      window.clearTimeout(timer)
    }
  }, [settled])

  return (
    <>
      <SettingsRow
        help={
          voices.length
            ? 'Reads completed replies aloud using an on-device voice.'
            : !settled
              ? 'Checking on-device voices…'
              : 'No on-device voices are available. Install a system voice and reopen Mico.'
        }
        htmlFor="chat-read-aloud"
        title="Read replies aloud"
        tooltip="Markdown syntax and fenced code blocks are simplified for speech."
      >
        <Toggle
          aria-label="Read replies aloud"
          checked={preferences.readAloud}
          disabled={!voices.length && !preferences.readAloud}
          id="chat-read-aloud"
          ink={false}
          onCheckedChange={(readAloud) => save({ readAloud })}
        />
      </SettingsRow>

      {preferences.readAloud && voices.length > 0 ? (
        <VoiceSettings settled={settled} voices={voices} />
      ) : null}
      {error ? <SettingsCardAlert>{error}</SettingsCardAlert> : null}
    </>
  )
}

function VoiceSettings({
  voices,
  settled
}: {
  voices: readonly SpeechSynthesisVoice[]
  settled: boolean
}): React.JSX.Element {
  const { preferences, save, error } = useReadingEditor()
  const speech = useSpeech()
  const selected = voices.find((voice) => voice.voiceURI === preferences.voice)
  return (
    <>
      <SettingsRow
        className="*:last:min-w-0 *:last:max-w-full"
        htmlFor="speech-voice"
        title="Voice"
      >
        <RadioSelect
          align="end"
          aria-label="Voice"
          className="max-w-full"
          contentClassName="max-h-64 overflow-y-auto"
          id="speech-voice"
          ink={false}
          onValueChange={(voice) => save({ voice })}
          options={[
            { label: 'System default', value: '' },
            ...(settled && !selected && preferences.voice
              ? [{ label: 'Unavailable', value: preferences.voice }]
              : []),
            ...voices.map((voice) => ({
              label: (
                <span className="flex w-full min-w-0 items-center justify-between gap-3">
                  <span className="truncate">{voice.name}</span>
                  <span className="shrink-0 text-xs text-text-tertiary">{voice.lang}</span>
                </span>
              ),
              value: voice.voiceURI
            }))
          ]}
          value={preferences.voice}
        />
      </SettingsRow>

      <SettingsRow
        className="*:last:min-w-0 *:last:max-w-full"
        htmlFor="speech-reading-speed"
        title="Reading speed"
      >
        <div className="flex max-w-full flex-wrap items-center gap-3">
          <SettingsRangeSlider
            aria-label="Reading speed"
            aria-valuetext={`${preferences.rate.toFixed(1)} times speed`}
            id="speech-reading-speed"
            max={2}
            min={0.5}
            onValueChange={(rate) => save({ rate })}
            step={0.1}
            value={preferences.rate}
            valueLabel={`${preferences.rate.toFixed(1)}×`}
          />
          <Button
            ink={false}
            onClick={() => speech.play('Welcome to Mico. This is a sample reply.')}
            size="sm"
            type="button"
            variant="outline"
          >
            {speech.playing ? <SquareIcon /> : <Volume2Icon />}
            {speech.playing ? 'Stop' : 'Test voice'}
          </Button>
        </div>
      </SettingsRow>
      {error || speech.error ? (
        <SettingsCardAlert>{error || speech.error}</SettingsCardAlert>
      ) : null}
    </>
  )
}

export { SpeechButton, SpeechSettings, stripMarkdownForSpeech }
