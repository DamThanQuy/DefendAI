"use client";

import React from "react";
import { X } from "lucide-react";
import { AnimatePresence, motion } from "framer-motion";
import { UploadZone } from "@/components/features/assessment/UploadZone";
import type { PendingUpload } from "@/lib/upload-resume";

type Props = {
  open: boolean;
  pendingUpload?: PendingUpload | null;
  onClose: () => void;
  onMinimize?: () => void;
  onProgress?: (state: {
    file: File | null;
    progress: number;
    loaded: number;
    total: number;
    speed: number;
    eta: number | null;
    status: "idle" | "uploading" | "success" | "error";
    error?: string;
  }) => void;
  onRegisterAbort?: (id: string, abortFn: () => Promise<void> | void) => void;
};

export function UploadModal({ open, pendingUpload, onClose, onMinimize, onProgress, onRegisterAbort }: Props) {
  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/40 backdrop-blur-sm"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2 }}
        >
          <motion.div
            className="bg-card rounded-2xl p-6 md:p-8 max-w-2xl w-full shadow-2xl max-h-[90vh] overflow-y-auto border border-border/60"
            initial={{ opacity: 0, scale: 0.95, y: 10 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.95, y: 10 }}
            transition={{ duration: 0.25, ease: "easeOut" }}
          >
            <div className="flex items-center justify-between mb-6">
              <h3 className="text-2xl font-bold text-foreground">Tải lên tài liệu mới</h3>
              <button
                onClick={onMinimize ?? onClose}
                className="p-2 rounded-full hover:bg-muted/60 text-muted-foreground transition-colors"
                aria-label="Thu nhỏ"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <UploadZone pendingUpload={pendingUpload} onDone={onClose} onProgress={onProgress} onRegisterAbort={onRegisterAbort} />
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}