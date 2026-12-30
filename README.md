# Canon LBP 2900 Cloud Print & ESP32-S3 Web Flasher Studio

Hệ thống **In từ xa qua Internet (Cloud Print)** + **AirPrint nội bộ** + **Trang nạp Firmware Web Serial tự chủ 100%** cho máy in **Canon LBP 2900** chạy trên mạch **ESP32-S3-N16R8**.

## Tính năng chính
1. **In Từ Xa từ mọi nơi (Cloud Print — không cần mở port Router):**
   - Tải lên file **PDF nhiều trang**, **Ảnh (JPG/PNG/WebP)** hoặc **gõ văn bản nhanh** ngay từ điện thoại/laptop.
   - Xem trước bản in đen trắng Laser chuẩn Canon LBP 2900, tùy chỉnh khổ giấy (`A4/A5/A6/Letter/Legal/B5`), độ phân giải (`600/300 DPI`), độ đậm mực, tương phản, trang lẻ/chẵn, nhiều trang/tờ.
   - Mạch ESP32-S3 tự chủ động kết nối HTTPS ra máy chủ Cloud để nhận lệnh, tải vào **8 MB PSRAM** và chuyển thẳng vào bộ máy **Canon CAPT** in ra giấy.
2. **Trang Nạp Firmware ESP32-S3 tự chủ 100% (Web Serial Flasher):**
   - Dùng `esptool-js` đóng gói nội bộ (không phụ thuộc CDN/trang web ngoài).
   - Nạp 1 chạm bản **Canon LBP 2900 Cloud + AirPrint (GPL v3.0)**, các bản gốc đa hãng/nhiệt, hoặc nạp file `.bin` riêng của bạn.
3. **Serial Monitor & Cài Wi-Fi qua USB (Improv Serial):**
   - Tự động phát hiện `Device ID` và `Pair PIN` từ log khởi động ESP32-S3 để ghép nối 1 chạm.

## Bản quyền & Mã nguồn mở
- Toàn bộ mã nguồn & firmware phát hành theo giấy phép **GNU GPL v3.0** (`LICENSE`).
- Phần nhân driver Canon CAPT & AirPrint ESP32-S3 được phát triển dựa trên dự án mã nguồn mở [marion001/ESP32s3_N16R8-AirPrint](https://github.com/marion001/ESP32s3_N16R8-AirPrint) (GPL v3.0) và bổ sung module `src/cloud_print.c`.
