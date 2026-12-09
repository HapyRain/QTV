package org.qtv.app.data.cms

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/**
 * 聚合搜索（PLAN §1-2 / §3.3）：并行搜所有源、每源总死线、逐源结算回调、
 * 最终聚合（去重 → 成人过滤 → 相关性过滤 → 精确命中置顶 + 名称排序）。
 */
object SearchRepository {

    /** 单源总死线：移动端搜索 6s 硬封顶（OkHttp callTimeout 真正打断死源，不再傻等 18s+） */
    const val SOURCE_TIMEOUT_MS = 6_000L
    /** 每源最多拉取页数（移动端单页通常已含 20~30 条，最多补到第 3 页避免分页拖慢首屏） */
    const val MAX_PAGES = 3

    data class FinalResult(
        val list: List<SearchItem>,
        val failures: List<SourceOutcome>,
    )

    /**
     * @param onOutcome 每源结算即回调（线程不保证，主线程外）。
     * @return 聚合后的最终结果（顺序：精确命中 → 名称 → 源名）。
     */
    suspend fun search(
        wd: String,
        sources: List<SourceConfig>,
        filterAdult: Boolean,
        onOutcome: (SourceOutcome) -> Unit,
    ): FinalResult = coroutineScope {
        val deferred = sources.map { src ->
            async {
                val outcome = searchOne(src, wd, filterAdult)
                onOutcome(outcome)
                outcome
            }
        }
        val outcomes = deferred.map { it.await() }
        aggregate(outcomes, wd, filterAdult)
    }

    private suspend fun searchOne(
        source: SourceConfig,
        wd: String,
        filterAdult: Boolean,
    ): SourceOutcome {
        val t0 = System.currentTimeMillis()
        val firstBudget = minOf(5_000L, SOURCE_TIMEOUT_MS)
        val first = withContext(Dispatchers.IO) { CmsApi.search(source, wd, 1, firstBudget) }
        if (first == null) {
            val ms = System.currentTimeMillis() - t0
            val timedOut = ms >= firstBudget - 400L
            return SourceOutcome(
                source,
                false,
                emptyList(),
                timedOut = timedOut,
                error = if (timedOut) "超时" else "请求失败或格式错误",
                ms = ms,
            )
        }
        val (page1, pageCount) = first
        val remaining = SOURCE_TIMEOUT_MS - (System.currentTimeMillis() - t0)
        // 分页仅在剩余预算充裕时补充，且超时时保留已拿到的第 1 页，不把首屏结果一并丢掉
        val restPages: List<SearchItem> = if (pageCount > 1 && remaining >= 1_500L) {
            val pages = (2..minOf(pageCount, MAX_PAGES)).toList()
            withTimeoutOrNull(remaining) {
                coroutineScope {
                    pages.map { p ->
                        async {
                            withContext(Dispatchers.IO) {
                                CmsApi.search(source, wd, p, remaining)?.first ?: emptyList()
                            }
                        }
                    }.awaitAll().flatten()
                }
            } ?: emptyList()
        } else {
            emptyList()
        }
        val raw = (page1 + restPages).distinctBy { it.vodId }
        val filtered = (if (filterAdult) CmsParser.filterAdultResults(raw) else raw)
            .let { CmsParser.filterRelevantResults(it, wd) }
        return SourceOutcome(source, true, filtered, ms = System.currentTimeMillis() - t0)
    }

    /** 与 aggregateOutcomes 同构：去重 → 排序（精确命中 0/1 → 名称 → 源名） */
    fun aggregate(outcomes: List<SourceOutcome>, wd: String, filterAdult: Boolean): FinalResult {
        val failures = outcomes.filter { !it.ok }
        val seen = HashSet<String>()
        val merged = ArrayList<SearchItem>()
        for (o in outcomes) {
            for (item in o.list) {
                if (filterAdult && CmsParser.isAdultContent(item.typeName)) continue
                val key = "${o.source.key}_${item.vodId}"
                if (!seen.add(key)) continue
                merged.add(item)
            }
        }
        val exact = CmsParser.normalizeTitle(wd)
        val sorted = merged.sortedWith(
            compareBy<SearchItem> { if (CmsParser.normalizeTitle(it.name) == exact) 0 else 1 }
                .thenBy { it.name }
        )
        return FinalResult(sorted, failures)
    }
}
