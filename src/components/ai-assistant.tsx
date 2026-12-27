"use client";

import { useEffect, useRef, useState } from "react";
import { Send, Sparkles, X, Bot } from "lucide-react";
import { api } from "@/lib/client";
import { cn } from "@/lib/utils";

/**
 * Nypun AI — floating chat assistant grounded in live HRMS data.
 * Mounted in the app shell so it is available on every page.
 */

interface Msg {
  role: "user" | "assistant";
  content: string;
  /** Server-issued HMAC for assistant turns; echoed back so the API can tell
   *  real replies from client-fabricated history. */
  sig?: string;
}

export function AiAssistant({ role }: { role: string }) {
  const [open, setOpen] = useState(false);
  // Suggested questions come from the server, matched to the data snapshot
  // the caller's role and access actually get, so every chip can be answered.
  const [chips, setChips] = useState<string[]>([]);
  const [messages, setMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
  }, [messages, busy, open]);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open || chips.length || role === "CONTRACTOR") return;
    const controller = new AbortController();
    api<{ suggestions: string[] }>("/api/ai/assistant", { signal: controller.signal })
      .then((data) => { if (!controller.signal.aborted) setChips(data.suggestions); })
      .catch(() => undefined);
    return () => controller.abort();
  }, [open, chips.length, role]);

  async function send(text: string) {
    const question = text.trim();
    if (!question || busy) return;
    setError(null);
    setInput("");
    const history = [...messages, { role: "user" as const, content: question }];
    setMessages(history);
    setBusy(true);
    try {
      const data = await api<{ reply: string; sig?: string }>("/api/ai/assistant", {
        method: "POST",
        body: JSON.stringify({ messages: history.slice(-12) }),
      });
      setMessages([...history, { role: "assistant", content: data.reply, sig: data.sig }]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Nypun AI could not reply");
    }
    setBusy(false);
  }

  // Provider logins have no HR data to ask about; the API refuses them too.
  if (role === "CONTRACTOR") return null;

  return (
    <>
      {/* Launcher (z-40: modals and drawers are z-50, so they always cover it) */}
      <button
        onClick={() => setOpen((v) => !v)}
        aria-label={open ? "Close Nypun AI assistant" : "Open Nypun AI assistant"}
        className={cn(
          "fixed bottom-[calc(env(safe-area-inset-bottom)+4.5rem)] right-4 z-40 flex items-center gap-2 md:bottom-5 md:right-5 rounded-full px-4 py-3 font-semibold text-white shadow-lg transition hover:scale-105",
          "bg-gradient-to-r from-brand-600 to-brand-700",
          open && "scale-95 opacity-90"
        )}
      >
        {open ? <X size={18} /> : <Sparkles size={18} />}
        <span className="hidden text-sm sm:inline">{open ? "Close" : "Nypun AI"}</span>
      </button>

      {/* Panel */}
      {open && (
        <div
          className="fixed bottom-[calc(env(safe-area-inset-bottom)+8.5rem)] right-4 z-40 flex max-h-[70dvh] w-[min(92vw,380px)] md:bottom-20 md:right-5 flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl"
          style={{ height: "min(68vh, 540px)" }}
        >
          <div className="flex items-center gap-2.5 bg-gradient-to-r from-brand-700 to-brand-600 px-4 py-3 text-white">
            <span className="flex h-8 w-8 items-center justify-center rounded-full bg-white/15">
              <Bot size={17} />
            </span>
            <div className="flex-1">
              <p className="text-sm font-bold">Nypun AI</p>
              <p className="text-[10px] text-brand-100">Answers from your live HR data</p>
            </div>
            <button onClick={() => setOpen(false)} aria-label="Close assistant" className="rounded p-1 hover:bg-white/15">
              <X size={16} />
            </button>
          </div>

          <div ref={scrollRef} role="log" aria-live="polite" className="flex-1 space-y-3 overflow-y-auto bg-slate-50 px-3 py-3">
            {messages.length === 0 && !busy && chips.length > 0 && (
              <div className="space-y-2">
                <p className="px-1 text-xs text-slate-500">Try asking:</p>
                {chips.map((c) => (
                  <button
                    key={c}
                    onClick={() => send(c)}
                    className="block w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-left text-xs text-slate-600 transition hover:border-brand-300 hover:text-brand-700"
                  >
                    {c}
                  </button>
                ))}
              </div>
            )}

            {messages.map((m, i) => (
              <div key={i} className={cn("flex", m.role === "user" ? "justify-end" : "justify-start")}>
                <div
                  className={cn(
                    "max-w-[85%] whitespace-pre-wrap rounded-2xl px-3 py-2 text-xs leading-relaxed",
                    m.role === "user" ? "rounded-br-sm bg-brand-600 text-white" : "rounded-bl-sm border border-slate-200 bg-white text-slate-700"
                  )}
                >
                  {m.content}
                </div>
              </div>
            ))}

            {busy && (
              <div className="flex justify-start">
                <div className="flex gap-1 rounded-2xl rounded-bl-sm border border-slate-200 bg-white px-3 py-2.5">
                  {[0, 150, 300].map((d) => (
                    <span key={d} className="h-1.5 w-1.5 animate-bounce rounded-full bg-brand-400" style={{ animationDelay: `${d}ms` }} />
                  ))}
                </div>
              </div>
            )}

            {error && (
              <div className="rounded-xl bg-red-50 px-3 py-2 text-xs text-red-600">
                {error}{" "}
                <button onClick={() => send(messages[messages.length - 1]?.content ?? "")} className="font-semibold underline">
                  Retry
                </button>
              </div>
            )}
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              send(input);
            }}
            className="flex items-center gap-2 border-t border-slate-100 bg-white px-3 py-2.5"
          >
            <input
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Ask about attendance, leave, payroll…"
              className="input !py-2 text-xs"
              maxLength={1200}
              aria-label="Message for Nypun AI"
            />
            <button
              type="submit"
              disabled={busy || input.trim().length === 0}
              aria-label="Send message"
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-brand-600 text-white transition hover:bg-brand-700 disabled:opacity-40"
            >
              <Send size={15} />
            </button>
          </form>
          <p className="border-t border-slate-100 bg-white px-3 py-1.5 text-[10px] text-slate-400">
            AI answers come from your live HRMS data — double-check before acting.
          </p>
        </div>
      )}
    </>
  );
}
