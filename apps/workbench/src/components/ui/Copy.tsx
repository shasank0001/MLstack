import { useEffect, useState } from 'react';

export function Copy({ text, label: accessibleLabel, className }: { text: string; label?: string; className?: string }) {
  const [label, setLabel] = useState('Copy');
  useEffect(() => {
    if (label === 'Copy') return;
    const timer = setTimeout(() => setLabel('Copy'), 2500);
    return () => clearTimeout(timer);
  }, [label]);
  return <button type="button" className={className} aria-label={accessibleLabel} aria-live="polite" onClick={async () => {
    try {
      await navigator.clipboard.writeText(text);
      setLabel('Copied');
    } catch {
      setLabel('Select and copy manually');
    }
  }}>{label}</button>;
}
