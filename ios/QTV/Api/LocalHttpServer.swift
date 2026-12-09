import Foundation
import Network

/// iOS 本机回环 HTTP 微服务 (`http://127.0.0.1:18688`)：
/// 为什么在 iOS 上使用 `127.0.0.1` 回环服务配合 `WKWebView`：
/// 1. 固定 Origin (`http://127.0.0.1:18688`) 跨启动持久保留 `localStorage` 与 `IndexedDB`（观看历史、播放进度、源配置）；
/// 2. WebKit 将 `http://127.0.0.1` 视为安全上下文 (`isSecureContext = true`)，完整开放 `CacheStorage`（视频分片本地缓存）；
/// 3. iOS `<video>` 原生 HLS 解码器 (`AVPlayer` / `mediaserverd`) 运行在独立系统守护进程，无法读取 `WKURLSchemeHandler`，
///    但可直接通过 `http://127.0.0.1:18688/api/proxy` 硬件解码去广告后的 M3U8 与直播流；
/// 4. 原生支持 `/api/search?stream=1` NDJSON 实时流式分块推送。
final class LocalHttpServer {

    static let shared = LocalHttpServer()
    weak var playerHost: PlayerHost?

    private(set) var port: UInt16 = 18688
    private var listener: NWListener?
    private let queue = DispatchQueue(label: "org.qtv.ios.httpserver", qos: .userInitiated, attributes: .concurrent)
    /// 同一 EPG 地址 5 分钟内复用解析结果（XMLTV 动辄几十 MB，切台不应重复下载/解析）
    private var epgCache: [String: (at: Date, map: [String: [EpgProgram]])] = [:]
    private let epgCacheLock = NSLock()

    func start(preferredPort: UInt16 = 18688) {
        if listener != nil { return }
        startTrying(ports: [preferredPort, 18689, 18690, 18691, 0])
    }

