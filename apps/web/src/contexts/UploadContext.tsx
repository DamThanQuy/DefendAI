"use client";

import React, { createContext, useContext, useState, useCallback, useEffect, useRef } from "react";
import { UploadModal } from "@/components/features/assessment/UploadModal";
import { savedUploadCandidates, type PendingUpload } from "@/lib/upload-resume";
import { toast } from "sonner";

export type UploadStatus = "idle" | "uploading" | "success" | "error";

export type ActiveUpload = {
  id: string;
  filename: string;
  progress: number;
  loaded: number;
  total: number;
  speed: number;
  eta: number | null;
  status: UploadStatus;
  error?: string;
};

type UploadContextType = {
  uploads: ActiveUpload[];
  pendingUploads: PendingUpload[];
  refreshPendingUploads: () => Promise<void>;
  resumeTarget: PendingUpload | null;
  resumeUpload: (upload: PendingUpload) => void;
  showUploadModal: boolean;
  openUploadModal: () => void;
  closeUploadModal: () => void;
  minimizeUploadModal: () => void;
  handleUploadProgress: (state: {
    file: File | null;
    progress: number;
    loaded: number;
    total: number;
    speed: number;
    eta: number | null;
    status: UploadStatus;
    error?: string;
  }) => void;
  dismissUpload: (id: string) => void;
  cancelUpload: (id: string) => void;
  retryUpload: (id: string) => void;
  subscribeUploadSuccess: (cb: () => void) => () => void;
};

const UploadContext = createContext<UploadContextType | null>(null);

