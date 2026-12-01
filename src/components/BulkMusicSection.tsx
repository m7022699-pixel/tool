import React, { useEffect, useRef, useState } from 'react';
import { AudioSettings } from '../types';
import { createLoopAudioBuffer } from '../utils/audioGenerator';
import {
  Music,
  Upload,
  Play,
  Pause,
  Trash2,
  Volume2,
  Repeat,
  ChevronDown,
  ChevronUp,
  Sparkles,
  Check,
  Disc3,
} from 'lucide-react';

interface BulkMusicSectionProps {
  audio: AudioSettings;
  disabled?: boolean;
  isExpanded: boolean;
  onToggleExpand: () => void;
  onChangeAudio: (patch: Partial<AudioSettings>) => void;
}

const AMBIENT_TRACKS: {
  id: 'cinematic-pulse' | 'subtle-mystery' | 'vintage-warmth';
  name: string;
  desc: string;
}[] = [
  {
    id: 'cinematic-pulse',
    name: 'Cinematic Pulse',
    desc: 'Deep warm sub drone with gentle rhythm',
  },
  {
    id: 'subtle-mystery',
    name: 'Subtle Mystery',
    desc: 'Ethereal ambient chord shimmer for facts',
  },
  {
    id: 'vintage-warmth',
    name: 'Vintage Warmth',
    desc: 'Lo-fi warm tape tone for story reels',
  },
];