    /// 端口占用时 NWListener 不会在构造阶段抛错，而是异步回调 `.failed`；
    /// 之前构造成功后直接 break，导致回退端口永远轮不到。这里在 failed 时继续下一个候选。
    private func startTrying(ports: [UInt16]) {
        guard let candidate = ports.first else { return }
        let rest = Array(ports.dropFirst())
        do {
            let params = NWParameters.tcp
            params.allowLocalEndpointReuse = true
            params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: NWEndpoint.Port(rawValue: candidate) ?? .any)
            let nwListener = try NWListener(using: params)
            nwListener.newConnectionHandler = { [weak self] conn in
                self?.handleConnection(conn)
            }
            nwListener.stateUpdateHandler = { [weak self] state in
                guard let self = self else { return }
                switch state {
                case .ready:
                    if let actualPort = nwListener.port?.rawValue { self.port = actualPort }
                case .failed:
                    nwListener.cancel()
                    if self.listener === nwListener {
                        self.listener = nil
                        self.startTrying(ports: rest)
                    }
                default:
                    break
                }
            }
            nwListener.start(queue: queue)
            self.listener = nwListener
            if candidate != 0 { self.port = candidate }
        } catch {
            startTrying(ports: rest)
        }
    }

    func stop() {
        listener?.cancel()
        listener = nil
    }

    private func handleConnection(_ conn: NWConnection) {
        conn.start(queue: queue)
        receiveRequest(on: conn, buffer: Data())
    }

    private func receiveRequest(on conn: NWConnection, buffer: Data) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, isComplete, error in
            guard let self = self else {
                conn.cancel()
                return
            }
            var accumulated = buffer
            if let d = data, !d.isEmpty {
                accumulated.append(d)
            }
            if let headerEnd = accumulated.range(of: Data("\r\n\r\n".utf8)) {
                let headerData = accumulated.subdata(in: 0..<headerEnd.lowerBound)
                let headerStr = String(decoding: headerData, as: UTF8.self)
                let lines = headerStr.components(separatedBy: "\r\n")
                guard let requestLine = lines.first else {
                    conn.cancel()
                    return
                }
                let parts = requestLine.components(separatedBy: " ")
                guard parts.count >= 2 else {
                    conn.cancel()
                    return
                }
                let method = parts[0].uppercased()
                let rawTarget = parts[1]

                var contentLength = 0
                var rangeHeader: String?
                var hostHeader = ""
                for line in lines.dropFirst() {
                    let lower = line.lowercased()
                    if lower.hasPrefix("content-length:") {
                        let val = line.dropFirst("content-length:".count).trimmingCharacters(in: .whitespaces)
                        contentLength = Int(val) ?? 0
                    } else if lower.hasPrefix("range:") {
                        rangeHeader = line.dropFirst("range:".count).trimmingCharacters(in: .whitespaces)
                    } else if lower.hasPrefix("host:") {
                        hostHeader = line.dropFirst("host:".count).trimmingCharacters(in: .whitespaces)
                    }
                }

                // DNS rebinding 防护：只接受本机 Host。恶意网页把自己的域名解析到
                // 127.0.0.1 时，Host 头仍是那个域名，在这里被挡掉。
                // IPv6 形式是 `[::1]:18688`，不能按第一个冒号切（会切出空串并误拒）。
                let hostName: String
                if hostHeader.hasPrefix("["), let close = hostHeader.firstIndex(of: "]") {
                    hostName = String(hostHeader[hostHeader.index(after: hostHeader.startIndex)..<close])
                        .lowercased()
                } else {
                    hostName = hostHeader
                        .split(separator: ":", maxSplits: 1).first.map(String.init)?
                        .trimmingCharacters(in: .whitespaces)
                        .lowercased() ?? ""
                }
                if !["127.0.0.1", "localhost", "::1"].contains(hostName) {
                    self.sendJsonError(conn: conn, code: 400, message: "bad host")
                    return
                }

                let bodyStart = headerEnd.upperBound
                let currentBodyBytes = accumulated.count - bodyStart
                if currentBodyBytes < contentLength && !isComplete && error == nil {
                    self.receiveRequest(on: conn, buffer: accumulated)
                    return
                }
                let bodyData = contentLength > 0 && accumulated.count >= bodyStart + contentLength
                    ? accumulated.subdata(in: bodyStart..<(bodyStart + contentLength))
                    : Data()

                self.dispatchRequest(method: method, rawTarget: rawTarget, bodyData: bodyData, rangeHeader: rangeHeader, conn: conn)
            } else if isComplete || error != nil || accumulated.count > 262_144 {
                conn.cancel()
            } else {
                self.receiveRequest(on: conn, buffer: accumulated)
            }
        }
    }

    private func dispatchRequest(method: String, rawTarget: String, bodyData: Data, rangeHeader: String?, conn: NWConnection) {
        if method == "OPTIONS" {
            sendResponse(conn: conn, status: "204 No Content", contentType: "text/plain", body: Data())
            return
        }
        guard let url = URL(string: "http://127.0.0.1:\(port)\(rawTarget)") else {
            sendJsonError(conn: conn, code: 400, message: "Invalid URI")
            return
        }
        let path = url.path.isEmpty ? "/" : url.path
        if path.hasPrefix("/api/") {
            handleApiRequest(method: method, url: url, bodyData: bodyData, rangeHeader: rangeHeader, conn: conn)
        } else {
            serveStaticFile(path: path, conn: conn)
        }
    }

    // MARK: - 静态文件服务 (`Resources/www/`)

    private func serveStaticFile(path: String, conn: NWConnection) {
        var rel = path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        // 先剥掉 /assets/ 前缀，再统一补 www/：否则 /assets/Info.plist 会变成
        // "Info.plist" 直接被读到 App Bundle 根目录（www/ 之外的文件）。
        if rel.hasPrefix("assets/") {
            rel = String(rel.dropFirst("assets/".count))
        }
        if !rel.hasPrefix("www/") {
            rel = rel.isEmpty ? "www/index.html" : "www/\(rel)"
        }
        if rel == "www" || rel == "www/" {
            rel = "www/index.html"
        }

        guard let bundleBase = Bundle.main.resourceURL else {
            sendJsonError(conn: conn, code: 404, message: "Bundle missing")
            return
        }
        // 百分号解码后的路径可能带回溯段：拒绝 ".."，并标准化后再次确认仍在资源目录内
        if rel.split(separator: "/").contains("..") {
            sendJsonError(conn: conn, code: 404, message: "Not found")
            return
        }
        let basePath = bundleBase.standardizedFileURL.path

        let candidates = [rel, "\(rel).html", "\(rel)/index.html", "www/index.html"]
        var foundUrl: URL?
        for c in candidates {
            let u = bundleBase.appendingPathComponent(c).standardizedFileURL
            guard u.path.hasPrefix(basePath + "/") else { continue }
            var isDir: ObjCBool = false
            if FileManager.default.fileExists(atPath: u.path, isDirectory: &isDir), !isDir.boolValue {
                foundUrl = u
                break
            }
        }

        guard let fileUrl = foundUrl, let data = try? Data(contentsOf: fileUrl) else {
            sendJsonError(conn: conn, code: 404, message: "Not found")
            return
        }

        let mime = mimeType(for: fileUrl.pathExtension)
        let cacheHeader = fileUrl.path.contains("/_next/static/") ? "public, max-age=31536000, immutable" : "no-cache"
        sendResponse(conn: conn, status: "200 OK", contentType: mime, body: data, cacheControl: cacheHeader)
    }

    private func mimeType(for ext: String) -> String {
        switch ext.lowercased() {
        case "html": return "text/html; charset=utf-8"
        case "js", "mjs": return "application/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "json", "webmanifest": return "application/json; charset=utf-8"
        case "txt": return "text/plain; charset=utf-8"
        case "svg": return "image/svg+xml"
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "webp": return "image/webp"
        case "gif": return "image/gif"
        case "ico": return "image/x-icon"
        case "woff2": return "font/woff2"
        case "woff": return "font/woff"
        case "m3u8": return "application/vnd.apple.mpegurl"
        default: return "application/octet-stream"
        }
    }

    // MARK: - API 处理

    private func handleApiRequest(method: String, url: URL, bodyData: Data, rangeHeader: String?, conn: NWConnection) {
        let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
        let query = comps?.queryItems ?? []
        func qParam(_ name: String) -> String? {
            query.first(where: { $0.name == name })?.value
        }
        func qBool(_ name: String) -> Bool {
            guard let v = qParam(name)?.lowercased() else { return false }
            return v == "1" || v == "true"
        }

        let bodyObj: [String: Any] = {
            if !bodyData.isEmpty,
               let obj = try? JSONSerialization.jsonObject(with: bodyData) as? [String: Any] {
                return obj
            }
            guard let raw = qParam("__body"), !raw.isEmpty else { return [:] }
            let jsonStr: String
            if qParam("__bodyEnc") == "1",
               let decoded = Data(base64Encoded: raw),
               let s = String(data: decoded, encoding: .utf8) {
                jsonStr = s
            } else {
                jsonStr = raw
            }
            guard let d = jsonStr.data(using: .utf8),
                  let obj = try? JSONSerialization.jsonObject(with: d) as? [String: Any] else {
                return [:]
            }
            return obj
        }()

        switch url.path {
        case "/api/status":
            let version = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "2.0.0"
            sendJson(conn: conn, obj: [
                "passwordRequired": false,
                "verified": true,
                "version": version,
                "instanceId": "local-ios",
                "defaultSources": [],
                "defaultLiveSources": [],
                "defaultSubscriptions": [],
                "defaultRecommendSource": NSNull(),
                "defaultImageMode": NSNull()
            ])

        case "/api/auth":
            sendJson(conn: conn, obj: ["success": true])

        case "/api/player-state":
            if qParam("read") == "1" {
                let b = playerHost?.currentBrightness() ?? -1.0
                let v = playerHost?.currentVolume() ?? -1.0
                sendJson(conn: conn, obj: ["brightness": b, "volume": v])
                return
            }
            if let lap = qParam("liveAllowPrivate") {
                NetClient.liveAllowPrivate = (lap == "1" || lap.lowercased() == "true")
            }
            DispatchQueue.main.async { [weak self] in
                if let p = qParam("paused") {
                    self?.playerHost?.onPlaybackPaused(p == "1" || p.lowercased() == "true")
                }
                if let f = qParam("fullscreen") {
                    self?.playerHost?.onFullscreenChanged(f == "1" || f.lowercased() == "true")
                }
                if let bStr = qParam("brightness"), let b = Float(bStr) {
                    self?.playerHost?.setBrightness(b)
                }
                if let vStr = qParam("volume"), let v = Float(vStr) {
                    self?.playerHost?.setVolume(v)
                }
            }
            sendJson(conn: conn, obj: ["ok": true])

        case "/api/search":
            handleSearch(bodyObj: bodyObj, stream: qBool("stream"), conn: conn)

        case "/api/detail":
            handleDetail(qParam: qParam, conn: conn)

        case "/api/source/test":
            guard let targetUrl = (bodyObj["url"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !targetUrl.isEmpty else {
                sendJsonError(conn: conn, code: 400, message: "缺少 url")
                return
            }
            let t0 = Int64(Date().timeIntervalSince1970 * 1000)
            let src = SourceConfig(key: "test", name: "test", url: targetUrl, detail: nil, isAdult: false)
            let res = CmsApi.search(src, wd: "test", page: 1)
            let ms = Int64(Date().timeIntervalSince1970 * 1000) - t0
            if let r = res {
                sendJson(conn: conn, obj: ["ok": true, "ms": ms, "count": r.items.count])
            } else {
                sendJson(conn: conn, obj: ["ok": false, "ms": ms, "error": "请求失败或格式错误"])
            }

        case "/api/source-list":
            let target = SubscriptionParser.normalizeSubscriptionUrl(qParam("url") ?? "")
            guard target.lowercased().hasPrefix("http://") || target.lowercased().hasPrefix("https://") else {
                sendJsonError(conn: conn, code: 400, message: "无效的订阅地址")
                return
            }
            guard let (text, _) = NetClient.getText(target) else {
                sendJsonError(conn: conn, code: 502, message: "订阅拉取失败")
                return
            }
            do {
                let payload = try SubscriptionParser.parseSubscriptionText(text)
                var root: [String: Any] = [
                    "name": payload.name ?? NSNull(),
                    "sources": payload.sources.map { (s) -> [String: Any] in
                        ["name": s.name, "url": s.url, "detail": s.detail ?? NSNull(), "isAdult": s.isAdult]
                    },
                    "liveSources": payload.liveSources.map { (l) -> [String: Any] in
                        ["name": l.name, "url": l.url, "epg": l.epg ?? NSNull()]
                    }
                ]
                if let st = payload.stats {
                    root["stats"] = [
                        "format": st.format,
                        "skipped": st.skipped,
                        "skippedByReason": st.skippedByReason,
                        "skippedSamples": st.skippedSamples ?? [],
                        "truncated": st.truncated
                    ]
                }
                sendJson(conn: conn, obj: root)
            } catch {
                sendJsonError(conn: conn, code: 400, message: error.localizedDescription)
            }

        case "/api/quality":
            handleQuality(bodyObj: bodyObj, stream: qBool("stream"), conn: conn)

        case "/api/live/playlist":
            handleLivePlaylist(qParam: qParam, conn: conn)

        case "/api/live/epg":
            handleLiveEpg(qParam: qParam, conn: conn)

        case "/api/live/probe":
            handleLiveProbe(bodyObj: bodyObj, stream: qBool("stream"), conn: conn)

        case "/api/proxy", "/api/live/stream":
            handleProxy(targetUrl: qParam("url"), adFilter: qBool("adFilter"), isLiveStream: url.path == "/api/live/stream", rangeHeader: rangeHeader, conn: conn)

        case "/api/local-file":
            handleLocalFile(method: method, path: qParam("path"), rangeHeader: rangeHeader, conn: conn)

        case "/api/douban":
            handleDouban(collection: qParam("type") == "movie" ? "movie" : "tv",
                         start: qParam("pageStart"), count: qParam("pageSize"), conn: conn)

        case "/api/hot-list":
            // 网页端按 id 区分榜单；至少把 movie/tv 分开，别再固定返回空数组
            // 网页端 id 形如 douban_movie_weekly，前缀判断 (hasPrefix("movie")) 永远为假，
            // 电影榜会恒返回剧集榜。用包含判断。
            let hotId = qParam("id") ?? ""
            let hotCollection = hotId.contains("movie") ? "movie" : "tv"
            handleDouban(collection: hotCollection,
                         start: qParam("start") ?? qParam("pageStart"),
                         count: qParam("count") ?? qParam("pageSize"),
                         conn: conn)

        case "/api/bangumi/calendar":
            sendJson(conn: conn, obj: ["days": []])

        default:
            sendJsonError(conn: conn, code: 404, message: "未知接口 \(url.path)")
        }
    }

    // MARK: - /api/douban
    //
    // iOS 实际由本文件（127.0.0.1:18688）提供接口，LocalApiHandler 的 qtv:// 只是兜底。
    // 之前这里直接回空数组，导致真机首页豆瓣推荐恒为空。

    private func handleDouban(collection: String, start rawStart: String?, count rawCount: String?, conn: NWConnection) {
        let start = max(0, min(200, Int(rawStart ?? "") ?? 0))
        let count = max(1, min(50, Int(rawCount ?? "") ?? 20))
        let tag = collection == "movie" ? "movie" : "tv"
        guard let target = URL(string: "https://m.douban.com/rexxar/api/v2/subject_collection/\(tag)_hot/items?start=\(start)&count=\(count)") else {
            sendJson(conn: conn, obj: ["items": []])
            return
        }
        var req = URLRequest(url: target)
        req.timeoutInterval = 9
        // rexxar 接口对 UA 敏感：桌面 UA 会被判成爬虫返回空体
        req.setValue(
            "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
            forHTTPHeaderField: "User-Agent"
        )
        req.setValue("https://m.douban.com/", forHTTPHeaderField: "Referer")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        NetClient.session.dataTask(with: req) { [weak self] data, _, _ in
            guard let self else {
                conn.cancel()
                return
            }
            var items: [[String: Any]] = []
            if let data,
               let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let list = root["subject_collection_items"] as? [[String: Any]] {
                for o in list {
                    guard let title = o["title"] as? String, !title.isEmpty else { continue }
                    var item: [String: Any] = [
                        "id": o["id"] as? String ?? "",
                        "title": title,
                        "cover": "",
                        "isTv": tag == "tv",
                    ]
                    if let pic = o["pic"] as? [String: Any] {
                        item["cover"] = (pic["large"] as? String) ?? (pic["normal"] as? String) ?? ""
                    } else if let cover = o["cover"] as? [String: Any] {
                        item["cover"] = cover["url"] as? String ?? ""
                    }
                    if let rating = o["rating"] as? [String: Any],
                       let value = rating["value"] as? Double, value > 0 {
                        item["rating"] = String(format: "%.1f", value)
                    }
                    items.append(item)
                }
            }
            self.sendJson(conn: conn, obj: ["items": items])
        }.resume()
    }

    private func parseSources(_ arr: Any?) -> [SourceConfig] {
        guard let list = arr as? [[String: Any]] else { return [] }
        return list.enumerated().compactMap { i, o in
            guard let u = (o["url"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !u.isEmpty else { return nil }
            let key = (o["key"] as? String) ?? "src_\(i)"
            let name = (o["name"] as? String) ?? u
            let detail = (o["detail"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let isAdult = (o["isAdult"] as? Bool) ?? false
            return SourceConfig(key: key, name: name, url: u, detail: detail?.isEmpty == true ? nil : detail, isAdult: isAdult)
        }
    }

    private func stampItem(_ item: SearchItem, source: SourceConfig) -> [String: Any] {
        [
            "sourceKey": source.key,
            "sourceName": source.name,
            "vodId": item.vodId,
            "name": item.name,
            "pic": item.pic ?? NSNull(),
            "typeName": item.typeName ?? NSNull(),
            "year": item.year ?? NSNull(),
            "area": item.area ?? NSNull(),
            "remarks": item.remarks ?? NSNull(),
            "sourceUrl": source.url,
            "isAdult": source.isAdult
        ]
    }

    private func handleSearch(bodyObj: [String: Any], stream: Bool, conn: NWConnection) {
        let wd = (bodyObj["wd"] as? String) ?? ""
        let filterAdult = (bodyObj["filterAdult"] as? Bool) ?? true
        let sources = parseSources(bodyObj["sources"])
        if sources.isEmpty {
            let doneObj: [String: Any] = ["type": "done", "list": [], "failures": []]
            if stream {
                let s = ((try? String(data: JSONSerialization.data(withJSONObject: doneObj), encoding: .utf8)) ?? "{}") + "\n"
                sendResponse(conn: conn, status: "200 OK", contentType: "application/x-ndjson; charset=utf-8", body: Data(s.utf8))
            } else {
                sendJson(conn: conn, obj: doneObj)
            }
            return
        }

        if stream {
            let header = "HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
            conn.send(content: Data(header.utf8), completion: .idempotent)
            let sendLock = NSLock()
            let outcomes = CmsApi.searchAll(wd: wd, sources: sources, filterAdult: filterAdult) { [weak self] o in
                guard let self = self else { return }
                let ev: [String: Any] = [
                    "type": "source",
                    "sourceKey": o.source.key,
                    "ok": o.ok,
                    "list": o.list.map { self.stampItem($0, source: o.source) },
                    "error": o.error ?? NSNull(),
                    "timedOut": o.timedOut,
                    "ms": o.ms
                ]
                if let d = try? JSONSerialization.data(withJSONObject: ev),
                   var line = String(data: d, encoding: .utf8) {
                    line.append("\n")
                    sendLock.lock()
                    conn.send(content: Data(line.utf8), completion: .idempotent)
                    sendLock.unlock()
                }
            }
            let doneObj = buildSearchDone(outcomes: outcomes)
            if let d = try? JSONSerialization.data(withJSONObject: doneObj),
               var line = String(data: d, encoding: .utf8) {
                line.append("\n")
                sendLock.lock()
                conn.send(content: Data(line.utf8), isComplete: true, completion: .contentProcessed { _ in
                    conn.cancel()
                })
                sendLock.unlock()
            } else {
                conn.cancel()
            }
            return
        }

        let outcomes = CmsApi.searchAll(wd: wd, sources: sources, filterAdult: filterAdult)
        sendJson(conn: conn, obj: buildSearchDone(outcomes: outcomes))
    }

    private func buildSearchDone(outcomes: [SourceOutcome]) -> [String: Any] {
        var seen = Set<String>()
        var merged: [(SourceConfig, SearchItem)] = []
        for o in outcomes {
            for item in o.list {
                let k = "\(o.source.key)_\(item.vodId)"
                if seen.insert(k).inserted {
                    merged.append((o.source, item))
                }
            }
        }
        merged.sort { $0.1.name < $1.1.name }
        let list = merged.map { stampItem($0.1, source: $0.0) }
        let failures = outcomes.filter { !$0.ok }.map {
            ["sourceKey": $0.source.key, "error": $0.error ?? "请求失败", "timedOut": $0.timedOut] as [String: Any]
        }
        return ["type": "done", "list": list, "failures": failures]
    }

    private func handleDetail(qParam: (String) -> String?, conn: NWConnection) {
        guard let id = qParam("id"), !id.isEmpty else {
            sendJsonError(conn: conn, code: 400, message: "缺少 id")
            return
        }
        let rawSrc = qParam("source") ?? "{}"
        let srcObj = (try? JSONSerialization.jsonObject(with: Data(rawSrc.utf8)) as? [String: Any]) ?? [:]
        guard let srcUrl = (srcObj["url"] as? String), !srcUrl.isEmpty else {
            sendJsonError(conn: conn, code: 400, message: "缺少源地址")
            return
        }
        let src = SourceConfig(
            key: (srcObj["key"] as? String) ?? "src",
            name: (srcObj["name"] as? String) ?? "",
            url: srcUrl,
            detail: srcObj["detail"] as? String,
            isAdult: false
        )
        var d = CmsApi.detail(src, id: id)
        if d == nil || (d?.defaultLine?.episodes.isEmpty ?? true) {
            d = CmsApi.detailPage(src, id: id) ?? d
        }
        guard let detail = d else {
            sendJsonError(conn: conn, code: 404, message: "获取到的详情内容无效")
            return
        }
        let episodes = detail.defaultLine?.episodes ?? []
        let info: [String: Any] = [
            "title": detail.title ?? NSNull(),
            "cover": detail.cover ?? NSNull(),
            "desc": detail.desc ?? NSNull(),
            "typeName": detail.typeName ?? NSNull(),
            "year": detail.year ?? NSNull(),
            "area": detail.area ?? NSNull(),
            "director": detail.director ?? NSNull(),
            "actor": detail.actor ?? NSNull(),
            "remarks": detail.remarks ?? NSNull(),
            "sourceKey": src.key,
            "sourceName": src.name,
            "sourceUrl": src.url
        ]
        sendJson(conn: conn, obj: ["episodes": episodes, "videoInfo": info])
    }

    private func handleQuality(bodyObj: [String: Any], stream: Bool, conn: NWConnection) {
        guard let rawItems = bodyObj["items"] as? [[String: Any]], !rawItems.isEmpty else {
            sendJsonError(conn: conn, code: 400, message: "请提供待探测的条目")
            return
        }
        var pairs: [(SourceConfig, String)] = []
        for o in rawItems.prefix(50) {
            guard let srcObj = o["source"] as? [String: Any],
                  let srcUrl = (srcObj["url"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                  let id = (o["id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !srcUrl.isEmpty, !id.isEmpty else { continue }
            let src = SourceConfig(
                key: (srcObj["key"] as? String) ?? "src",
                name: (srcObj["name"] as? String) ?? srcUrl,
                url: srcUrl,
                detail: srcObj["detail"] as? String,
                isAdult: false
            )
            pairs.append((src, id))
        }
        let lock = NSLock()
        var results: [[String: Any]] = []
        let group = DispatchGroup()
        let sem = DispatchSemaphore(value: 6)
        for (src, id) in pairs {
            group.enter()
            DispatchQueue.global(qos: .utility).async {
                sem.wait()
                defer { sem.signal(); group.leave() }
                let r = QualityProbe.probeQuality(source: src, id: id)
                lock.lock()
                results.append([
                    "sourceKey": r.sourceKey,
                    "vodId": r.vodId,
                    "height": r.height ?? NSNull(),
                    "error": r.error ?? NSNull()
                ])
                lock.unlock()
            }
        }
        group.wait()
        if stream {
            var lines = ["{\"ping\":true}"]
            for r in results {
                if let d = try? JSONSerialization.data(withJSONObject: r),
                   let s = String(data: d, encoding: .utf8) {
                    lines.append(s)
                }
            }
            let body = Data((lines.joined(separator: "\n") + "\n").utf8)
            sendResponse(conn: conn, status: "200 OK", contentType: "application/x-ndjson; charset=utf-8", body: body)
        } else {
            sendJson(conn: conn, obj: ["results": results])
        }
    }

    private func handleLivePlaylist(qParam: (String) -> String?, conn: NWConnection) {
        guard let target = qParam("url")?.trimmingCharacters(in: .whitespacesAndNewlines), !target.isEmpty else {
            sendJsonError(conn: conn, code: 400, message: "缺少 url 参数")
            return
        }
        guard let parsed = URL(string: target),
              let scheme = parsed.scheme?.lowercased(),
              scheme == "http" || scheme == "https" else {
            sendJsonError(conn: conn, code: 400, message: "无效的 url")
            return
        }
        let allowPrivate = NetClient.liveAllowPrivate
        if NetClient.isBlockedProxyHost(parsed.host, allowPrivate: allowPrivate) {
            sendJsonError(conn: conn, code: 403, message: "不允许访问私有/保留网络地址")
            return
        }
        let format = qParam("format") ?? "json"
        guard let (text, _) = NetClient.getText(target, followRedirectsManually: true, allowPrivate: allowPrivate) else {
            sendJsonError(conn: conn, code: 502, message: "订阅地址请求失败")
            return
        }
        let channels = M3uAndXmltvParser.parseM3u(text, baseUrl: target)
        var groupSet = Set<String>()
        var groups: [String] = []
        for c in channels {
            if let g = c.group, !g.isEmpty, groupSet.insert(g).inserted {
                groups.append(g)
            }
        }
        if format == "m3u" {
            var lines = ["#EXTM3U"]
            for c in channels {
                let g = (c.group ?? "").replacingOccurrences(of: "\"", with: "'")
                let tid = (c.tvgId ?? c.id).replacingOccurrences(of: "\"", with: "'")
                lines.append("#EXTINF:-1 tvg-id=\"\(tid)\" group-title=\"\(g)\",\(c.name)")
                lines.append(c.url)
            }
            sendResponse(conn: conn, status: "200 OK", contentType: "audio/x-mpegurl; charset=utf-8", body: Data(lines.joined(separator: "\n").utf8))
            return
        }
        let chArr = channels.map { c in
            [
                "id": c.id,
                "name": c.name,
                "url": c.url,
                "logo": c.logo ?? NSNull(),
                "group": c.group ?? NSNull(),
                "tvgId": c.tvgId ?? NSNull(),
                "rawName": c.rawName ?? NSNull()
            ] as [String: Any]
        }
        sendJson(conn: conn, obj: ["name": NSNull(), "channels": chArr, "groups": groups])
    }

    private func handleLiveEpg(qParam: (String) -> String?, conn: NWConnection) {
        guard let target = qParam("url")?.trimmingCharacters(in: .whitespacesAndNewlines), !target.isEmpty else {
            sendJsonError(conn: conn, code: 400, message: "缺少 url 参数")
            return
        }
        guard let parsed = URL(string: target),
              let scheme = parsed.scheme?.lowercased(),
              scheme == "http" || scheme == "https" else {
            sendJsonError(conn: conn, code: 400, message: "无效的 url")
            return
        }
        let allowPrivate = NetClient.liveAllowPrivate
        if NetClient.isBlockedProxyHost(parsed.host, allowPrivate: allowPrivate) {
            sendJsonError(conn: conn, code: 403, message: "不允许访问私有/保留网络地址")
            return
        }
        let channelId = qParam("channel") ?? ""
        let force = qParam("force") == "1"
        epgCacheLock.lock()
        let cached = force ? nil : epgCache[target]
        epgCacheLock.unlock()
        let all: [String: [EpgProgram]]
        if let cached = cached, Date().timeIntervalSince(cached.at) < 300 {
            all = cached.map
        } else {
            guard let res = NetClient.getBytes(
                target,
                maxBytes: 32 * 1024 * 1024,
                deadlineMs: 15_000,
                followRedirectsManually: true,
                allowPrivate: allowPrivate
            ) else {
                sendJsonError(conn: conn, code: 502, message: "EPG 地址请求失败")
                return
            }
            let xmlText = M3uAndXmltvParser.decodeMaybeGzip(res.data)
            all = M3uAndXmltvParser.parseXmltv(xmlText)
            epgCacheLock.lock()
            if epgCache.count >= 4 { epgCache.removeAll() }
            epgCache[target] = (at: Date(), map: all)
            epgCacheLock.unlock()
        }
        let programs = all[channelId] ?? []
        let (current, next) = M3uAndXmltvParser.currentAndNext(programs)
        func pgDict(_ p: EpgProgram?) -> Any {
            guard let p = p else { return NSNull() }
            return ["channelId": p.channelId, "start": p.start, "stop": p.stop, "title": p.title, "desc": p.desc ?? NSNull()]
        }
        sendJson(conn: conn, obj: [
            "channelId": channelId,
            "current": pgDict(current),
            "next": pgDict(next),
            "programs": programs.map { pgDict($0) }
        ])
    }

    private func handleLiveProbe(bodyObj: [String: Any], stream: Bool, conn: NWConnection) {
        let urls = ((bodyObj["urls"] as? [String]) ?? []).prefix(50).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        let allowPrivate = NetClient.liveAllowPrivate
        var results: [[String: Any]] = []
        for u in urls {
            let t0 = Int64(Date().timeIntervalSince1970 * 1000)
            let isM3u8 = u.components(separatedBy: "?").first?.lowercased().hasSuffix(".m3u8") == true
            let level = isM3u8 ? "manifest" : "head"
            guard let parsed = URL(string: u),
                  let scheme = parsed.scheme?.lowercased(),
                  scheme == "http" || scheme == "https",
                  !NetClient.isBlockedProxyHost(parsed.host, allowPrivate: allowPrivate) else {
                results.append(["url": u, "ok": false, "level": level, "error": "不允许访问私有/保留网络地址"])
                continue
            }
            if let res = NetClient.getBytes(
                u,
                maxBytes: 4096,
                deadlineMs: 4_000,
                followRedirectsManually: true,
                allowPrivate: allowPrivate
            ) {
                let ms = Int64(Date().timeIntervalSince1970 * 1000) - t0
                results.append(["url": u, "ok": true, "status": res.statusCode, "ms": ms, "level": level])
            } else {
                let ms = Int64(Date().timeIntervalSince1970 * 1000) - t0
                results.append(["url": u, "ok": false, "ms": ms, "level": level, "error": "连接超时或不可达"])
            }
        }
        if stream {
            let lines = results.compactMap { r -> String? in
                guard let d = try? JSONSerialization.data(withJSONObject: r) else { return nil }
                return String(data: d, encoding: .utf8)
            }
            let body = Data((lines.joined(separator: "\n") + "\n").utf8)
            sendResponse(conn: conn, status: "200 OK", contentType: "application/x-ndjson; charset=utf-8", body: body)
        } else {
            sendJson(conn: conn, obj: ["results": results])
        }
    }

    private func handleProxy(targetUrl: String?, adFilter: Bool, isLiveStream: Bool, rangeHeader: String?, conn: NWConnection) {
        guard let target = targetUrl?.trimmingCharacters(in: .whitespacesAndNewlines), !target.isEmpty else {
            sendJsonError(conn: conn, code: 400, message: "缺少 url")
            return
        }
        guard let parsed = URL(string: target),
              let scheme = parsed.scheme?.lowercased(),
              scheme == "http" || scheme == "https" else {
            sendJsonError(conn: conn, code: 400, message: "无效的 url")
            return
        }
        let allowPrivate = isLiveStream && NetClient.liveAllowPrivate
        if NetClient.isBlockedProxyHost(parsed.host, allowPrivate: allowPrivate) {
            sendJsonError(conn: conn, code: 403, message: "不允许访问私有/保留网络地址")
            return
        }
        guard let res = NetClient.getBytes(
            target,
            maxBytes: 32 * 1024 * 1024,
            deadlineMs: 20_000,
            extraHeaders: rangeHeader.flatMap { $0.isEmpty ? nil : ["Range": $0] },
            followRedirectsManually: true,
            allowPrivate: allowPrivate
        ) else {
            sendJsonError(conn: conn, code: 502, message: "上游源请求失败")
            return
        }
        let ct = res.contentType ?? guessContentType(res.finalUrl)
        let isM3u8 = res.finalUrl.components(separatedBy: "?").first?.lowercased().hasSuffix(".m3u8") == true
            || ct.lowercased().contains("mpegurl")
        if isM3u8 {
            let text = NetClient.decodeBytes(res.data, contentType: ct)
            let proxyPath = isLiveStream ? "/api/live/stream" : "/api/proxy"
            let rewritten = AdFilter.rewriteM3u8Playlist(text, baseUrl: res.finalUrl, adFilter: adFilter, proxyPath: proxyPath)
            sendResponse(conn: conn, status: "200 OK", contentType: "application/vnd.apple.mpegurl; charset=utf-8", body: Data(rewritten.utf8))
            return
        }
        // 透传 206 与 Content-Range：代理 MP4 无此头就无法拖动进度
        let status = res.statusCode == 206 ? "206 Partial Content" : "200 OK"
        var extra: [String] = []
        if let cr = res.contentRange { extra.append("Content-Range: \(cr)") }
        extra.append("Accept-Ranges: bytes")
        sendResponse(conn: conn, status: status, contentType: ct, body: res.data, extraHeaderLines: extra)
    }

    private func guessContentType(_ rawUrl: String) -> String {
        let p = (rawUrl.components(separatedBy: "?").first ?? "").lowercased()
        if p.hasSuffix(".m3u8") { return "application/vnd.apple.mpegurl" }
        if p.hasSuffix(".ts") { return "video/mp2t" }
        if p.hasSuffix(".mp4") { return "video/mp4" }
        if p.hasSuffix(".jpg") || p.hasSuffix(".jpeg") { return "image/jpeg" }
        if p.hasSuffix(".png") { return "image/png" }
        if p.hasSuffix(".webp") { return "image/webp" }
        if p.hasSuffix(".gif") { return "image/gif" }
        return "application/octet-stream"
    }

    // MARK: - 已缓存文件播放 (`/api/local-file`，支持 Range 拖动)

    private func handleLocalFile(method: String, path: String?, rangeHeader: String?, conn: NWConnection) {
        guard let raw = path?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            sendJsonError(conn: conn, code: 400, message: "缺少 path")
            return
        }
        // 只允许 Documents/Downloads 内的文件：两侧都解析符号链接（iOS 上 /var -> /private/var），防目录穿越
        guard let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first else {
            sendJsonError(conn: conn, code: 404, message: "Not found")
            return
        }
        let downloadsPath = docs.appendingPathComponent("Downloads", isDirectory: true)
            .resolvingSymlinksInPath().standardizedFileURL.path
        let fileURL = URL(fileURLWithPath: raw).resolvingSymlinksInPath().standardizedFileURL
        guard fileURL.path.hasPrefix(downloadsPath + "/") else {
            sendJsonError(conn: conn, code: 403, message: "Forbidden")
            return
        }
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: fileURL.path, isDirectory: &isDir), !isDir.boolValue,
              let attrs = try? FileManager.default.attributesOfItem(atPath: fileURL.path),
              let sizeNum = attrs[.size] as? NSNumber else {
            sendJsonError(conn: conn, code: 404, message: "Not found")
            return
        }
        let size = sizeNum.int64Value

        // 空文件（保存失败/刚创建）：按 200 + 0 长度回，避免 Range 判定成 416
        if size == 0 {
            let head = "HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: 0\r\nAccept-Ranges: bytes\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
            conn.send(content: Data(head.utf8), isComplete: true, completion: .contentProcessed { _ in conn.cancel() })
            return
        }

        var start: Int64 = 0
        var end = size - 1
        var isPartial = false
        if let rawRange = rangeHeader, rawRange.lowercased().hasPrefix("bytes=") {
            // 只取第一段 `bytes=start-end` / `bytes=start-` / `bytes=-suffix`
            let spec = String(rawRange.dropFirst("bytes=".count)).components(separatedBy: ",")[0]
                .trimmingCharacters(in: .whitespaces)
            let bounds = spec.components(separatedBy: "-")
            if bounds.count == 2 {
                let first = bounds[0].trimmingCharacters(in: .whitespaces)
                let last = bounds[1].trimmingCharacters(in: .whitespaces)
                if first.isEmpty {
                    if let suffix = Int64(last), suffix > 0 {
                        start = max(0, size - suffix)
                        end = size - 1
                        isPartial = true
                    }
                } else if let from = Int64(first), from >= 0 {
                    start = from
                    end = last.isEmpty ? size - 1 : min(Int64(last) ?? (size - 1), size - 1)
                    isPartial = true
                }
            }
            if isPartial && (start >= size || start > end) {
                let head = "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */\(size)\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                conn.send(content: Data(head.utf8), isComplete: true, completion: .contentProcessed { _ in conn.cancel() })
                return
            }
            // 无法解析的 Range：忽略，按全量 200 返回（兼容不规范的播放器）
            if !isPartial {
                start = 0
                end = size - 1
            }
        }

        // 已缓存文件只可能是保存桥写入的 MP4
        var headerLines = [
            "HTTP/1.1 \(isPartial ? "206 Partial Content" : "200 OK")",
            "Content-Type: video/mp4",
            "Content-Length: \(end - start + 1)",
            "Accept-Ranges: bytes",
            "Cache-Control: no-store",
            "Connection: close"
        ]
        if isPartial {
            headerLines.insert("Content-Range: bytes \(start)-\(end)/\(size)", at: 2)
        }
        let headerData = Data((headerLines.joined(separator: "\r\n") + "\r\n\r\n").utf8)

        // HEAD 只要头部
        if method == "HEAD" {
            conn.send(content: headerData, isComplete: true, completion: .contentProcessed { _ in conn.cancel() })
            return
        }
        guard let handle = try? FileHandle(forReadingFrom: fileURL) else {
            sendJsonError(conn: conn, code: 404, message: "Not found")
            return
        }
        do {
            try handle.seek(toOffset: UInt64(start))
        } catch {
            try? handle.close()
            sendJsonError(conn: conn, code: 404, message: "Not found")
            return
        }
        conn.send(content: headerData, isComplete: false, completion: .idempotent)
        streamFile(handle, conn: conn, remaining: end - start + 1)
    }

    /// 256KB 分块写回：每块 .contentProcessed 后再读下一块，既不走内存也不无界堆积在 socket 缓冲
    private func streamFile(_ handle: FileHandle, conn: NWConnection, remaining: Int64) {
        if remaining <= 0 {
            try? handle.close()
            conn.send(content: Data(), isComplete: true, completion: .contentProcessed { _ in conn.cancel() })
            return
        }
        let want = Int(min(262_144, remaining))
        guard let chunk = try? handle.read(upToCount: want), !chunk.isEmpty else {
            try? handle.close()
            conn.cancel()
            return
        }
        let left = remaining - Int64(chunk.count)
        conn.send(content: chunk, isComplete: left <= 0, completion: .contentProcessed { [weak self] error in
            if error != nil || left <= 0 {
                // 最后一块已发出，或客户端断开/超时：关句柄，别再多发
                try? handle.close()
                conn.cancel()
                return
            }
            self?.streamFile(handle, conn: conn, remaining: left)
        })
    }

    // MARK: - HTTP 响应发送

    private func sendJson(conn: NWConnection, obj: Any, status: String = "200 OK") {
        let data = (try? JSONSerialization.data(withJSONObject: obj)) ?? Data("{}".utf8)
        sendResponse(conn: conn, status: status, contentType: "application/json; charset=utf-8", body: data)
    }

    private func sendJsonError(conn: NWConnection, code: Int, message: String) {
        let status = "\(code) Error"
        sendJson(conn: conn, obj: ["error": message], status: status)
    }

    private func sendResponse(
        conn: NWConnection,
        status: String,
        contentType: String,
        body: Data,
        cacheControl: String = "no-store",
        extraHeaderLines: [String] = []
    ) {
        var lines = [
            "HTTP/1.1 \(status)",
            "Content-Type: \(contentType)",
            "Content-Length: \(body.count)",
            "Access-Control-Allow-Methods: GET, POST, OPTIONS",
            "Access-Control-Allow-Headers: Content-Type",
            "Cache-Control: \(cacheControl)",
        ]
        lines.append(contentsOf: extraHeaderLines)
        lines.append("Connection: close")
        lines.append("")
        lines.append("")
        let header = lines.joined(separator: "\r\n")
        var payload = Data(header.utf8)
        payload.append(body)
        conn.send(content: payload, isComplete: true, completion: .contentProcessed { _ in
            conn.cancel()
        })
    }
}
