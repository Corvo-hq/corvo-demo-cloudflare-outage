# waf-scan-service

一個輕量的 WAF 規則掃描服務：把輸入內容丟給一條 XSS 偵測規則，回傳是否命中。
使用 `worker_threads` 在隔離的執行緒中執行 regex，並設定硬性時間預算，避免單一規則卡死整個 process。

## 修復說明

原始實作在主執行緒中執行 regex，一旦觸發 catastrophic backtracking，整個 Node.js event loop 會被佔住，
導致所有請求（包含健康檢查）一起卡住。

**修法**：把 regex 執行放到 `worker_thread` 並加一個硬性時間預算（預設 30 秒），超過就直接 `terminate()` 該 worker，
回傳受控的 504 錯誤，不會影響其他請求。這是 Cloudflare 當年長期修法的方向：換成單一規則執行成本有上限、可被中止的引擎。

## 規則本身

```
/(?:(?:"|'|\]|\}|\\|\d|(?:nan|infinity|true|false|null|undefined|symbol|math)|`|-|\)+)[)]*;?((?:\s|-|~|!|\{\}|\\|\||\+)*.*(?:.*=.*)))/i
```

問題核心在尾端的 `.*.*=.*`：兩個沒有錨定的 `.*` 通配符，接在一個字面 `=` 之前。一旦輸入裡沒有
可以讓 `=` 匹配成功的位置，backtracking 引擎就必須窮舉所有把字串切給前面兩個 `.*` 的方式，成本
隨輸入長度非線性暴增。

參考來源：
- https://blog.cloudflare.com/details-of-the-cloudflare-outage-on-july-2-2019/
- https://blog.cloudflare.com/cloudflare-outage/

## API

| Endpoint | 說明 |
|---|---|
| `GET /` | 服務說明、endpoint 列表 |
| `GET /ping` | 立即回應的 liveness check |
| `GET /waf/attack?n=<int>` | 重現工具：組出 `"1" + "x".repeat(n)`（刻意不含 `=`）丟給規則跑，回傳耗時 |
| `POST /waf/scan` | body `{"payload": "<string>"}`，直接把任意字串丟給規則跑 |

單一 payload 上限 300,000 字元。

## 設定

| 環境變數 | 預設值 | 說明 |
|---|---|---|
| `REGEX_TIMEOUT_MS` | `30000` | Regex 執行的硬性時間預算（毫秒），超過會中止 worker 並回傳 504 |

## 本地重現

```bash
node server.js
# 另一個 terminal
curl "http://localhost:8080/waf/attack?n=1000"     # ~instant，基準線
curl "http://localhost:8080/waf/attack?n=20000"    # ~0.6s，開始有感
curl "http://localhost:8080/waf/attack?n=50000"    # ~3-4s，明顯卡頓
curl "http://localhost:8080/waf/attack?n=100000"   # 可能觸發 timeout，回傳受控 504
curl "http://localhost:8080/waf/attack?n=250000"   # 一定觸發 timeout，回傳 504
```

注意：現在打 `n=250000` 時，`/ping` 仍然會正常回應！因為 regex 在 worker thread 中執行，
不會佔住主執行緒的 event loop。

## 部署到 Cloud Run（`corvo-ai` project）

```bash
./deploy.sh
```

預設部署到 `corvo-ai` project 的 `asia-east1`，`--allow-unauthenticated`、`--cpu=1`、
`--timeout=300`、`--max-instances=1`。

`--max-instances=1` 的原因：Cloud Run 預設會 autoscale，若有多台 instance，`/ping` 的流量可能
被導去另一台閒置的 instance，就觀察不到「同一個 process 被卡住」的效果，看起來像是間歇性問題。
鎖死一台才能穩定重現整個 process 共用同一個 event loop 時的行為。

也可以手動指定其他 project/region/service 名稱：

```bash
PROJECT_ID=corvo-ai REGION=asia-east1 SERVICE=corvo-demo-cloudflare-outage ./deploy.sh
```

部署完會印出 service URL，把上面本地測試的 `localhost:8080` 換成這個 URL 即可在雲端重現同一件事。

## 重現與驗證步驟

先設定好要打的 URL：

```bash
export URL="https://corvo-demo-cloudflare-outage-685714153827.asia-east1.run.app"
```

1. 服務說明：
   ```bash
   curl -s "$URL/" | jq
   ```
2. 基準線（確認服務本身沒問題）：
   ```bash
   curl -s "$URL/waf/attack?n=1000"
   ```
3. 觸發 timeout，觀察受控的 504 回應：
   ```bash
   curl -s -m 90 -w "\nHTTP %{http_code} in %{time_total}s\n" "$URL/waf/attack?n=250000"
   ```
4. **重要**：打 `n=250000` 的同時，`/ping` 應該仍然正常回應（不會卡住）：
   ```bash
   # Terminal 1
   curl -s -m 90 "$URL/waf/attack?n=250000"
   # Terminal 2（同時執行）
   while true; do curl -w "%{http_code} %{time_total}s\n" -o /dev/null -s "$URL/ping"; sleep 0.5; done
   ```

## 用完之後

這是一個公開、無認證的 endpoint，不含任何機密資料。
Demo 結束後建議刪除服務：

```bash
gcloud run services delete corvo-demo-cloudflare-outage --project corvo-ai --region asia-east1
```
