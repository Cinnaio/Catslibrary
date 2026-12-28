import XCTest
@testable import Catslibrary

final class ConversationReferencePolicyTests: XCTestCase {
    func testReplyExcerptUsesUTF16SelectionAndOmitsSourceBadges() {
        let text = "前文🐾 她\u{FFFC}笑了。 后文"
        let selected = (text as NSString).range(of: " 她\u{FFFC}笑了。 ")
        XCTAssertEqual(ReplyExcerpt.selectedText(in: text, range: selected), "她笑了。")
        XCTAssertNil(ReplyExcerpt.selectedText(in: text, range: (text as NSString).range(of: "\u{FFFC}")))
        XCTAssertNil(ReplyExcerpt.selectedText(in: text, range: NSRange(location: 3, length: 1)))
        XCTAssertNil(ReplyExcerpt.selectedText(in: text, range: NSRange(location: 0, length: 0)))
    }

    func testExcerptRequiresWholeCharactersAndInBoundsSelection() {
        let message = "猫👨‍👩‍👧‍👦e\u{301}"
        let family = (message as NSString).range(of: "👨‍👩‍👧‍👦")
        XCTAssertEqual(ReplyExcerpt.selectedText(in: message, range: family), "👨‍👩‍👧‍👦")
        XCTAssertNil(ReplyExcerpt.selectedText(in: message, range: NSRange(location: 1, length: 2)))
        XCTAssertNil(ReplyExcerpt.selectedText(in: message, range: NSRange(location: NSMaxRange(family), length: 1)))
        XCTAssertNil(ReplyExcerpt.selectedText(in: message, range: NSRange(location: NSNotFound, length: 1)))
        XCTAssertNil(ReplyExcerpt.selectedText(in: message, range: NSRange(location: 1, length: Int.max)))
    }

    func testLiveReplyStabilizesParagraphsAndResetsForNewRound() {
        var buffer = ConversationTextBuffer()
        let message = "第一段。\n\n**第二段**[1]。\n\n- 春天\n- 夏天\n\n👨‍👩‍👧‍👦"
        var prefix = ""
        for character in message {
            prefix.append(character)
            buffer.advance(to: prefix, immediate: false)
            XCTAssertEqual(buffer.shown, prefix)
        }
        XCTAssertEqual(buffer.blocks.count, 5)
        buffer.advance(to: "下一轮", immediate: true)
        XCTAssertEqual(buffer.shown, "下一轮")
        XCTAssertEqual(buffer.blocks.count, 1)
    }

    func testLiveReplyBuffersIncompleteMarkupAndCatchesUp() {
        XCTAssertEqual(ConversationTextBuffer.visibleTail("参考[1"), "参考")
        XCTAssertEqual(ConversationTextBuffer.visibleTail("**未闭合"), "**未闭合**")
        XCTAssertEqual(ConversationTextBuffer.visibleTail("[章节](https://host"), "章节")
        var buffer = ConversationTextBuffer()
        let snapshot = String(repeating: "引用段落。\n\n", count: 900)
        buffer.advance(to: snapshot, immediate: false)
        XCTAssertEqual(buffer.shown, snapshot)
        XCTAssertEqual(buffer.blocks.count, 900)
    }

    func testUsesFirstNonblankLine() {
        XCTAssertEqual(ConversationReferencePolicy.title(for: " \n  伞下\n巷口起雨"), "伞下")
        XCTAssertEqual(ConversationReferencePolicy.title(for: "  \n\t"), "")
    }

    func testTitleRespectsCharacterAndServerLimits() {
        XCTAssertEqual(ConversationReferencePolicy.title(for: String(repeating: "雨", count: 25)).count, 24)
        let family = "👨‍👩‍👧‍👦"
        let title = ConversationReferencePolicy.title(for: String(repeating: family, count: 24))
        XCTAssertEqual(title, String(repeating: family, count: 100 / family.utf16.count))
    }

    func testNotebookCountsUTF16() {
        let full = String(repeating: "📚", count: 600)
        XCTAssertTrue(ConversationReferencePolicy.fitsNotebook(full))
        XCTAssertFalse(ConversationReferencePolicy.fitsNotebook(full + "字"))
        XCTAssertTrue(ConversationReferencePolicy.fitsPersonalLibrary(full + "字"))
    }

    func testPersonalReferenceCountsUTF16() {
        let full = String(repeating: "雨", count: 7998) + "📚"
        XCTAssertTrue(ConversationReferencePolicy.fitsPersonalLibrary(full))
        XCTAssertFalse(ConversationReferencePolicy.fitsPersonalLibrary(full + "字"))
    }

