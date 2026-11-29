# Delta Cardkey Solver (bản JavaScript)

Port sang JavaScript của 4 file Python: `main.py` -> `main.js`,
`auth_client.py` -> `auth_client.js`, `link_generator.py` -> `link_generator.js`,
`server.py` -> `server.js`.

Yêu cầu Node.js 18+ (cần `fetch` có sẵn). KHÔNG cần cài gì thêm: `requirements.txt`
(requests, pycryptodome, fastapi...) được thay bằng `fetch` + `crypto` + `http` builtin.

## Chạy

```bash
# Giải 1 link/ticket
node main.js "https://auth.platorelay.com/a?d=<ticket>"
node main.js ticket.txt              # file, mỗi dòng 1 ticket
node main.js --generate 3            # tự tạo 3 link test rồi giải
node main.js --no-auto link.txt      # chỉ in link, không giải

# Tạo link (như link_generator.py)
node link_generator.js               # 1 link
node link_generator.js android 5     # 5 link service android

# HTTP API (như server.py)
node server.js --port 2233
curl "http://127.0.0.1:2233/delta?url=https://auth.platorelay.com/a?d=<ticket>"
```

Response giữ nguyên format Python: `key`, `cached`, `error`, `made_by`, `qq_group`, `times`.

## Khác biệt nhỏ so với bản Python

- AES-CTR dùng `crypto.createCipheriv('aes-128-ctr')` (Node builtin) thay cho
  pycryptodome, kết quả byte-đối-byte giống vòng lặp ECB+XOR thủ công của Python.
- `requests.Session` -> object header thường (fetch không có session bền; phần
  mềm không phụ thuộc cookie nên hành vi không đổi).
- `fake_useragent` -> pool UA mobile cứng 8 máy (Python gốc cũng fallback cố định
  khi thiếu fake_useragent). Cơ chế gán screen theo UA vẫn giữ (hash xác định).
- Version watcher vẫn chạy nền, refresh mỗi giờ, probe bằng fake ticket;
  khi smoke test đã tự bắt được version thật của upstream.
- Thread pool của `server.py` -> semaphore tự viết, `--workers` vẫn hoạt động.
- Cache `.key_cache.json`, TTL 24h, ghi đĩa debounce 2s: giữ nguyên.
