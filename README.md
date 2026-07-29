# corvo-demo-cloudflare-outage

一個純 backend 的 demo 服務，用來在 DevOps Taiwan Meetup 現場重現
[Cloudflare 2019-07-02 outage](https://blog.cloudflare.com/details-of-the-cloudflare-outage-on-july-2-2019/) 的**根因**：
一條 WAF 規則裡的正則表達式，在特定輸入下會觸發 **catastrophic backtracking**，
把單一 worker 的 CPU 吃到 100%，連帶讓同一個 process 上其他所有請求（包含健康檢查）一起卡住，
最終在外部看到大量 502。

用來 demo 給 [Corvo](https://corvo.ai) 測試：這個 repo 只負責「製造事故」，不含任何事故處理邏輯。

## 根因

```
/(?:(?:"|'|\]|\}|\\|\d|(?:nan|infinity|true|false|null|undefined|symbol|math)|`|-|\+)+[)]*;?((?:\s|-|~|!|\{\}|\|\||\+)*.*(?:.*=.*)))/i
```

這是 Cloudflare 在自家 postmortem 中揭露的規則片段（見 [server.js](server.js) 內的完整版本與註解）。
關鍵在尾端的 `.*.*=.*`：兩個沒有錨定的 `.*` 通配符，接在一個字面 `=` 之前。
一旦輸入裡沒有可以讓 `=` 匹配成功的位置，backtracking 引擎就必須窮舉所有把字串切給前面兩個 `.*` 的方式，
成本隨輸入長度非線性暴增。當時 Cloudflare 把這條規則推到全球所有機器後，
全球流量中湊巧命中這個 pattern 的請求讓所有機器 CPU 同時衝頂。

本 repo 用 Node.js 內建的正則引擎（V8 Irregexp，跟 Cloudflare 當年用的 PCRE 一樣是 backtracking 引擎，
不是 RE2 那種保證 linear-time 的引擎）忠實重現同一個現象。

參考資料：
- https://blog.cloudflare.com/details-of-the-cloudflare-outage-on-july-2-2019/
- https://blog.cloudflare.com/cloudflare-outage/

## API

零依賴，只用 Node.js 內建 `http` module。

| Endpoint | 說明 |
|---|---|
| `GET /` | 服務說明、endpoint 列表、建議的 demo 參數 |
| `GET /ping` | 立即回應，用來在攻擊期間對照「這個 process 是不是被卡住了」 |
| `GET /waf/attack?n=<int>` | 現場 demo 用：組出 `"1" + "x".repeat(n)`（刻意不含 `=`）丟給規則跑，回傳耗時 |
| `POST /waf/scan` | body `{"payload": "<string>"}`，直接把任意字串丟給規則跑 |

單一 payload 上限 300,000 字元（純安全閥，避免真的卡死到需要重啟才能收尾）。

## 本地測試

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

會看到 `/ping` 在攻擊請求跑完之前完全沒有回應——因為 Node.js 是單執行緒，
regex backtracking 是同步、CPU-bound 的運算，會整個佔住 event loop，這正是
「一條壞規則讓全部流量一起噴」的核心機制。

## 部署到 Cloud Run（`corvo-ai` project）

```bash
./deploy.sh
```

預設部署到 `corvo-ai` project 的 `asia-east1`（台灣），`--allow-unauthenticated`
（現場要直接 curl，不想處理 auth token）、`--cpu=1`（維持單核心，CPU 衝頂效果才明顯）、
`--timeout=60`（打大 n 值時會被平台判定 504，重現真實世界看到的「閘道錯誤」symptom）、
`--max-instances=1`（**這個很關鍵**：Cloud Run 預設會 autoscale，`/ping` 的流量可能被導去另一台
閒置的 instance，看不出「同一個 process 被卡住」的效果；鎖死一台，才能保證所有請求共用同一個
event loop，跟原始事故裡「同一個 worker」的故事一致）。

也可以手動指定其他 project/region/service 名稱：

```bash
PROJECT_ID=corvo-ai REGION=asia-east1 SERVICE=corvo-demo-cloudflare-outage ./deploy.sh
```

部署完會印出 service URL，把上面本地測試的 `localhost:8080` 換成這個 URL 即可在雲端重現同一件事。

## 現場 demo 腳本建議

先設定好要打的 URL（本機測試用 `http://localhost:8080`，現場用部署後印出的 Cloud Run URL）：

```bash
export URL="https://corvo-demo-cloudflare-outage-685714153827.asia-east1.run.app"
```

**注意**：以下大部分指令單獨執行都只會回 `200 OK`（只是比較慢），不會直接看到「錯誤」——
要嘛需要第二個 terminal 同時觀察，要嘛要打到夠大的 n 讓它撞平台逾時。兩種都準備好比較保險。

1. 開場，讓觀眾看到這是什麼、根因是什麼：
   ```bash
   curl -s "$URL/" | jq
   ```
2. 證明服務本身沒問題（基準線）：
   ```bash
   curl -s "$URL/waf/attack?n=1000"
   ```