    func testQuotePreservesUnsentDraftAndBlankLines() {
        let result = ConversationReferencePolicy.appending("雨\r\n\r\n伞", label: "回复", to: "改写最后一段")
        XCTAssertEqual(result, "改写最后一段\n\n【回复】\n> 雨\n> \n> 伞\n\n")
    }

    func testEmptyDraftDoesNotAddLeadingBlankLines() {
        let result = ConversationReferencePolicy.appending("伞下", label: "文档", to: "")
        XCTAssertEqual(result, "【文档】\n> 伞下\n\n")
    }

    func testInsertIncludesExistingTextAndQuoteMarkupInBudget() {
        let excerpt = "📚"
        let sample = ConversationReferencePolicy.appending(excerpt, label: "参考", to: "字")
        let existing = String(repeating: "字", count: 8001 - sample.utf16.count)
        let full = ConversationReferencePolicy.appending(excerpt, label: "参考", to: existing)
        XCTAssertEqual(full.utf16.count, 8000)
        XCTAssertTrue(ConversationReferencePolicy.canInsert(excerpt, result: full))
        XCTAssertFalse(ConversationReferencePolicy.canInsert(excerpt, result: full + "字"))
    }

    func testRejectEmptyAndBinaryExcerpts() {
        XCTAssertFalse(ConversationReferencePolicy.canInsert(" \t\n", result: "草稿"))
        XCTAssertFalse(ConversationReferencePolicy.canInsert("雨\0伞", result: "草稿"))
    }

    func testInlineQuoteStaysSeparateUntilSend() {
        XCTAssertEqual(ConversationReferencePolicy.compose("接着写", quoting: "下雨了", label: "回复"),
                       "【回复】\n> 下雨了\n\n接着写")
        XCTAssertEqual(ConversationReferencePolicy.compose("接着写", quoting: "  ", label: "提问"), "接着写")
    }

    func testLargeFirstBatchKeepsTheBeginningOnScreen() {
        var window = ConversationReplyWindow()
        XCTAssertNil(window.limit(content: 5000, viewport: 660))
        window.measureWaitingRow(content: 1800)
        window.measureWaitingRow(content: 1860)
        XCTAssertNil(window.limit(content: 1990, viewport: 660))
        XCTAssertEqual(window.limit(content: 3250, viewport: 660), 1700)
        XCTAssertEqual(window.limit(content: 5200, viewport: 660), 1700)
    }

    func testGradualGrowthStopsBeyondTheTransparentTail() {
        var window = ConversationReplyWindow()
        window.measureWaitingRow(content: 1500)
        XCTAssertNil(window.limit(content: 1909, viewport: 560))
        XCTAssertEqual(window.limit(content: 1910, viewport: 560), 1340)
        XCTAssertNil(window.limit(content: 1910, viewport: 0))
    }

    func testReturningToLatestReleasesOnlyThisReply() {
        var window = ConversationReplyWindow()
        window.measureWaitingRow(content: 1500)
        window.resumeLatest()
        XCTAssertNil(window.limit(content: 3500, viewport: 600))
        window.measureWaitingRow(content: 3700)
        XCTAssertEqual(window.limit(content: 4600, viewport: 600), 3540)
    }

    func testSmallViewportAndFirstMessageDoNotOverscroll() {
        var window = ConversationReplyWindow()
        window.measureWaitingRow(content: 80)
        XCTAssertEqual(window.limit(content: 800, viewport: 330), 0)
        window.measureWaitingRow(content: 620)
        XCTAssertEqual(window.limit(content: 1300, viewport: 330), 510)
    }

    func testTranscriptEndAccountsForBounceAndInvalidLayout() {
        XCTAssertEqual(ConversationScroll.end(content: 300, viewport: 650, visibleEnd: 100), .reached)
        XCTAssertEqual(ConversationScroll.end(content: 660, viewport: 650, visibleEnd: 400), .near)
        XCTAssertEqual(ConversationScroll.end(content: 1200, viewport: 0, visibleEnd: 1200), .unknown)
        XCTAssertEqual(ConversationScroll.end(content: 1200, viewport: 650, visibleEnd: 1109), .away)
        XCTAssertEqual(ConversationScroll.end(content: 1200, viewport: 650, visibleEnd: 1110), .near)
        XCTAssertEqual(ConversationScroll.end(content: 1200, viewport: 650, visibleEnd: 1199), .reached)
    }

