import Foundation

struct CitationSource: Identifiable {
    let number: Int
    let title: String
    let novelID: String
    let chapterID: String?
    let citation: ConversationCitation
    var id: Int { number }
}

struct CitationSelection: Identifiable {
    let id = UUID()
    let sources: [CitationSource]
}

struct CitationActions {
    var sources: [CitationSource] = []
    var open: ([CitationSource]) -> Void = { _ in }
    var quote: ((CitationSource) -> Void)?

    func resolve(_ numbers: [Int]) -> [CitationSource] {
        numbers.compactMap { number in sources.first { $0.number == number } }
    }
}
