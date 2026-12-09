import Foundation

struct SourceOutcome {
    let source: SourceConfig
    let ok: Bool
    let list: [SearchItem]
    let error: String?
    let timedOut: Bool
    let ms: Int64
}

/// Apple CMS HTTP 接口与多源并发聚合搜索（1:1 移植 `CmsApi.kt` + `SearchRepository.kt`）
enum CmsApi {

    /// 单源硬死线 6s（对齐 Android SearchRepository，避免死源/慢分页把整次搜索拖成 20s）
    static let sourceTimeoutMs = 6_000
    static let maxPages = 3

    /// 查询值编码：`.urlQueryAllowed` 允许 & + = 等子分隔符，搜索词含这些字符会被截断，
    /// 必须从字符集中剔除它们（保留 -._~ 与字母数字即可）。
    private static func encodeQueryValue(_ raw: String) -> String {
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "&+=?#%")
        return raw.addingPercentEncoding(withAllowedCharacters: allowed) ?? raw
    }

    static func search(_ source: SourceConfig, wd: String, page: Int, deadlineMs: Int = sourceTimeoutMs) -> (items: [SearchItem], pageCount: Int)? {
        let sep = source.url.contains("?") ? "&" : "?"
        let encodedWd = encodeQueryValue(wd)
        let url = "\(source.url)\(sep)ac=videolist&wd=\(encodedWd)&pg=\(page)"
        guard let (text, _) = NetClient.getText(url, deadlineMs: deadlineMs) else { return nil }
        let items = CmsParser.parseSearchList(text)
        let pageCount = parsePageCount(text) ?? 1
        return (items, pageCount)
    }

    static func detail(_ source: SourceConfig, id: String, deadlineMs: Int = NetClient.defaultDeadlineMs) -> VideoDetailResult? {
        let sep = source.url.contains("?") ? "&" : "?"
        let encodedId = encodeQueryValue(id)
        let url = "\(source.url)\(sep)ac=videolist&ids=\(encodedId)"
        guard let (text, _) = NetClient.getText(url, deadlineMs: deadlineMs) else { return nil }
        return CmsParser.parseDetail(text)
    }

    static func detailPage(_ source: SourceConfig, id: String, deadlineMs: Int = NetClient.defaultDeadlineMs) -> VideoDetailResult? {
        let root = detailRoot(source)
        let cleanRoot = root.hasSuffix("/") ? String(root.dropLast()) : root
        let url = "\(cleanRoot)/index.php/vod/detail/id/\(id).html"
        guard let (text, _) = NetClient.getText(url, deadlineMs: deadlineMs) else { return nil }
        return CmsParser.parseDetailPageHtml(text, fallbackTitle: nil)
    }

    static func detailRoot(_ source: SourceConfig) -> String {
        if let d = source.detail?.trimmingCharacters(in: .whitespacesAndNewlines), !d.isEmpty {
            return d
        }
        let orig = NetClient.originOf(source.url)
        return orig.hasSuffix("/") ? String(orig.dropLast()) : orig
    }

    private static func parsePageCount(_ text: String) -> Int? {
        guard let data = text.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        if let listObj = obj["list"] as? [String: Any], let pc = listObj["pagecount"] {
            return Int(String(describing: pc))
        }
        if let pc = obj["pagecount"] {
            return Int(String(describing: pc))
        }
        return nil
    }

    /// 并发搜索全部启用源
    static func searchAll(
        wd: String,
        sources: [SourceConfig],
        filterAdult: Bool,
        onOutcome: ((SourceOutcome) -> Void)? = nil
    ) -> [SourceOutcome] {
        if sources.isEmpty { return [] }
        let lock = NSLock()
        var outcomes: [SourceOutcome] = []
        let group = DispatchGroup()

        for src in sources {
            group.enter()
            DispatchQueue.global(qos: .userInitiated).async {
                defer { group.leave() }
                let outcome = searchOne(source: src, wd: wd, filterAdult: filterAdult)
                lock.lock()
                outcomes.append(outcome)
                lock.unlock()
                onOutcome?(outcome)
            }
        }
        group.wait()
        return outcomes
    }

    private static func searchOne(source: SourceConfig, wd: String, filterAdult: Bool) -> SourceOutcome {
        let t0 = Int64(Date().timeIntervalSince1970 * 1000)
        let firstBudget = min(5_000, sourceTimeoutMs)
        guard let first = search(source, wd: wd, page: 1, deadlineMs: firstBudget) else {
            let ms = Int64(Date().timeIntervalSince1970 * 1000) - t0
            let timedOut = ms >= Int64(firstBudget - 400)
            return SourceOutcome(
                source: source,
                ok: false,
                list: [],
                error: timedOut ? "超时" : "请求失败或格式错误",
                timedOut: timedOut,
                ms: ms
            )
        }
        var allItems = first.items
        var collected = allItems
        let totalPages = min(first.pageCount, maxPages)
        let elapsed = Int(Int64(Date().timeIntervalSince1970 * 1000) - t0)
        let remaining = sourceTimeoutMs - elapsed
        if totalPages > 1 && remaining >= 1_200 {
            let pageLock = NSLock()
            let pageGroup = DispatchGroup()
            for p in 2...totalPages {
                pageGroup.enter()
                DispatchQueue.global(qos: .userInitiated).async {
                    defer { pageGroup.leave() }
                    if let res = search(source, wd: wd, page: p, deadlineMs: remaining) {
                        pageLock.lock()
                        allItems.append(contentsOf: res.items)
                        pageLock.unlock()
                    }
                }
            }
            _ = pageGroup.wait(timeout: .now() + .milliseconds(remaining))
            // 超时后后台分页仍可能继续 append：读侧也加锁取快照，避免并发读写崩溃
            pageLock.lock()
            collected = allItems
            pageLock.unlock()
        }

        var seenIds = Set<String>()
        let unique = collected.filter { seenIds.insert($0.vodId).inserted }
        let adultFiltered = filterAdult ? CmsParser.filterAdultResults(unique) : unique
        let relevant = CmsParser.filterRelevantResults(adultFiltered, wd: wd)
        let ms = Int64(Date().timeIntervalSince1970 * 1000) - t0
        return SourceOutcome(source: source, ok: true, list: relevant, error: nil, timedOut: false, ms: ms)
    }
}
