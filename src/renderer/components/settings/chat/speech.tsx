import { Button, IconTooltipButton, RadioSelect, Toggle } from '@mico/ui'
import { SquareIcon, Volume2Icon } from 'lucide-react'
import * as React from 'react'

import { useReadingEditor, useReadingPreferences } from '../appearances/reading-preferences'
import { SettingsRangeSlider } from '../settings-controls'
import { SettingsRow } from '../settings-row'

function localVoices(): SpeechSynthesisVoice[] {
  if (!window.SpeechSynthesisUtterance) return []
  return window.speechSynthesis?.getVoices().filter((voice) => voice.localService) ?? []
}

interface SpeechController {
  playing: boolean
  error: string | null
  play: (text: string) => void
}

function useSpeech(): SpeechController {
  const { voice, rate } = useReadingPreferences()
  const [playing, setPlaying] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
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
    const available = localVoices()
    const selected = voice ? available.find((v) => v.voiceURI === voice) : available[0]
    if (!selected) {
      setError('Choose an available local voice in Chat settings.')
      return
    }
    setError(null)
    const request = new SpeechSynthesisUtterance(text)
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

function SpeechButton({ text }: { text: string }): React.JSX.Element | null {
  const { readAloud } = useReadingPreferences()
  const { playing, error, play } = useSpeech()
  if (!readAloud) return null
  return (
    <>
      <IconTooltipButton
        icon={playing ? <SquareIcon /> : <Volume2Icon />}
        ink={false}
        label={playing ? 'Stop reading' : 'Read aloud'}
        onClick={() => play(text)}
        size="icon-xs"
      />
      {error ? (
        <span className="text-xs text-destructive" role="alert">
          {error}
        </span>
      ) : null}
    </>
  )
}

function SpeechSettings(): React.JSX.Element {
  const { preferences, save, error } = useReadingEditor()
  const [voices, setVoices] = React.useState(localVoices)

  React.useEffect(() => {
    const refresh = (): void => setVoices(localVoices())
    window.speechSynthesis?.addEventListener('voiceschanged', refresh)
    refresh()
    return () => window.speechSynthesis?.removeEventListener('voiceschanged', refresh)
  }, [])

  return (
    <>
      <SettingsRow
        help={
          voices.length
            ? 'Play completed replies on demand using a voice installed on this device.'
            : 'No on-device voices are available. Install a system voice and reopen Mico.'
        }
        htmlFor="chat-read-aloud"
        title="Show playback controls"
      >
        <Toggle
          aria-label="Show playback controls"
          checked={preferences.readAloud}
          disabled={!voices.length && !preferences.readAloud}
          id="chat-read-aloud"
          ink={false}
          onCheckedChange={(readAloud) => save({ readAloud })}
        />
      </SettingsRow>

      {preferences.readAloud && voices.length > 0 ? <VoiceSettings voices={voices} /> : null}
      {error ? (
        <p className="px-5 py-3 text-xs text-destructive" role="alert">
          {error}
        </p>
      ) : null}
    </>
  )
}

function VoiceSettings({ voices }: { voices: SpeechSynthesisVoice[] }): React.JSX.Element {
  const { preferences, save, error } = useReadingEditor()
  const speech = useSpeech()
  const selected = voices.find((voice) => voice.voiceURI === preferences.voice)
  return (
    <>
      <SettingsRow title="Voice" className="*:last:min-w-0 *:last:max-w-full">
        <RadioSelect
          align="end"
          aria-label="Voice"
          className="max-w-full"
          contentClassName="max-h-64 overflow-y-auto"
          onValueChange={(voice) => save({ voice })}
          options={[
            { label: 'First local voice', value: '' },
            ...(!selected && preferences.voice
              ? [{ label: 'Unavailable', value: preferences.voice }]
              : []),
            ...voices.map((voice) => ({
              label: (
                <span className="truncate">
                  {voice.name} · {voice.lang}
                </span>
              ),
              value: voice.voiceURI
            }))
          ]}
          value={preferences.voice}
        />
      </SettingsRow>

      <SettingsRow title="Reading speed" className="*:last:min-w-0 *:last:max-w-full">
        <div className="flex max-w-full flex-wrap items-center gap-3">
          <SettingsRangeSlider
            aria-label="Reading speed"
            aria-valuetext={`${preferences.rate.toFixed(1)} times speed`}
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
        <p className="px-5 py-3 text-xs text-destructive" role="alert">
          {error || speech.error}
        </p>
      ) : null}
    </>
  )
}

export { SpeechButton, SpeechSettings }
