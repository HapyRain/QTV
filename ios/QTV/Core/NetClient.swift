import Foundation

/// 全局 HTTP 客户端（1:1 对齐 Android `NetClient.kt`）：
/// - 统一桌面级 User-Agent 与同源 Referer 防盗链；
/// - 响应体受单次读取体积上限 (`DEFAULT_MAX_BYTES = 8MB`) 与总死线 (`DEFAULT_DEADLINE_MS = 12s`) 保护；
/// - 字符集嗅探：Content-Type charset → UTF-8 → GB18030/GBK 兜底（兼容老旧采集站详情页）。
enum NetClient {

    static let userAgent =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"

    static let defaultMaxBytes = 8 * 1024 * 1024
    static let defaultDeadlineMs: Int = 12_000

    /// 是否允许直播接口（/api/live/stream、/api/live/probe、/api/live/epg）访问局域网自建 IPTV 地址。
    /// 默认关闭；用户可在设置中显式开启。普通点播代理 /api/proxy 始终严格拦截所有私有地址。
    private static let liveAllowLock = NSLock()
    private static var _liveAllowPrivate = false
    static var liveAllowPrivate: Bool {
        get {
            liveAllowLock.lock()
            defer { liveAllowLock.unlock() }
            return _liveAllowPrivate
        }
        set {
            liveAllowLock.lock()
            _liveAllowPrivate = newValue
            liveAllowLock.unlock()
        }
    }

