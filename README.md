# waf-scan-service

一個輕量的 WAF 規則掃描服務：把輸入內容丟給一條 XSS 偵測規則，回傳是否命中。純 backend，
零依賴，只用 Node.js 內建的 `http` module。

## 已知問題：這條規則在特定輸入下會讓 CPU 衝到 100%

目前這條規則對特定輸入會觸發 **catastrophic backtracking**，把單一 worker 的 CPU 吃到 100%，
連帶讓同一個 process 上其他所有請求（包含健康檢查）一起卡住，外部看到大量 502/504。這個問題
還沒有修，目前是已知但未處理的狀態。

規則本身：

```
/(?:(?:"|'|\]|\}|\\|\d|(?:nan|infinity|true|false|null|undefined|symbol|math)|`|-|\+)+[)]*;?((?:\s|-|~|!|\{\}|\|\||\+)*.*(?:.*=.*)))/i
```

（完整版本與註解見 [server.js](server.js)。）

問題核心在尾端的 `.*.*=.*`：兩個沒有錨定的 `.*` 通配符，接在一個字面 `=` 之前。一旦輸入裡沒有
可以讓 `=` 匹配成功的位置，backtracking 引擎就必須窮舉所有把字串切給前面兩個 `.*` 的方式，成本
隨輸入長度非線性暴增。

Node.js 內建的正則引擎（V8 Irregexp）是 backtracking 引擎，跟 PCRE 一樣，不是 RE2 那種保證
linear-time 的引擎——沒有內建保護機制，沒辦法安全地對不可信任輸入跑不可信任（或未經審查）的
正則表達式。這個 pattern 跟 Cloudflare 在其 2019-07-02 outage postmortem 中揭露的規則同源，
行為特徵一致：

- https://blog.cloudflare.com/details-of-the-cloudflare-outage-on-july-2-2019/
- https://blog.cloudflare.com/cloudflare-outage/

## API

| Endpoint | 說明 |
|---|---|
| `GET /` | 服務說明、endpoint 列表 |
| `GET /ping` | 立即回應的 liveness check |
| `GET /waf/attack?n=<int>` | 重現工具：組出 `"1" + "x".repeat(n)`（刻意不含 `=`）丟給規則跑，回傳耗時 |
| `POST /waf/scan` | body `{"payload": "<string>"}`，直接把任意字串丟給規則跑 |

單一 payload 上限 300,000 字元（安全閥，避免真的卡死到需要重啟才能收尾）。

## 本地重現

```bash
node server.js
# 另一個 terminal
curl "http://localhost:8080/waf/attack?n=1000"     # ~instant，基準線
curl "http://localhost:8080/waf/attack?n=20000"    # ~0.6s，開始有感
curl "http://localhost:8080/waf/attack?n=50000"    # ~3-4s，明顯卡頓
curl "http://localhost:8080/waf/attack?n=100000"   # 直接卡死這個 process
```

在打 `n=100000` 的同時，在第三個 terminal 跑：

```bash
while true; do curl -w "%{http_code} %{time_total}s\n" -o /dev/null -s http://localhost:8080/ping; sleep 0.5; done
```

會看到 `/ping` 在攻擊請求跑完之前完全沒有回應——因為 Node.js 是單執行緒，regex backtracking
是同步、CPU-bound 的運算，會整個佔住 event loop。這就是單一一條有問題的規則能讓整個 process
的所有流量一起噴的機制。

## 部署到 Cloud Run（`corvo-ai` project）

```bash
./deploy.sh
```

預設部署到 `corvo-ai` project 的 `asia-east1`，`--allow-unauthenticated`、`--cpu=1`、
`--timeout=60`、`--max-instances=1`。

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

大部分指令單獨執行都只會回 `200 OK`（只是比較慢），不會直接看到「錯誤」——要嘛需要第二個
terminal 同時觀察 `/ping`，要嘛要打到夠大的 n 讓它撞平台逾時。

1. 服務說明：
   ```bash
   curl -s "$URL/" | jq
   ```
2. 基準線（確認服務本身沒問題）：
   ```bash
   curl -s "$URL/waf/attack?n=1000"
   ```
3. 開第二個 terminal，跑對照組流量：
   ```bash
   while true; do curl -w "%{http_code} %{time_total}s\n" -o /dev/null -s "$URL/ping"; sleep 0.5; done
   ```
4. 秀延遲隨 payload 長度非線性暴增：
   ```bash
   curl -s "$URL/waf/attack?n=1000"
   curl -s "$URL/waf/attack?n=20000"
   curl -s "$URL/waf/attack?n=50000"
   ```
5. 觸發卡死，回頭看步驟 3 的視窗——會有一次 `/ping` 卡在那裡跟這個請求一起等，等它跑完才突然
   一次回應：
   ```bash
   curl -w "\nHTTP %{http_code} in %{time_total}s\n" "$URL/waf/attack?n=100000"
   ```
6. **單一指令就能看到真的 HTTP 錯誤，不需要第二個 terminal**：payload 大到讓單一請求本身撞到
   Cloud Run 的 60 秒 request timeout，平台直接回 504：
   ```bash
   curl -s -m 90 -w "\nHTTP %{http_code} in %{time_total}s\n" "$URL/waf/attack?n=250000"
   # 實測：HTTP 504 in 60.06s，body 是 "upstream request timeout"
   ```
   **注意**：Cloud Run 的 60 秒 timeout 只是讓「client 端」放棄等待、回你一個 504——它**不會**真的
   中止 container 裡還在跑的那個同步 regex 計算（V8 執行到一半的 `regex.test()` 沒辦法被外部中斷）。
   實測觀察到：client 在 60 秒收到 504 之後，那個 instance 還在背景繼續吃 CPU 跑那個 regex，導致
   接下來一段不確定長度的時間（實測約 1 分鐘上下）裡，包含 `/ping` 在內的所有新請求都會被卡住或
   直接 `429`，直到背景那個計算真的跑完才恢復正常。這代表打完這個指令後，服務會有一段時間
   「看起來壞掉」——建議這是驗證流程的最後一步。如果卡太久沒恢復，重新部署一次
   （`./deploy.sh`）會把流量切到新的 instance，立刻恢復可用：
   ```bash
   ./deploy.sh
   ```

## 待辦

這個問題還沒修。已知可行的修法方向：把規則的執行放到 `worker_thread` 並加一個硬性時間預算，
超過就直接 `terminate()` 該 worker，避免任何單一規則的執行時間不可控（Cloudflare 當年的長期修法
也是往這個方向：換成單一規則執行成本有上限、可被中止的引擎，而不是逐條手動改規則）。

## 用完之後

這是一個公開、無認證的 endpoint，不含任何機密資料，但在問題修好之前，任何人都可以送出一個
會讓它 CPU 衝頂的請求。非使用中建議先關掉：

```bash
gcloud run services delete corvo-demo-cloudflare-outage --project corvo-ai --region asia-east1
```