export const BulkMusicSection: React.FC<BulkMusicSectionProps> = ({
  audio,
  disabled = false,
  isExpanded,
  onToggleExpand,
  onChangeAudio,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const audioPreviewRef = useRef<HTMLAudioElement | null>(null);
  const synthSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const synthGainRef = useRef<GainNode | null>(null);
  const synthCtxRef = useRef<AudioContext | null>(null);

  const [isPlayingCustom, setIsPlayingCustom] = useState(false);
  const [activePresetPreview, setActivePresetPreview] = useState<string | null>(null);

  const stopAllAudio = () => {
    if (audioPreviewRef.current) {
      audioPreviewRef.current.pause();
      audioPreviewRef.current.currentTime = 0;
    }
    if (synthSourceRef.current) {
      try {
        synthSourceRef.current.stop();
      } catch {
        // ignore
      }
      synthSourceRef.current = null;
    }
    synthGainRef.current = null;
    if (synthCtxRef.current) {
      try {
        synthCtxRef.current.close();
      } catch {
        // ignore
      }
      synthCtxRef.current = null;
    }
    setIsPlayingCustom(false);
    setActivePresetPreview(null);
  };

  useEffect(() => {
    return () => {
      stopAllAudio();
    };
  }, []);

  useEffect(() => {
    if (disabled) {
      stopAllAudio();
    }
  }, [disabled]);

  const handleUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    stopAllAudio();
    const objectUrl = URL.createObjectURL(file);
    onChangeAudio({
      enabled: true,
      customAudioUrl: objectUrl,
      customAudioName: file.name,
      customAudioSize: file.size,
      ambientTrack: 'none',
      volume: audio.volume ?? 0.7,
      loop: audio.loop ?? true,
    });
    e.target.value = '';
  };

  const handleRemoveCustom = () => {
    stopAllAudio();
    onChangeAudio({
      customAudioUrl: undefined,
      customAudioName: undefined,
      customAudioSize: undefined,
    });
  };

  const toggleCustomPlay = () => {
    if (!audio.customAudioUrl) return;
    if (isPlayingCustom) {
      stopAllAudio();
      return;
    }
    stopAllAudio();
    if (!audioPreviewRef.current) {
      audioPreviewRef.current = new Audio(audio.customAudioUrl);
    } else {
      audioPreviewRef.current.src = audio.customAudioUrl;
    }
    audioPreviewRef.current.volume = audio.volume ?? 0.7;
    audioPreviewRef.current.loop = audio.loop ?? true;
    audioPreviewRef.current.play().catch(() => {});
    setIsPlayingCustom(true);
    audioPreviewRef.current.onended = () => {
      if (!(audio.loop ?? true)) {
        setIsPlayingCustom(false);
      }
    };
  };

  const togglePresetPreview = async (
    track: 'cinematic-pulse' | 'subtle-mystery' | 'vintage-warmth'
  ) => {
    if (activePresetPreview === track) {
      stopAllAudio();
      return;
    }
    stopAllAudio();
    try {
      const AudioContextClass =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext })
          .webkitAudioContext;
      const ctx = new AudioContextClass();
      synthCtxRef.current = ctx;
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }
      const buffer = await createLoopAudioBuffer(ctx, track, 8.0);
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.loop = true;
      const gain = ctx.createGain();
      gain.gain.value = audio.volume ?? 0.7;
      source.connect(gain);
      gain.connect(ctx.destination);
      source.start();
      synthSourceRef.current = source;
      synthGainRef.current = gain;
      setActivePresetPreview(track);
    } catch (err) {
      console.error('Failed to preview ambient track:', err);
    }
  };

  const handleToggleEnabled = (nextEnabled: boolean) => {
    if (!nextEnabled) {
      stopAllAudio();
      onChangeAudio({ enabled: false });
      return;
    }
    // If enabling with no track selected yet, automatically pick a pleasant default track
    const needsDefaultTrack =
      !audio.customAudioUrl && (!audio.ambientTrack || audio.ambientTrack === 'none');
    onChangeAudio({
      enabled: true,
      ...(needsDefaultTrack ? { ambientTrack: 'cinematic-pulse' } : {}),
    });
  };

  const activeTrackLabel = !audio.enabled
    ? 'Muted'
    : audio.customAudioUrl
    ? audio.customAudioName || 'Custom Audio'
    : audio.ambientTrack && audio.ambientTrack !== 'none'
    ? AMBIENT_TRACKS.find((t) => t.id === audio.ambientTrack)?.name ||
      audio.ambientTrack
    : 'No Track Selected';

  const formatFileSize = (bytes?: number) => {
    if (!bytes) return '';
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  return (
    <div className="bg-neutral-900 border border-neutral-800 rounded-xl overflow-hidden">
      <input
        ref={fileInputRef}
        type="file"
        accept="audio/*,.mp3,.wav,.m4a,.ogg,.aac"
        onChange={handleUpload}
        className="hidden"
      />

      {/* Header */}
      <div className="px-5 py-3.5 flex flex-wrap items-center justify-between gap-3">
        <div
          onClick={onToggleExpand}
          className="flex items-center gap-3 cursor-pointer flex-1 min-w-0"
        >
          <div
            className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 transition-colors ${
              audio.enabled
                ? 'bg-rose-600 text-white'
                : 'bg-neutral-950 border border-neutral-800 text-neutral-400'
            }`}
          >
            <Music className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-bold text-neutral-100">
                Background Music (All Bulk Videos)
              </h2>
              <span
                className={`text-[11px] font-mono px-2 py-0.5 rounded border truncate max-w-[220px] ${
                  audio.enabled
                    ? 'bg-rose-950/50 border-rose-700/60 text-rose-300'
                    : 'bg-neutral-950 border-neutral-800 text-neutral-400'
                }`}
              >
                {activeTrackLabel}
                {audio.enabled
                  ? ` · ${Math.round((audio.volume ?? 0.7) * 100)}%`
                  : ''}
              </span>
            </div>
            <p className="text-xs text-neutral-400 mt-0.5 truncate">
              Upload your own MP3/WAV or pick a seamless ambient track for every video (can also customize per video in Preview).
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          <label className="relative inline-flex items-center cursor-pointer">
            <input
              type="checkbox"
              disabled={disabled}
              checked={audio.enabled}
              onChange={(e) => handleToggleEnabled(e.target.checked)}
              className="sr-only peer"
              aria-label="Enable background music for bulk videos"
            />
            <div className="w-10 h-5 bg-neutral-800 rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-rose-600" />
          </label>

          <button
            type="button"
            onClick={onToggleExpand}
            className="px-2.5 py-1.5 rounded-lg bg-neutral-800 hover:bg-neutral-700 text-xs font-medium text-neutral-200 flex items-center gap-1 cursor-pointer"
          >
            <span>{isExpanded ? 'Hide' : 'Music Options'}</span>
            {isExpanded ? (
              <ChevronUp className="w-3.5 h-3.5" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5" />
            )}
          </button>
        </div>
      </div>

      {/* Expanded Body */}
      {isExpanded && (
        <div className="px-5 pb-5 pt-3 border-t border-neutral-800 space-y-4">
          {!audio.enabled && (
            <div className="p-3 rounded-xl bg-neutral-950/70 border border-neutral-800 flex items-center justify-between gap-3">
              <span className="text-xs text-neutral-300">
                Background music is currently muted for bulk videos.
              </span>
              <button
                type="button"
                disabled={disabled}
                onClick={() => handleToggleEnabled(true)}
                className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-semibold cursor-pointer"
              >
                Enable Music
              </button>
            </div>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            {/* Upload Custom Audio */}
            <div className="lg:col-span-5 bg-neutral-950/70 border border-neutral-800 rounded-xl p-4 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-neutral-200 flex items-center gap-1.5">
                  <Upload className="w-3.5 h-3.5 text-rose-500" />
                  <span>Upload Your Music (MP3, WAV, M4A)</span>
                </h3>
              </div>

              {!audio.customAudioUrl ? (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => fileInputRef.current?.click()}
                  className="w-full border-2 border-dashed border-neutral-800 hover:border-rose-500/60 bg-neutral-900/40 hover:bg-neutral-900/80 rounded-xl p-4 text-center cursor-pointer transition-colors"
                >
                  <Music className="w-5 h-5 text-rose-500 mx-auto mb-1.5" />
                  <div className="text-xs font-semibold text-neutral-200">
                    Click to Upload Background Music
                  </div>
                  <div className="text-[11px] text-neutral-400 mt-0.5">
                    Any MP3, WAV, M4A, OGG, or AAC track
                  </div>
                </button>
              ) : (
                <div className="bg-neutral-900 border border-neutral-800 rounded-xl p-3 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <div className="w-8 h-8 rounded-lg bg-rose-600/20 text-rose-400 flex items-center justify-center shrink-0">
                        <Disc3 className="w-4 h-4" />
                      </div>
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-neutral-100 truncate">
                          {audio.customAudioName || 'Uploaded Audio'}
                        </div>
                        <div className="text-[10px] text-neutral-400">
                          {formatFileSize(audio.customAudioSize)} · Ready for all videos
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={toggleCustomPlay}
                        className="px-2 py-1 rounded-lg bg-neutral-800 hover:bg-neutral-700 text-xs text-neutral-100 flex items-center gap-1 cursor-pointer"
                      >
                        {isPlayingCustom ? (
                          <Pause className="w-3 h-3 fill-current text-rose-400" />
                        ) : (
                          <Play className="w-3 h-3 fill-current" />
                        )}
                        <span>{isPlayingCustom ? 'Pause' : 'Play'}</span>
                      </button>
                      <button
                        type="button"
                        disabled={disabled}
                        onClick={() => fileInputRef.current?.click()}
                        className="px-2 py-1 rounded-lg bg-neutral-800 hover:bg-neutral-700 text-xs text-neutral-200 cursor-pointer"
                      >
                        Replace
                      </button>
                      <button
                        type="button"
                        disabled={disabled}
                        onClick={handleRemoveCustom}
                        className="p-1 text-neutral-400 hover:text-rose-400 rounded-lg cursor-pointer"
                        title="Remove custom track"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 text-[11px] text-emerald-400">
                    <Check className="w-3.5 h-3.5" />
                    <span>Will be embedded in every rendered bulk video</span>
                  </div>
                </div>
              )}

              {/* Volume & Seamless Loop */}
              <div className="pt-2 border-t border-neutral-800 space-y-2.5">
                <div>
                  <div className="flex items-center justify-between text-xs mb-1">
                    <span className="text-neutral-300 flex items-center gap-1.5">
                      <Volume2 className="w-3.5 h-3.5 text-rose-400" />
                      <span>Music Volume</span>
                    </span>
                    <span className="font-mono text-[11px] tabular-nums text-neutral-200 bg-neutral-900 px-1.5 py-0.5 rounded border border-neutral-800">
                      {Math.round((audio.volume ?? 0.7) * 100)}%
                    </span>
                  </div>
                  <input
                    type="range"
                    disabled={disabled}
                    min={0}
                    max={1}
                    step={0.05}
                    value={audio.volume ?? 0.7}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      onChangeAudio({ volume: val });
                      if (audioPreviewRef.current) {
                        audioPreviewRef.current.volume = val;
                      }
                      if (synthGainRef.current) {
                        synthGainRef.current.gain.value = val;
                      }
                    }}
                    className="w-full accent-rose-600 h-1.5 bg-neutral-800 rounded-lg cursor-pointer"
                  />
                </div>

                <label className="flex items-center justify-between text-xs text-neutral-300 cursor-pointer">
                  <span className="flex items-center gap-1.5">
                    <Repeat className="w-3.5 h-3.5 text-neutral-400" />
                    <span>Seamless Loop Audio</span>
                  </span>
                  <input
                    type="checkbox"
                    disabled={disabled}
                    checked={audio.loop ?? true}
                    onChange={(e) => onChangeAudio({ loop: e.target.checked })}
                    className="accent-rose-600 w-4 h-4 cursor-pointer"
                  />
                </label>
              </div>
            </div>

            {/* Built-in Ambient Loop Presets */}
            <div className="lg:col-span-7 bg-neutral-950/70 border border-neutral-800 rounded-xl p-4 space-y-2.5">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-neutral-200 flex items-center gap-1.5">
                  <Sparkles className="w-3.5 h-3.5 text-amber-400" />
                  <span>Or Choose a Built-In Ambient Loop Track</span>
                </h3>
                <span className="text-[11px] text-neutral-400">Royalty-Free</span>
              </div>

              <div className="grid grid-cols-1 gap-2">
                {AMBIENT_TRACKS.map((track) => {
                  const isSelected =
                    audio.enabled &&
                    !audio.customAudioUrl &&
                    audio.ambientTrack === track.id;
                  const isPlayingThis = activePresetPreview === track.id;

                  return (
                    <div
                      key={track.id}
                      onClick={() => {
                        if (disabled) return;
                        stopAllAudio();
                        onChangeAudio({
                          enabled: true,
                          ambientTrack: track.id,
                          customAudioUrl: undefined,
                          customAudioName: undefined,
                          customAudioSize: undefined,
                        });
                      }}
                      className={`p-3 rounded-xl border flex items-center justify-between gap-3 cursor-pointer transition-all ${
                        isSelected
                          ? 'border-rose-500 bg-rose-950/25 ring-1 ring-rose-500/40'
                          : 'border-neutral-800 bg-neutral-900/50 hover:bg-neutral-900 hover:border-neutral-700'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-neutral-100 flex items-center gap-2">
                          <span>{track.name}</span>
                          {isSelected && (
                            <span className="px-1.5 py-0.5 rounded bg-rose-600 text-white text-[10px] font-medium">
                              Active
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-neutral-400 mt-0.5">
                          {track.desc}
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          togglePresetPreview(track.id);
                        }}
                        className="p-2 rounded-lg bg-neutral-800 hover:bg-neutral-700 text-neutral-200 shrink-0 cursor-pointer"
                        title={isPlayingThis ? 'Pause preview' : 'Preview track'}
                      >
                        {isPlayingThis ? (
                          <Pause className="w-3.5 h-3.5 fill-current text-rose-400" />
                        ) : (
                          <Play className="w-3.5 h-3.5 fill-current ml-0.5" />
                        )}
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
