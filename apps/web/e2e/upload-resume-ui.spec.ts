import { expect, test } from "@playwright/test";

const FILE_NAME = "DefendAI.zip";
const FILE_SIZE = 9_299_694_004;
const MODIFIED = 1_793_572_448_788;
const UPLOAD_ID = "resume-test-session";
const RESUME_KEY = `defendai:chunked-upload:${FILE_NAME}:${FILE_SIZE}:${MODIFIED}`;

function token(): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ sub: "999", role: "student", exp: 4_102_444_800 })).toString("base64url");
  return `${header}.${payload}.test`;
}

test("phiên tải lên chưa hoàn tất hiện lại sau reload và chọn nhầm file không tạo phiên mới", async ({ page }) => {
  let initRequests = 0;
  await page.route("**/api/**", (route) => route.fulfill({ contentType: "application/json", body: "{}" }));
  await page.route("**/api/documents/multipart/init", async (route) => {
    initRequests++;
    await route.fulfill({ status: 500, body: "Unexpected init" });
  });
  await page.route("**/api/documents/multipart/status?**", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({
      upload_id: UPLOAD_ID,
      status: "pending",
      parts_expected: 139,
      parts_received: 0,
      uploaded_parts: Array.from({ length: 119 }, (_, index) => ({ PartNumber: index + 1, ETag: `part-${index + 1}`, Size: 67_108_864 })),
    }),
  }));
  await page.route("**/api/documents", (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify({ total: 0, items: [] }) }));
  await page.route("**/api/auth/me", (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify({ id: 999, email: "test@example.com", full_name: "Test", roles: ["student"], major: "Khác", profile_data: {} }) }));
  await page.addInitScript(({ jwt, key, id }) => {
    localStorage.setItem("access_token", jwt);
    localStorage.setItem(key, JSON.stringify({ uploadId: id, chunkSize: 67_108_864, partsExpected: 139, checksummed: true, parts: [] }));
    localStorage.setItem(`defendai:upload-error:${key.slice("defendai:chunked-upload:".length)}`, "Kết nối bị gián đoạn");
  }, { jwt: token(), key: RESUME_KEY, id: UPLOAD_ID });

  await page.goto("/documents");
  const pending = page.getByRole("region", { name: "Phiên tải lên chưa hoàn tất" });
  await expect(pending).toContainText("119/139 phần");
  await expect(pending).toContainText("Kết nối bị gián đoạn");
  await page.reload();
  await expect(pending).toContainText("119/139 phần");
  await pending.getByRole("button", { name: "Tiếp tục tải lên" }).click();
  await expect(page.getByRole("heading", { name: "Tải lên tài liệu mới" })).toBeVisible();
  await page.locator('input[type="file"]').setInputFiles({ name: "another.zip", mimeType: "application/zip", buffer: Buffer.from("PK\x03\x04") });
  await expect(page.getByTestId("upload-error-banner")).toContainText("không khớp");
  expect(initRequests).toBe(0);
});
