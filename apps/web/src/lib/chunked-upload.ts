/**
 * ChunkedUploader — client-side helper để upload file lớn theo chunks trực tiếp lên MinIO.
 *
 * Flow (giống Google Drive / Dropbox):
 *  1. POST /api/documents/multipart/init    → nhận upload_id + presigned URLs
 *  2. PUT từng chunk (8MB) lên presigned URL song song (max 3 concurrent)
 *  3. POST /api/documents/multipart/{id}/complete với danh sách ETags
 *
 * Hỗ trợ: pause/resume, retry, progress callback, cancel (abort).
 */

const DEFAULT_CHUNK_SIZE = 8 * 1024 * 1024; // 8 MB — khớp với BE default
const DEFAULT_CONCURRENCY = 6;
// Retry mỗi part: tăng lên 8 lần với backoff luỹ thừa chặn ở 30s để chịu được
// các lần rớt mạng/DNS chập chờn ngắn khi upload file lớn (vài GB) kéo dài.
const MAX_RETRIES = 8;
const MAX_BACKOFF_MS = 30_000;

export interface ChunkedUploadOptions {
  chunkSize?: number;
  concurrency?: number;
  delayBetweenChunksMs?: number;
  signal?: AbortSignal;
  onProgress?: (uploaded: number, total: number) => void;
  onPartUploaded?: (partNumber: number, totalParts: number) => void;
}

export interface ChunkedUploadResult {
  document_id: number;
  upload_id: string;
  storage_key: string;
  filename: string;
  size: number;
}

interface InitResponse {
  upload_id: string;
  storage_key: string;
  bucket: string;
  chunk_size: number;
  parts_expected: number;
  parts: { part_number: number; url: string; chunk_size: number }[];
}

interface CompleteResponse extends ChunkedUploadResult {}

// ---------------------------------------------------------------------------
// HTTP helpers — gọi Next.js BFF (relative URL, browser tự resolve host)
// ---------------------------------------------------------------------------

async function apiGetToken(): Promise<string> {
  if (typeof window === "undefined") return "";
  return localStorage.getItem("access_token") ?? "";
}

function authHeaders(): Record<string, string> {
  // Will be resolved lazily in each call
  return {};
}

async function callInit(
  filename: string,
  size: number,
  mime: string,
  purpose: string,
): Promise<InitResponse> {
  const token = await apiGetToken();
  const res = await fetch("/api/documents/multipart/init", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ filename, size, mime, purpose }),
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    const msg =
      errBody?.detail?.[0]?.msg ??
      (typeof errBody?.detail === "string" ? errBody?.detail : errBody?.detail?.detail) ??
      errBody?.detail ??
      errBody?.error ??
      (res.status === 403
        ? "Bạn đã đạt giới hạn 3 đồ án trong tháng này của gói Miễn phí. Hãy nâng cấp lên gói Premium để upload không giới hạn."
        : `Init failed (${res.status})`);
    throw new Error(typeof msg === "string" ? msg : JSON.stringify(msg));
  }
  return res.json();
}

async function callComplete(
  uploadId: string,
  parts: { PartNumber: number; ETag: string }[],
): Promise<CompleteResponse> {
  const token = await apiGetToken();
  const res = await fetch(
    `/api/documents/multipart/${uploadId}/complete`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ parts }),
    },
  );
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    const msg =
      errBody?.detail ?? errBody?.error ?? `Complete failed (${res.status})`;
    throw new Error(typeof msg === "string" ? msg : JSON.stringify(msg));
  }
  return res.json();
}

async function callAbort(uploadId: string): Promise<void> {
  const token = await apiGetToken();
  try {
    await fetch(`/api/documents/multipart/${uploadId}/abort`, {
      method: "DELETE",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
  } catch (err) {
    // Abort lỗi cũng không nghiêm trọng — chỉ log
    console.warn("Abort request failed:", err);
  }
}

interface StatusResponse {
  upload_id: string;
  status: string; // pending | completed | aborted
  parts_expected: number;
  parts_received: number;
  document_id?: number | null;
  uploaded_parts: { PartNumber: number; ETag: string; Size: number }[];
}

/**
 * Metadata của một session upload đã khởi tạo, lưu ở localStorage để có thể
 * resume (tiếp tục) sau khi rớt mạng / reload trang mà không phải upload lại
 * từ đầu. Khoá tra theo danh tính file (tên + kích thước + sửa đổi lần cuối).
 */
interface ResumeState {
  uploadId: string;
  chunkSize: number;
  partsExpected: number;
  /** true nếu session được tạo bởi client có gửi SHA-256 per part.
   *  Chỉ resume các session này — part cũ (không verify được nội dung) sẽ
   *  bị loại, tránh mang theo part hỏng đúng-độ-dài-sai-byte vào file ghép. */
  checksummed?: boolean;
  parts?: { part_number: number; url: string; chunk_size: number }[];
}

import { resumeKeyFor } from "./upload-resume";

function loadResumeState(file: File): ResumeState | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(resumeKeyFor(file));
    return raw ? (JSON.parse(raw) as ResumeState) : null;
  } catch {
    return null;
  }
}

