"""Unit test cho map chữ ký file theo extension trong documents router.

Regression test cho bug: `_verify_uploaded_object_integrity` tra cứu
`MAGIC_BYTES.get(ext)` trong khi `MAGIC_BYTES` lại key bằng magic bytes
(extension → chữ ký). Kết quả tra luôn là None → check magic bytes trong
integrity check bị bỏ qua hoàn toàn, chỉ còn kiểm tra kích thước object.
"""
import pytest

from app.routers.documents import EXTENSION_MAGIC_SIGNATURES, MAGIC_BYTES


@pytest.mark.parametrize(
    "ext,prefix",
    [
        (".pdf", b"%PDF-1.4 ..."),
        (".zip", b"PK\x03\x04rest-of-zip"),
        (".rar", b"Rar!\x1a\x07\x00"),      # RAR 4.x
        (".rar", b"Rar!\x1a\x07\x01\x00"),  # RAR 5.x
        (".docx", b"PK\x03\x04"),           # OOXML là ZIP
        (".pptx", b"PK\x03\x04"),
    ],
)
def test_matching_magic_bytes(ext, prefix):
    """Prefix đúng chữ ký của extension → chấp nhận."""
    signatures = EXTENSION_MAGIC_SIGNATURES.get(ext, [])
    assert signatures, f"{ext} chưa khai báo chữ ký mẫu"
    assert any(prefix.startswith(sig) for sig in signatures)


@pytest.mark.parametrize(
    "ext,prefix",
    [
        (".pdf", b"PK\x03\x04not-a-pdf"),     # file ZIP đặt đuôi .pdf
        (".pdf", b"MZ\x90\x00"),              # PE executable
        (".zip", b"%PDF-1.4"),                # PDF đặt đuôi .zip
        (".rar", b"PK\x03\x04"),              # ZIP nhận dạng thành RAR
        (".docx", b"%PDF-1.4"),
    ],
)
def test_mismatched_magic_bytes_is_detected(ext, prefix):
    """Prefix sai chữ ký → PHẢI bị phát hiện (không khớp bất kỳ chữ ký nào)."""
    signatures = EXTENSION_MAGIC_SIGNATURES.get(ext, [])
    assert not any(prefix.startswith(sig) for sig in signatures)


def test_reverse_lookup_is_not_silently_empty():
    """Chốt bug: tra cứu theo extension trong MAGIC_BYTES luôn vô nghĩa.

    Nếu ai đó vô tình sửa lại code để dùng MAGIC_BYTES.get(ext) thì kết quả
    sẽ luôn None và check magic biến thành no-op. Test này đảm bảo map mới
    (EXTENSION_MAGIC_SIGNATURES) thực sự có dữ liệu cho các ext thường gặp.
    """
    for ext in (".pdf", ".zip", ".rar", ".docx", ".pptx"):
        assert MAGIC_BYTES.get(ext) is None, (
            "MAGIC_BYTES không bao giờ key bằng extension — "
            "hãy dùng EXTENSION_MAGIC_SIGNATURES thay thế"
        )
        assert EXTENSION_MAGIC_SIGNATURES.get(ext), (
            f"EXTENSION_MAGIC_SIGNATURES thiếu {ext}"
        )


def test_multiple_signatures_all_accepted_for_rar():
    """Cả RAR 4.x và 5.x đều là .rar hợp lệ — không được bỏ sót bản nào."""
    rar_sigs = EXTENSION_MAGIC_SIGNATURES[".rar"]
    assert b"Rar!\x1a\x07\x00" in rar_sigs
    assert b"Rar!\x1a\x07\x01\x00" in rar_sigs