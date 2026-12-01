"use client";

import { useEffect, useRef, useState } from "react";
import { Maximize2, Minimize2 } from "lucide-react";
import { PERSONAS } from "@/lib/constants";
import { MarkdownMessage } from "./MarkdownMessage";
import { MessageContentScroll } from "@/components/features/mock-room/MessageContentScroll";

export interface WorkspaceChatItem {
  id: number;
  workspace_id: number;
  conversation_id?: string | null;
  question: string;
  answer: string | null;
  citations: string[] | null;
  persona: string;
  status: string;
  error: string | null;
  created_at: string;
}

interface ConversationItem {
  conversation_id: string;
  name: string;
  turn_count: number;
  last_message_at?: string | null;
}

function getToken(): string | null {
  return typeof window !== "undefined"
    ? localStorage.getItem("access_token")
    : null;
}

// Key lưu trạng thái thu gọn sidebar theo từng user (email unique) — sống sót qua logout/login.
function sidebarStorageKey(): string {
  let email = "";
  try {
    email =
      (JSON.parse(localStorage.getItem("user") || "{}") as { email?: string })
        .email ?? "";
  } catch {
    /* ignore */
  }
  return `chat_sidebar_collapsed_${email}`;
}

/**
 * Khung chat đề tài (toàn workspace) — R7.
 * Tách riêng để tái sử dụng: nhận workspaceId + persona mặc định, tự quản lý
 * history, streaming và auto-scroll.
 */
