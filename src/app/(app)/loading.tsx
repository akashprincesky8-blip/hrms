/** Route-change skeleton: mirrors the usual page shape (title, filters, card)
 *  so content does not jump when it arrives. */
export default function AppLoading() {
  return (
    <div className="space-y-4" role="status" aria-live="polite" aria-busy="true">
      <span className="sr-only">Loading…</span>
      <div className="h-7 w-48 animate-pulse rounded-lg bg-slate-200" />
      <div className="flex gap-2">
        <div className="h-9 w-28 animate-pulse rounded-lg bg-slate-200" />
        <div className="h-9 w-28 animate-pulse rounded-lg bg-slate-200" />
      </div>
      <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-4">
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className="flex gap-3">
            <div className="h-4 flex-1 animate-pulse rounded bg-slate-100" />
            <div className="h-4 w-24 animate-pulse rounded bg-slate-100" />
          </div>
        ))}
      </div>
    </div>
  );
}
