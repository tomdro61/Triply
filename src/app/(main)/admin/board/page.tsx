"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, ExternalLink, Loader2, Plus, RefreshCw, RotateCcw, ArrowLeftRight } from "lucide-react";
import { formatDateTime } from "@/lib/utils";
import { BOARD_OWNERS, BOARD_OWNER_LABELS, type BoardItem, type BoardOwner } from "@/lib/board/items";

type View = "open" | "done";

/**
 * The shared team board: what each of us is waiting on the other for.
 * One column per person; an item sits in the column of whoever's turn it is.
 */
export default function AdminBoardPage() {
  const [view, setView] = useState<View>("open");
  const [items, setItems] = useState<BoardItem[] | null>(null);
  const [loading, setLoading] = useState(true);
  // Load and write errors are kept apart, so one never hides or outlives the other.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setError] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  // Only the latest request may update the list (fast clicks can return out of order).
  const requestId = useRef(0);
  // The tab on screen now. Code after an await reads this, never the `view`
  // its closure captured: the user may have switched tabs meanwhile.
  const viewRef = useRef<View>("open");

  const [title, setTitle] = useState("");
  const [owner, setOwner] = useState<BoardOwner>("tom");
  const [link, setLink] = useState("");
  const [notes, setNotes] = useState("");
  const [adding, setAdding] = useState(false);
  // One write at a time, and no tab switch or refresh during it: a reply that
  // lands after the screen changed can't then throw away a newer load.
  const busy = adding || savingId !== null;

  // A load only ever touches loadError.
  const load = useCallback(async () => {
    const id = ++requestId.current;
    setLoading(true);
    setLoadError(null);
    try {
      const res = await fetch(`/api/admin/board?view=${viewRef.current}`);
      const data = await res.json().catch(() => null);
      if (id !== requestId.current) return;
      if (!res.ok || !data || !Array.isArray(data.items)) throw new Error(data?.error || `Failed to load the board (${res.status})`);
      setItems(data.items);
    } catch (e) {
      if (id === requestId.current) {
        // A failed load shows the error, never an empty "nothing waiting" board.
        setItems(null);
        setLoadError(e instanceof Error ? e.message : "Failed to load the board");
      }
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, []);

  // One load per tab shown (load reads the tab from viewRef).
  useEffect(() => {
    load();
  }, [view, load]);

  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (busy || !title.trim()) return;
    setAdding(true);
    setError(null);
    const startTab = viewRef.current;
    try {
      const res = await fetch("/api/admin/board", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: title.trim(), owner, link: link.trim() || null, notes }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `Failed to add (${res.status})`);
      setTitle("");
      setLink("");
      setNotes("");
      // Tabs are locked while busy, so the tab is the one the add started on.
      if (startTab === "open") await load();
      // Added from the Done tab: show the Waiting tab, where the new item is.
      else selectView("open");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to add");
    } finally {
      setAdding(false);
    }
  }

  async function patch(item: BoardItem, body: Record<string, unknown>) {
    if (busy) return;
    setSavingId(item.id);
    setError(null);
    const tab = viewRef.current;
    try {
      const res = await fetch(`/api/admin/board/${item.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, expectedUpdatedAt: item.updated_at }),
      });
      const data = await res.json().catch(() => null);
      // Switched tabs while saving: the new tab's own load brings fresh rows, so
      // touching requestId or the list here would throw that load away.
      const sameTab = viewRef.current === tab;
      if (res.ok && data?.item) {
        if (!sameTab) return;
        // Swap in the saved row (fresh updated_at) so the next click isn't a false 409.
        // Supersede any refresh in flight: it may carry the pre-save row.
        requestId.current++;
        setLoading(false);
        replaceItem(data.item as BoardItem);
        return;
      }
      if (res.status === 409 && data?.current) {
        // Show the other person's change and keep the message.
        if (sameTab) {
          requestId.current++;
          setLoading(false);
          replaceItem(data.current as BoardItem);
        }
        setError(data.error || "Someone else changed this item. Check it, then try again.");
        return;
      }
      setError(data?.error || `Failed to save (${res.status})`);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to save");
      await load();
    } finally {
      setSavingId(null);
    }
  }

  // A row whose status no longer matches this tab leaves the list.
  function replaceItem(next: BoardItem) {
    const tab = viewRef.current;
    setItems((cur) =>
      cur ? cur.flatMap((i) => (i.id !== next.id ? [i] : next.status === tab ? [next] : [])) : cur
    );
  }

  // Clear the list first: the old tab's rows must never show under the new tab's headings.
  function selectView(v: View) {
    if (v === viewRef.current) return;
    viewRef.current = v;
    requestId.current++;
    setItems(null);
    setLoading(true);
    setView(v);
  }

  const other = (o: BoardOwner): BoardOwner => (o === "tom" ? "vin" : "tom");

  return (
    <div>
      <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Board</h1>
          <p className="text-gray-600">What each of us is waiting on. An item sits with whoever has to act next.</p>
        </div>
        <button
          type="button"
          onClick={() => load()}
          disabled={busy}
          className="inline-flex items-center gap-2 rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-700 hover:bg-gray-50"
        >
          <RefreshCw className="h-4 w-4" /> Refresh
        </button>
      </div>

      <form onSubmit={add} className="mb-6 grid gap-3 rounded-xl border border-gray-200 bg-white p-4 md:grid-cols-12">
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          maxLength={300}
          placeholder="What's needed (e.g. Review PR #238)"
          aria-label="What's needed"
          className="rounded-lg border border-gray-200 px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-brand-orange md:col-span-5"
        />
        <select
          value={owner}
          onChange={(e) => setOwner(e.target.value as BoardOwner)}
          aria-label="Whose turn"
          className="rounded-lg border border-gray-200 px-3 py-2 text-sm md:col-span-2"
        >
          {BOARD_OWNERS.map((o) => (
            <option key={o} value={o}>
              On {BOARD_OWNER_LABELS[o]}
            </option>
          ))}
        </select>
        <input
          value={link}
          onChange={(e) => setLink(e.target.value)}
          maxLength={2000}
          placeholder="https:// link (optional)"
          aria-label="Link"
          className="rounded-lg border border-gray-200 px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-brand-orange md:col-span-3"
        />
        <button
          type="submit"
          disabled={busy || !title.trim()}
          className="inline-flex items-center justify-center gap-2 rounded-lg bg-brand-orange px-3 py-2 text-sm font-medium text-white disabled:opacity-50 md:col-span-2"
        >
          {adding ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />} Add
        </button>
        <textarea
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          maxLength={5000}
          rows={2}
          placeholder="Notes (optional)"
          aria-label="Notes"
          className="rounded-lg border border-gray-200 px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-brand-orange md:col-span-12"
        />
      </form>

      <div className="mb-4 flex rounded-lg border border-gray-200 bg-white p-1 sm:w-fit">
        {(["open", "done"] as const).map((v) => (
          <button
            key={v}
            type="button"
            onClick={() => selectView(v)}
            disabled={busy}
            className={`rounded-md px-3 py-1.5 text-sm font-medium ${view === v ? "bg-brand-dark text-white" : "text-gray-600 hover:bg-gray-50"}`}
          >
            {v === "open" ? "Waiting" : "Done"}
          </button>
        ))}
      </div>

      {[saveError, loadError].filter(Boolean).map((msg) => (
        <div key={msg} className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          {msg}
        </div>
      ))}

      {loading && !items ? (
        <div className="flex justify-center py-12">
          <Loader2 className="h-6 w-6 animate-spin text-gray-400" />
        </div>
      ) : items ? (
        <div className="grid gap-6 lg:grid-cols-2">
          {BOARD_OWNERS.map((o) => {
            const mine = items.filter((i) => i.owner === o);
            return (
              <section key={o} className="rounded-xl border border-gray-200 bg-white">
                <h2 className="border-b border-gray-100 px-4 py-3 font-semibold text-gray-900">
                  {view === "open" ? `On ${BOARD_OWNER_LABELS[o]}` : `${BOARD_OWNER_LABELS[o]}'s, done`} ({mine.length})
                </h2>
                {mine.length === 0 ? (
                  <p className="px-4 py-6 text-sm text-gray-500">{view === "open" ? "Nothing waiting." : "Nothing done yet."}</p>
                ) : (
                  <ul className="divide-y divide-gray-100">
                    {mine.map((item) => (
                      <li key={item.id} className="px-4 py-3">
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <p className="font-medium text-gray-900">{item.title}</p>
                            {/* https only, also checked by the API and the table: never a javascript: href */}
                            {item.link?.startsWith("https://") && (
                              <a
                                href={item.link}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="mt-0.5 inline-flex max-w-full items-center gap-1 truncate text-sm text-brand-orange hover:underline"
                              >
                                <ExternalLink className="h-3.5 w-3.5 shrink-0" /> {item.link}
                              </a>
                            )}
                            {item.notes && <p className="mt-1 whitespace-pre-wrap text-sm text-gray-600">{item.notes}</p>}
                            <p className="mt-1 text-xs text-gray-400">
                              Added by {item.created_by}, {formatDateTime(item.created_at)}
                              {item.done_at ? ` · done ${formatDateTime(item.done_at)}` : ""}
                            </p>
                          </div>
                          <div className="flex shrink-0 gap-1">
                            {item.status === "open" ? (
                              <>
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => patch(item, { owner: other(item.owner) })}
                                  title={`Hand to ${BOARD_OWNER_LABELS[other(item.owner)]}`}
                                  className="rounded-lg border border-gray-200 p-2 text-gray-600 hover:bg-gray-50 disabled:opacity-50"
                                >
                                  <ArrowLeftRight className="h-4 w-4" />
                                  <span className="sr-only">Hand to {BOARD_OWNER_LABELS[other(item.owner)]}</span>
                                </button>
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => patch(item, { status: "done" })}
                                  className="inline-flex items-center gap-1 rounded-lg border border-green-200 bg-green-50 px-2 py-2 text-sm text-green-700 hover:bg-green-100 disabled:opacity-50"
                                >
                                  {savingId === item.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />} Done
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => patch(item, { status: "open" })}
                                className="inline-flex items-center gap-1 rounded-lg border border-gray-200 px-2 py-2 text-sm text-gray-600 hover:bg-gray-50 disabled:opacity-50"
                              >
                                <RotateCcw className="h-4 w-4" /> Reopen
                              </button>
                            )}
                          </div>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