export default function WorkspaceChat({
  workspaceId,
  defaultPersona = "theory",
}: {
  workspaceId: number;
  defaultPersona?: string;
}) {
  const [chatItems, setChatItems] = useState<WorkspaceChatItem[]>([]);
  const [chatLoading, setChatLoading] = useState(false);
  const [chatError, setChatError] = useState("");
  const [chatQuestion, setChatQuestion] = useState("");
  const [chatPersona, setChatPersona] = useState(defaultPersona);
  const [chatRunning, setChatRunning] = useState(false);
  const chatScrollRef = useRef<HTMLDivElement>(null);
  const streamingIdRef = useRef<number | null>(null);
  // AbortController cho loadChatHistory: hủy fetch cũ khi switch conversation,
  // tránh race khi response resolve sau khi state đã reset → trộn tin nhắn
  // giữa 2 conversation khác nhau.
  const loadAbortRef = useRef<AbortController | null>(null);
  const [showScrollDown, setShowScrollDown] = useState(false);
  const [conversations, setConversations] = useState<ConversationItem[]>([]);
  const [activeConvId, setActiveConvId] = useState<string>(""); // "" = đoạn mặc định
  const [convLoading, setConvLoading] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [menuConvId, setMenuConvId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  // Hiển thị cả tin failed (mặc định ẩn để history sạch)
  const [showFailed, setShowFailed] = useState(false);
  const [cleaningHistory, setCleaningHistory] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && isFullscreen) {
        setIsFullscreen(false);
      }
    };
    if (isFullscreen) {
      document.body.style.overflow = "hidden";
      window.addEventListener("keydown", handleKeyDown);
    } else {
      document.body.style.overflow = "";
    }
    return () => {
      document.body.style.overflow = "";
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isFullscreen]);

  // Xoá các tin failed/processing cũ (stale > 5 phút) khỏi DB
  const cleanFailedChats = async () => {
    const token = getToken();
    if (!token || cleaningHistory) return;
    setCleaningHistory(true);
    try {
      const r = await fetch(`/api/workspaces/${workspaceId}/chat/failed`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (r.ok) {
        await loadChatHistory(activeConvId || undefined);
        if (!showFailed) {
          // Re-query để đếm tin failed còn lại
          const r2 = await fetch(
            `/api/workspaces/${workspaceId}/chat?conversation_id=${encodeURIComponent(activeConvId || "")}&show_failed=true`,
            {
              headers: { Authorization: `Bearer ${token}` },
            },
          );
          if (r2.ok) {
            const data = await r2.json();
            const failedCount = data.filter(
              (i: any) => i.status === "failed",
            ).length;
            if (failedCount === 0) setShowFailed(false);
          }
        }
      }
    } catch {
      /* ignore */
    } finally {
      setCleaningHistory(false);
    }
  };

  // Ước lượng context token của đoạn đang mở (char/4 ≈ token) so với trần ~12k.
  const CONTEXT_MAX = 12000;
  const contextTokens = Math.round(
    chatItems.reduce(
      (sum, t) => sum + (t.question.length + (t.answer?.length || 0)),
      0,
    ) / 4,
  );
  const contextPct = Math.min(
    100,
    Math.round((contextTokens / CONTEXT_MAX) * 100),
  );

  // Khôi phục trạng thái sidebar từ localStorage (theo user) khi mount.
  useEffect(() => {
    setSidebarOpen(localStorage.getItem(sidebarStorageKey()) !== "1");
  }, []);

  const toggleSidebar = () => {
    setSidebarOpen((prev) => {
      localStorage.setItem(sidebarStorageKey(), prev ? "1" : "0");
      return !prev;
    });
  };

  const scrollToBottom = () => {
    const el = chatScrollRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  };

  // Auto-scroll xuống cuối khi có message mới / streaming.
  useEffect(() => {
    const el = chatScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [chatItems, chatRunning]);

  // Theo dõi vị trí cuộn: hiện nút "↓" khi user cuộn lên khỏi đáy.
  useEffect(() => {
    const el = chatScrollRef.current;
    if (!el) return;
    const onScroll = () => {
      const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      setShowScrollDown(!atBottom);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  // Tự tải history khi mount (component tái sử dụng, không dựa vào parent giữ state)
  useEffect(() => {
    loadConversations();
    loadChatHistory();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId]);

  // Cleanup: hủy fetch cũ khi component unmount
  useEffect(() => {
    return () => {
      loadAbortRef.current?.abort();
    };
  }, []);

  const loadConversations = async () => {
    const token = getToken();
    if (!token) return;
    setConvLoading(true);
    try {
      const r = await fetch(
        `/api/workspaces/${workspaceId}/chat/conversations`,
        {
          headers: { Authorization: `Bearer ${token}` },
        },
      );
      if (r.ok) {
        const data = await r.json();
        setConversations(data ?? []);
      }
    } catch {
      /* ignore */
    } finally {
      setConvLoading(false);
    }
  };

  const createConversation = async () => {
    const token = getToken();
    if (!token) return;
    try {
      const r = await fetch(
        `/api/workspaces/${workspaceId}/chat/conversations`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ name: "Đoạn mới" }),
        },
      );
      if (!r.ok) throw new Error("Không tạo được đoạn chat");
      const data = await r.json();
      setActiveConvId(data.conversation_id);
      setChatItems([]);
      // Thêm trực tiếp vào list (conversation chưa có message nên backend GROUP BY
      // chưa trả về) — nếu không, sidebar không hiện đoạn mới cho tới khi có tin nhắn.
      setConversations((prev) => [
        {
          conversation_id: data.conversation_id,
          name: data.name || "Đoạn mới",
          turn_count: 0,
          last_message_at: null,
        },
        ...prev,
      ]);
    } catch (e: any) {
      setChatError(e.message);
    }
  };

  const deleteConversation = async (convId: string) => {
    const token = getToken();
    if (!token) return;
    if (
      !window.confirm(
        "Xoá đoạn chat này? Toàn bộ tin nhắn trong đoạn sẽ bị xoá.",
      )
    )
      return;
    try {
      const r = await fetch(
        `/api/workspaces/${workspaceId}/chat/conversations/${convId}`,
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${token}` },
        },
      );
      if (!r.ok) throw new Error("Không xoá được đoạn chat");
      if (activeConvId === convId) {
        setActiveConvId("");
        setChatItems([]);
        loadChatHistory();
      }
      await loadConversations();
    } catch (e: any) {
      setChatError(e.message);
    }
  };

  const switchConversation = (convId: string) => {
    // Hủy fetch cũ đang pending (nếu có) trước khi load conversation mới —
    // tránh race khi response cũ resolve sau khi state đã reset, dẫn đến
    // setChatItems(prev) trộn tin nhắn của 2 conversation khác nhau.
    loadAbortRef.current?.abort();
    const ctrl = new AbortController();
    loadAbortRef.current = ctrl;
    setActiveConvId(convId);
    setChatItems([]);
    setChatError("");
    loadChatHistory(convId, ctrl.signal);
  };

  const startRename = (c: ConversationItem) => {
    setRenamingId(c.conversation_id);
    setRenameValue(c.name);
    setMenuConvId(null);
  };

  const submitRename = async (convId: string) => {
    const name = renameValue.trim();
    if (!name) return;
    const token = getToken();
    if (!token) return;
    try {
      const r = await fetch(
        `/api/workspaces/${workspaceId}/chat/conversations/${convId}`,
        {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ name }),
        },
      );
      if (!r.ok) throw new Error("Không đổi được tên");
      setConversations((prev) =>
        prev.map((c) => (c.conversation_id === convId ? { ...c, name } : c)),
      );
    } catch (e: any) {
      setChatError(e.message);
    } finally {
      setRenamingId(null);
    }
  };

  const loadChatHistory = async (
    convId?: string,
    signal?: AbortSignal,
    showFailedParam?: boolean,
  ) => {
    const token = getToken();
    if (!token) return;
    setChatLoading(true);
    setChatError("");
    try {
      const convParam =
        convId !== undefined
          ? `conversation_id=${encodeURIComponent(convId)}&`
          : "";
      const q = `${convParam}show_failed=${showFailedParam ?? showFailed}`;
      const r = await fetch(`/api/workspaces/${workspaceId}/chat?${q}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal,
      });
      if (!r.ok) throw new Error("Không thể tải lịch sử chat");
      const data = await r.json();
      // Server trả mới → cũ (created_at.desc()), đảo lại để state là cũ → mới
      // → render map() tự nhiên, tin nhắn mới nhất nằm dưới cùng (chuẩn chat).
      // Replace thuần (không merge) — vì switchConversation đã abort fetch cũ
      // và abort controller ngăn response cũ ghi đè state mới. Bỏ merge giúp
      // tránh trộn turn giữa 2 conversation khác nhau.
      const list: WorkspaceChatItem[] = (data ?? []).reverse();
      // Nếu fetch bị abort sau khi parse xong nhưng trước khi setState, bỏ qua.
      if (signal?.aborted) return;
      setChatItems(list);
    } catch (e: any) {
      // AbortError không phải lỗi thật — user vừa switch conversation khác
      if (e?.name === "AbortError") return;
      setChatError(e.message);
    } finally {
      if (!signal?.aborted) setChatLoading(false);
    }
  };

  const sendChatQuestion = async () => {
    const trimmed = chatQuestion.trim();
    if (!trimmed || chatRunning) return;
    const token = getToken();
    if (!token) return;
    setChatRunning(true);
    setChatError("");
    setChatQuestion("");

    // Append optimistic message user — hiện ngay, không chờ job
    const tempId = Date.now();
    streamingIdRef.current = tempId;
    setChatItems((prev) => [
      ...prev,
      {
        id: tempId,
        workspace_id: workspaceId,
        question: trimmed,
        answer: "",
        citations: [],
        persona: chatPersona,
        status: "processing",
        error: null,
        created_at: new Date().toISOString(),
      },
    ]);

    const done = () => {
      streamingIdRef.current = null;
      setChatRunning(false);
    };
    try {
      // AbortController + watchdog chống kẹt: nếu 30s không nhận frame nào (server
      // treo / mất kết nối mà stream không đóng) thì hủy — trước đây reader.read()
      // treo vĩnh viễn làm chatRunning kẹt true → các câu hỏi sau bị nuốt lặng lẽ.
      const controller = new AbortController();
      const r = await fetch(`/api/workspaces/${workspaceId}/chat/stream`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          question: trimmed,
          persona: chatPersona,
          conversation_id: activeConvId || null,
        }),
        signal: controller.signal,
      });
      if (!r.ok || !r.body) throw new Error("Không kết nối được luồng trả lời");

      const reader = r.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let errored = "";
      let ended = false;
      let lastFrame = Date.now();
      // Watchdog chống kẹt: hủy nếu lâu không nhận frame nào. Giai đoạn index
      // (file vừa upload chưa có chunk) có thể mất 1-2 phút → cho thời gian chờ
      // dài hơn hẳn (90s) khi server báo đang indexing (heartbeat "status: indexing").
      let stage: string = "";
      const idleTimer = setInterval(() => {
        const limit = stage === "indexing" ? 90000 : 30000;
        if (Date.now() - lastFrame > limit) controller.abort();
      }, 5000);
      try {
        while (true) {
          const { done: rd, value } = await reader.read();
          if (rd) {
            break;
          }
          lastFrame = Date.now();
          buffer += decoder.decode(value, { stream: true });
          let sep: number;
          while ((sep = buffer.indexOf("\n\n")) >= 0) {
            const frame = buffer.slice(0, sep);
            buffer = buffer.slice(sep + 2);
            const line = frame.trim();
            if (!line.startsWith("data:")) continue;
            let evt: any;
            try {
              evt = JSON.parse(line.slice(5).trim());
            } catch {
              continue;
            }
            const cur = streamingIdRef.current;
            if (!cur) {
              break;
            }
            if (evt.type === "meta" && evt.chat_id) {
              // Đổi id item từ tempId → chat_id để delta/done sau map trúng turn này
              streamingIdRef.current = evt.chat_id;
              setChatItems((prev) =>
                prev.map((t) =>
                  t.id === tempId ? { ...t, id: evt.chat_id } : t,
                ),
              );
            } else if (evt.type === "status") {
              // Cập nhật trạng thái (indexing/thinking) — reset watchdog theo stage
              stage = evt.stage || "";
            } else if (evt.type === "delta") {
              const id = streamingIdRef.current;
              setChatItems((prev) =>
                prev.map((t) =>
                  t.id === id
                    ? { ...t, answer: (t.answer || "") + evt.text }
                    : t,
                ),
              );
            } else if (evt.type === "done") {
              const id = streamingIdRef.current;
              setChatItems((prev) =>
                prev.map((t) =>
                  t.id === id
                    ? {
                        ...t,
                        answer: evt.answer || t.answer,
                        citations: evt.citations || [],
                        status: "completed",
                      }
                    : t,
                ),
              );
              ended = true;
              done();
              if (typeof window !== "undefined") {
                window.dispatchEvent(new CustomEvent("feedback-refresh"));
              }
            } else if (evt.type === "error") {
              // Đánh dấu failed ngay (không chờ stream kết thúc) — tránh UI kẹt
              // "AI đang suy nghĩ..." trong khoảng trống giữa error frame và khi
              // đọc hết stream.
              errored = evt.message || "Trả lời thất bại.";
              const id = streamingIdRef.current;
              setChatItems((prev) =>
                prev.map((t) =>
                  t.id === id
                    ? {
                        ...t,
                        status: "failed",
                        answer: evt.answer || t.answer,
                        error: errored,
                      }
                    : t,
                ),
              );
              ended = true;
              done();
            }
          }
        }
      } finally {
        clearInterval(idleTimer);
      }
      if (!ended && streamingIdRef.current !== null) {
        // Hết stream mà chưa done/error → mất kết nối giữa chừng
        const id = streamingIdRef.current;
        setChatItems((prev) =>
          prev.map((t) =>
            t.id === id
              ? {
                  ...t,
                  status: "failed",
                  error: errored || "Mất kết nối khi đang trả lời.",
                }
              : t,
          ),
        );
        done();
      }
    } catch (e: any) {
      const id = streamingIdRef.current;
      if (id !== null) {
        const aborted = e?.name === "AbortError";
        setChatItems((prev) =>
          prev.map((t) =>
            t.id === id
              ? {
                  ...t,
                  status: "failed",
                  error: aborted
                    ? "Hết thời gian chờ phản hồi từ AI (không nhận dữ liệu trong 30s). Hãy thử lại."
                    : e.message,
                }
              : t,
          ),
        );
        if (aborted) setChatError("");
      } else {
        setChatError(e.message);
      }
      done();
    }
  };

  return (
    <div
      className={
        isFullscreen
          ? "fixed inset-0 z-50 bg-zinc-950 flex flex-col h-screen w-screen overflow-hidden"
          : "bg-card rounded-2xl shadow-sm border border-zinc-800/60 overflow-hidden flex flex-col h-[calc(100vh-260px)] min-h-[480px]"
      }
    >
      <div className="px-4 py-3 border-b border-zinc-800/60 bg-zinc-800/40 flex items-center justify-between gap-2 sticky top-0 z-20">
        <span className="text-[13px] font-bold text-zinc-200 flex items-center gap-2">
          Chat đề tài (toàn workspace)
          {isFullscreen && (
            <span className="text-[11px] font-normal text-zinc-400 bg-zinc-800/80 px-2 py-0.5 rounded border border-zinc-700/50">
              Toàn màn hình (Esc để thoát)
            </span>
          )}
        </span>
        <div className="flex items-center gap-3">
          {/* Circular progress: ước lượng context token của đoạn đang mở */}
          <div
            className="flex items-center gap-2"
            title={`Context: ~${contextTokens} / ${CONTEXT_MAX} tokens`}
          >
            <svg
              width="26"
              height="26"
              viewBox="0 0 36 36"
              className="shrink-0"
            >
              <circle
                cx="18"
                cy="18"
                r="15"
                fill="none"
                stroke="rgb(39 39 42)"
                strokeWidth="4"
              />
              <circle
                cx="18"
                cy="18"
                r="15"
                fill="none"
                stroke={
                  contextPct >= 90 ? "rgb(248 113 113)" : "rgb(45 212 191)"
                }
                strokeWidth="4"
                strokeLinecap="round"
                strokeDasharray={`${(contextPct / 100) * 94.2} 94.2`}
                transform="rotate(-90 18 18)"
              />
            </svg>
            <span className="text-[11px] text-zinc-400 tabular-nums">
              {contextPct}%
            </span>
          </div>
          <div className="flex items-center gap-2">
            <select
              value={chatPersona}
              onChange={(e) => setChatPersona(e.target.value)}
              className="px-2.5 py-1.5 bg-zinc-900 border border-zinc-700 rounded-lg text-[12px] text-zinc-300 focus:outline-none focus:border-primary"
            >
              {PERSONAS.map((p) => (
                <option key={p.key} value={p.key}>
                  {p.label}
                </option>
              ))}
            </select>
            <button
              onClick={toggleSidebar}
              title={
                sidebarOpen ? "Thu gọn danh sách đoạn" : "Mở danh sách đoạn"
              }
              className="px-2.5 py-1.5 bg-zinc-900 border border-zinc-700 rounded-lg text-[12px] text-zinc-300 hover:bg-zinc-700 hover:text-white transition-colors"
            >
              {sidebarOpen ? "◀" : "▶"}
            </button>
            <button
              onClick={() => setIsFullscreen((prev) => !prev)}
              title={isFullscreen ? "Thu nhỏ (Esc)" : "Toàn màn hình"}
              className="px-2.5 py-1.5 bg-zinc-900 border border-zinc-700 rounded-lg text-zinc-300 hover:bg-zinc-700 hover:text-white transition-colors flex items-center justify-center"
            >
              {isFullscreen ? (
                <Minimize2 className="w-3.5 h-3.5" />
              ) : (
                <Maximize2 className="w-3.5 h-3.5" />
              )}
            </button>
          </div>
        </div>
      </div>

      <div className="flex flex-1 min-h-0">
        {/* Sidebar đoạn chat — thu gọn được, trạng thái lưu theo user */}
        {sidebarOpen && (
          <div className="w-44 shrink-0 border-r border-zinc-800/60 bg-zinc-900/40 flex flex-col h-full min-h-0">
            {/* Top bar cố định: tiêu đề + nút tạo đoạn mới (không trôi khi cuộn list) */}
            <div className="shrink-0 px-2 pt-2 pb-2 border-b border-zinc-800/60 flex items-center justify-between gap-1">
              <p className="px-1 text-[10px] font-bold uppercase tracking-wide text-zinc-500">
                Đoạn chat
              </p>
              <button
                onClick={createConversation}
                title="Tạo đoạn chat mới"
                className="px-2 py-1 bg-zinc-900 border border-zinc-700 rounded-md text-[11px] text-zinc-300 hover:bg-zinc-700 hover:text-white transition-colors whitespace-nowrap"
              >
                Đoạn mới
              </button>
            </div>
            {/* Danh sách đoạn chat — cuộn độc lập, không làm trôi top bar */}
            <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar p-2 flex flex-col gap-1">
              {convLoading ? (
                <p className="text-zinc-500 text-[11px] px-2 py-1">
                  Đang tải...
                </p>
              ) : (
                <>
                  <button
                    onClick={() => switchConversation("")}
                    className={`w-full text-left px-2 py-1.5 rounded-md text-[12px] transition-colors ${activeConvId === "" ? "bg-teal-500/10 text-teal-400 font-semibold" : "text-zinc-400 hover:bg-zinc-800/60"}`}
                  >
                    Đoạn mặc định
                  </button>
                  {conversations.map((c) => (
                    <div
                      key={c.conversation_id}
                      className="group relative flex items-center gap-1"
                    >
                      {renamingId === c.conversation_id ? (
                        <input
                          autoFocus
                          value={renameValue}
                          onChange={(e) => setRenameValue(e.target.value)}
                          onBlur={() => submitRename(c.conversation_id)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter")
                              submitRename(c.conversation_id);
                            if (e.key === "Escape") setRenamingId(null);
                          }}
                          className="flex-1 px-2 py-1.5 bg-zinc-900 border border-primary rounded-md text-[12px] text-zinc-200 focus:outline-none"
                        />
                      ) : (
                        <button
                          onClick={() => switchConversation(c.conversation_id)}
                          className={`flex-1 text-left px-2 py-1.5 rounded-md text-[12px] truncate transition-colors ${activeConvId === c.conversation_id ? "bg-teal-500/10 text-teal-400 font-semibold" : "text-zinc-400 hover:bg-zinc-800/60"}`}
                        >
                          {c.name}
                        </button>
                      )}
                      {renamingId !== c.conversation_id && (
                        <button
                          onClick={() =>
                            setMenuConvId((prev) =>
                              prev === c.conversation_id
                                ? null
                                : c.conversation_id,
                            )
                          }
                          title="Tuỳ chọn đoạn"
                          className="opacity-0 group-hover:opacity-100 text-zinc-500 hover:text-zinc-200 text-[14px] leading-none px-1 transition-opacity"
                        >
                          ⋮
                        </button>
                      )}
                      {menuConvId === c.conversation_id && (
                        <div className="absolute right-0 top-7 z-10 w-28 bg-zinc-900 border border-zinc-700 rounded-lg shadow-lg py-1 text-[12px]">
                          <button
                            onClick={() => startRename(c)}
                            className="w-full text-left px-3 py-1.5 text-zinc-300 hover:bg-zinc-800 transition-colors"
                          >
                            ✏️ Đổi tên
                          </button>
                          <button
                            onClick={() => {
                              setMenuConvId(null);
                              deleteConversation(c.conversation_id);
                            }}
                            className="w-full text-left px-3 py-1.5 text-red-400 hover:bg-red-500/10 transition-colors"
                          >
                            🗑 Xoá đoạn
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </>
              )}
            </div>
          </div>
        )}

        <div className="relative flex-1 min-h-0">
          <div
            ref={chatScrollRef}
            className="absolute inset-0 overflow-y-auto p-5 flex flex-col gap-4 custom-scrollbar"
          >
            <div
              className={`flex flex-col gap-4 w-full flex-1 ${isFullscreen ? "max-w-4xl mx-auto" : ""}`}
            >
              {chatLoading ? (
                <p className="text-zinc-500 text-[13px] text-center py-8">
                  Đang tải hội thoại...
                </p>
              ) : chatItems.length === 0 ? (
                <div className="flex-1 flex flex-col items-center justify-center text-zinc-500">
                  <p className="text-[13px] text-center max-w-[320px]">
                    Hỏi bất kỳ điều gì về toàn bộ workspace — AI trả lời kèm
                    nguồn file:đoạn, giữ ngữ cảnh 6 lượt trước.
                  </p>
                </div>
              ) : (
                <>
                  <div className="sticky top-2 self-start z-20">
                    <MessageContentScroll
                      content=""
                      messageId="workspace-chat"
                      sections={chatItems.map((turn) => {
                        const title = turn.question.trim() || "Câu hỏi trống";
                        const id = `chat-turn-${turn.id}`;
                        return {
                          id,
                          title,
                          shortTitle:
                            title.length > 40
                              ? `${title.slice(0, 37)}...`
                              : title,
                          level: 1,
                          type: "question" as const,
                        };
                      })}
                      scrollContainerRef={chatScrollRef}
                      tocLabel="Mục lục câu hỏi"
                      allowSingleSection
                      showScrubber={false}
                    />
                  </div>
                  {chatItems.map((turn) => (
                    <div
                      key={turn.id}
                      id={`chat-turn-${turn.id}`}
                      className="flex flex-col gap-1.5 scroll-mt-20"
                    >
                      <div className="self-end max-w-[85%] bg-primary text-primary-foreground rounded-2xl rounded-br-md px-4 py-2.5 text-[14px] leading-relaxed whitespace-pre-wrap">
                        {turn.question}
                      </div>
                      {turn.status === "completed" && turn.answer ? (
                        <div className="self-start max-w-[90%] flex items-start gap-2.5 w-full">
                          <div className="flex-1 min-w-0 bg-zinc-800/70 border border-zinc-700/50 rounded-2xl rounded-bl-md px-4 py-2.5">
                            {/* Markdown render (ChatGPT-style): heading, bold, list, bảng... */}
                            <MarkdownMessage
                              content={turn.answer}
                              messageId={turn.id}
                            />
                            {turn.citations && turn.citations.length > 0 && (
                              <div className="mt-2 flex flex-wrap gap-1.5">
                                {turn.citations.map((c, i) => (
                                  <span
                                    key={i}
                                    className="px-2 py-0.5 bg-primary/10 text-primary text-[11px] font-semibold rounded-md"
                                  >
                                    📎 {c}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                        </div>
                      ) : turn.status === "failed" ? (
                        <div className="self-start max-w-[85%] bg-red-500/10 border border-red-500/20 rounded-2xl rounded-bl-md px-4 py-2.5 text-red-400 text-[12px]">
                          {turn.answer && (
                            <div className="text-[12px] text-zinc-400 leading-relaxed whitespace-pre-wrap mb-1.5">
                              {turn.answer}
                            </div>
                          )}
                          {turn.error || "Trả lời thất bại."}
                        </div>
                      ) : (
                        <div className="self-start max-w-[85%] bg-zinc-800/40 border border-zinc-700/40 rounded-2xl rounded-bl-md px-4 py-2.5">
                          {turn.answer ? (
                            // Streaming: markdown render live theo từng delta
                            <MarkdownMessage content={turn.answer} />
                          ) : (
                            <div className="flex items-center gap-2.5 text-zinc-500 text-[13px]">
                              <span className="flex gap-1">
                                <span className="w-1.5 h-1.5 rounded-full bg-zinc-500 animate-bounce" />
                                <span className="w-1.5 h-1.5 rounded-full bg-zinc-500 animate-bounce [animation-delay:150ms]" />
                                <span className="w-1.5 h-1.5 rounded-full bg-zinc-500 animate-bounce [animation-delay:300ms]" />
                              </span>
                              AI đang suy nghĩ...
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                </>
              )}
            </div>
          </div>

          {showScrollDown && (
            <button
              onClick={scrollToBottom}
              aria-label="Cuộn xuống tin nhắn mới nhất"
              className="absolute bottom-3 right-3 w-9 h-9 rounded-full bg-zinc-800 border border-zinc-700 text-zinc-300 shadow-lg flex items-center justify-center hover:bg-zinc-700 hover:text-white transition-colors"
            >
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M12 5v14" />
                <path d="m19 12-7 7-7-7" />
              </svg>
            </button>
          )}
        </div>
      </div>

      {chatError && (
        <div className="px-4 py-2 bg-red-500/10 border-t border-red-500/20 text-red-400 text-[12px]">
          <div className={isFullscreen ? "max-w-4xl mx-auto" : ""}>
            {chatError}
          </div>
        </div>
      )}

      <div className="px-5 py-4 border-t border-zinc-800/60 bg-zinc-900/40">
        <div
          className={`flex gap-3 w-full ${isFullscreen ? "max-w-4xl mx-auto" : ""}`}
        >
          <input
            value={chatQuestion}
            onChange={(e) => setChatQuestion(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && sendChatQuestion()}
            placeholder="Hỏi về workspace..."
            className="flex-1 px-4 py-3 bg-zinc-900 border border-zinc-700 rounded-xl text-[15px] text-zinc-200 placeholder:text-zinc-600 focus:outline-none focus:border-primary"
          />
          <button
            onClick={sendChatQuestion}
            disabled={!chatQuestion.trim() || chatRunning}
            className="px-6 py-3 bg-primary text-primary-foreground rounded-xl text-[15px] font-semibold hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
          >
            {chatRunning ? "..." : "Gửi"}
          </button>
        </div>
      </div>
    </div>
  );
}
