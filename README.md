# Đội Hình Xưởng — TFT Coach

Ứng dụng web tiếng Việt để dựng bàn TFT, xem synergy, xem bài meta và học nhịp chơi. Có đăng nhập theo mã thiết bị, admin duyệt truy cập và giao diện PWA cài được trên iPhone.

## Đưa lên Render

Render cần mã nguồn trong một Git repository. Blueprint `render.yaml` sẽ tạo web service Node.js gói Free; danh sách thiết bị được lưu trong PostgreSQL của Neon qua `DATABASE_URL`.

1. Tạo project PostgreSQL trên Neon và sao chép connection string. Không gửi hoặc commit connection string này.
2. Đưa toàn bộ tệp trong thư mục này lên một GitHub repository. Có thể để repository riêng tư.
3. Trong Render, chọn **New → Blueprint**, kết nối repository rồi dùng `render.yaml`.
4. Khi Render yêu cầu secret, nhập `TFT_ADMIN_KEY` (ít nhất 12 ký tự) và `DATABASE_URL` lấy từ Neon. Blueprint tự tạo `TFT_SESSION_SECRET`.
5. Deploy xong, mở URL HTTPS. Admin mở **Bảng duyệt** và đăng nhập bằng `TFT_ADMIN_KEY` để duyệt thiết bị.

Production không khởi động nếu thiếu `DATABASE_URL`, để danh sách duyệt không bị ghi vào ổ tạm. `OPENAI_API_KEY` không bắt buộc; thêm trong Environment của Render nếu muốn bật AI online. OpenAI API usage có thể bị tính phí riêng.

## Chi phí và giới hạn

Blueprint chọn Render Free và không tạo persistent disk trả phí. Render Free sẽ ngủ sau 15 phút không có truy cập; lần mở kế tiếp có thể cần khoảng một phút để thức dậy. Neon Free có hạn mức compute, storage và bandwidth hàng tháng. Có thể dùng thử trong giới hạn miễn phí, nhưng hai nhà cung cấp có thể tính phí nếu nâng gói hoặc vượt hạn mức. Kiểm tra usage/spend limit trên hai tài khoản trước khi dùng rộng rãi.

## Cài trên iPhone

Mở URL HTTPS bằng Safari trên iPhone, chạm **Chia sẻ** → **Thêm vào Màn hình chính**. Đây là PWA, không phải ứng dụng App Store native. Sau khi triển khai, người chơi không cần mở máy tính; máy chủ Render vẫn phải trực tuyến.

## Tính năng TFT

- Tải danh sách tướng, giá và ảnh từ Data Dragon.
- Hiển thị tộc/hệ và tiến độ tới mốc tiếp theo.
- Có bài Fast 8, hai bài Fast 9 (Baron Manager và Mordekaiser Pentakill), cùng bài Fast 10 Sona Max Cap.
- Fast 10 được đánh dấu high-roll; app không bịa tỷ lệ cho đội hình thiếu thống kê.
- HLV cục bộ và tùy chọn OpenAI Responses API; tối đa 30 lượt online AI mỗi thiết bị mỗi giờ.
- Lưu đội hình và ghi nhật ký sau trận trong trình duyệt.

## Giới hạn dữ liệu

- Tộc/hệ và đội hình meta trong `set19-data.js` là snapshot Set 19, cần cập nhật riêng khi set/bản vá đổi. Danh sách tướng Data Dragon tự dò phiên bản mới nhất.
- Phân tích trận nhập thủ công sau trận; app không đọc diễn biến thực chiến.

## Nguồn

- [Render · Deploy for Free](https://render.com/docs/free)
- [Render · Blueprint YAML](https://render.com/docs/blueprint-spec)
- [Neon · Free plan](https://neon.com/docs/introduction/plans)
- [Riot Data Dragon và tài liệu TFT](https://developer.riotgames.com/docs/tft)
- [TFT Analytics · Mordekaiser Fast 9](https://tftanalytics.com/en/comps/mordekaiser-fast-9)
- [TFT Analytics · Sona Max Cap](https://tftanalytics.com/en/comps/set-19-sona-max-cap)
- [Apple Support · Thêm website lên Màn hình chính iPhone](https://support.apple.com/en-az/guide/iphone/iphea86e5236/26/ios/26)

