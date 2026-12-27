import SwiftUI

/// Chat and manuscript previews share one measurement and one cancellable jump.
struct ConversationScrolling: ViewModifier {
    @Binding var latest: ConversationScroll
    @Binding var following: Bool
    let paused: Bool
    let marker: String

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var phase: ScrollPhase = .idle
    @State var position = ScrollPosition(edge: .bottom)

    private struct TranscriptSnapshot: Equatable {
        let end: ConversationScroll.End
        let layout: TranscriptLayout
    }

    private struct TranscriptLayout: Equatable {
        let contentSize: CGSize
        let containerSize: CGSize
        let contentInsets: EdgeInsets
    }

    func body(content: Content) -> some View {
        content
            .scrollPosition($position)
            .onScrollPhaseChange { old, new, context in
                phase = new
                if new == .interacting { latest.cancelJump() }
                observe(context.geometry.conversationEnd, dragging: new == .interacting || new == .decelerating
                        || old == .interacting || old == .decelerating)
                if new == .idle {
                    if latest.jump == .waiting { latest.resumeJump() }
                    else if old == .animating { followIfNeeded() }
                }
            }
            .onScrollGeometryChange(for: TranscriptSnapshot.self) { geometry in
                let layout = TranscriptLayout(contentSize: geometry.contentSize, containerSize: geometry.containerSize,
                                              contentInsets: geometry.contentInsets)
                return TranscriptSnapshot(end: geometry.conversationEnd, layout: layout)
            } action: { old, new in
                observe(new.end, dragging: phase == .interacting || phase == .decelerating)
                if paused && old.layout.contentSize != new.layout.contentSize && latest.needsJump {
                    following = false
                } else if old.layout != new.layout {
                    followIfNeeded()
                }
            }
            .onChange(of: marker) { _, _ in
                if paused { following = false } else { followIfNeeded() }
            }
            .onChange(of: following) { _, enabled in
                if enabled && !paused && latest.needsJump { _ = latest.beginJump() }
            }
            .onChange(of: paused) { _, open in
                if open { latest.cancelJump() }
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

    private func observe(_ end: ConversationScroll.End, dragging: Bool) {
        latest.observe(end)
        guard !paused else { return }
        if end == .reached {
            following = true
        } else if dragging && latest.needsJump {
            following = false
        }
    }

    private func followIfNeeded() {
        guard !paused, following, phase == .idle, latest.jump == .idle, latest.needsJump else { return }
        position.scrollTo(edge: .bottom)
    }
}