function saveResumeState(file: File, state: ResumeState): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(resumeKeyFor(file), JSON.stringify(state));
  } catch {
    /* best-effort */
  }
}

function clearResumeState(file: File): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(resumeKeyFor(file));
  } catch {
    /* best-effort */
  }
}

/**
 * Dựng lại mảng mô tả các part (part_number, chunk_size) cho một file đã biết
 * size + chunkSize + partsExpected — khớp đúng logic backend `multipart_init`.
 * `url` để trống vì đường upload proxy (BFF) không cần presigned URL.
 */
function buildPartsArray(
  size: number,
  chunkSize: number,
  partsExpected: number,
): { part_number: number; url: string; chunk_size: number }[] {
  const parts: { part_number: number; url: string; chunk_size: number }[] = [];
  for (let n = 1; n <= partsExpected; n++) {
    const actual =
      n === partsExpected ? size - (partsExpected - 1) * chunkSize : chunkSize;
    parts.push({ part_number: n, url: "", chunk_size: actual });
  }
  return parts;
}

/**
 * Kiểm tra trạng thái session trên server — dùng để resume sau khi rớt mạng.
 * Trả về null nếu session không còn tồn tại / lỗi (khi đó client sẽ init mới).
 */
async function callStatus(uploadId: string, signal: AbortSignal): Promise<StatusResponse | null> {
  const token = await apiGetToken();
  let res: Response;
  try {
    res = await fetch(
      `/api/documents/multipart/status?upload_id=${encodeURIComponent(uploadId)}`,
      {
        method: "GET",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        signal,
      },
    );
  } catch (error) {
    if (signal.aborted) throw error;
    throw new Error("Không kiểm tra được phiên tải lên. Hãy thử lại khi có mạng; các phần đã tải vẫn được giữ.");
  }
  if (res.status === 404 || res.status === 410) return null;
  if (!res.ok) {
    throw new Error(`Không kiểm tra được phiên tải lên (HTTP ${res.status}). Các phần đã tải vẫn được giữ.`);
  }
  try {
    return (await res.json()) as StatusResponse;
  } catch {
    throw new Error("Phản hồi phiên tải lên không hợp lệ. Các phần đã tải vẫn được giữ.");
  }
}

// ---------------------------------------------------------------------------
// PUT 1 chunk lên presigned URL — có retry
// ---------------------------------------------------------------------------

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Tính SHA-256 (hex) của một Blob bằng Web Crypto. Backend dùng để phát hiện
 * part bị hỏng NỘI DUNG (đúng độ dài nhưng sai byte) khi truyền qua proxy.
 */
async function sha256Hex(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer();
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Nếu trình duyệt báo offline (navigator.onLine === false — rớt mạng/DNS),
 * chờ cho tới khi trực tuyến trở lại hoặc hết budget (mặc định 5 phút).
 * Khi online thì trả về ngay. Không ném lỗi — để vòng retry tự quyết định.
 */
async function waitForOnline(
  signal: AbortSignal,
  maxWaitMs = 5 * 60 * 1000,
): Promise<void> {
  if (typeof navigator === "undefined" || navigator.onLine) return;
  const start = Date.now();
  await new Promise<void>((resolve) => {
    const check = () => {
      if (signal.aborted || navigator.onLine || Date.now() - start > maxWaitMs) {
        window.removeEventListener("online", check);
        clearInterval(poll);
        resolve();
      }
    };
    const poll = setInterval(check, 1000);
    window.addEventListener("online", check);
    signal.addEventListener("abort", check, { once: true });
  });
}

/**
 * Mặc định giữ hostname MinIO của deployment hiện tại. Khi chuyển endpoint,
 * cấu hình danh sách hostname chính xác qua meta tag `direct-minio-hosts`.
 */
const DEFAULT_DIRECT_MINIO_HOSTS = [
  "tkm1.taildec640.ts.net",
  "friend-vm.taildec640.ts.net",
];

function directMinioHosts(): ReadonlySet<string> {
  const meta = typeof document !== "undefined"
    ? document.querySelector('meta[name="direct-minio-hosts"]')
    : null;
  const configured = meta?.getAttribute("content")?.split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
  return new Set(configured?.length ? configured : DEFAULT_DIRECT_MINIO_HOSTS);
}

/**
 * Kiểm tra xem presigned URL có phải là public endpoint (MinIO funnel) hay không.
 * Nếu có → browser có thể PUT trực tiếp, bypass Vercel BFF proxy → nhanh hơn.
 *
 * So khớp exact hostname (không tính subdomain lạ) để tránh nhầm hostname lừa
 * như `cloudflare.example.com` hoặc `evil-defendai.dev` — chỉ các host
 * chuyên dụng mới cho phép PUT trực tiếp dữ liệu nhạy cảm.
 */
function isPublicMinioUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return (
      u.protocol === "https:" &&
      directMinioHosts().has(u.hostname)
    );
  } catch {
    return false;
  }
}