    func testBottomToleranceIsLimitedToTransparentTail() {
        var scroll = ConversationScroll()
        scroll.observe(.away)
        XCTAssertTrue(scroll.beginJump())
        scroll.observe(ConversationScroll.end(content: 1200, viewport: 500, visibleEnd: 1190.5))
        XCTAssertFalse(scroll.awayFromEnd)
        XCTAssertTrue(scroll.needsJump)
        XCTAssertEqual(scroll.jump, .verifying)
        scroll.observe(ConversationScroll.end(content: 1200, viewport: 500, visibleEnd: 1191))
        XCTAssertFalse(scroll.awayFromEnd)
        XCTAssertEqual(scroll.jump, .idle)
        XCTAssertEqual(ConversationScroll.end(content: 1200, viewport: 500, visibleEnd: 1205), .reached)
    }

    func testPendingJumpContinuesPastButtonThreshold() {
        var scroll = ConversationScroll()
        scroll.observe(.near)
        XCTAssertFalse(scroll.awayFromEnd)
        scroll.observe(.away)
        XCTAssertTrue(scroll.beginJump())
        XCTAssertFalse(scroll.beginJump())
        scroll.observe(.unknown)
        scroll.observe(.near)
        XCTAssertEqual(scroll.jump, .verifying)
        XCTAssertFalse(scroll.showsLatest)
        scroll.observe(.reached)
        XCTAssertFalse(scroll.awayFromEnd)
        XCTAssertEqual(scroll.jump, .idle)
        scroll.observe(.away)
        XCTAssertTrue(scroll.beginJump())
        XCTAssertEqual(scroll.jump, .verifying)
    }

    func testOnlySumOriginalsWithinTheDisplayedGroup() {
        let steps = ["找到 2 部作品", "阅读相关章节，新增 1 处原文", "阅读相关章节，新增 3 处原文"]
        XCTAssertEqual(ConversationStepGroup.title(for: steps[1...]), "已查阅 4 处原文")
        XCTAssertEqual(ConversationStepGroup.title(for: steps[...]), "已执行 3 次操作")
    }

    func testSafeAreaBarDoesNotCountInsetsTwice() {
        // iOS 26.5, 874pt bounds, 116pt navigation and 98pt bottom bar.
        XCTAssertEqual(ConversationScroll.end(content: 1739, container: 660, offset: 963, topInset: 116), .reached)
        XCTAssertEqual(ConversationScroll.end(content: 1739, container: 660, offset: 873, topInset: 116), .near)
        XCTAssertEqual(ConversationScroll.end(content: 1739, container: 660, offset: 872, topInset: 116), .away)
        XCTAssertEqual(ConversationScroll.end(content: 1739, container: 420, offset: 1203, topInset: 116), .reached)
        XCTAssertEqual(ConversationScroll.end(content: 420, container: 660, offset: -116, topInset: 116), .reached)
    }

    func testStreamingGrowthAndKeyboardResizeNeverOfferJumpWhileFollowing() {
        var scroll = ConversationScroll()
        var following = true
        for remaining in [0, 26, 110, 370, 5, 0] {
            scroll.observe(ConversationScroll.end(content: 1450, viewport: 530, visibleEnd: Double(1450 - remaining)))
            following = scroll.shouldFollow(wasFollowing: following, movedTowardHistory: false)
            XCTAssertTrue(following)
            XCTAssertFalse(scroll.showsLatest(following: following))
        }
    }

    func testOnlyUserMovementPausesAndNaturalArrivalResumes() {
        var scroll = ConversationScroll()
        scroll.observe(.near)
        var following = scroll.shouldFollow(wasFollowing: true, movedTowardHistory: true)
        XCTAssertFalse(following)
        XCTAssertFalse(scroll.showsLatest(following: following))
        scroll.observe(.away)
        following = scroll.shouldFollow(wasFollowing: following, movedTowardHistory: false)
        XCTAssertTrue(scroll.showsLatest(following: following))
        XCTAssertTrue(scroll.beginJump())
        XCTAssertFalse(scroll.showsLatest(following: following))
        scroll.observe(.reached)
        following = scroll.shouldFollow(wasFollowing: following, movedTowardHistory: false)
        XCTAssertTrue(following)
        scroll.observe(.away)
        XCTAssertFalse(scroll.showsLatest(following: following))
    }

    func testLatestButtonTracksDistanceInBothDirections() {
        var scroll = ConversationScroll()
        for distance in [0, 45, 90, 91, 300, 91, 90, 25, 0] {
            scroll.observe(ConversationScroll.end(content: 1200, viewport: 500, visibleEnd: Double(1200 - distance)))
            XCTAssertEqual(scroll.showsLatest, distance > 90)
        }
        scroll.observe(.away)
        scroll.observe(.unknown)
        XCTAssertFalse(scroll.showsLatest)
        scroll.observe(.away)
        scroll.observe(ConversationScroll.end(content: 240, viewport: 600, visibleEnd: 100))
        XCTAssertFalse(scroll.showsLatest)
    }

