// One bar that fills up: months read, or the way to a target. The length stops
// at 100%, and the text beside it carries the real number.
export function Meter({ done, total, label }: { done: number; total: number; label: string }) {
  const percent = total > 0 ? Math.min(100, Math.max(0, Math.round((done / total) * 100))) : 0;
  return (
    <div className="bar-track" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={total} aria-valuenow={Math.min(done, total)}>
      <div className="bar-fill" style={{ width: `${percent}%` }} />
    </div>
  );
}
