export function KlokMark({ className = "wordmark-mark" }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <path d="M53 32 A21 21 0 1 1 32 11" stroke="currentColor" strokeWidth="12" strokeLinecap="butt" />
      <circle cx="45.5" cy="18.5" r="7.8" fill="var(--accent, #ff6b57)" />
    </svg>
  );
}