let directBackendCircuitOpen = false;

function markDirectBackendFailed(): void {
  directBackendCircuitOpen = true;
}

/**
 * Lấy backend URL trực tiếp (ngrok tunnel) để upload chunks bypass BFF.
 * Trả về null nếu BACKEND_URL không được expose qua env (dev mode) hoặc circuit breaker đang mở.
 */
function getDirectBackendUrl(): string | null {
  if (directBackendCircuitOpen) return null;
  if (typeof window === "undefined") return null;
  // Đọc từ meta tag hoặc env variable
  const meta = document.querySelector('meta[name="backend-url"]');
  if (meta) {
    const val = meta.getAttribute("content");
    if (val && !val.includes("trycloudflare.com")) return val;
  }
  return null;
}

/**
 * Timeout cho 1 direct PUT, theo kích thước chunk.
 *
 * Bản cũ để cố định 90s: đúng cho chunk 64MB trên đường truyền ~1.4 MB/s, nhưng
 * trên mạng chập hơn (0.3 MB/s qua Tailscale Funnel) thì chunk 64MB cần ~213s → PUT
 * bị abort oan giữa chừng, rồi retry lại từ đầu (làm chậm thêm).
 *
 * Giả định sàn 200 KiB/s (chập nhất thường gặp trên VPN) và trần 5 phút:
 *   64MB  → ~327s → cắt ở 300s
 *    8MB  → ~41s
 *   512KB → ~3s
 */
function directPutTimeoutMs(size: number): number {
  const FLOOR_BPS = 200 * 1024;
  const derived = Math.ceil((size / FLOOR_BPS) * 1000);
  return Math.min(Math.max(derived, 15_000), 300_000);
}

/** Lỗi thường gặp khi PUT trực tiếp lên MinIO — phân loại để retry đúng cách. */
type DirectPutFailure = "timeout" | "aborted" | "network" | "expired" | "forbidden" | "other";

/** Lỗi direct PUT mang theo phân loại, để vòng retry ứng xử đúng. */
class DirectPutError extends Error {
  readonly kind: DirectPutFailure;
  readonly partNumber: number;
  constructor(message: string, kind: DirectPutFailure, partNumber: number) {
    super(message);
    this.name = "DirectPutError";
    this.kind = kind;
    this.partNumber = partNumber;
  }
}

/** MinIO/S3 dùng 403 cho cả "signature hết hạn" lẫn "không đủ quyền".
 * Lỗi hết hạn là TẠM THỜI — cấp URL mới rồi thử lại, đừng bỏ cả upload. */
function isExpiredSignature(xhr: XMLHttpRequest): boolean {
  const ct = xhr.getResponseHeader("Content-Type") ?? "";
  if (!ct.includes("xml") && !ct.includes("text")) return false;
  const body = xhr.responseText ?? "";
  return body.includes("SignatureExpired") || body.includes("RequestExpired");
}

/**
 * PUT trực tiếp lên MinIO / Cloudflare R2 presigned URL (không qua proxy).
 * Sử dụng XMLHttpRequest để bắt sự kiện xhr.upload.onprogress cho phép hiển thị
 * thanh tiến trình byte-level mượt mà theo thời gian thực (đặc biệt cho chunk 64MB).
 * QUAN TRỌNG: KHÔNG gửi Content-Type hay custom headers để tránh lỗi chữ ký S3.
 */
