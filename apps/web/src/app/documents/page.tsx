"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { parseApiDate } from "@/lib/datetime";
import { useUpload } from "@/contexts/UploadContext";
import { TrashIcon } from "@/components/icons/TrashIcon";
import { PlusIcon } from "@/components/icons/PlusIcon";
import { useAuth } from "@/hooks/useAuth";
import { usePlanAccess } from "@/hooks/usePlanAccess";
import { ConfirmModal } from "@/components/ui/ConfirmModal";
import { DocumentDetailSidebar } from "@/components/features/assessment/DocumentDetailSidebar";
import { ActiveUploadCard } from "@/components/features/assessment/ActiveUploadCard";

interface DocumentItem {
  id: number;
  filename: string;
  file_type: string;
  doc_type: string;
  status: string;
  purpose: string;
  created_at: string;
  uploaded_by?: number | null;
  size?: number | null;
}

interface DocumentsResponse {
  total: number;
  items: DocumentItem[];
}

interface WorkspaceItem {
  id: number;
  name: string;
  document_count: number;
}

const docTypeLabel: Record<string, string> = {
  pdf: "PDF",
  docx: "DOCX",
  pptx: "PPTX",
  zip: "ZIP",
  rar: "RAR",
};

function formatFileSize(bytes?: number | null): string {
  if (bytes == null || bytes === 0) return "—";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + " " + sizes[i];
}

function getToken(): string | null {
  return localStorage.getItem("access_token");
}