    static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 8
        // 每个请求的真实预算由调用方的 deadline 控制（EPG 15s / 代理 20s 等），
        // 这里不能压到 12s，否则大分片/大节目单在慢网下被无差别截断。
        config.timeoutIntervalForResource = 180
        config.httpAdditionalHeaders = ["User-Agent": userAgent]
        return URLSession(configuration: config)
    }()

    /// 逐跳校验重定向的代理专用会话：URLSession 默认自动跟跳，会绕过首跳的 SSRF 校验
    /// （公网地址 302 到 127.0.0.1 即可让本机服务去访问内网）。这里关掉自动跟跳，
    /// 由调用方逐跳重新校验目标。
    private static let noRedirectSession: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 8
        config.timeoutIntervalForResource = 180
        config.httpAdditionalHeaders = ["User-Agent": userAgent]
        return URLSession(configuration: config, delegate: NoRedirectDelegate(), delegateQueue: nil)
    }()

    /// 代理响应：带 Content-Range/状态码，供上层原样透传给 <video>（拖动依赖 206）
    struct ProxyResponse {
        var data: Data
        var contentType: String?
        var finalUrl: String
        var statusCode: Int
        var contentRange: String?
    }

    /// 禁止自动重定向：3xx 原样交给调用方，便于逐跳做内网校验
    private final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate {
        func urlSession(
            _ session: URLSession,
            task: URLSessionTask,
            willPerformHTTPRedirection response: HTTPURLResponse,
            newRequest request: URLRequest,
            completionHandler: @escaping (URLRequest?) -> Void
        ) {
            completionHandler(nil)
        }
    }

    /// 代理目标地址校验：防止恶意源/网页把本机回环服务变成内网探测跳板。
    /// - allowPrivate: 为 true（仅直播接口且用户显式开启「允许内网直播源」）时放行 RFC1918 / CGNAT / ULA 局域网，
    ///   但仍严格拦截回环（127.0.0.1 / ::1 / localhost）、未指定地址（0.0.0.0 / ::）与链路本地/元数据（169.254.x.x / fe80::/10）。
    /// 解析失败按拒绝处理（fail-closed）。
    static func isBlockedProxyHost(_ rawHost: String?, allowPrivate: Bool = false) -> Bool {
        guard var host = rawHost?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !host.isEmpty else {
            return true
        }
        if host.hasPrefix("[") && host.hasSuffix("]") {
            host = String(host.dropFirst().dropLast())
        }
        if host == "localhost" || host.hasSuffix(".localhost") || (!allowPrivate && host.hasSuffix(".local")) {
            return true
        }
        var hints = addrinfo(ai_flags: 0, ai_family: AF_UNSPEC, ai_socktype: SOCK_STREAM,
                             ai_protocol: 0, ai_addrlen: 0, ai_canonname: nil, ai_addr: nil, ai_next: nil)
        var result: UnsafeMutablePointer<addrinfo>?
        let status = getaddrinfo(host, nil, &hints, &result)
        if status != 0 { return true }
        defer { freeaddrinfo(result) }
        var cursor = result
        while let info = cursor {
            if let sa = info.pointee.ai_addr {
                if sa.pointee.sa_family == sa_family_t(AF_INET) {
                    let addr = UnsafeRawPointer(sa).assumingMemoryBound(to: sockaddr_in.self).pointee
                    let bytes = withUnsafeBytes(of: addr.sin_addr.s_addr) { Array($0) }
                    if isBlockedIPv4(bytes, allowPrivate: allowPrivate) { return true }
                } else if sa.pointee.sa_family == sa_family_t(AF_INET6) {
                    let addr = UnsafeRawPointer(sa).assumingMemoryBound(to: sockaddr_in6.self).pointee
                    let bytes = withUnsafeBytes(of: addr.sin6_addr) { Array($0) }
                    if isBlockedIPv6(bytes, allowPrivate: allowPrivate) { return true }
                }
            }
            cursor = info.pointee.ai_next
        }
        return false
    }

    private static func isBlockedIPv4(_ b: [UInt8], allowPrivate: Bool) -> Bool {
        guard b.count == 4 else { return true }
        // 无论是否放行内网，都始终拦截未指定/回环/链路本地(含云元数据)/组播保留段
        if b[0] == 0 || b[0] == 127 { return true }
        if b[0] == 169 && b[1] == 254 { return true }
        if b[0] >= 224 { return true }
        if allowPrivate { return false }
        if b[0] == 10 { return true }
        if b[0] == 100 && (64...127).contains(Int(b[1])) { return true }
        if b[0] == 172 && (16...31).contains(Int(b[1])) { return true }
        if b[0] == 192 && b[1] == 168 { return true }
        // 只封 192.0.0.0/24，而不是整个 192.0.0.0/16（后者会误杀大量公网 IP）
        if b[0] == 192 && b[1] == 0 && b[2] == 0 { return true }
        if b[0] == 198 && (b[1] == 18 || b[1] == 19) { return true } // 198.18.0.0/15 benchmark
        // 只封 198.51.100.0/24，而不是整个 198.51.0.0/16
        if b[0] == 198 && b[1] == 51 && b[2] == 100 { return true }
        return false
    }

    private static func isBlockedIPv6(_ b: [UInt8], allowPrivate: Bool) -> Bool {
        guard b.count == 16 else { return true }
        if b.allSatisfy({ $0 == 0 }) { return true }
        if b[0..<15].allSatisfy({ $0 == 0 }) && b[15] == 1 { return true }
        if b[0] == 0xfe && (b[1] & 0xc0) == 0x80 { return true } // fe80::/10 链路本地始终拦
        if b[0] == 0xff { return true } // 组播始终拦
        // IPv4-mapped ::ffff:a.b.c.d
        if b[0..<10].allSatisfy({ $0 == 0 }) && b[10] == 0xff && b[11] == 0xff {
            return isBlockedIPv4(Array(b[12...15]), allowPrivate: allowPrivate)
        }
        if allowPrivate { return false }
        if (b[0] & 0xfe) == 0xfc { return true } // fc00::/7
        if b[0] == 0x00 && b[1] == 0x64 && b[2] == 0xff && b[3] == 0x9b { return true } // NAT64
        return false
    }

    /// 提取 URL 的 origin (`scheme://host[:port]/`) 供防盗链 Referer 使用
    static func originOf(_ rawUrl: String) -> String {
        guard let u = URL(string: rawUrl),
              let scheme = u.scheme?.lowercased(),
              let host = u.host else { return "" }
        let defaultPort = (scheme == "https") ? 443 : 80
        let portPart: String
        if let p = u.port, p != defaultPort {
            portPart = ":\(p)"
        } else {
            portPart = ""
        }
        return "\(scheme)://\(host)\(portPart)/"
    }

    /// 同步/异步兼容的带限额二进制拉取
    /// - followRedirectsManually: 关闭 URLSession 自动跟跳，逐跳重新做内网校验（代理/测活/EPG 专用）
    /// - allowPrivate: 透传给逐跳 SSRF 校验（仅直播接口在用户开启内网直播时为 true）
    /// - extraHeaders: 额外请求头（如 Range）
    static func getBytes(
        _ rawUrl: String,
        referer: String? = nil,
        maxBytes: Int = defaultMaxBytes,
        deadlineMs: Int = defaultDeadlineMs,
        extraHeaders: [String: String]? = nil,
        followRedirectsManually: Bool = false,
        allowPrivate: Bool = false
    ) -> ProxyResponse? {
        // 整个重定向链共享一份总死线，避免 5 次 3xx 重定向把 20s 预算累加膨胀到 ~123s
        let totalDeadline = Date().addingTimeInterval(Double(deadlineMs) / 1000.0)
        var currentUrlString = rawUrl
        var hops = 0
        while true {
            let remainingMs = Int(totalDeadline.timeIntervalSinceNow * 1000)
            guard remainingMs > 100 else { return nil }
            guard let url = URL(string: currentUrlString) else { return nil }
            var req = URLRequest(url: url)
            req.timeoutInterval = Double(remainingMs) / 1000.0
            req.setValue(userAgent, forHTTPHeaderField: "User-Agent")
            req.setValue(referer ?? originOf(currentUrlString), forHTTPHeaderField: "Referer")
            req.setValue("*/*", forHTTPHeaderField: "Accept")
            extraHeaders?.forEach { req.setValue($1, forHTTPHeaderField: $0) }

            let sessionToUse = followRedirectsManually ? noRedirectSession : session
            let sem = DispatchSemaphore(value: 0)
            var result: (Data, String?, String, Int, String?, String?)?
            let task = sessionToUse.dataTask(with: req) { data, response, error in
                defer { sem.signal() }
                guard error == nil,
                      let http = response as? HTTPURLResponse,
                      let d = data else { return }
                let capped = d.count > maxBytes ? d.prefix(maxBytes) : d
                let ct = http.value(forHTTPHeaderField: "Content-Type")
                let finalUrl = http.url?.absoluteString ?? currentUrlString
                let cr = http.value(forHTTPHeaderField: "Content-Range")
                let location = http.value(forHTTPHeaderField: "Location")
                result = (Data(capped), ct, finalUrl, http.statusCode, cr, location)
            }
            task.resume()
            let waitResult = sem.wait(timeout: .now() + .milliseconds(remainingMs + 200))
            if waitResult == .timedOut {
                task.cancel()
                return nil
            }
            guard let res = result else { return nil }

            // 逐跳校验：每个 3xx 的新目标都要重新确认是否合法
            if followRedirectsManually, (300..<400).contains(res.3) {
                guard hops < 5, let location = res.5, !location.isEmpty,
                      let next = URL(string: location, relativeTo: URL(string: currentUrlString))?.absoluteURL,
                      let nextScheme = next.scheme?.lowercased(),
                      nextScheme == "http" || nextScheme == "https",
                      !isBlockedProxyHost(next.host, allowPrivate: allowPrivate) else {
                    return nil
                }
                currentUrlString = next.absoluteString
                hops += 1
                continue
            }

            guard (200..<300).contains(res.3) else { return nil }
            return ProxyResponse(data: res.0, contentType: res.1, finalUrl: res.2, statusCode: res.3, contentRange: res.4)
        }
    }

    /// GET 文本并自动解码（UTF-8 -> GB18030 兜底）
    static func getText(
        _ rawUrl: String,
        referer: String? = nil,
        maxBytes: Int = defaultMaxBytes,
        deadlineMs: Int = defaultDeadlineMs,
        followRedirectsManually: Bool = false,
        allowPrivate: Bool = false
    ) -> (text: String, finalUrl: String)? {
        guard let res = getBytes(
            rawUrl,
            referer: referer,
            maxBytes: maxBytes,
            deadlineMs: deadlineMs,
            followRedirectsManually: followRedirectsManually,
            allowPrivate: allowPrivate
        ) else {
            return nil
        }
        // 空响应体（WAF/限流常见的 200 空 body）不能当成成功：否则测源会误报可用、
        // EPG 会把空节目单缓存 5 分钟。文本接口拿到空内容一律视为失败。
        guard !res.data.isEmpty else { return nil }
        let decoded = decodeBytes(res.data, contentType: res.contentType)
        return (decoded, res.finalUrl)
    }

    static func decodeBytes(_ data: Data, contentType: String? = nil) -> String {
        if let ct = contentType?.lowercased(),
           ct.contains("gbk") || ct.contains("gb2312") || ct.contains("gb18030") {
            let gbEnc = CFStringConvertEncodingToNSStringEncoding(CFStringEncoding(CFStringEncodings.GB_18030_2000.rawValue))
            if let s = String(data: data, encoding: String.Encoding(rawValue: gbEnc)) {
                return s
            }
        }
        if let utf8 = String(data: data, encoding: .utf8) {
            let badCount = utf8.unicodeScalars.filter { $0.value == 0xFFFD }.count
            if badCount > 0 && badCount * 50 > utf8.count {
                let gbEnc = CFStringConvertEncodingToNSStringEncoding(CFStringEncoding(CFStringEncodings.GB_18030_2000.rawValue))
                if let gb = String(data: data, encoding: String.Encoding(rawValue: gbEnc)) {
                    return gb
                }
            }
            return utf8
        }
        let gbEnc = CFStringConvertEncodingToNSStringEncoding(CFStringEncoding(CFStringEncodings.GB_18030_2000.rawValue))
        if let gb = String(data: data, encoding: String.Encoding(rawValue: gbEnc)) {
            return gb
        }
        return String(decoding: data, as: UTF8.self)
    }
}