function putDirectMinio(
  url: string,
  body: Blob,
  partNumber: number,
  signal: AbortSignal,
  onProgress?: (bytesLoaded: number) => void,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      return reject(new DOMException("Upload aborted", "AbortError"));
    }
    const timeoutMs = directPutTimeoutMs(body.size);
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url, true);
    // Standby đã dùng 300s cho chunk 64MB; giữ giới hạn đó và thu ngắn
    // timeout theo kích thước với chunk nhỏ hơn.
    xhr.timeout = timeoutMs;
    xhr.ontimeout = () => {
      reject(
        new DirectPutError(
          `Direct PUT part ${partNumber} timed out after ${Math.round(timeoutMs / 1000)}s `
          + `(chunk ${(body.size / (1024 * 1024)).toFixed(1)} MB)`,
          "timeout",
          partNumber,
        ),
      );
    };

    if (onProgress && xhr.upload) {
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) {
          onProgress(e.loaded);
        }
      };
    }

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        const etag =
          xhr.getResponseHeader("ETag") ??
          xhr.getResponseHeader("etag") ??
          "";
        const cleanEtag = etag.replace(/"/g, "").trim();
        if (!cleanEtag) {
          reject(new Error(`No ETag in direct response for part ${partNumber}`));
        } else {
          resolve(cleanEtag);
        }
      } else if (xhr.status === 403) {
        reject(
          new DirectPutError(
            `Direct PUT part ${partNumber} rejected: ${xhr.status} `
            + `${isExpiredSignature(xhr) ? "(presigned URL expired)" : "(forbidden)"}`,
            isExpiredSignature(xhr) ? "expired" : "forbidden",
            partNumber,
          ),
        );
      } else if (xhr.status === 401) {
        reject(
          new DirectPutError(
            `Direct PUT part ${partNumber} unauthorized`,
            "forbidden",
            partNumber,
          ),
        );
      } else {
        reject(
          new DirectPutError(
            `Direct PUT part ${partNumber} failed: ${xhr.status} ${xhr.statusText}`,
            "other",
            partNumber,
          ),
        );
      }
    };

    xhr.onerror = () => {
      reject(
        new DirectPutError(
          `Direct PUT part ${partNumber} failed: network error`,
          "network",
          partNumber,
        ),
      );
    };

    const onAbort = () => {
      xhr.abort();
      reject(new DOMException("Upload aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });

    xhr.onloadend = () => {
      signal.removeEventListener("abort", onAbort);
    };

    xhr.send(body);
  });
}

/**
 * PUT chunk trực tiếp đến FastAPI backend (qua ngrok tunnel), bypass Vercel BFF.
 * Nhanh hơn proxy path vì không bị Vercel function timeout (10s) và không phải
 * transfer bytes qua 2 hops (browser → Vercel → FastAPI → MinIO).
 */
