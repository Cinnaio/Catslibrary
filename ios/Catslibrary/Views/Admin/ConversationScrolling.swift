import SwiftUI

/// Chat and manuscript previews share one measurement and one cancellable jump.
struct ConversationScrolling: ViewModifier {
    @Binding var latest: ConversationScroll
    @Binding var following: Bool
    let paused: Bool
    let marker: String
    // nil keeps the separate manuscript reader's continuous following behavior.
    var waitingForReply: Bool? = nil
    @State private var replyWindow = ConversationReplyWindow()
    @State private var layout: TranscriptLayout?

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var phase: ScrollPhase = .idle
    @State var position = ScrollPosition(edge: .bottom)

    private struct TranscriptSnapshot: Equatable {
        let end: ConversationScroll.End
        let offset: CGFloat
        let layout: TranscriptLayout
        let waiting: Bool?
    }

    private struct TranscriptLayout: Equatable {
        let contentSize: CGSize
        let containerSize: CGSize
        let contentInsets: EdgeInsets
    }

    func body(content: Content) -> some View {
        content
            .scrollPosition($position)
            .transaction { transaction in
                if waitingForReply == false && replyWindow.hasStart && following && !paused && latest.jump == .idle {
                    transaction.scrollContentOffsetAdjustmentBehavior = .disabled
                }
            }
            .onScrollPhaseChange { _, new, context in
                phase = new
                if new == .interacting { latest.cancelJump() }
                observe(context.geometry.conversationEnd, movedTowardHistory: false)
                if new == .idle {
                    if latest.jump == .waiting { latest.resumeJump() }
                    else { followIfNeeded() }
                }
            }
            .onScrollGeometryChange(for: TranscriptSnapshot.self) { geometry in
                let layout = TranscriptLayout(contentSize: geometry.contentSize, containerSize: geometry.containerSize,
                                              contentInsets: geometry.contentInsets)
                return TranscriptSnapshot(end: geometry.conversationEnd, offset: geometry.contentOffset.y,
                                          layout: layout, waiting: waitingForReply)
            } action: { old, new in
                let changed = old.layout != new.layout || old.waiting != new.waiting
                if new.waiting != nil && (changed || layout == nil) {
                    layout = new.layout
                    if new.waiting == true {
                        replyWindow.measureWaitingRow(content: Double(new.layout.contentSize.height))
                    }
                }
                // Keyboard and content changes can occur while a finger is resting on the screen.
                let userScroll = phase == .interacting || phase == .decelerating
                let movedUp = userScroll && old.layout.containerSize == new.layout.containerSize
                    && old.layout.contentInsets == new.layout.contentInsets && new.offset < old.offset
                observe(new.end, movedTowardHistory: movedUp)
                if paused && old.layout.contentSize != new.layout.contentSize && latest.needsJump {
                    following = false
                } else if changed {
                    followIfNeeded()
                }
            }
            .onChange(of: marker) { _, _ in
                if paused { following = false }
                else if waitingForReply == nil || !replyWindow.hasStart { followIfNeeded() }
            }
            .onChange(of: following) { _, enabled in
                if enabled && !paused && latest.needsJump {
                    // During delivery, avoid starting a bottom-edge animation across the first batch.
                    if waitingForReply == true { followIfNeeded() }
                    else { _ = latest.beginJump() }
                }
            }
            .onChange(of: paused) { _, open in
                if open { latest.cancelJump() } else { followIfNeeded() }
            }
            .onDisappear {
                latest.cancelJump()
                phase = .idle
            }
            .task(id: latest.jump) {
                guard !paused, latest.jump != .idle else { return }
                if latest.jump == .verifying && phase == .decelerating {
                    latest.waitForIdle()
                    return
                }
                if latest.jump == .waiting {
                    // Bound the wait if a layout change interrupts the phase callbacks.
                    do { try await Task.sleep(for: .milliseconds(650)) } catch { return }
                    guard !Task.isCancelled, !paused else { return }
                    latest.resumeJump(force: true)
                    return
                }
                let animated = !reduceMotion && latest.jump == .verifying
                withAnimation(animated ? .spring(duration: 0.26, bounce: 0) : nil) {
                    position.scrollTo(edge: .bottom)
                }
                do { try await Task.sleep(for: .milliseconds(380)) } catch { return }
                guard !Task.isCancelled, !paused else { return }
                if !latest.retryIfNeeded() { latest.cancelJump() }
            }
    }

    private func observe(_ end: ConversationScroll.End, movedTowardHistory: Bool) {
        let jumping = latest.jump != .idle
        if latest.end != end { latest.observe(end) }
        guard !paused else { return }
        let enabled = latest.shouldFollow(wasFollowing: following, movedTowardHistory: movedTowardHistory)
        // Only a successful jump or a user's scroll releases the reading position.
        // A cancelled jump and a transient shrink at completion must not do so.
        if waitingForReply != nil && end == .reached &&
            (jumping || (!following && (phase == .interacting || phase == .decelerating))) {
            replyWindow.resumeLatest()
        }
        if following != enabled { following = enabled }
    }

    private func followIfNeeded() {
        guard !paused, following, phase == .idle, latest.jump == .idle, latest.needsJump else { return }
        guard waitingForReply != nil, replyWindow.hasStart, let layout else {
            position.scrollTo(edge: .bottom)
            return
        }
        let height = Double(layout.contentSize.height)
        let viewport = Double(layout.containerSize.height)
        guard viewport > 0 else { return }
        // Point targets do not pin the following layout to a moving bottom edge.
        if waitingForReply == false, let top = replyWindow.limit(content: height, viewport: viewport) {
            following = false
            position.scrollTo(y: CGFloat(top))
        } else {
            // Clamp to the actual end, including any native bar insets.
            position.scrollTo(y: layout.contentSize.height)
        }
    }
}