export function UploadProvider({ children }: { children: React.ReactNode }) {
  const [uploads, setUploads] = useState<ActiveUpload[]>([]);
  const [pendingUploads, setPendingUploads] = useState<PendingUpload[]>([]);
  const [resumeTarget, setResumeTarget] = useState<PendingUpload | null>(null);
  const [showUploadModal, setShowUploadModal] = useState(false);
  const successListenersRef = useRef<Set<() => void>>(new Set());
  const abortHandlersRef = useRef<Map<string, () => Promise<void> | void>>(new Map());
  const cancelledIdsRef = useRef<Set<string>>(new Set());

  const refreshPendingUploads = useCallback(async () => {
    const token = localStorage.getItem("access_token");
    if (!token) {
      setPendingUploads([]);
      return;
    }
    const candidates = savedUploadCandidates(localStorage);
    const pending = await Promise.all(candidates.map(async (candidate) => {
      try {
        const response = await fetch(
          `/api/documents/multipart/status?upload_id=${encodeURIComponent(candidate.uploadId)}`,
          { headers: { Authorization: `Bearer ${token}` } },
        );
        if (response.status === 403 || response.status === 404 || response.status === 410) return null;
        if (!response.ok) return candidate;
        const status = await response.json();
        if (status.status !== "pending" || status.parts_expected !== candidate.partsExpected) return null;
        return { ...candidate, uploadedParts: status.uploaded_parts?.length ?? 0 };
      } catch {
        // Mạng tạm lỗi: giữ mục "chưa hoàn tất" để người dùng không mất cách tiếp tục.
        return candidate;
      }
    }));
    const verified = pending.filter((item): item is PendingUpload => item !== null);
    setPendingUploads(verified);
    setUploads((prev) => {
      const restored = verified.filter((item) => !prev.some((upload) => upload.id === item.id))
        .map((item): ActiveUpload => ({
          id: item.id,
          filename: item.filename,
          progress: item.uploadedParts === null ? 0 : Math.round(item.uploadedParts / item.partsExpected * 100),
          loaded: item.uploadedParts === null ? 0 : Math.min(item.size, item.uploadedParts * Math.ceil(item.size / item.partsExpected)),
          total: item.size,
          speed: 0,
          eta: null,
          status: "error",
          error: localStorage.getItem(`defendai:upload-error:${item.id}`)
            || "Tải lên chưa hoàn tất. Chọn lại đúng tệp để tiếp tục.",
        }));
      return [...prev, ...restored];
    });
  }, []);

  useEffect(() => { void refreshPendingUploads(); }, [refreshPendingUploads]);

  const resumeUpload = useCallback((upload: PendingUpload) => {
    setResumeTarget(upload);
    setShowUploadModal(true);
  }, []);

  const registerAbortHandler = useCallback((id: string, abortFn: () => Promise<void> | void) => {
    cancelledIdsRef.current.delete(id);
    abortHandlersRef.current.set(id, abortFn);
  }, []);

  const subscribeUploadSuccess = useCallback((cb: () => void) => {
    successListenersRef.current.add(cb);
    return () => {
      successListenersRef.current.delete(cb);
    };
  }, []);

  const notifyUploadSuccess = useCallback(() => {
    successListenersRef.current.forEach((cb) => {
      try {
        cb();
      } catch (err) {
        console.error("Error in upload success listener:", err);
      }
    });
  }, []);

  const openUploadModal = useCallback(() => {
    setResumeTarget(null);
    setShowUploadModal(true);
  }, []);

  const closeUploadModal = useCallback(() => {
    setShowUploadModal(false);
  }, []);

  const minimizeUploadModal = useCallback(() => {
    setShowUploadModal(false);
  }, []);

  const handleUploadProgress = useCallback(
    (state: {
      file: File | null;
      progress: number;
      loaded: number;
      total: number;
      speed: number;
      eta: number | null;
      status: UploadStatus;
      error?: string;
    }) => {
      const id = state.file
        ? `${state.file.name}:${state.file.size}:${state.file.lastModified}`
        : `upload-${Date.now()}`;
      const filename = state.file?.name ?? "Đang tải lên";

      // Nếu tác vụ đã bị người dùng bấm Hủy, bỏ qua các progress events muộn
      if (cancelledIdsRef.current.has(id)) {
        return;
      }

      if (state.status === "success") {
        localStorage.removeItem(`defendai:upload-error:${id}`);
        setPendingUploads((prev) => prev.filter((item) => item.id !== id));
        setResumeTarget((prev) => prev?.id === id ? null : prev);
      } else if (state.status === "error" && state.file?.size && state.file.size >= 4 * 1024 * 1024) {
        localStorage.setItem(`defendai:upload-error:${id}`, state.error || "Tải lên chưa hoàn tất");
        void refreshPendingUploads();
      }
      setUploads((prev) => {
        const itemStatus: UploadStatus = state.status === "idle" ? "uploading" : state.status;
        const nextItem: ActiveUpload = {
          id,
          filename,
          progress: state.progress,
          loaded: state.loaded,
          total: state.total,
          speed: state.speed,
          eta: state.eta,
          status: itemStatus,
          error: state.error,
        };

        const exists = prev.find((u) => u.id === id);
        const nextList = exists
          ? prev.map((u) => (u.id === id ? nextItem : u))
          : [...prev, nextItem];

        // Nếu vừa chuyển sang success
        if (state.status === "success" && exists?.status !== "success") {
          toast.success(`Đã tải lên thành công: ${filename}`);
          notifyUploadSuccess();
        }

        return nextList;
      });
    },
    [notifyUploadSuccess, refreshPendingUploads],
  );

  const dismissUpload = useCallback((id: string) => {
    setUploads((prev) => prev.filter((u) => u.id !== id));
  }, []);

  const cancelUpload = useCallback((id: string) => {
    // 1. Chống double click: nếu ID đã được yêu cầu hủy thì bỏ qua ngay lập tức
    if (cancelledIdsRef.current.has(id)) {
      return;
    }
    cancelledIdsRef.current.add(id);
    localStorage.removeItem(`defendai:upload-error:${id}`);
    setPendingUploads((prev) => prev.filter((item) => item.id !== id));
    setResumeTarget((prev) => prev?.id === id ? null : prev);

    // 2. Cập nhật UI ngay lập tức (0ms latency, không chờ mạng)
    setUploads((prev) => prev.filter((u) => u.id !== id));
    toast.info("Đã hủy tải lên tài liệu");

    // 3. Thực thi abort handler (ngắt socket ngay, gọi cleanup server ở background)
    const handler = abortHandlersRef.current.get(id);
    if (handler) {
      abortHandlersRef.current.delete(id);
      try {
        Promise.resolve(handler()).catch((err) => {
          console.warn("Background abort cleanup error:", err);
        });
      } catch (err) {
        console.warn("Immediate abort error:", err);
      }
    }
  }, []);

  const retryUpload = useCallback((id: string) => {
    cancelledIdsRef.current.delete(id);
    const pending = pendingUploads.find((item) => item.id === id);
    if (pending) setResumeTarget(pending);
    setShowUploadModal(true);
  }, [pendingUploads]);

  return (
    <UploadContext.Provider
      value={{
        uploads,
        pendingUploads,
        refreshPendingUploads,
        resumeTarget,
        resumeUpload,
        showUploadModal,
        openUploadModal,
        closeUploadModal,
        minimizeUploadModal,
        handleUploadProgress,
        dismissUpload,
        cancelUpload,
        retryUpload,
        subscribeUploadSuccess,
      }}
    >
      {children}

      {/* Global Upload Modal */}
      <UploadModal
        open={showUploadModal}
        pendingUpload={resumeTarget}
        onClose={closeUploadModal}
        onMinimize={minimizeUploadModal}
        onProgress={handleUploadProgress}
        onRegisterAbort={registerAbortHandler}
      />
    </UploadContext.Provider>
  );
}

const FALLBACK_UPLOAD_CONTEXT: UploadContextType = {
  uploads: [],
  pendingUploads: [],
  refreshPendingUploads: async () => {},
  resumeTarget: null,
  resumeUpload: () => {},
  showUploadModal: false,
  openUploadModal: () => {},
  closeUploadModal: () => {},
  minimizeUploadModal: () => {},
  handleUploadProgress: () => {},
  dismissUpload: () => {},
  cancelUpload: () => {},
  retryUpload: () => {},
  subscribeUploadSuccess: () => () => {},
};

export function useUpload(): UploadContextType {
  const ctx = useContext(UploadContext);
  return ctx || FALLBACK_UPLOAD_CONTEXT;
}