3. 開第二個 terminal，跑正常流量對照組，攻擊期間持續打：
   ```bash
   while true; do curl -w "%{http_code} %{time_total}s\n" -o /dev/null -s "$URL/ping"; sleep 0.5; done
   ```
4. 回到第一個 terminal，秀延遲隨 payload 長度非線性暴增：
   ```bash
   curl -s "$URL/waf/attack?n=1000"
   curl -s "$URL/waf/attack?n=20000"
   curl -s "$URL/waf/attack?n=50000"
   ```
5. **主秀**：打下去讓它卡死，馬上回頭看步驟 3 的視窗——會有一次 `/ping` 卡在那裡跟攻擊請求一起等，
   等攻擊請求跑完才突然一次回應：
   ```bash
   curl -w "\nHTTP %{http_code} in %{time_total}s\n" "$URL/waf/attack?n=100000"
   ```
6. **備用（單一指令就能看到真的 HTTP 錯誤，不需要第二個 terminal）**：payload 大到讓單一請求
   本身撞到 Cloud Run 的 60 秒 request timeout，平台直接回 504：
   ```bash
   curl -s -m 90 -w "\nHTTP %{http_code} in %{time_total}s\n" "$URL/waf/attack?n=250000"
   # 實測：HTTP 504 in 60.06s，body 是 "upstream request timeout"
   ```
   **⚠️ 這個指令比 n=100000 危險，現場慎用**：Cloud Run 的 60 秒 timeout 只是讓「client 端」放棄等待、
   回你一個 504——它**不會**真的中止 container 裡還在跑的那個同步 regex 計算（V8 執行到一半的
   `regex.test()` 沒辦法被外部中斷）。實測觀察到：client 在 60 秒收到 504 之後，那個 instance 還在背景
   繼續吃 CPU 跑那個 regex，導致接下來一段不確定長度的時間（實測約 1 分鐘上下）裡，包含 `/ping`
   在內的所有新請求都會被卡住或直接 `429`，直到背景那個計算真的跑完才恢復正常。
   這其實是更貼近史實的重現（Cloudflare 那次的核心問題就是「CPU 被佔住、沒辦法被簡單中止」），
   但代表打完這個指令後，服務會有一段時間「看起來壞掉」——**建議留到 demo 的最後一步**，
   不要在中間插這個，以免後面的橋段也被卡住。如果真的卡太久等不到恢復，重新部署一次
   （`./deploy.sh`）會把流量切到新的 instance，立刻恢復可用：
   ```bash
   ./deploy.sh
   ```
7. 帶回 Cloudflare 當年的 MTTR：27 分鐘裡「發現問題→全域關閉 WAF」的判斷，
   對照如果有 Corvo 在，AI 能多快把「CPU 衝頂 + 全域同時噴」定位到同一條剛推上去的規則。

## 真正的 fix（`server.safe.js`）

Corvo 第一次看到這個服務噴錯時，讀到 README 說「這是 demo、故意的」，就只開了一個 PR 加
`.corvo.yml` 把告警設成忽略——這其實不對：即使是刻意製造的 demo，底層那個 regex 還是一個真的
漏洞，應該要有能力提出真正的修法，而不是看到「demo」兩個字就放棄治療。

`server.safe.js` 是同一組 API、同一條 WAF 規則的另一個實作，差別在於怎麼跑這條規則：

- `server.js`（預設、demo 用）：regex 在 main thread 上同步跑，跑多久就佔用 event loop 多久，
  沒有任何機制可以中途中止一個已經開始的 `regex.test()`。
- `server.safe.js`（fix）：同一條規則丟到 `worker_thread` 裡跑，並給一個硬性時間預算
  （預設 `SCAN_TIMEOUT_MS=200`，可用環境變數調整）。超過預算就直接 `worker.terminate()`
  把這個 worker 砍掉，回傳 `{ aborted: true }`，主 process 完全不受影響。

這對應到 Cloudflare 當年 postmortem 裡真正的長期修法：不是把那一條 regex 手動改安全
（未來還會有其他人寫出一樣危險的規則），而是把整個 WAF 引擎換成「單一規則的執行時間有上限、
可以被平台強制中止」的架構。`server.safe.js` 在小尺度上重現同一個概念。

實測差異（同一個 n=100000 payload，之前讓 `server.js` 卡 ~15 秒、`/ping` 一起卡住）：

```bash
node server.safe.js
curl "http://localhost:8080/waf/attack?n=100000"
# {"aborted": true, "elapsedMs": ~200, "note": "scan aborted after 200ms budget ..."}
# 200ms 就回應，且同時間打 /ping 完全不受影響（<3ms）
```

想把這個版本也部署上去、跟原本會噴錯的版本並排展示，可以開一個獨立的 Cloud Run service
（不會動到 `corvo-demo-cloudflare-outage` 這個 demo 本體）：

```bash
./deploy-safe.sh
# 預設部署成 corvo-demo-cloudflare-outage-fixed
```

## 用完之後

這是一個公開、無認證的 endpoint，不含任何機密資料，但會故意消耗 CPU。
Demo 結束後建議刪除服務：

```bash
gcloud run services delete corvo-demo-cloudflare-outage --project corvo-ai --region asia-east1
```
