import { useEffect, useRef, useState } from 'react';

export function Copy({ text, label: accessibleLabel, className }: { text: string; label?: string; className?: string }) {
  const [message, setMessage] = useState('');
  const attempt = useRef(0);
  useEffect(() => {
    setMessage('');
    return () => { attempt.current++; };
  }, [text]);
  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => setMessage(''), 2500);
    return () => clearTimeout(timer);
  }, [message]);

  async function copy() {
    const id = ++attempt.current;
    try {
      await navigator.clipboard.writeText(text);
      if (id === attempt.current) setMessage('Copied');
    } catch {
      if (id === attempt.current) setMessage('Select and copy manually');
    }
  }
  return <>
    <button type="button" className={className} aria-label={accessibleLabel ?? 'Copy'} onClick={copy}>
      {message || 'Copy'}
    </button>
    <span className="sr-only" role="status">{message}</span>
  </>;
}