async function putChunkViaBackend(
  backendUrl: string,
  uploadId: string,
  body: Blob,
  partNumber: number,
  signal: AbortSignal,
): Promise<string> {
  const token = await apiGetToken();
  const sha = await sha256Hex(body);
  const url = `${backendUrl}/api/documents/multipart/${uploadId}/part/${partNumber}`;

  const headers: Record<string, string> = {
    "X-Part-Sha256": sha,
    "ngrok-skip-browser-warning": "true",
  };
  if (token) headers["Authorization"] = `Bearer ${token}`;

  // Timeout 6 giây để không treo nếu backend down/unreachable
  const timeoutCtrl = new AbortController();
  const timer = setTimeout(() => timeoutCtrl.abort(new Error("Direct backend timeout (6s)")), 6000);
  const onAbort = () => timeoutCtrl.abort(new DOMException("Upload aborted", "AbortError"));
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    const res = await fetch(url, {
      method: "PUT",
      body,
      signal: timeoutCtrl.signal,
      headers,
    });
    if (!res.ok) {
      throw new Error(
        `Backend PUT part ${partNumber} failed: ${res.status} ${res.statusText}`,
      );
    }
    const data = await res.json();
    const etag = data?.etag ?? "";
    if (!etag) {
      throw new Error(`No ETag in backend response for part ${partNumber}`);
    }
    return etag;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

/** Giới hạn payload của Vercel Serverless proxy (BFF) — chunk lớn hơn sẽ 413. */
const PROXY_MAX_PAYLOAD_BYTES = 4.5 * 1024 * 1024;

/** S3 Signature V4: làm mới URL trước khi hết hạn, kể cả khi CORS che lỗi 403. */
function presignedUrlExpiresSoon(url: string): boolean {
  try {
    const parsed = new URL(url);
    const signedAt = parsed.searchParams.get("X-Amz-Date");
    const lifetime = Number(parsed.searchParams.get("X-Amz-Expires"));
    if (!signedAt || !Number.isFinite(lifetime) || lifetime <= 0) return false;
    const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(signedAt);
    if (!match) return false;
    const [, year, month, day, hour, minute, second] = match;
    const issued = Date.UTC(+year, +month - 1, +day, +hour, +minute, +second);
    return Date.now() >= issued + lifetime * 1000 - 5 * 60 * 1000;
  } catch {
    return false;
  }
}

/**
 * Lỗi mà retry KHÔNG thể cứu được — chủ yếu từ đường proxy (BFF/FastAPI),
 * nơi response có status rõ ràng: 401/403 (thiếu/kém quyền), 400/412
 * (sai checksum, sai kích thước part). Với các lỗi này, đợi rồi thử lại chỉ
 * tốn thêm thời gian mà kết quả vẫn thế.
 *
 * Lỗi mạng (timeout/offline/network error, 429, 5xx) vẫn được retry bình thường.
 */
function isPermanentPutError(err: unknown): boolean {
  const m = typeof err === "string" ? err : (err as Error | undefined)?.message ?? "";
  const status = Number(/: (\d{3})/.exec(m)?.[1]);
  if (Number.isFinite(status)) {
    return status === 400 || status === 401 || status === 403 || status === 412;
  }
  return false;
}

async function putChunk(
  url: string,
  body: Blob,
  partNumber: number,
  signal: AbortSignal,
  uploadId?: string,
  onProgress?: (bytesLoaded: number) => void,
  onUrlExpired?: () => Promise<string | null>,
): Promise<string> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    if (signal.aborted) {
      throw new DOMException("Upload aborted", "AbortError");
    }
    if (uploadId && onUrlExpired && isPublicMinioUrl(url) && presignedUrlExpiresSoon(url)) {
      const fresh = await onUrlExpired();
      if (!fresh) throw new Error(`Cannot refresh expired URL for part ${partNumber}`);
      url = fresh;
    }
    try {
      // ── Strategy 1: Direct MinIO / Cloudflare R2 (public presigned URL) ──
      // Khi đã có presigned URL công khai (Cloudflare R2 / MinIO funnel), đẩy TRỰC TIẾP
      // là con đường nhanh nhất và ổn định nhất, không phụ thuộc vào kết nối tới backend.
      if (isPublicMinioUrl(url)) {
        try {
          return await putDirectMinio(url, body, partNumber, signal, onProgress);
        } catch (directErr) {
          const kind = (directErr as DirectPutError | undefined)?.kind;
          // Presigned URL hết hạn (403 SignatureExpired) là lỗi TẠM THỜI —
          // cấp URL mới rồi thử lại. Cần gọi API nên chỉ làm khi còn attempt,
          // và chỉ khi có uploadId (URL do BE ký).
          if (kind === "expired" && uploadId && onUrlExpired && attempt < MAX_RETRIES) {
            try {
              const fresh = await onUrlExpired();
              if (fresh) {
                url = fresh;
                console.warn(`Part ${partNumber}: refreshed expired presigned URL`);
                continue;
              }
            } catch (refreshErr) {
              console.warn(`Part ${partNumber}: URL refresh failed:`, refreshErr);
            }
          }
          // Chunk lớn hơn giới hạn proxy → BFF chắc chắn 413. Không fallback;
          // để vòng retry thử lại Direct R2/MinIO.
          if (body.size > PROXY_MAX_PAYLOAD_BYTES) {
            console.warn(
              `Direct PUT part ${partNumber} failed (${(body.size / (1024 * 1024)).toFixed(1)} MB), retrying direct upload:`,
              directErr,
            );
            throw directErr;
          }
          console.warn(
            `Direct PUT part ${partNumber} failed, falling back:`,
            directErr,
          );
        }
      }

      // ── Strategy 2: Direct backend (ngrok tunnel) ──
      // Chỉ thử khi Strategy 1 không áp dụng và circuit breaker chưa mở.
      if (uploadId) {
        const backendUrl = getDirectBackendUrl();
        if (backendUrl) {
          try {
            return await putChunkViaBackend(
              backendUrl, uploadId, body, partNumber, signal,
            );
          } catch (backendErr) {
            markDirectBackendFailed();
            console.warn(
              `Direct backend PUT part ${partNumber} failed, opening circuit breaker:`,
              backendErr,
            );
          }
        }
      }

      // ── Strategy 3: Proxy path (BFF → FastAPI → MinIO) ──
      if (body.size > PROXY_MAX_PAYLOAD_BYTES) {
        throw new Error(
          `Chunk ${(body.size / (1024 * 1024)).toFixed(1)} MB exceeds Vercel 4.5MB limit. Direct R2/MinIO upload required.`,
        );
      }
      const proxyUrl = uploadId
        ? `/api/documents/multipart/${uploadId}/part/${partNumber}`
        : url;

      const headers: Record<string, string> = {};
      if (uploadId) {
        // Proxy (BFF → FastAPI) yêu cầu JWT; presigned MinIO URL thì không cần.
        const token = await apiGetToken();
        if (token) headers["Authorization"] = `Bearer ${token}`;
        // Tính SHA-256 của chunk NGAY TRONG vòng retry và gửi kèm để backend
        // verify nội dung (chống part đúng độ dài nhưng sai byte khi truyền qua
        // proxy). Backend BẮT BUỘC header này → nếu crypto hiccup thì exception
        // ở đây sẽ được retry (không bao giờ gửi part không verify được).
        headers["X-Part-Sha256"] = await sha256Hex(body);
      }

      const res = await fetch(proxyUrl, {
        method: "PUT",
        body,
        signal,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      });
      if (!res.ok) {
        throw new Error(
          `PUT part ${partNumber} failed: ${res.status} ${res.statusText}`,
        );
      }

      if (uploadId) {
        // Proxy returns JSON { part_number, etag }
        const data = await res.json();
        const etag = data?.etag ?? "";
        if (!etag) {
          throw new Error(`No ETag in proxy response for part ${partNumber}`);
        }
        return etag;
      }

      // Direct MinIO (non-public): ETag trong header
      const etag = res.headers.get("ETag") ?? res.headers.get("etag") ?? "";
      const cleanEtag = etag.replace(/"/g, "");
      if (!cleanEtag) {
        throw new Error(`No ETag in response for part ${partNumber}`);
      }
      return cleanEtag;
    } catch (err) {
      if ((err as any)?.name === "AbortError") throw err;
      lastError = err;

      // Không đốt retry vào lỗi vĩnh viễn: URL sai/kém quyền/sai checksum sẽ
      // thất bại y hệt ở mọi lần thử. Chỉ mất ~2 phút retry vô ích thay vì
      // ~8 lần với backoff dài.
      if (isPermanentPutError(err)) {
        throw err;
      }

      if (attempt < MAX_RETRIES) {
        // Backoff luỹ thừa (1s, 2s, 4s, 8s, 16s, 30s...) chặn ở MAX_BACKOFF_MS.
        // Cộng thêm jitter ngẫu nhiên để các worker song song không cùng nhau
        // retry một lúc, gây "thundering herd" đè thêm đường truyền.
        // Nếu trình duyệt báo đang offline (rớt mạng/DNS), chờ cho tới khi
        // trực tuyến trở lại (hoặc hết budget chờ) rồi mới retry — tránh đốt
        // hết số lần thử trong vài giây khi mạng chưa hồi.
        await waitForOnline(signal);
        const base = 1000 * Math.pow(2, attempt - 1);
        const delay = Math.min(MAX_BACKOFF_MS, base) + Math.random() * 1000;
        await sleep(delay, signal);
      }
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`PUT part ${partNumber} failed after ${MAX_RETRIES} retries`);
}

// ---------------------------------------------------------------------------
// Main class
// ---------------------------------------------------------------------------

export class ChunkedUploader {
  private file: File;
  private options: Required<Omit<ChunkedUploadOptions, "signal">> & {
    signal: AbortSignal | undefined;
  };
  private uploadId?: string;
  private parts: { part_number: number; url: string; chunk_size: number }[] = [];
  private etags: Map<number, string> = new Map();
  private bytesUploaded = 0;
  // Kích thước chunk CHUẨN (mọi part trừ part cuối). Part cuối có chunk_size =
  // phần dư, nên KHÔNG được dùng nó làm stride khi tính offset — nếu không part
  // cuối sẽ đọc sai vùng byte (đúng độ dài nhưng sai nội dung → EOCD missing).
  private chunkSize = DEFAULT_CHUNK_SIZE;

  constructor(file: File, options: ChunkedUploadOptions = {}) {
    this.file = file;
    this.options = {
      chunkSize: options.chunkSize ?? DEFAULT_CHUNK_SIZE,
      concurrency: options.concurrency ?? DEFAULT_CONCURRENCY,
      delayBetweenChunksMs: options.delayBetweenChunksMs ?? 0,
      signal: options.signal,
      onProgress: options.onProgress ?? (() => {}),
      onPartUploaded: options.onPartUploaded ?? (() => {}),
    };
  }

  /**
   * Bắt đầu (hoặc tiếp tục) upload.
   * Trả về CompleteResponse khi file đã được ghép trên MinIO + Document đã tạo.
   *
   * Nếu có session cũ cho đúng file này (lưu ở localStorage) và server xác
   * nhận vẫn `pending`, sẽ resume: bỏ qua các part đã có trên MinIO, chỉ upload
   * phần còn thiếu. Nếu không resume được (session hết hạn/mất), init mới.
   */
  async start(): Promise<ChunkedUploadResult> {
    const { file, options } = this;
    const signal = options.signal ?? new AbortController().signal;

    if (signal.aborted) {
      throw new DOMException("Upload aborted", "AbortError");
    }

    // 1. Thử resume session cũ trước khi init mới.
    const resumed = await this.tryResume(file, signal);
    if (!resumed) {
      const init = await callInit(
        file.name,
        file.size,
        file.type || "application/octet-stream",
        "student_project",
      );
      this.uploadId = init.upload_id;
      this.parts = init.parts;
      this.chunkSize = init.chunk_size;
      saveResumeState(file, {
        uploadId: init.upload_id,
        chunkSize: init.chunk_size,
        partsExpected: init.parts_expected,
        checksummed: true,
        parts: init.parts,
      });
      options.onProgress(0, file.size);
    }

    // 2. Upload từng chunk còn thiếu (parallel với concurrency)
    await this.uploadAllParts(signal);

    // 3. Complete
    if (signal.aborted) {
      throw new DOMException("Upload aborted", "AbortError");
    }
    const partsList = Array.from(this.etags.entries())
      .sort(([a], [b]) => a - b)
      .map(([PartNumber, ETag]) => ({ PartNumber, ETag }));

    if (partsList.length !== this.parts.length) {
      throw new Error(
        `Missing ETags: uploaded ${partsList.length}/${this.parts.length} parts`,
      );
    }

    const result = await callComplete(this.uploadId!, partsList);
    // Thành công → xoá khoá resume để lần sau upload lại từ đầu.
    clearResumeState(file);
    options.onProgress(file.size, file.size);
    return result;
  }

  /**
   * Nếu tồn tại session cũ cho file này và server vẫn `pending`, nạp các part
   * đã upload (ETag từ MinIO) và dựng lại mảng parts → trả về true (đã resume).
   * Trả về false nếu cần init mới.
   */
  private async tryResume(file: File, signal: AbortSignal): Promise<boolean> {
    const saved = loadResumeState(file);
    if (!saved?.uploadId) return false;

    // Không resume session cũ do client CHƯA gửi checksum tạo ra: các part
    // đó không xác minh được nội dung → có thể hỏng đúng-độ-dài-sai-byte.
    // Bỏ qua (init mới) để mọi part đều được verify SHA-256.
    if (!saved.checksummed) {
      clearResumeState(file);
      return false;
    }

    const status = await callStatus(saved.uploadId, signal);
    if (!status) {
      clearResumeState(file); // Server xác nhận 404/410: phiên không còn tồn tại.
      return false;
    }
    if (status.status !== "pending") {
      if (status.status === "completed" || status.status === "aborted" || status.status === "failed") {
        clearResumeState(file);
        return false;
      }
      throw new Error(`Phiên tải lên đang ở trạng thái ${status.status}. Các phần đã tải vẫn được giữ.`);
    }
    // Session phải khớp đúng kích thước file + số part đã lưu.
    if (
      status.parts_expected !== saved.partsExpected ||
      saved.chunkSize <= 0
    ) {
      throw new Error("Phiên tải lên không khớp metadata tệp. Không tạo phiên mới; các phần đã tải vẫn được giữ.");
    }

    // Với file lớn (>4.5MB), session resume BẮT BUỘC phải có danh sách presigned URLs
    // để đẩy trực tiếp lên Cloudflare R2 / MinIO (vì Vercel Serverless proxy chặn payload > 4.5MB).
    // Nếu session cũ bị thiếu URLs, huỷ để init mới lấy presigned URLs hợp lệ.
    if (saved.parts && saved.parts.length === saved.partsExpected && saved.parts.every((p) => p.url)) {
      this.parts = saved.parts;
    } else if (file.size <= 4 * 1024 * 1024) {
      this.parts = buildPartsArray(
        file.size,
        saved.chunkSize,
        saved.partsExpected,
      );
    } else {
      throw new Error("Thiếu URL tải lên của phiên cũ. Không tạo phiên mới; các phần đã tải vẫn được giữ.");
    }

    this.uploadId = saved.uploadId;
    this.chunkSize = saved.chunkSize;

    // Nạp ETag của các part đã có trên MinIO → đánh dấu đã upload.
    // CHỈ chấp nhận part có Size khớp đúng kích thước dự kiến — nếu part bị
    // cụt/thừa bytes (rớt mạng giữa PUT trước khi backend check độ dài có hiệu
    // lực), coi như chưa upload để gửi lại, tránh resume mang theo part hỏng.
    let recoveredBytes = 0;
    for (const p of status.uploaded_parts) {
      const part = this.parts.find((x) => x.part_number === p.PartNumber);
      if (!part) continue;
      if (typeof p.Size === "number" && p.Size !== part.chunk_size) continue;
      this.etags.set(p.PartNumber, (p.ETag || "").replace(/"/g, ""));
      recoveredBytes += part.chunk_size;
    }
    this.bytesUploaded = recoveredBytes;
    this.options.onProgress(recoveredBytes, file.size);
    return true;
  }

  /**
   * Hủy upload + giải phóng parts trên MinIO.
   * An toàn để gọi nhiều lần.
   */
  async abort(): Promise<void> {
    if (this.uploadId) {
      await callAbort(this.uploadId);
      clearResumeState(this.file);
    }
  }

  /**
   * Cấp lại presigned URL mới cho một part (URL hết hạn giữa chừng upload dài).
   * Gọi `POST /multipart/{id}/refresh` → cập nhật URL trong `this.parts` + trả
   * URL mới cho vòng retry dùng ngay. Trả null nếu refresh thất bại — caller
   * sẽ thử lại lần sau thay vì dừng hẳn.
   */
  private async refreshPartUrl(partNumber: number): Promise<string | null> {
    if (!this.uploadId) return null;
    const token = await apiGetToken();
    try {
      const res = await fetch(
        `/api/documents/multipart/${this.uploadId}/refresh`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ part_numbers: [partNumber] }),
        },
      );
      if (!res.ok) return null;
      const data = (await res.json()) as {
        parts?: { part_number: number; url: string }[];
      };
      const fresh = data.parts?.find((p) => p.part_number === partNumber)
        ?? data.parts?.[0];
      if (!fresh?.url) return null;
      // Cập nhật `this.parts` để lần upload tiếp theo trong resume cũng dùng
      // URL mới, và ghi lại localStorage để reload trang không dùng lại URL
      // đã hết hạn rồi mới fail→refresh lần nữa.
      const target = this.parts.find((p) => p.part_number === partNumber);
      if (target) target.url = fresh.url;
      if (target) {
        saveResumeState(this.file, {
          uploadId: this.uploadId,
          chunkSize: this.chunkSize,
          partsExpected: this.parts.length,
          checksummed: true,
          parts: this.parts,
        });
      }
      return fresh.url;
    } catch {
      return null;
    }
  }

  private async uploadAllParts(signal: AbortSignal): Promise<void> {
    const { concurrency } = this.options;
    const total = this.parts.length;
    let partIndex = 0;
    const activeBytesMap = new Map<number, number>();

    const emitProgress = () => {
      let activeSum = 0;
      for (const loaded of activeBytesMap.values()) {
        activeSum += loaded;
      }
      const totalLoaded = Math.min(this.bytesUploaded + activeSum, this.file.size);
      this.options.onProgress(totalLoaded, this.file.size);
    };

    // Controller nội bộ: khi MỘT worker thất bại, huỷ luôn các worker còn lại.
    // Trước đây dùng `Promise.all` không huỷ peer — các worker đồng nghiệp vẫn
    // tiếp tục đẩy byte (và gọi onProgress) dù upload đã chắc chắn thất bại,
    // gây lãng phí băng thông và progress hiển thị sai.
    const internal = new AbortController();
    const onOuterAbort = () => internal.abort(new DOMException("Upload aborted", "AbortError"));
    if (signal.aborted) {
      internal.abort(new DOMException("Upload aborted", "AbortError"));
    } else {
      signal.addEventListener("abort", onOuterAbort, { once: true });
    }
    const workSignal = internal.signal;

    let firstFailure: unknown = null;

    const worker = async () => {
      while (partIndex < total) {
        if (workSignal.aborted) return;
        const myIndex = partIndex++;
        const part = this.parts[myIndex];

        // Part đã có ETag (từ lần upload trước / resume) → bỏ qua, không gửi lại.
        if (this.etags.has(part.part_number)) continue;

        // Stride by the STANDARD chunk size (this.chunkSize), NOT part.chunk_size
        // (which is the remainder for the last part). Otherwise the last part
        // reads from the wrong byte region — correct length, wrong content.
        const start = (part.part_number - 1) * this.chunkSize;
        const end = Math.min(start + part.chunk_size, this.file.size);
        const blob = this.file.slice(start, end);

        const onPartProgress = (loaded: number) => {
          activeBytesMap.set(part.part_number, loaded);
          emitProgress();
        };

        try {
          const etag = await putChunk(
            part.url,
            blob,
            part.part_number,
            workSignal,
            this.uploadId,
            onPartProgress,
            () => this.refreshPartUrl(part.part_number),
          );
          if (workSignal.aborted) return;
          this.etags.set(part.part_number, etag);
          activeBytesMap.delete(part.part_number);
          this.bytesUploaded += end - start;
          emitProgress();
          this.options.onPartUploaded(part.part_number, total);
        } catch (err) {
          if ((err as { name?: string })?.name === "AbortError" && signal.aborted) return;
          if (firstFailure === null) firstFailure = err;
          internal.abort(err instanceof Error ? err : new Error(String(err)));
          return;
        }

        // Giãn cách nghỉ giữa các chunk (nếu bật chế độ tiết kiệm băng thông)
        if (this.options.delayBetweenChunksMs > 0 && partIndex < total) {
          await sleep(this.options.delayBetweenChunksMs, workSignal);
        }
      }
    };

    try {
      // Concurrency không hợp lệ (0/âm) từng tạo 0 worker rồi fail với
      // "Missing ETags" khó hiểu. Validate sớm ở đây.
      const workerCount = Math.max(1, Math.min(concurrency, total || 1));
      if (total === 0) throw new Error("No parts to upload (session has 0 parts)");

      // Chạy N workers song song; `allSettled` để không throw trước khi dọn dẹp.
      const workers = Array.from({ length: workerCount }, () => worker());
      const results = await Promise.allSettled(workers);

      if (results.some((r) => r.status === "rejected" && firstFailure === null)) {
        firstFailure =
          results.find((r) => r.status === "rejected") !== undefined
            ? (results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason
            : null;
      }
    } finally {
      signal.removeEventListener("abort", onOuterAbort);
    }

    if (firstFailure !== null) {
      throw firstFailure;
    }
    if (signal.aborted) {
      throw new DOMException("Upload aborted", "AbortError");
    }
  }
}

