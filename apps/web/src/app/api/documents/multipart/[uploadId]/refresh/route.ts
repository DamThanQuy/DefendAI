/**
 * BFF route: POST /api/documents/multipart/{upload_id}/refresh
 *
 * Presigned URL chỉ có hạn 1 giờ, nhưng upload file vài GB trên mạng chậm
 * kéo dài vài giờ → URL hết hạn giữa chừng (MinIO trả 403 SignatureExpired).
 * Browser gọi route này để BE ký URL mới cho các part còn thiếu.
 *
 * Route động `[uploadId]` khớp trực tiếp đường dẫn client gọi, nên không
 * cần đi qua catch-all proxy `api/[...path]/route.ts`.
 */
import { NextResponse } from "next/server";
import {
  authOnlyHeaders,
  backendUrl,
  readUpstream,
  upstreamFailure,
} from "@/lib/upstream";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface RefreshBody {
  part_numbers: number[];
}

export async function POST(
  request: Request,
  { params }: { params: { uploadId?: string } },
) {
  const uploadId = params?.uploadId;
  if (!uploadId) {
    return NextResponse.json(
      { error: "uploadId is required (path /api/documents/multipart/{id}/refresh)" },
      { status: 400 },
    );
  }

  let body: RefreshBody;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Request body must be valid JSON" },
      { status: 400 },
    );
  }

  if (
    !Array.isArray(body.part_numbers) ||
    body.part_numbers.length === 0 ||
    !body.part_numbers.every((n) => Number.isInteger(n))
  ) {
    return NextResponse.json(
      { error: "part_numbers must be a non-empty array of integers" },
      { status: 400 },
    );
  }

  const url = `${backendUrl()}/api/documents/multipart/${uploadId}/refresh`;

  let upstream;
  try {
    const backendRes = await fetch(url, {
      method: "POST",
      headers: authOnlyHeaders(request, { "Content-Type": "application/json" }),
      body: JSON.stringify({ part_numbers: body.part_numbers }),
    });
    upstream = await readUpstream(backendRes);
  } catch (error) {
    console.error("multipart/refresh proxy error:", error);
    return upstreamFailure("Multipart refresh proxy", { url, status: 502, cause: error });
  }

  if (upstream.nonJson) {
    console.error("multipart/refresh non-JSON upstream:", upstream);
    return upstreamFailure("Multipart refresh proxy", {
      url,
      status: upstream.status,
      upstream,
    });
  }

  return NextResponse.json(upstream.data, { status: upstream.status });
}