export default function DocumentsPage() {
  const [docs, setDocs] = useState<DocumentItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [browseDoc, setBrowseDoc] = useState<DocumentItem | null>(null);
  const { uploads, pendingUploads, refreshPendingUploads, resumeUpload, dismissUpload, cancelUpload, retryUpload, openUploadModal, subscribeUploadSuccess } = useUpload();
  const { access, refresh: refreshPlanAccess } = usePlanAccess();
  const [showQuotaModal, setShowQuotaModal] = useState(false);

  // Thêm vào workspace
  const [wsTargetDoc, setWsTargetDoc] = useState<DocumentItem | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceItem[]>([]);

  // Xoá tài liệu (soft delete — chuyển vào thùng rác 30 ngày)
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DocumentItem | null>(null);

  const { user } = useAuth();
  const currentUserId = user?.id != null ? Number(user.id) : null;
  const isAdminOrMentor = (user?.roles ?? []).some((r) => r === "admin" || r === "mentor");

  const docQuota = access?.document_quota;
  const isFreePlanWithLimit = docQuota != null && docQuota.limit !== null && docQuota.limit !== undefined;
  const isQuotaExhausted =
    isFreePlanWithLimit &&
    ((docQuota.remaining !== null && docQuota.remaining !== undefined && docQuota.remaining <= 0) ||
      (docQuota.used ?? 0) >= (docQuota.limit ?? 3));

  const handleOpenUpload = () => {
    if (isQuotaExhausted) {
      setShowQuotaModal(true);
      return;
    }
    openUploadModal();
  };

  useEffect(() => {
    fetchDocs();
    void refreshPendingUploads();
    const unsubscribe = subscribeUploadSuccess(() => {
      fetchDocs();
      void refreshPlanAccess();
    });
    return unsubscribe;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subscribeUploadSuccess, refreshPlanAccess, refreshPendingUploads]);

  // Tách fetch thành hàm để có thể gọi lại khi đóng modal upload (cập nhật list tài liệu mới)
  const fetchDocs = async () => {
    const token = getToken();
    if (!token) {
      setLoading(false);
      return;
    }
    try {
      setLoading(true);
      setError("");
      const r = await fetch("/api/documents", {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!r.ok) {
        const errJson = await r.json().catch(() => null);
        throw new Error(errJson?.error || errJson?.detail || errJson?.message || `Lỗi tải danh sách tài liệu (${r.status})`);
      }
      const data: DocumentsResponse = await r.json();
      setDocs(data.items ?? []);
      setError("");
    } catch (e: any) {
      setError(e.message || "Không thể kết nối đến máy chủ");
    } finally {
      setLoading(false);
    }
  };

  const formatDate = (iso: string) => {
    const d = parseApiDate(iso);
    return d.toLocaleDateString("vi-VN", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  };

  // Mở modal chọn workspace cho 1 document
  const openWsModal = async (doc: DocumentItem) => {
    setWsTargetDoc(doc);
    const token = getToken();
    if (!token) return;
    try {
      const r = await fetch("/api/workspaces/", {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (r.ok) {
        const data = await r.json();
        setWorkspaces(data.items ?? []);
      }
    } catch {
      // bỏ qua — modal vẫn mở
    }
  };

  // Thêm doc vào workspace được chọn
  const handleAddToWorkspace = async (wsId: number) => {
    if (!wsTargetDoc) return;
    const token = getToken();
    if (!token) return;
    try {
      const r = await fetch(`/api/workspaces/${wsId}/files`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ document_id: wsTargetDoc.id, role: "main" }),
      });
      if (!r.ok) throw new Error("Thêm vào workspace thất bại");
      setWsTargetDoc(null);
    } catch (e: any) {
      setError(e.message);
    }
  };

  // Soft delete: chuyển vào thùng rác 30 ngày rồi auto-purge.
  const handleDeleteClick = (doc: DocumentItem) => setDeleteTarget(doc);
  const confirmDelete = async () => {
    const doc = deleteTarget;
    if (!doc) return;
    const token = getToken();
    if (!token) return;
    setDeletingId(doc.id);
    try {
      const r = await fetch(`/api/documents/${doc.id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (r.status === 204) {
        setDeleteTarget(null);
        await fetchDocs();
        return;
      }
      // Đọc message từ backend để hiển thị đúng nguyên nhân
      let backendMsg = "";
      try {
        const data = await r.json();
        backendMsg = data?.detail || "";
      } catch {
        // response không phải JSON, dùng status text
      }
      if (r.status === 400 && backendMsg.includes("thùng rác")) {
        // File đã được xoá từ trước (double-click) — coi như thành công
        setDeleteTarget(null);
        await fetchDocs();
        return;
      }
      if (r.status === 409) {
        setError("Tài liệu đã có đánh giá hoàn thành, không thể xoá. Liên hệ mentor.");
      } else if (r.status === 403) {
        setError("Bạn không có quyền xoá tài liệu này.");
      } else if (r.status >= 500) {
        // Nếu gặp lỗi mạng/proxy 502/504, kiểm tra xem backend đã thực sự commit soft-delete chưa
        try {
          const checkRes = await fetch("/api/documents", {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (checkRes.ok) {
            const list: DocumentsResponse = await checkRes.json();
            const stillThere = (list.items ?? []).some((item) => item.id === doc.id);
            if (!stillThere) {
              setDocs(list.items ?? []);
              setDeleteTarget(null);
              setError("");
              return;
            }
          }
        } catch {
          // ignore check error
        }
        setError(backendMsg || `Xoá thất bại: HTTP ${r.status}`);
      } else {
        setError(backendMsg || `Xoá thất bại: HTTP ${r.status}`);
      }
      setDeleteTarget(null);
    } catch (e: any) {
      try {
        await fetchDocs();
      } catch {
        // ignore
      }
      setError(`Xoá thất bại: ${e.message}`);
    } finally {
      setDeletingId(null);
    }
  };

  // Có thể xoá: admin/mentor xoá mọi file; student chỉ xoá file mình upload.
  const canDelete = (doc: DocumentItem) =>
    isAdminOrMentor || (currentUserId != null && doc.uploaded_by === currentUserId);

  const token = typeof window !== "undefined" ? getToken() : null;

  if (!token) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <div className="text-center">
          <h2 className="text-xl font-bold text-foreground mb-2">Vui lòng đăng nhập</h2>
          <Link href="/login" className="text-primary font-semibold hover:underline">Đăng nhập ngay</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background pb-16">
      <div className="container mx-auto px-4 lg:px-8 pt-6 max-w-[1100px]">
        {/* Header */}
        <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4 mb-8">
          <div>
            <h1 className="text-[28px] font-bold text-foreground mb-2">Tài liệu của tôi</h1>
            <p className="text-zinc-500 text-[14px]">Quản lý tài liệu đã tải lên cho buổi bảo vệ.</p>
          </div>
          <div className="flex flex-wrap items-center gap-3 shrink-0">
            {isFreePlanWithLimit && (
              <div
                data-testid="document-quota-badge"
                className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-medium border ${
                  isQuotaExhausted
                    ? "bg-amber-500/10 text-amber-300 border-amber-500/30"
                    : "bg-zinc-800/80 text-zinc-300 border-zinc-700/60"
                }`}
              >
                <span
                  className={`w-2 h-2 rounded-full ${
                    isQuotaExhausted ? "bg-amber-400 animate-pulse" : "bg-emerald-400"
                  }`}
                />
                <span>
                  {isQuotaExhausted ? (
                    <>
                      Đã hết <strong className="font-semibold text-foreground">{docQuota.limit}</strong> lượt tải tài liệu tháng này
                    </>
                  ) : (
                    <>
                      Còn <strong className="font-semibold text-foreground">{docQuota.remaining ?? Math.max(0, (docQuota.limit ?? 3) - (docQuota.used ?? 0))}</strong> lượt tải tài liệu tháng này
                    </>
                  )}
                </span>
                {isQuotaExhausted && (
                  <Link
                    href="/pricing"
                    className="ml-1 text-primary hover:underline font-semibold"
                  >
                    Nâng cấp
                  </Link>
                )}
              </div>
            )}
            <Link
              href="/documents/trash"
              className="px-6 py-2.5 rounded-lg border border-zinc-700 text-zinc-300 text-[14px] font-semibold hover:bg-zinc-800 hover:text-foreground transition-colors inline-flex items-center gap-1.5"
            >
              <TrashIcon className="w-4 h-4" />
              Thùng rác
            </Link>
            <button
              onClick={handleOpenUpload}
              data-testid="documents-upload-button"
              className="px-6 py-2.5 bg-primary text-primary-foreground rounded-lg text-[14px] font-semibold hover:bg-primary/90 transition-colors"
            >
              + Tải lên tài liệu mới
            </button>
          </div>
        </div>

        {pendingUploads.length > 0 && (
          <section aria-label="Phiên tải lên chưa hoàn tất" className="mb-6 space-y-3">
            {pendingUploads.map((pending) => (
              <div key={pending.id} className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl border border-amber-500/30 bg-amber-500/5 px-4 py-3">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-foreground truncate">{pending.filename} — chưa hoàn tất</p>
                  <p className="text-xs text-muted-foreground mt-1">
                    {pending.uploadedParts === null
                      ? "Chưa kiểm tra được số phần đã nhận. Chọn lại đúng tệp để kiểm tra và tiếp tục."
                      : `Máy chủ đã nhận ${pending.uploadedParts}/${pending.partsExpected} phần. Chọn lại đúng tệp để tiếp tục, không tải lại các phần đã có.`}
                  </p>
                  {uploads.find((item) => item.id === pending.id)?.error && (
                    <p className="text-xs text-amber-300 mt-1" role="alert">{uploads.find((item) => item.id === pending.id)?.error}</p>
                  )}
                </div>
                <button type="button" onClick={() => resumeUpload(pending)} className="shrink-0 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary/90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">
                  Tiếp tục tải lên
                </button>
              </div>
            ))}
          </section>
        )}

        {loading && (
          <div className="text-center py-20">
            <div className="w-8 h-8 border-2 border-primary border-t-transparent rounded-full animate-spin mx-auto mb-4" />
            <p className="text-zinc-500 text-[14px]">Đang tải danh sách...</p>
          </div>
        )}

        {error && (
          <div className="bg-red-500/10 border border-red-500/20 rounded-xl p-4 text-red-400 text-[14px] mb-6 flex items-center justify-between gap-4">
            <span>{error}</span>
            <button
              onClick={fetchDocs}
              className="px-3 py-1.5 bg-red-500/20 hover:bg-red-500/30 rounded-lg text-xs font-semibold text-red-400 shrink-0 transition-colors"
            >
              Thử lại
            </button>
          </div>
        )}

        {!loading && !error && docs.length === 0 && (
          <div className="text-center py-20">
            <div className="w-16 h-16 rounded-full bg-zinc-800 flex items-center justify-center mx-auto mb-4">
              <svg className="w-8 h-8 text-zinc-500" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z" />
              </svg>
            </div>
            <h2 className="text-lg font-bold text-foreground mb-2">Chưa có tài liệu nào</h2>
            <p className="text-zinc-500 text-[14px] mb-6">Tải lên tài liệu đầu tiên để bắt đầu.</p>
            <button onClick={handleOpenUpload} className="inline-block px-6 py-2.5 bg-primary text-primary-foreground rounded-lg text-[14px] font-semibold hover:bg-primary/90">
              Tải lên ngay
            </button>
          </div>
        )}

        {!loading && docs.length > 0 && (
          <div className="bg-card rounded-2xl shadow-sm border border-zinc-800/60 overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left">
                <thead>
                  <tr className="border-b border-zinc-800/60 bg-zinc-800/40">
                    <th className="px-5 py-4 text-[11px] font-bold text-zinc-500 uppercase tracking-wider">Tên file</th>
                    <th className="px-5 py-4 text-[11px] font-bold text-zinc-500 uppercase tracking-wider">Loại</th>
                    <th className="px-5 py-4 text-[11px] font-bold text-zinc-500 uppercase tracking-wider">Dung lượng</th>
                    <th className="px-5 py-4 text-[11px] font-bold text-zinc-500 uppercase tracking-wider">Ngày tải lên</th>
                    <th className="px-5 py-4 text-[11px] font-bold text-zinc-500 uppercase tracking-wider text-right">Thao tác</th>
                  </tr>
                </thead>
                <tbody>
                  {docs.map((doc) => (
                    <tr key={doc.id} className="border-b border-zinc-800/60 hover:bg-zinc-800/40 transition-colors cursor-pointer" onClick={() => setBrowseDoc(doc)}>
                      <td className="px-5 py-4">
                        <div className="flex items-center gap-3">
                          <div className="w-9 h-9 rounded-lg bg-teal-500/10 flex items-center justify-center shrink-0">
                            <svg className="w-5 h-5 text-teal-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z" />
                            </svg>
                          </div>
                          <span className="text-[14px] font-semibold text-zinc-200 truncate max-w-[300px]">
                            {doc.filename}
                          </span>
                        </div>
                      </td>
                      <td className="px-5 py-4">
                        <span className="text-[12px] font-bold text-zinc-400 bg-zinc-800 px-2 py-1 rounded">
                          {doc.file_type === ".rar" ? "RAR" : docTypeLabel[doc.doc_type] ?? doc.file_type}
                        </span>
                      </td>
                      <td className="px-5 py-4 text-[13px] text-zinc-400 font-medium">
                        {formatFileSize(doc.size)}
                      </td>
                      <td className="px-5 py-4 text-[13px] text-zinc-500">{formatDate(doc.created_at)}</td>
                      <td className="px-5 py-4 text-right">
                        <div className="flex items-center justify-end gap-2">
                          <button
                            onClick={(e) => { e.stopPropagation(); setBrowseDoc(doc); }}
                            className="px-3 py-1.5 text-[12px] font-semibold text-zinc-300 bg-zinc-800 rounded-lg hover:bg-zinc-700 transition-colors"
                          >
                            Chi tiết
                          </button>
                          <button
                            onClick={(e) => { e.stopPropagation(); openWsModal(doc); }}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-[12px] font-semibold text-emerald-400 bg-emerald-500/10 rounded-lg hover:bg-emerald-500/20 transition-colors"
                          >
                            <PlusIcon className="w-4 h-4" />
                            Thêm vào workspace
                          </button>
                          <a
                            href={`/api/documents/${doc.id}/download`}
                            title="Tải xuống"
                            aria-label="Tải xuống"
                            onClick={(e) => e.stopPropagation()}
                            className="w-9 h-9 flex items-center justify-center rounded-lg text-zinc-400 bg-zinc-800/40 hover:bg-zinc-700 hover:text-zinc-200 transition-colors"
                          >
                            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                              <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3" />
                            </svg>
                          </a>
                          {canDelete(doc) && (
                            <button
                              onClick={(e) => { e.stopPropagation(); handleDeleteClick(doc); }}
                              disabled={deletingId === doc.id}
                              title="Xoá"
                              aria-label="Xoá"
                              className="w-9 h-9 flex items-center justify-center rounded-lg text-red-400 bg-red-500/10 hover:bg-red-500/20 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                              {deletingId === doc.id ? (
                                <svg className="w-4 h-4 animate-spin" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                  <path strokeLinecap="round" d="M12 4v4m0 8v4m8-8h-4M4 12H0" />
                                </svg>
                              ) : (
                                <TrashIcon className="w-[18px] h-[18px]" />
                              )}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      <ActiveUploadCard
        uploads={uploads.filter((upload) => !pendingUploads.some((pending) => pending.id === upload.id))}
        onDismiss={dismissUpload}
        onCancel={cancelUpload}
        onRetry={retryUpload}
      />

      {/* Document detail sidebar */}
      <DocumentDetailSidebar
        doc={browseDoc}
        onClose={() => setBrowseDoc(null)}
        onDelete={(doc) => { setBrowseDoc(null); handleDeleteClick(doc); }}
      />

      {/* Add to workspace modal */}
      {wsTargetDoc && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" onClick={() => setWsTargetDoc(null)}>
          <div
            className="bg-card rounded-2xl shadow-2xl w-full max-w-md p-6 border border-zinc-800/60"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-[16px] font-bold text-foreground mb-1">Thêm vào workspace</h3>
            <p className="text-[13px] text-zinc-500 mb-4 truncate">{wsTargetDoc.filename}</p>

            {workspaces.length === 0 ? (
              <div className="text-center py-6">
                <p className="text-zinc-500 text-[13px] mb-4">Chưa có workspace nào.</p>
                <Link
                  href="/workspaces"
                  onClick={() => setWsTargetDoc(null)}
                  className="inline-block px-4 py-2 text-[13px] font-semibold text-primary-foreground bg-primary rounded-lg hover:bg-primary/90"
                >
                  Tạo workspace đầu tiên
                </Link>
              </div>
            ) : (
              <div className="max-h-64 overflow-y-auto space-y-1">
                {workspaces.map((ws) => (
                  <button
                    key={ws.id}
                    onClick={() => handleAddToWorkspace(ws.id)}
                    className="w-full flex items-center justify-between px-4 py-2.5 rounded-xl border border-zinc-800 hover:border-primary/40 hover:bg-teal-500/10 transition-colors text-left"
                  >
                    <span className="text-[14px] font-semibold text-zinc-300">{ws.name}</span>
                    <span className="text-[12px] text-zinc-500">{ws.document_count} file</span>
                  </button>
                ))}
              </div>
            )}

            <div className="flex justify-end mt-5">
              <button
                onClick={() => setWsTargetDoc(null)}
                className="px-4 py-2 text-[13px] font-semibold text-zinc-500 hover:bg-zinc-800 rounded-lg"
              >
                Đóng
              </button>
            </div>
          </div>
        </div>
      )}

      <ConfirmModal
        open={!!deleteTarget}
        tone="danger"
        icon="delete"
        title="Xoá tài liệu này?"
        description={
          <>
            Tài liệu <span className="font-semibold text-foreground">"{deleteTarget?.filename}"</span> sẽ được chuyển vào thùng rác và tự động xoá vĩnh viễn sau <span className="font-semibold text-foreground">30 ngày</span>.
            <br />
            Bạn có thể khôi phục lại từ thùng rác trong thời gian này.
          </>
        }
        confirmLabel={deletingId ? "Đang xoá..." : "Xoá tài liệu"}
        cancelLabel="Huỷ"
        loading={!!deletingId}
        onCancel={() => !deletingId && setDeleteTarget(null)}
        onConfirm={confirmDelete}
      />

      {/* Modal thông báo đạt giới hạn upload của gói Free */}
      {showQuotaModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
          onClick={() => setShowQuotaModal(false)}
          data-testid="quota-exhausted-modal"
        >
          <div
            className="bg-card rounded-2xl shadow-2xl w-full max-w-md p-6 border border-zinc-800/80"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="w-12 h-12 rounded-full bg-amber-500/10 border border-amber-500/20 flex items-center justify-center mx-auto mb-4 text-amber-400">
              <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" />
              </svg>
            </div>
            <h3 className="text-[18px] font-bold text-foreground text-center mb-2">Đã đạt giới hạn tải lên</h3>
            <p className="text-zinc-400 text-[14px] text-center mb-6 leading-relaxed">
              Tài khoản miễn phí được tải lên tối đa{" "}
              <span className="font-semibold text-foreground">
                {docQuota?.limit ?? 3} tài liệu/tháng
              </span>
              . Bạn đã sử dụng hết hạn mức trong tháng này. Nâng cấp lên gói{" "}
              <span className="font-semibold text-primary">Premium</span> để tiếp tục tải lên không giới hạn và mở khóa đầy đủ tính năng.
            </p>
            <div className="flex items-center justify-end gap-3">
              <button
                type="button"
                onClick={() => setShowQuotaModal(false)}
                className="px-4 py-2.5 text-[13px] font-semibold text-zinc-400 hover:text-foreground hover:bg-zinc-800 rounded-lg transition-colors"
              >
                Để sau
              </button>
              <Link
                href="/pricing"
                data-testid="upgrade-premium-btn"
                className="px-5 py-2.5 text-[13px] font-semibold text-primary-foreground bg-primary rounded-lg hover:bg-primary/90 transition-colors shadow-md inline-flex items-center gap-1.5"
              >
                Nâng cấp Premium
              </Link>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}