import React, { useEffect, useState } from 'react';

interface DurationNumberInputProps {
  value: number;
  min?: number;
  max?: number;
  disabled?: boolean;
  onCommit: (seconds: number) => void;
  className?: string;
  ariaLabel?: string;
}

export const DurationNumberInput: React.FC<DurationNumberInputProps> = ({
  value,
  min = 2,
  max = 60,
  disabled = false,
  onCommit,
  className = '',
  ariaLabel = 'Video duration in seconds',
}) => {
  const safeRounded = Math.max(min, Math.min(max, Math.round(value || min)));
  const [draft, setDraft] = useState<string>(String(safeRounded));
  const [isEditing, setIsEditing] = useState<boolean>(false);

  useEffect(() => {
    if (!isEditing) {
      setDraft(String(safeRounded));
    }
  }, [safeRounded, isEditing]);

  const commitValue = (raw: string) => {
    const trimmed = raw.trim();
    if (trimmed === '') {
      setDraft(String(safeRounded));
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      setDraft(String(safeRounded));
      return;
    }
    const clamped = Math.max(min, Math.min(max, Math.round(parsed)));
    setDraft(String(clamped));
    onCommit(clamped);
  };

  return (
    <input
      type="number"
      min={min}
      max={max}
      disabled={disabled}
      value={draft}
      aria-label={ariaLabel}
      className={className}
      onFocus={(e) => {
        setIsEditing(true);
        setDraft(String(safeRounded));
        e.currentTarget.select();
      }}
      onChange={(e) => {
        const raw = e.target.value;
        setDraft(raw);
        if (raw.trim() === '') return;
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed >= min && parsed <= max) {
          onCommit(Math.round(parsed));
        }
      }}
      onBlur={() => {
        setIsEditing(false);
        commitValue(draft);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.currentTarget.blur();
        } else if (e.key === 'Escape') {
          setIsEditing(false);
          setDraft(String(safeRounded));
          e.currentTarget.blur();
        }
      }}
    />
  );
};
