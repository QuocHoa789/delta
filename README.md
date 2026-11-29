# Delta Key Discord Bot

Bot Discord giải key Delta bằng bộ giải JS trong repo (main.js / auth_client.js / link_generator.js).

## Chạy

```bash
npm install
DISCORD_TOKEN=xxx CLIENT_ID=yyy node index.js
```

- `DISCORD_TOKEN`: token bot (Developer Portal > Bot > Reset Token)
- `CLIENT_ID`: Application ID (Developer Portal > General Information)

## Lệnh

- `/delta url:<link>` : giải link `auth.platorelay.com/a?d=...` hoặc ticket thô, trả key kèm nút copy
- `/genkey so_luong thiet_bi` : tự tạo link test (android/ios)

Kết quả giải được cache 24h trong RAM, cùng 1 link nhiều người hỏi cùng lúc chỉ giải 1 lần.


## Deploy lên Render

1. Push repo lên GitHub rồi tạo service mới trên Render, Build Command để trống, Start Command: `npm start` (hoặc `node index.js`).
2. Ở tab Environment thêm 2 biến:
   - `DISCORD_TOKEN`: token của bot
   - `CLIENT_ID`: Application ID của bot
3. Nếu dùng loại Web Service (free): Render cần một port để giữ service sống, code đã tự lắng nghe biến `PORT` của Render, không cần đặt gì thêm. Muốn bot chạy 24/7 không cần web, dùng loại Worker.
4. Không cần file .env trên Render, biến môi trường lấy từ dashboard; file .env chỉ dùng khi chạy máy cá nhân.