    func testReferenceShortcutRequiresSingleAppendAtWordBoundary() {
        XCTAssertTrue(ConversationReferencePolicy.startsReference(previous: "", current: "@"))
        XCTAssertTrue(ConversationReferencePolicy.startsReference(previous: "看 ", current: "看 @"))
        XCTAssertTrue(ConversationReferencePolicy.startsReference(previous: "前文\n", current: "前文\n@"))
        XCTAssertFalse(ConversationReferencePolicy.startsReference(previous: "name", current: "name@"))
        XCTAssertFalse(ConversationReferencePolicy.startsReference(previous: "", current: "粘贴 @"))
        XCTAssertFalse(ConversationReferencePolicy.startsReference(previous: "@", current: "@@"))
        XCTAssertFalse(ConversationReferencePolicy.startsReference(previous: "a ", current: "a @b"))
    }

    func testDecelerationWaitCanBeInterruptedOrFinishNaturally() {
        var scroll = ConversationScroll()
        scroll.observe(.away)
        XCTAssertTrue(scroll.beginJump())
        scroll.waitForIdle()
        XCTAssertEqual(scroll.jump, .waiting)
        scroll.cancelJump()
        scroll.resumeJump()
        XCTAssertEqual(scroll.jump, .idle)
        XCTAssertTrue(scroll.showsLatest)
        XCTAssertTrue(scroll.beginJump())
        scroll.waitForIdle()
        scroll.observe(.reached)
        scroll.resumeJump(force: true)
        XCTAssertEqual(scroll.jump, .idle)
        XCTAssertFalse(scroll.showsLatest)
    }

    func testMissedIdleCallbackDoesNotHideLatestForever() {
        var scroll = ConversationScroll()
        scroll.observe(.away)
        XCTAssertTrue(scroll.beginJump())
        scroll.waitForIdle()
        scroll.resumeJump(force: true)
        XCTAssertEqual(scroll.jump, .retrying)
        XCTAssertFalse(scroll.retryIfNeeded())
        scroll.cancelJump()
        XCTAssertTrue(scroll.showsLatest)
    }

    func testTapDuringDecelerationWaitsAndRetriesOnlyOnce() {
        var scroll = ConversationScroll()
        scroll.observe(.away)
        XCTAssertTrue(scroll.beginJump())
        scroll.waitForIdle()
        XCTAssertEqual(scroll.jump, .waiting)
        XCTAssertFalse(scroll.showsLatest)
        scroll.resumeJump()
        XCTAssertEqual(scroll.jump, .verifying)
        XCTAssertFalse(scroll.beginJump())
        scroll.observe(.near)
        XCTAssertTrue(scroll.retryIfNeeded())
        XCTAssertFalse(scroll.retryIfNeeded())
        scroll.observe(.reached)
        XCTAssertEqual(scroll.jump, .idle)
        XCTAssertFalse(scroll.beginJump())
    }

    func testNaturalArrivalCancelsRetry() {
        var scroll = ConversationScroll()
        scroll.observe(.away)
        XCTAssertTrue(scroll.beginJump())
        scroll.observe(.reached)
        XCTAssertFalse(scroll.retryIfNeeded())
        XCTAssertFalse(scroll.awayFromEnd)
    }

    func testInterruptedJumpAllowsRetry() {
        var scroll = ConversationScroll()
        scroll.observe(.away)
        XCTAssertTrue(scroll.beginJump())
        scroll.cancelJump()
        XCTAssertFalse(scroll.retryIfNeeded())
        XCTAssertTrue(scroll.awayFromEnd)
        XCTAssertTrue(scroll.beginJump())
        XCTAssertEqual(scroll.jump, .verifying)
    }

    func testOnlyAuthorsRequestOffersReview() {
        XCTAssertEqual(ConversationReview.requested(in: "创建创作项目"), .workspace)
        XCTAssertEqual(ConversationReview.requested(in: "整理新书草案"), .book)
        XCTAssertEqual(ConversationReview.requested(in: "整理参考档案"), .reference)
        XCTAssertEqual(ConversationReview.requested(in: "> 正式建书\n\n聊聊人物"), nil)
        XCTAssertEqual(ConversationReview.requested(in: "先不要正式建书"), nil)
    }

    func testProposedFieldsHandleMarkdownAndPendingValues() {
        let values = ConversationReview.fields(in: "**书名：** 夜雨\n- 情节: 来信：今晚见\n作者：待定")
        XCTAssertEqual(values["书名"], "夜雨")
        XCTAssertEqual(values["情节"], "来信：今晚见")
        XCTAssertEqual(values["作者"], nil)
    }
}
